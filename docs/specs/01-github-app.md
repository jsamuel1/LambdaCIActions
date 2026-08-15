# Spec 01 — GitHub App

Status: **Draft** · Plane: Control

The GitHub App is how LambdaCIActions attaches to repos, receives job events, and mints
runner credentials. It replaces the reference orchestrator's manual per-repo webhook +
PAT setup with a single self-serve install.

## Contents
- [Why a GitHub App (not a PAT / OAuth App)](#why-a-github-app)
- [App registration](#app-registration)
- [Permissions & events](#permissions--events)
- [Authentication chain](#authentication-chain)
- [Webhook handling](#webhook-handling)
- [JIT runner registration](#jit-runner-registration)
- [Installation lifecycle](#installation-lifecycle)
- [Open questions](#open-questions)

---

## Why a GitHub App

| Option | Verdict |
|---|---|
| Personal Access Token | ✗ user-bound, coarse scopes, rotation pain, no per-repo webhook |
| OAuth App | ✗ acts as a user; not meant for server-to-server automation |
| **GitHub App** | ✓ install-scoped, fine-grained perms, short-lived tokens, org-managed, native webhook |

A GitHub App installs against an org/user, is granted specific repos, delivers webhooks
to one endpoint, and mints short-lived **installation tokens** — exactly the model we need
for multi-tenant runner provisioning.

## App registration

Registered once (per environment) either manually or via **App Manifest flow** (preferred
— lets the web UI drive creation and capture the generated credentials).

Manifest highlights:

```jsonc
{
  "name": "LambdaCIActions",
  "url": "https://<console-domain>",
  "hook_attributes": { "url": "https://<api-domain>/webhook" },
  "redirect_url": "https://<console-domain>/setup/callback",
  "public": false,
  "default_permissions": {
    "actions": "write",         // read run metadata AND dispatch the ADR-041 smoke workflow
    "administration": "write",   // required to register self-hosted runners
    "contents": "read",          // read .github/workflows for ingestion
    "metadata": "read"
  },
  "default_events": ["workflow_job", "push"]
  // NOTE: `installation` / `installation_repositories` are App lifecycle events delivered
  // automatically — they are received at runtime but are NOT valid in `default_events`
  // (GitHub rejects the manifest). Do not list them here.
}
```

Generated on creation and stored in SSM SecureString:
`app_id`, `client_id`, `client_secret`, `webhook_secret`, `pem` (private key).

## Permissions & events

| Permission | Level | Why |
|---|---|---|
| `administration` | write | Create/remove self-hosted runner JIT config |
| `actions` | write | Read workflow/run metadata **and dispatch the custom-flavor smoke workflow** (ADR-041) |
| `contents` | read | Fetch `.github/workflows/*.yml` for ingestion |
| `metadata` | read | Baseline (mandatory) |

> **Proposed additions (M6, not deployed).** [spec 07](07-review-integration.md) designs a PR
> reporting surface needing `checks:write`, `pull_requests:write` and `statuses:write` — required
> only because an `engine`-mode run has no native GitHub status to render (see OQ-2 below).
> `contents:write` remains **off by default** ([ADR-031](../DECISIONS.md#adr-031),
> [ADR-057](../DECISIONS.md#adr-057)). New events: `pull_request` and `check_run` (the re-run
> button). We never post `APPROVE` ([07 § Why we never post `APPROVE`](07-review-integration.md#why-we-never-post-approve)).
> `check_suite` arrives automatically with `checks:write` and is acknowledged and dropped.
> `issue_comment`, `pull_request_review`, `branch_protection_rule` and `repository_ruleset` are
> deliberately **declined**: the first's read radius (every comment on every issue in every
> granted repo) exceeds the value of a chatops verb, and the others have no designed consumer
> ([07 § Permissions & events](07-review-integration.md#permissions--events)).

### `actions` is `write` because of ADR-041, and that is the whole reason

Everything else this platform does with Actions is a read: ingest parses workflow files,
provisioning reacts to `workflow_job`, the console reads run and job metadata. `read` covered all
of it. A **custom-flavor smoke run** is the exception — it must `POST
/repos/{owner}/{repo}/actions/workflows/{file}/dispatches` to make the candidate microVM execute a
real job, and GitHub gates `workflow_dispatch` behind `actions: write`.

This was found live, not in review: with `actions: read` the validation λ reaches dispatch and gets
`HTTP 403: Resource not accessible by integration`. The λ handles it correctly (an orchestration
fault returns the flavor to `pending` rather than spending terminal `invalid` on our own
misconfiguration) — but no custom flavor could ever reach `valid`, so the feature was inert. Every
unit test passed, because they drive dispatch through an injected fake.

**Existing installations do not get this silently.** A permission change on an App puts every
installation into "pending approval" until an account admin accepts it, and until they do, the
installation token keeps its old `actions: read` scope. So for an already-installed App the upgrade
is a two-step operator action: update the permission in the App's settings, then approve the request
on each installation. Until approved, custom flavors stay `pending` with the 403 recorded as the
reason — which is the honest state, not a failure. Built-in flavors are unaffected: they need no
dispatch.

| Event | Why |
|---|---|
| `workflow_job` | The hot-path trigger (`queued` → provision) |
| `installation` | App installed/uninstalled/suspended |
| `installation_repositories` | Repos added/removed from an install |
| `push` | Re-parse workflows when `.github/workflows/**` changes |

> Runner registration can be **org-level** (runner group) or **repo-level**. v1 uses
> repo-level JIT for simplicity; org-level runner groups are a Phase-3 option.

## Authentication chain

```
App private key (SSM)
   │  sign JWT (app auth, ~10 min)
   ▼
GET /app/installations/{id}/access_tokens
   │  installation token (~60 min, scoped to granted repos + perms)
   ▼
POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig
   │  JIT runner config (single-use)
   ▼
microVM boots with JIT config → registers → runs one job → auto-removed
```

- **App JWT** signed with the PEM, `iss=app_id`, ≤10-min expiry.
- **Installation token** cached per-installation until near expiry (minimize API calls / rate limits).
- **JIT config** minted per job at provision time; encodes labels, runner group, work dir; single-use, so a leaked config can't re-register.

## Webhook handling

Handled by the **Ingest λ** behind API Gateway `POST /webhook`.

1. Read `X-Hub-Signature-256`; HMAC-SHA256 the raw body with `webhook_secret`; **constant-time** compare. Reject on mismatch.
2. Branch on `X-GitHub-Event`:
   - `workflow_job` + `action=queued` + our label present → enqueue provisioning (fast path). Respond `202` immediately.
   - `workflow_job` + `action=in_progress|completed` → update run record (best-effort).
   - `installation*` → upsert/remove installation + repos in DynamoDB.
   - `push` touching `.github/workflows/**` → enqueue a re-parse job.
3. Always ack fast; do real work async (SQS) so GitHub delivery never times out.

Label contract: LambdaCIActions claims jobs whose `runs-on` includes a configured label
(default `lambda-ci`, plus flavor labels like `lambda-ci-docker`). See [03](03-workflow-ingestion.md).

## JIT runner registration

Preferred over the classic register-token/config.sh dance:

- `generate-jitconfig` returns an **encoded runner config** the runner consumes with `./run.sh --jitconfig <token>`.
- No long-lived registration token on the box; the runner is **auto-removed** after the job.
- Labels/group are fixed at mint time — the runner can't self-relabel.

The Provision λ mints JIT config, passes it as microVM boot data (env/user-data), and the
runner bootstrap (see [02](02-microvm-runners.md)) launches the agent with it.

## Installation lifecycle

| Event | Action |
|---|---|
| `installation.created` | Insert installation + granted repos; kick discovery (parse workflows) |
| `installation_repositories.added` | Insert new repos; parse their workflows |
| `installation_repositories.removed` | Mark repos disabled; stop claiming their jobs |
| `installation.suspend` | Stop provisioning; keep config |
| `installation.unsuspend` | Resume |
| `installation.deleted` | Soft-delete installation + repos; retain run history per retention policy |

## Open questions

- **OQ-1**: Repo-level vs org-level runner groups for v1 default? (Leaning repo-level.)
- ~~**OQ-2**: Do we need `checks:write` to surface richer status back into the PR UI, or is the
  native Actions job status enough?~~ — **resolved (M6 design, [ADR-057](../DECISIONS.md#adr-057) /
  [spec 07](07-review-integration.md))**: **conditionally yes.** The original "not needed — GitHub
  already renders job status" was correct *while GitHub is the scheduler*, and it stays correct for
  `label`/`adopt` mode. It fails for `engine` mode ([ADR-054](../DECISIONS.md#adr-054)), because **a
  run GitHub did not schedule is a run GitHub cannot render** — there is no native status to rely on.
  Spec 07 therefore requests `checks:write`, `pull_requests:write` and `statuses:write`, each mapped
  to exactly one surface, all opt-in behind [ADR-031](../DECISIONS.md#adr-031)-shaped gates, with
  `contents:write` still declined (merging needs it — [ADR-057](../DECISIONS.md#adr-057)). **Not
  deployed**: the grants are designed, not requested.
- **OQ-3**: Multi-account / multi-region deploy — one App per AWS account+region, or one App fanning out? (Affects webhook routing.)
