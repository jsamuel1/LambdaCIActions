# Spec 04 — Web UI & Management API

Status: **Implemented (M4)** · Plane: Management

> Implemented by `src/mgmt/**` (API), `web/**` (console), `lib/mgmt-stack.ts` +
> `lib/web-stack.ts` (infra). Design decisions: [ADR-022](../DECISIONS.md#adr-022) (auth),
> [ADR-023](../DECISIONS.md#adr-023) (run-history index), [ADR-024](../DECISIONS.md#adr-024)
> (single CloudFront origin), [ADR-025](../DECISIONS.md#adr-025) (mgmt IAM boundary),
> [ADR-026](../DECISIONS.md#adr-026) (polling), [ADR-027](../DECISIONS.md#adr-027) (where
> console config is enforced), [ADR-029](../DECISIONS.md#adr-029) (run-primary Runs screen).
> Deploy: [DEPLOY-M4](../DEPLOY-M4.md).

The operator console: install/manage the GitHub App, see which repos + workflows are
onboarded, inspect live and historical runs with logs, and tune flavor mappings. Backed by
a management API over the same DynamoDB the control/compute planes write to.

## Contents
- [Personas & jobs-to-be-done](#personas--jobs-to-be-done)
- [Screens](#screens)
- [Unclaimed jobs](#unclaimed-jobs)
- [Management API](#management-api)
- [Settings](#settings)
- [Reports](#reports)
- [Auth](#auth)
- [Live run updates](#live-run-updates)
- [Tech choices](#tech-choices)
- [Non-functional](#non-functional)
- [Resolved questions](#resolved-questions)
- [Open questions](#open-questions)

---

## Personas & jobs-to-be-done

- **Platform owner** — install the App, set global flavors, request quotas, watch health.
- **Repo maintainer** — enable a repo, pick onboarding mode, fix compat warnings, watch their runs.
- **Debugging engineer** — find a failed run, read logs, see which flavor/microVM ran it and timings.

## Screens

| Screen | Purpose | Key data | Route |
|---|---|---|---|
| **Setup / Install** | Installation list + platform readiness | install state, missing SSM params | `#/setup` |
| **Dashboard** | Health at a glance | active/queued/running counts, error rate, stuck runs, recent runs, **rolling cost estimate** (per **job**, sampled), **unclaimed job count** | `#/` |
| **Repos** | List installed repos; enable/disable; set mode + default flavor | full_name, mode, default flavor, compat rollup, last change + actor | `#/repos` |
| **Repo detail** | Per-repo workflows + flavor map | workflows[], per-job routing, compat findings, override editor, re-scan | `#/repos/{repoId}` |
| **Workflow detail** | Parsed view of a workflow | jobs, `runs_on`, resolved flavor + reason, compat warnings, **live platform readiness** | inline on Repo detail |
| **Runs** | Filterable, run-primary history | run + folded status, flavor rollup, duration, job count, expandable jobs | `#/runs` (`?repo=<id>`) |
| **Unclaimed** | Jobs the claim gate refused, and why | code, reason + fix, job labels, allowlist snapshot vs live, occurrences | `#/unclaimed` (`?repo=<id>`) |
| **Run detail** | Single run/job deep-dive | state, microVM id, timings, cost estimate, CloudWatch log tail | `#/runs/{repoId}/{runId}/{jobId}` |
| **Reports** | Spend + utilisation + run analytics over a window, and an NL report assistant | spend/billable compute minutes/job-count/duration p50-p90/failure rate/queue latency, by repo·flavor·workflow·status·time; CSV+JSON export | `#/reports` (`?metric=…&dimension=…&preset=…`) |
| **Flavors** | Built-in catalog + **live runnability**; per-installation **custom flavors** in every validation state, with registration / re-validate / delete | name, label, arch, size, capabilities, $/min, image built?, label allowlisted?, runnable?; custom: validation state + reason + image ARN, static-gate + rate preview, smoke workflow to commit | `#/flavors` |
| **Settings** | GitHub App linkage, runner labels + **live catalog reconciliation**, webhook health + platform actions | verified App id/name/slug, installation ids + accounts, effective runner labels, unmatched/unrunnable reconciliation, webhook endpoint + delivery evidence, flavors, env/region | `#/settings` |

> Custom flavors (ADR-040/041) are rendered by the Flavors screen when an **installation is
> selected** — they live in that installation's partition and are unaddressable without it. Every
> state is listed (`pending`/`validating`/`invalid`/`valid`) with its `validationReason`, because the
> screen's job is showing validation progress and the reason a verdict went against an image. A
> custom row's Runnable cell is its ADR-041 validation state rather than the built-in
> image/allowlist reconciliation: a custom image lives on its own row, not in this environment's
> `image-arn-*` namespace, so reconciling it there would report `imageMissing` for an image that is
> fine. Registration is two-step and the console enforces it — `Check` calls the no-write preview
> for the server's static-gate verdict and rate estimate, and `Register` is enabled only while a
> passing preview exists for exactly the current installation and form values (an edit, or a preview
> that resolves after one, drops it). Rows render only for the installation their read was issued
> for, so a switch never leaves another installation's rows wired to the new scope's actions. While
> any custom flavor is `pending`/`validating` the screen polls (5 s, paused while the tab is hidden)
> until every row is terminal. Delete is irreversible and immediately makes jobs naming the flavor
> unclaimable, so it is two-step: the first click only arms an inline confirmation naming the flavor
> and its installation (`account (id)`), and `DELETE` is sent only from that confirmation; Cancel
> or an installation switch disarms it with no request. Per ADR-038 every rate is labelled an
> **estimate** and `vcpu` is marked indicative.

Workflow detail is rendered inline on Repo detail rather than as its own screen: a repo has
a handful of workflow files, and the operator's question ("which job goes where, and what's
incompatible?") is answered by one table per file without a navigation hop.

### Runs screen — run-primary rows and rollup rules

The run store is per **job** (key = `(repoId, runId, jobId)`, ADR-009) but an operator thinks
in workflow **runs**, so the screen's primary row is a run and its jobs are nested behind an
expander. The fold is a pure module (`src/mgmt/run-rollup.ts`, re-exported to the SPA as
`web/src/rollup.ts`, tested in `test/run-rollup.test.mjs`) — **ADR-029**:

- **Status fold** — failure dominates: any `failed` → `failed`, then `timed_out`; otherwise
  the most advanced active status wins (`running` > `provisioning` > `queued`); `completed`
  only when every job completed. An empty job set folds to `queued`, never `completed`.
- **Flavor rollup** — the single name when all jobs agree, else `<most common> +<n>` (e.g.
  `node +2`) with the full breakdown shown on expand. Jobs with no flavor yet are ignored.
  On a **partial** window the label is weakened rather than stated as fact (`node +?`,
  `node +2?`): an unread job may use a flavor the loaded jobs never mention, so
  "all jobs agree" is unprovable there.
- **Duration** — the run row shows **wall clock** (earliest job queued → latest transition),
  which answers "how long did the run take". The **sum of job durations** appears on expand as
  **job time**, not "compute": a job's `durationSeconds` is queue → last transition, so queued
  time is in it and the sum is an upper bound on billed microVM runtime rather than a cost
  basis (billable time is `runningAt → last transition` — ADR-042, § Reports). It exceeds wall
  clock for parallel matrices, which is its point. On a
  partial window a duration renders as `≥ 4m 10s` (`durationLabel`); a run with no elapsed span
  yet keeps the plain em dash, since `≥ —` would read as "at least unknown".
- **Started** — the earliest job queue time. On a **partial** window it is an *upper* bound and
  renders as `≤ 01/07/2026, 09:14`: an unread job of the same run may have been queued earlier,
  so the run started at or before the figure shown. It is the one run-row value bounded the
  other way from the durations and job count.
- **Partial rollups** — grouping is client-side over an index **page**, so a run's jobs can
  straddle the page boundary. Completeness is therefore three signals. `GET /api/runs` returns
  **`complete`**, the server's answer to *were any job rows dropped from this response?* — it
  deliberately does **not** mean "the index is exhausted", which the client already knows from
  the cursor. The server half has to be server-side because truncation is judged on the raw
  index pages *before* the installation-visibility filter — a page filled with another tenant's
  rows comes back short while this operator's sibling jobs sit unread past the boundary. The
  third signal is the client's own head/older **seam**: the head page is re-polled every 5 s
  while appended older pages stay in state, and GSI2 sorts on the immutable `createdAt`, so a
  newly queued job pushes a row off the bottom of the head page into a gap the older pages
  start below. The client remembers the key of the head row directly above the first older row
  and marks the window partial once it is gone (`headSeamIntact`). The seam is armed by the
  paging **hop** rather than by appended rows — an empty page with a live cursor still moved
  the cursor off the head page — and the boundary is captured from the head snapshot the
  cursor was read from. Whole runs are folded only
  when `complete` held for every loaded page, the cursor is exhausted, and the seam is intact;
  otherwise every run in the window is badged `partial` and its status, job count, flavor,
  durations and start time render as bounds rather than facts. A repo-filtered page drops nothing, so paging it to the end
  yields exact rollups — until new jobs arrive and shift the seam, when the badge returns. A
  `status=` filter selects *jobs*, so it always reports `complete: false` (including alongside
  `repo=`, where it applies as a post-query predicate) — the screen says so inline.
- **Ids** — run/job ids are small dim text at the end of their column with a copy button
  (`CopyId`): an accessible label, a polite live region for both the copied and the
  could-not-copy outcome, and `stopPropagation` so copying does not trigger the row's
  navigation. The button is rendered only when `navigator.clipboard` exists (it needs a secure
  context — HTTPS-only in production per ADR-024, absent on a plain-HTTP dev origin), because a
  control that does nothing when pressed is worse than none: the id is on screen and selectable
  regardless.
- **Expansion survives polling** — expansion is component state keyed `repoId-runId`, so the
  5 s poll re-renders rows without collapsing an open run.
- **A filter change abandons in-flight paging.** "Load older" is asynchronous while the repo /
  status controls reset the appended pages, the cursor and the seam, so a response can land in a
  window it does not belong to. Each request is stamped with its filter identity
  (`pageQueryKey`) and dropped on arrival if the filter has moved on — otherwise the previous
  repo's jobs would be appended under the newly selected repo and further paging would walk the
  old index.
- **No cost column.** Cost belongs on a Reports screen with a time window and grouping, not on
  a history list; `formatCost` / `flavorRatePerMinute` remain for Run detail and Reports (M5).
- **Repo filter** is an in-screen picker that fans out over the session's installations
  client-side (`GET /api/repos` is installation-scoped; no aggregated repos read was added).
  The selection lives in the URL (`#/runs?repo=<id>`), keeping the
  Repo-detail deep link and shareable filtered views working.

Wireframe (Repo detail):

```
┌ Repos › acme/service ─────────────────────────────── mode: [adopt ▾] ─┐
│ Compat: ● 6 ok  ● 1 warn  ● 0 risk                    [Re-scan]        │
│─────────────────────────────────────────────────────────────────────│
│ Workflow            Jobs   runs-on        → Flavor      Compat        │
│ ci.yml              build  ubuntu-latest  → node        ● ok          │
│                     test   ubuntu-latest  → node        ● ok          │
│ release.yml         build  ubuntu-latest  → docker      ● warn (DinD) │
│─────────────────────────────────────────────────────────────────────│
│ Flavor overrides:  ubuntu-latest → [node ▾]   [+ add override]        │
└───────────────────────────────────────────────────────────────────────┘
```

## Management API

REST over API Gateway → **Mgmt API λ**. Read-mostly; writes are config.

One Lambda (`src/mgmt/handler.ts`) behind two catch-all HTTP API routes (`/api/{proxy+}`,
`/auth/{proxy+}`). Routing itself lives in a **pure route table** (`src/mgmt/router.ts`) so
adding an endpoint is not a CloudFormation change and the whole table is unit-tested.

| Method + path | Purpose | Status |
|---|---|---|
| `GET /auth/login` | Start GitHub OAuth (signed `state` + nonce cookie) | ✅ |
| `GET /auth/callback` | Exchange code, mint session cookie | ✅ |
| `POST /auth/logout` | Clear the session cookie | ✅ |
| `GET /api/me` | Session introspection (login, installations, expiry) | ✅ |
| `GET /api/installations` | List installations the caller has access to | ✅ |
| `GET /api/repos?installation=<id>` | List the repos the caller may read + compat rollup. `canConfigure` says whether they may change each one | ✅ |
| `PATCH /api/repos/{repoId}` | Set `enabled`, `mode`, `defaultFlavor` (a flavor name, or `null` to clear the override), `flavorMap`, `rewriteEnabled` | ✅ |
| `GET /api/repos/{repoId}/workflows` | Parsed workflows + routing + compat + **live platform readiness** per job (ADR-051) | ✅ |
| `POST /api/repos/{repoId}/rescan` | Enqueue a Discovery scan | ✅ |
| `GET/PUT /api/repos/{repoId}/flavor-map` | Read/replace label→flavor overrides | ✅ |
| `GET /api/runs` | Filter runs (`repo`, `status`, `limit`, `cursor`; `repo`+`status` compose); returns `complete` (were any job rows dropped from this response?) | ✅ |
| `GET /api/runs/{repoId}/{runId}/{jobId}` | Run detail + derived duration/cost | ✅ |
| `GET /api/runs/{repoId}/{runId}/{jobId}/logs` | Tail CloudWatch logs (`nextToken` or `since`) | ✅ |
| `GET /api/unclaimed` | Jobs the claim gate refused (`repo`, `limit`, `cursor`), plus the **live** runner-label allowlist (ADR-050) | ✅ |
| `GET /api/flavors` | Catalog + per-flavor image availability + **live readiness reconciliation** (ADR-051). With `?installation=<id>`: also the installation's custom flavors in every state (each row carries `routable`; `imageArn` and `validationReason` only when `canManageFlavors` is true) plus the smoke workflow YAML the operator must commit | ✅ |
| `POST /api/flavors?installation=<id>` | Register a custom flavor (ADR-040). Body carries the **base** name; the `custom-` prefix is server-added. Refuses a built-in name/label collision, an image not named `lca-<installationId>-…` (ADR-069) and a description advertising a vCPU shape (ADR-038). Registers as `pending` — never routable on creation | ✅ M5 |
| `POST /api/flavors/preview?installation=<id>` | Static-gate + rate **preview** for a proposed flavor — writes nothing, probes nothing. A pass is explicitly **not** validation | ✅ M5 |
| `DELETE /api/flavors/{name}?installation=<id>` | Remove a custom flavor | ✅ M5 |
| `POST /api/flavors/{name}/revalidate?installation=<id>` | Manual re-validate (ADR-041); an `imageArn` in the body atomically repoints the image and resets to `pending`, under the same image-name rule (ADR-069). Returns `validationTriggered: false` while the smoke-run λ is undeployed | ✅ M5 · trigger only |
| `GET /api/health` | Dashboard aggregates + stuck-run detection + cost sample (`cost.jobs` — run rows are per-job, so a matrix workflow contributes one each; the denominator and mean are per job, not per workflow run) | ✅ |
| `GET /api/settings` | Env identity, verified App linkage, runner labels + **live catalog reconciliation** (ADR-051), webhook health | ✅ |
| `PUT /api/settings/runner-labels` | Replace the claimed runner labels (`dryRun` returns impact only) | ✅ |
| `POST /api/settings/github-app/relink` | Write-only credential intake: verify against GitHub, then store | ✅ |
| `POST /api/settings/github-app/rollback` | Undo a relink: restore replaced parameter versions and/or `remove` ones it created | ✅ |
| `POST /api/settings/webhook/test` | Ask GitHub to re-deliver a delivery (real signed round-trip) | ✅ |
| `GET /api/reports/catalog` | Metric catalog + vocabulary + the operator's reportable repos + assistant availability | ✅ |
| `GET /api/reports/run` | Execute a report spec from query params | ✅ |
| `GET /api/reports/export` | CSV/JSON download of the underlying job rows (`format=csv\|json`) | ✅ |
| `POST /api/reports/ask` | NL question → validated spec (the console then renders it via `/api/reports/run` — ADR-044/045) | ✅ |
| `GET /api/repos/{repoId}/rewrite-pr` | Auto-rewrite **dry run** — always available, writes nothing | ✅ M5 |
| `POST /api/repos/{repoId}/rewrite-pr` | Opt-in auto-rewrite PR ([03](03-workflow-ingestion.md)); 409 unless the deployment flag **and** the repo opt-in are both on | ✅ M5 |

Run paths carry `repoId` because the run row's key is the `(repoId, runId, jobId)`
idempotency triple (ADR-009) — the API mirrors the storage key rather than adding a lookup.
Every `/api/*` route requires a session; repo-scoped routes additionally require
`?installation=<id>` and check the caller's access to that repo ([Auth](#auth)).

Responses are JSON; log endpoints paginate via CloudWatch tokens (no log bodies in Dynamo).
CloudWatch stops issuing `nextToken` once a filter is caught up, so the log endpoint also
accepts `since=<epoch-ms>` — the client's tail watermark (newest event it holds, +1 ms).
`nextToken` wins when both are sent; a resumed tail that returns nothing is *caught up*, not
`pending`. `pending: true` means there is nothing to read: the run has no `microvmId`, the log
group does not exist, or the microVM has no log stream yet.

The run's stream is **resolved to its exact name** before it is read (ADR-048). One per-env
group holds one stream per microVM, named `<YYYY/MM/DD>[<imageVersion>]<microvmId>` — the id
is a **suffix**, so `logStreamNamePrefix: microvmId` matches nothing. The run row carries the
image version and launch time, so the reader looks the full name up directly. For rows from
before those were stored it scans
`DescribeLogStreams` bounded by the run's date (and the next day, for a launch across midnight
UTC), then falls back to a recency-ordered scan whenever those date scans could not rule the
stream out — no usable date, a scan the call budget truncated, or a date prefix that listed no
streams at all — and reads with `logStreamNames: [exactName]`. The resolved name is cached per
Lambda container (misses too, for 5 s, so polling a booting VM does not re-scan the group) and
returned as `logStream`, which the pane shows so an operator can open the same stream in the
CloudWatch console.

Run-list pagination uses a **sealed** cursor; the unfiltered multi-status view returns
`nextCursor: null` — narrow by repo or status to page deeper (ADR-023). Because the run
indexes are not keyed by installation, authorization is a **post-query filter**, so filtered
endpoints walk up to 5 index pages per request to fill a page of visible rows; `nextCursor` is
null only when the index is exhausted (`src/mgmt/paging.ts`,
`test/mgmt-authz-paging.test.mjs`). `limit` is a **floor** on those endpoints: because the
cursor addresses an index page, a response may carry a few rows beyond `limit` (whatever the
last fetched page contributed) rather than dropping rows the cursor can no longer reach.

That post-query filter is also why the cursor is sealed rather than merely encoded
([ADR-052](../DECISIONS.md#adr-052)). The DynamoDB `LastEvaluatedKey` names the last row
**scanned**, not the last row returned, so on a filtered walk it habitually identifies a row
belonging to an installation the session may not administer. It is encrypted (AES-256-GCM
under a key derived from the session secret) with its scope — view, the session's installation
grants, and any repo/status filter — bound as additional authenticated data. A cursor is
therefore unreadable, unforgeable, and inert outside the list and the visibility scope that
minted it (the bound principal is the session's **grant set**, not its operator — see
[ADR-052](../DECISIONS.md#adr-052)). A cursor that will not open is answered with **400**, not
a silent restart from the head page: the client's recovery is to drop it and refetch
(`test/mgmt-cursor-scope.test.mjs`).

`GET /api/health` counts are **platform-wide** (the status index is not per-installation),
while `stuck` and every run list are filtered to the repos the caller may read. Counts follow
`LastEvaluatedKey` for up to 10 pages and set `countsExact: false` when that budget is spent,
so a large history reads as a labelled lower bound rather than a wrong total.

## Settings

The Settings screen answers four operator questions with **evidence**, not with SSM parameter
paths (ADR-034). SSM is an implementation detail: knowing that `/lca/dev/github/app-pem`
exists tells an operator nothing about whether their platform works.

### 1. GitHub App linkage

App id, name, slug, owner, subscribed events and permissions, **verified live** by minting an
App JWT and calling `GET /app`. A green badge therefore proves the *stored* PEM + app id pair
actually authenticates — the previous "parameter present ✓" could be green with a corrupt key.
Installation ids + account logins come from `GET /app/installations` (GitHub's ground truth),
cross-referenced against our install store so a **missed `installation` webhook** shows up as
`not in run store` rather than silently diverging. A stored `app-id` that disagrees with the
App the key authenticates as is called out explicitly — that is the signature of a
half-finished rotation.

The installation list is scoped to the session's own grants (ADR-035), so the payload also
carries `installationsHidden` — how many were withheld. Without it an empty list is ambiguous,
and the screen would tell a zero-grant operator "the App is not installed anywhere" while it is
in fact installed on accounts they do not administer. The count names no account and no id, so
it discloses nothing the scoping exists to hide.

The payload also carries `installationsEnumerated` — whether the list is GitHub's COMPLETE
answer. An empty array has three possible meanings and the operator's next action differs for
each, so the client picks between them explicitly (`installationListState`, pinned in
`test/web-api-error.test.mjs`):

| `installationsEnumerated` | `installationsHidden` | What the screen says |
| --- | --- | --- |
| `true` | `0` | The App is not installed anywhere yet — install it on an org or user account. |
| `true` | `> 0` | *n* installation(s) are withheld from this session (ADR-035). |
| `false` | — | GitHub's installation list could not be read; the rows shown come from our store. |

The third row cannot be inferred from the rest of the payload, which is why it is on the wire:
an App whose identity verified while `/app/installations` FAILED still returns a populated `app`
(the screen shows a green **verified** badge), and `appVerifyError` is only rendered where `app`
is null. Without the flag that fallback list — empty on a fresh environment, or stale where an
installation row is unindexed — reads as "not installed anywhere", a claim the platform has no
evidence for, and sends the operator to install an App that may already be installed everywhere
it needs to be. A non-empty fallback list is annotated for the same reason: its rows may be
stale. Scoping outranks enumeration in that decision — a withheld list is a fact about the
session that holds regardless of how the list was obtained.

### 2. Runner labels

The **effective** claim list (the value Ingest reads per delivery), not the parameter path.
Labels that name GitHub-hosted images are flagged, because claiming them is an adopt-mode
takeover.

`PUT /api/settings/runner-labels` validates field-by-field (`src/mgmt/validate.ts`):

- normalized to lower case — claim-time matching is case-insensitive, so storing mixed case
  would let the UI and the claim comparison disagree;
- **GitHub-reserved** labels (`self-hosted`, `linux`, `arm64`, …) are rejected outright with no
  opt-in: GitHub refuses to register a self-hosted runner carrying one, so the job would fail
  at provision time;
- **GitHub-hosted** label names (`ubuntu-latest`, `macos-14`, …) require an explicit
  `allowHostedLabels: true` — adopt mode depends on that distinction, and a typo here takes
  over every job in every enabled repo;
- an **empty** list is rejected: it would claim nothing while every status badge stayed green.
  Turning the platform off is per-repo `mode: 'off'`, not a global empty label set;
- commas/whitespace are rejected (they would split one label into two in the SSM value).

Because a label change takes effect on the **very next** `workflow_job` delivery, the flow is
two-phase: `dryRun: true` returns a **label-impact analysis** — which repos/workflows/jobs
stop or start being claimed — and the UI requires a preview before Apply. The impact matcher
mirrors `shouldClaim` exactly (asserted in `test/mgmt-settings.test.mjs`), or the preview would
lie about whose jobs move. It mirrors Ingest's *other* two gates as well, for the same reason:
the scan drops opted-out repos with Ingest's own `isRepoOptedOut` (`enabled === false` **or**
`mode === 'off'`), and `buildLabelImpact` skips jobs whose stored compat result is
`eligible: false` — those never move whatever the labels say. A job with no stored analysis IS
counted, because Ingest fails open there. The scan is bounded to 50 repos and reports
`truncated`; the *enumeration* stops as soon as it holds more repos than it will scan, so a
many-installation environment does not pay one `listRepos` query per installation inside the
console's 29 s API Gateway integration cap.

`truncated` is accompanied by `partial: { repoCap, unverifiedInstallations }`, because the two
causes are a different size of blind spot and the UI must not print one caveat for both: the
repo cap hides repositories past the bound, while an unverifiable App linkage forces the
installation enumeration back onto the index plus this session's grants and can therefore hide
**whole installations**. This preview is the operator's only warning before a change that takes
effect for every tenant on the next webhook, so the wording has to say which one happened
(pinned in `test/mgmt-settings.test.mjs`).

`unverifiedInstallations` is decided by whether the linkage **verified**
(`installationsEnumerated`: an App identity and no `verifyError`), not by the list being
non-empty. A verified App that is not installed anywhere yet enumerates authoritatively to zero,
so claiming a blind spot there would send the operator after a credential fault that does not
exist; an identity that verified while `/app/installations` failed sets `verifyError` and *is*
reported as a blind spot. The same discriminator decides whether the Settings installation list
comes from GitHub or falls back to the store, so an authoritative empty list cannot resurrect
stale store rows.

"Very next delivery" is enforced, not assumed: Ingest reads the label parameter with a 30 s cache
TTL (`RUNNER_LABELS_TTL_MS`) rather than `getParam`'s 5-minute default, which would otherwise
leave a warm container claiming against the previous set for minutes with no signal — an
unclaimed job just runs on GitHub-hosted.

### 3. Webhook health

Evidence from **both directions**, because neither alone is conclusive:

- **Inbound** — Ingest writes a `CONFIG#WEBHOOK / LAST` heartbeat row on every
  signature-verified delivery (event name, timestamp, `X-GitHub-Delivery` guid, count) and a
  separate `lastRejectedAt` / `rejections` counter on every HMAC failure. A rejection **newer
  than** the newest accepted delivery is the exact symptom of a half-finished secret rotation,
  and must not read as silence. One fixed-key `UpdateItem` per delivery, best-effort — a failed
  heartbeat degrades the screen, never a webhook.

  The rejection counter is recorded only for a request that plausibly **is** a delivery — a
  well-formed `sha256=` signature *and* an `X-GitHub-Event` header (`looksLikeGithubDelivery`).
  `/webhook` is public and unauthenticated, so counting every refusal would let a stranger or an
  ordinary internet scanner publish a specific false verdict ("the webhook secret at GitHub does
  not match the stored one") and hold the badge at `degraded`. Unsigned traffic is still refused
  `401`; it is simply not evidence about our credentials. The write is additionally rate-bounded
  to one per minute for the same public-endpoint reason.
- **Outbound** — GitHub's own `GET /app/hook/deliveries` log (status codes, durations,
  redelivery flag) shows deliveries that never arrived: wrong URL after a redeploy, 5xx, TLS.
- **Configuration** — the URL GitHub is configured to POST to (`GET /app/hook/config`) next to
  the URL this deployment actually exposes. A mismatch is the classic post-redeploy failure and
  is flagged as `degraded` even while old deliveries still land.

The folded badge (`healthy` / `degraded` / `unknown`) requires **positive** evidence for green:
an accepted delivery or a 2xx in GitHub's log, with no URL mismatch, no `insecure_ssl`, and no
newer signature rejection. Anything ambiguous is `unknown` — a checkmark has to mean something.

`POST /api/settings/webhook/test` asks GitHub to re-deliver the most recent delivery. That is a
real round trip: GitHub re-signs the payload with the configured secret and posts it to the
configured URL, so success exercises URL + TLS + secret agreement in one shot. The heartbeat
updating on the next poll is the confirmation.

The App-JWT calls behind `status` (`GET /app`, `/app/installations`, `/app/hook/config`,
`/app/hook/deliveries`) are cached for 30 s at **two** levels: in-memory per broker container,
and in a shared `CONFIG#STATUS / LINKAGE` row. The shared row is what actually bounds the cost —
`GET /api/settings` is readable by any authenticated session, and concurrent reads scale the
broker out to containers whose in-memory caches are all cold. That budget — 5,000
JWT-authenticated requests/hour — belongs to the whole App and is the same one Provision spends
minting an installation token per job, so a polling console (or an unprivileged poller) must not
be able to starve run provisioning. Any mutation clears both levels, so a relink or label change
is never read back stale; a DynamoDB fault on the cache path degrades to a live GitHub read.

Rotating the webhook secret has one further consequence on the **inbound** side: a warm Ingest
container would keep verifying against the previous secret while GitHub already signs with the new
one — and GitHub does not retry a delivery that failed verification, so those `workflow_job` events
would be lost silently. Ingest bounds this twice. It re-reads the secret **uncached once** before
rejecting a signed-but-unverified delivery (`verifyWithRotation`), which recovers on the first
failing delivery; and the secret read carries its own 30 s TTL (`WEBHOOK_SECRET_TTL_MS`) instead of
`getParam`'s 5-minute default. The TTL is the actual guarantee, because the re-read is rate-bounded
per container to keep the public `/webhook` path from driving an SSM call per request — an anonymous
caller can spend that window on junk with a well-formed signature prefix, so recovery must not
depend on it. The re-read is also skipped for an absent/malformed signature.

### 4. Diagnostics (collapsed)

SSM parameter **presence** (`DescribeParameters`, metadata only) survives in a collapsed
section for deploy debugging. It is no longer how platform health is expressed.

### Re-linking the GitHub App

`POST /api/settings/github-app/relink` is a **write-only intake**: the operator submits
`appId` + `pem` + `webhookSecret` + `clientId` + `clientSecret`, and the response carries only
*presence + verification outcome*. No endpoint can return a credential value, nothing is
persisted in the browser, and error strings never quote a submitted value.

**Relink is verify → snapshot → write → re-verify → sync-hook → auto-undo.** Credentials are
validated against GitHub *before* any write, so a typo cannot take the environment offline. The
rollback handle is a set of SSM parameter **version numbers** plus the list of parameters the
relink **created**: the previous values stay in SSM's own parameter history and are never copied
into a Lambda, a log, or a DynamoDB row. Three edge cases are handled explicitly because each
would otherwise leave a broken environment that looks fine:
- **A parameter this attempt CREATED has no version to restore**, so undo *deletes* it. Without
  that, a first-link that fails halfway strands a partial credential set and reports rollback
  failure.
- **A first link is rollback-able too.** Its `replacedVersions` is empty (nothing existed to
  replace), so the response also returns `createdParams` and `POST .../rollback` accepts a
  `remove` list. Restoring versions alone would make the operator's rollback a silent no-op.
- **The webhook secret must be pushed to GitHub too** (`PATCH /app/hook/config`). Storing a
  rotated secret in SSM alone means GitHub keeps signing with the old one and Ingest rejects
  every delivery with 401 — the environment goes silent while every credential badge reads
  green. GitHub does not retry a delivery that failed verification, so that work is *lost*, not
  deferred. So a hook-sync failure **fails closed when the secret actually changed**: the relink
  is refused and rolled back, and the response carries `hookSynced: false` so the console can
  offer an explicit `allowHookDesync: true` retry for operators whose App does not own its hook
  config (they set the secret at GitHub by hand first). When the submitted secret is *unchanged*,
  GitHub and Ingest still agree, so the failure is advisory (`hookSynced: false` + a UI warning)
  and the relink stands.
- **A refusal is a structured 422, and the console must read its body.** The refusal is not just
  a message: `hookSynced: false` is the cue for the `allowHookDesync` retry, and
  `replacedVersions` / `createdParams` / `rolledBack` are the rollback handle for a refusal that
  could *not* roll itself back. A client that discards non-2xx bodies leaves the operator with no
  supported way forward, so `ApiError` carries the parsed body and the relink form recovers it
  (`relinkFailureFrom`). Pinned by `test/web-api-error.test.mjs`.
- **An opaque failure must not discard the previous outcome.** A retry can fail for reasons that
  say nothing about the environment's credential state — 503 lock contention, an edge error page,
  a dropped connection. Clearing the panel's outcome on those loses the rollback handle *and* the
  `rolledBack` flag the desync warning is worded from, so a refusal that reported "the rollback
  did not complete — parameters may still hold the submitted values" would silently become
  "nothing was changed" with no rollback button, in the one situation the panel exists for. The
  console therefore classifies the failure (`relinkSubmitFailure`): a structured refusal
  supersedes the previous outcome, an opaque one carries it forward and reports itself alongside.

An explicit rollback reads **every** historical value before it writes any of them. A
read-then-write loop that faulted midway would leave a mixed credential set — some parameters
restored, the rest on the replacement values — with nothing left to compensate from.
Intake is **write-only** — the response carries presence + verification outcome, never a value,
and validation errors never quote a submitted credential.

Critically, **the management λ performs none of this itself.** It holds no App PEM read and no
`ssm:PutParameter` grant at all; it invokes a control-plane **App-config broker** λ
(`src/appcfg/`) and can reach nothing else (ADR-034). Secret-read and secret-write authority
stay in the control plane, behind one function whose only caller is the console λ.

### Who may change platform settings

Repo admin rights are **not** sufficient. GitHub answers "may this person administer this
repo", which is right for repo config but wrong here: one environment can host
several installations, and any one admin could otherwise re-point the whole platform's
credentials or stop every other tenant's jobs from being claimed. GitHub has no notion of
"admin of this deployment", so the platform keeps an explicit allow-list —
`/lca/<env>/config/platform-admins`, comma-separated numeric GitHub user ids — checked by
`canAdminPlatform`. It **fails closed**: a list that is unset, empty, or has an entry that is not
an id (such as a login) authorizes nobody, and the API
says so instead of granting authority to the first person who logs in. Settings stays readable
regardless, so a fresh environment can still show its state.

Every mutation stamps an audit row (`CONFIG#AUDIT`, actor + action + operator-facing detail,
surfaced as "Recent platform changes") and emits a structured log line. Audit details never
contain a secret value.

### What a non-admin sees

Settings stays **readable** for any authenticated session — environment identity, App linkage,
effective labels, webhook evidence, flavors and diagnostics are all environment-level facts, and
a fresh environment has to be able to show its own state. Two blocks are not environment-level
and are scoped per session (`scopeSettingsView`):

- **Installations** name other tenants (account login + installation id). Any GitHub user can
  complete the OAuth dance — a zero-grant session is minted deliberately so Setup is reachable —
  so the list is filtered to the session's own grants, exactly like `GET /api/installations`.
- **Recent platform changes** is the operator audit trail (who changed what) and is
  platform-admin only.

Platform admins see both in full: they already hold platform-wide authority, and reviewing a
relink needs the whole picture.

### Concurrency and retries

Platform config **mutations** are serialized by a conditional DynamoDB lock row
(`CONFIG#LOCK`), not by a Lambda concurrency cap — a cap would also serialize the polled read
path. Losing that race is not a rejection: the broker answers `busy`, and the management API maps
it to **503 with `Retry-After`** so the operator is told to retry rather than shown a validation
or upstream failure. Reads (`status`) run unlocked, but a status computation captures the cache's
invalidation **generation** before it starts and publishes conditionally on it: four GitHub
round-trips take long enough for a mutation to land midway, and an unconditional publish would
overwrite that mutation's invalidation with a pre-change snapshot and serve it platform-wide for
the full TTL.

Rollback re-pushes the **restored** webhook secret to GitHub for the same reason a relink pushes
the new one: restoring SSM alone would leave GitHub signing with the relinked App's secret while
Ingest verifies against the restored one, and every delivery would 401. A rollback whose hook
re-sync fails reports `hookSynced: false` with a UI warning.

## Reports

The Reports screen owns cost/spend and run analytics. It is the home for the cost estimate
that the Runs table only summarises.

**Counting unit.** Every stored row is one workflow **job**, not one workflow run — the run
store is keyed by `(repoId, runId, jobId)` because a job is what occupies a microVM. A
`workflow_run` with five jobs is five rows, so "job count" is the unit and the UI says *jobs*.

**Report catalog** (the closed vocabulary; `src/mgmt/reports.ts` is the single source, and the
assistant's prompt is generated from it so the two cannot drift):

| Metric | Unit | Definition |
|---|---|---|
| `spend` | USD | Σ per-job billable minutes × flavor rate. **Estimate** — see below. |
| `billableMinutes` | minutes | Σ per-job billable microVM time — `spend`'s window with the flavor rate taken out, so a job whose flavor has no rate still counts its minutes. **Estimate**; an **absolute** figure, not a share of any ceiling. |
| `runCount` | jobs | Job rows created in the window, by queued timestamp. |
| `duration` | seconds | p50 / p90 of queued→last-transition wall clock, **terminal jobs only**, and only where that span is measurable. |
| `failureRate` | ratio | (failed + timed_out) ÷ terminal jobs. In-flight jobs excluded from **both** sides. |
| `queueLatency` | seconds | p50 / p90 of queued→`runningAt`, over jobs carrying a **measurable** watermark. |

Dimensions: `repo`, `flavor`, `workflow`, `status`, `time` (hourly under 3 days, else daily),
`none`. Grouping by `workflow` buckets rows carrying no `workflowName` under
**“(no workflow name recorded)”** rather than *“(unknown)”*, which reads like a real workflow
whose name could not be determined and invites an operator to treat a data gap as one workflow's
activity. The label names the gap and deliberately **not** a cause, because there are two and
only one is about age: the row predates ingest persisting the field (M5), **or**
`workflow_job.workflow_name` was absent on the event itself — it is optional and nullable on the
wire, Ingest's single run-row write coalesces a null to absent, and the run store omits a falsy
value, so a brand-new row lands in the same bucket. Naming it a pre-M5 row would repeat the
`runningAt` error corrected above: right number, false explanation for a reachable current row.
That bucket's group key is namespaced so it cannot collide with a workflow
literally named the same thing: `workflowName` is copied verbatim off the `workflow_job` webhook,
so it is tenant-controlled, and merging the two would attribute real activity to the gap
unfalsifiably from the chart. `flavor` needs no such namespacing — every resolution path gates the
chosen name through the flavor catalog (`byName`), so a tenant's `runs-on:` label can select a
flavor but never become one, and its `(not launched)` bucket is not a reachable value.
Charts: `bar`, `stackedBar`, `line`, `table` — the list is the renderer's capability, not
a wish list, so a spec can never resolve to a chart type that silently falls through to a
different one. Windows: the `24h`/`7d`/`30d`/`90d` presets **that this environment's run
retention can actually fill**, or an explicit `from`/`to` that is both no wider than that number
and no older than it. That cap is
`RUN_RETENTION_DAYS` (ADR-033: dev 30, prod 90), not a fixed 90 — terminal rows age out at
exactly that TTL, so a wider window reads a partly deleted span and would report itself
`complete`. A preset beyond retention (a `90d` link shared into a 30-day deployment) is rejected
with an error naming the presets that are available; the picker still shows the requested value
labelled `(beyond retention)` so the refusal is legible against the control that caused it, and
the assistant's prompt lists only servable presets so a fair question is not answered with a
refusal. An explicit window whose `from` predates the horizon (`now − RUN_RETENTION_DAYS`) is
rejected the same way even when it is narrow — a pinned report keeps its absolute `from`/`to`, so
a bookmarked custom window ages out on its own and must refuse rather than answer zero jobs as
though none had run. The horizon is inclusive, so a window exactly retention-wide resolves at the
moment it is built; it does not stay resolvable forever, because an absolute `from` necessarily
crosses a moving horizon — which is the whole point of the age check. A **preset** window is
immune: it is stored as a preset and recomputed against `now` on every read, so the widest preset
keeps working indefinitely.
Percentiles are **nearest-rank, never interpolated** — with tens of samples an interpolated
p90 invents a value between two real jobs. A row whose span cannot be measured (unparseable or
inverted timestamps — `createdAt` and `runningAt` are written by different λ invocations) is
**excluded from the sample and counted as uncovered**, never folded in as a 0-second job, which
would be indistinguishable from a genuinely instant one and would drag both percentiles down.

**Cost honesty.** `spend` is an estimate and is labelled as one everywhere. The rate comes from
the flavor's vCPU/GB footprint (OQ-3), and billable time comes from the `runningAt` watermark
(ADR-042) so queue and provisioning time are not charged. Rows carrying no watermark fall back
to total wall clock, which **overstates** cost; each export row carries `costBasis`
(`measured` \| `wallClock`) and every report reports `coverage` — the share of contributing rows
measured rather than inferred. For `spend` that share is over the **priced** rows only: a job that
never launched a microVM is priced at 0 and counted in neither side of the ratio, so coverage is
not dragged down by rows the wall-clock caveat does not describe. A watermark is absent on pre-M5
rows **and** on a job whose terminal webhook beat the `running` transition (the forward-only guard
then rejects `running`, so the row never gains one) — both are priced on wall clock, and
`queueLatency` excludes both, which biases its percentiles slightly high because the excluded jobs
are the fast ones. Reconciliation against a real
microVM bill is still outstanding
(OQ-7): the direction of the error is known and stated, the magnitude is not.

**Utilisation.** `billableMinutes` answers *how much microVM compute did we consume*, and it is
the same fold as `spend` with the rate divided out — one arm in `computeReport`, sharing ADR-042's
billable window, so consumption and cost can never be measured over different windows. It
inherits the estimate caveat for the same reason `spend` has one: a row on a
`wallClock` basis counts queue and provisioning time as compute and therefore **overstates**
consumption, and `coverage` is the measured share exactly as it is for spend.

The two metrics deliberately do **not** share an eligibility gate, because they differ by exactly
the rate: money needs a price list, compute does not. Spend counts a job only if a microVM ran
*and* its flavor has a rate (`isCostEligible`); minutes count a job if a microVM ran
(`hasRunMicrovm`), whether or not it can be priced. Gating minutes on the pricing predicate would
drop real compute out of the total **and** out of its own coverage denominator, so the screen
would report 100% coverage over a number missing whole rows. That is reachable with no new
feature: rates resolve against the static `microvm/flavors.json`, so renaming or removing an entry
orphans every historical run row still inside the retention window that stored the old name, and
custom flavors (ADR-040/041) would make it routine. A job whose flavor has no rate therefore
contributes its minutes and is priced at 0.

It is deliberately an **absolute** figure and not a percentage. A utilisation *ratio* needs a
capacity ceiling as its denominator — the microVM service's concurrency quota (spec 05 § Quotas &
limits) — which nothing in this system reads yet, and which belongs to the Settings/quotas
surface. Inventing a denominator would produce a percentage that looks authoritative and is not,
which is worse than a number the operator has to interpret. Once the quota is readable, a ratio
can be layered on this metric without changing what it measures.

**One USD renderer.** Money is printed by `formatCost` in `web/src/components.tsx` and nowhere
else — Run detail, the Dashboard, the flavor rate table and every Reports axis/tooltip/cell go
through it. Precision is by **magnitude, not by caller**: below \$1 → 4dp, at or above → 2dp. A
single job's estimate is fractions of a cent, so 2dp there would render most jobs as `$0.00`;
sub-cent digits on a four-figure aggregate total are noise. Reports previously carried a private
copy of that rule in `ReportChart.formatValue`, which meant the same job's cost could print with
different precision on two screens — the same argument ADR-042 makes for one definition of
billable time applies to one rendering of what it cost.

**Every report reports its own completeness.** `complete: false` means the read budget was spent
before the window was exhausted, and the UI renders the numbers as a floor with advice to narrow
the window — it never silently truncates. `coverage` and the metric's `caveat` are shown
alongside every chart, and `coverageSampleSize` reports that ratio's **denominator** so a vacuous
one is never dressed up as a good result: a spend report over jobs that never launched, or a
duration report over jobs still queued, has a 0/0 coverage that would print as *“100%”* — i.e.
the screen claiming it measured everything about a metric that measured nothing. Where the sample
is empty the UI says so instead of printing a ratio. The same number separates two states that
both produce an empty series and must not share one sentence: an empty window (*“No jobs in this
window”*) and a window whose jobs the chosen metric cannot measure (*“N jobs in this window, but
none of them can be measured by …”*), the second of which otherwise contradicts the job count
printed directly above it. The transparency block separates the two repo counts that a partial read
makes different: `repoCount` is the operator's authorization scope, `repoCountRead` is the repos a
query was actually issued for. They diverge only when the row budget stopped the fan-out, and the
UI then reads *“M of N repos read”* rather than implying the numbers cover the whole scope.

**Export.** `GET /api/reports/export` returns the underlying job rows, not the aggregate. CSV
fields are RFC-4180 quoted **and** formula-defanged: repo/workflow/job names are
tenant-controlled, and a name beginning `=`/`+`/`-`/`@` executes on open in Excel/Sheets. An
export is truncated by the same budget as its report: the JSON form carries `complete`, and the
CSV form — which has nowhere in the body to put it — carries `X-Report-Complete`.

An export **reconciles with the report it was downloaded from**, and both reconcile with Run
detail: summing `billableSeconds` ÷ 60
yields the `billableMinutes` total, and summing `estimatedCostUsd` yields `spend` — over the rows
the export actually carries. A file the row/byte cap truncated sums *lower* than the figure beside
it, which is what `complete: false` and `X-Report-Complete` are for; the reconciliation is a
statement about the per-row definitions agreeing, not a promise that a capped download totals the
headline. Both
per-row columns are gated on the same predicate their aggregate folds over — a job that never
ran a microVM exports `0` billable seconds, `0` cost and an **empty** `costBasis`, because a
basis names which clock measured a billable window and such a row has none. Ungated, a
launch-failure or queued row exported its whole queue-to-finish wall clock as billable while
contributing 0 on screen, so the column summed higher than the figure it drills into — and in a
seconds column there is no currency symbol to make the magnitude look wrong. The row's real span
is still exported under `wallClockSeconds`/`createdAt`/`updatedAt`, and `status` says why it has
no compute.

The **run view** is gated identically, and it was the last surface that was not: it reported that
same row's whole span as `billableSeconds` on a `wallClock` basis while the aggregate and the
export both said 0, and Run detail's prose reads `costBasis` to explain the estimate — so it told
the operator the job was “priced on total wall clock, an overstatement” about a job that was not
priced at all. `costBasis` is therefore **absent**, not `wallClock`, when no microVM ran, and the
page has a third sentence for that case. Right number, false explanation is the same defect class
as the `runningAt` cost basis this section corrects above.

An export is **additionally** capped independently of the read budget, because it is one
synchronous Lambda response and those are limited to **6 MB**. The read budget allows 20 000 job
rows, which measures 3.8 MiB of CSV with short tenant names, 6.5 MiB with realistic long
repo/workflow/job names, and 7.2–9.8 MiB as JSON — so the unbounded form fails the platform limit
before it fails the row budget, and over the limit is not a short file but an invocation error the
operator sees as a 502. So `MAX_EXPORT_ROWS` (10 000) caps the row count and `MAX_EXPORT_BYTES`
(4.5 MB) is a byte backstop for the case the row cap cannot cover — names are unbounded, so a row
has no fixed width. When the backstop binds, the bound **bisects** for the largest prefix that
fits rather than halving: halving never comes back up, so a body 8% over the backstop shipped
half the rows it could have (measured: 5 000 JSON rows where 8 460 fit). Both cost O(log n)
measurements. Both truncation sources are folded into the SAME `complete` /
`X-Report-Complete` channel, and the row limit is published in the report result
(`exportRowLimit`) so the console warns that a download will be capped *before* the operator
clicks, rather than handing back a file quietly shorter than the row count beside it. That limit
is stated as a **ceiling**, not a promise — with long tenant names the byte backstop binds first
and the file is shorter still, which is why the download carries the completeness verdict too.

**Tenant isolation (ADR-043).** Unlike run lists, reporting does **not** post-filter. It resolves
the operator's visible repos first and queries only those GSI2 partitions, so a foreign row is
never fetched. `filters.repoIds` can only narrow that set. A zero-grant session gets 403, as on
`/api/health`. `test/report-isolation.test.mjs` asserts the platform-wide total is strictly
larger than the tenant total, so the test is provably isolating something.

**Assistant (ADR-044 / ADR-045).** `POST /api/reports/ask` sends the operator's question to
Bedrock, which replies with a JSON spec — never code, never a query, never markup. The spec goes
through the *same* validator as the picker's query params; anything outside the vocabulary is
rejected, not repaired, and an ill-typed field (an explicit `dimension: null`, say) is an error
rather than a silent default. The route returns **the spec, not a result**: the console adopts it
as picker state and renders through `GET /api/reports/run`, so there is exactly one executor and
one fan-out per question — executing in both places doubled the DynamoDB read cost and threw the
first result away. The resolved spec is written into the URL, so a generated report is a
plain shareable link that re-runs deterministically without the model. The assistant's
*“resolved to …”* provenance line is dropped as soon as a picker change moves the screen off that
spec, so it can never describe a report that is no longer rendered. Refusals (disabled,
unsupported, invalid spec, unavailable, rate-limited) leave the manual picker fully usable and
show why. No tenant data enters the prompt; authorization is never a spec field. Limits: 400-char
question, 10 invocations/minute per actor, 500 per container. The assistant is an EnvConfig knob
(ADR-033): `-c reportsNl=false` disables it and drops the Bedrock grant from the template,
`-c reportsModel=…` moves both the λ env and the IAM grant to another model.

## Auth

GitHub-OAuth-only with a stateless signed session — **ADR-022**. Summary:

- `/auth/login` → GitHub authorize with an HMAC-signed `state` nonce that is also set as a
  short-lived `HttpOnly` cookie; the callback requires both to agree.
- The callback exchanges the code for a **user** token, resolves identity (`/user`) and the
  person's permission on each repo (`/user/installations` and
  `/user/installations/{id}/repositories`), then **discards the token** — it never enters the
  cookie or any store.
- Only people in `/lca/<env>/config/console-user-ids` (numeric GitHub user ids) may sign in. The
  list is checked on every request, and an unset list lets nobody in.
- Session = `base64url(json).base64url(HMAC-SHA256)` in an `HttpOnly; Secure;
  SameSite=Lax` cookie, TTL 8 h, signed with `/lca/<env>/mgmt/session-secret` (SSM
  SecureString, created out-of-band per ADR-008).
- A request other than a GET with an `Origin` header that is not `PUBLIC_ORIGIN` answers 403.
- Authorization is per repo (**ADR-068**). The permissions read at sign-in are stored in one
  DynamoDB row per person for 8 hours and read on every request; the cookie carries none. A
  request without a usable row answers 401, which shows the sign-in prompt.

  | To | The person needs |
  |---|---|
  | See a repo, its workflows, runs, logs, unclaimed jobs and reports | `pull` on the repo |
  | Change its settings, re-scan it, open a rewrite PR | `admin` on the repo |
  | Register, preview, re-validate or delete custom flavors | to own the personal account, or to be a platform admin with access to the installation |
  | Change platform settings | to be in `config/platform-admins` |

  It is applied at two choke points (`authorizeRepo`, `gateRunRecord`) plus list filtering, always
  on the installation id and repo id together. A repo or run the person cannot read answers
  **404 (identical to missing)**, and `?repo=` lists answer one empty page for it. GitHub's own access decision is the source of truth; the
  platform never interprets org roles.
- If GitHub's answer at sign-in is incomplete, the callback answers 503 and stores nothing.
- A user with **zero installations** still gets a session (with an empty grant list) so the
  Setup screen is reachable for first-run onboarding — the empty list authorizes nothing:
  repo routes answer 403, run routes 404 (the deny-as-not-found rule above), every list is
  empty, and `/api/health` (whose counts are platform-wide) is explicitly denied. Installing
  the App and re-logging-in picks up the grant.
- Cognito is **not** used in v1 (ADR-022 rationale).
- Secrets are **never** exposed as values. Presence is read via `ssm:DescribeParameters`
  (which cannot return a value) and demoted to a collapsed diagnostics section; the Mgmt λ has
  no IAM permission to read the App PEM or webhook secret at all, and no `ssm:PutParameter`
  grant of any kind (ADR-025, ADR-034). The relink intake accepts credentials write-only and
  answers with presence + verification outcome. A `assertNoSecrets` guard
  (`src/shared/redact.ts`) scans every settings/broker payload for secret-shaped content
  (PEM blocks, `ghp_*`/`v1.<40 hex>` tokens) and throws rather than serving it, so a future
  field addition cannot quietly become a leak.

## Live run updates

- Runner bootstrap emits lifecycle heartbeats → `Run` rows update ([02](02-microvm-runners.md)).
- v1 is **polling** (ADR-026): 3 s on the Run detail row, 4 s on its log tail, 5 s on
  Dashboard/Runs, **paused while the tab is hidden**. No WebSocket/SSE — Phase 3.
- Log viewer tails the per-env run log group (`/aws/lambda/microvms/runs/lca-<env>`,
  ADR-016). The run's `microvmId` (ADR-019) is a stream-name **suffix**, so the stream is
  resolved to its exact name and read with `logStreamNames` — never matched by prefix
  (ADR-048) — following CloudWatch's `nextToken` while one is issued and its own `since`
  watermark afterwards (see the API notes above — re-sending a spent token would replay the
  same page forever).

## Tech choices

- **Frontend**: React 19 + TypeScript SPA, hash-routed, bundled by **esbuild**
  (`npm run build:web` → `web/dist`). esbuild is already a devDependency (NodejsFunction
  uses it), so the console added no new build tooling. **No component library** — the
  console is ~10 screens of tables and forms; a hand-rolled stylesheet keeps the bundle at
  ~165 KB and avoids a framework dependency. Cloudscape remains an option if the surface grows.
- **Hosting**: private S3 bucket (OAC) + CloudFront, with the API attached to the **same
  distribution** as `/api/*` and `/auth/*` behaviors (ADR-024) — first-party cookie, no CORS.
  The distribution defines **no custom error responses**: they are distribution-wide, so an
  SPA fallback rewrite would also turn the API's 403/404 into `200` + HTML. Hash routing
  makes the fallback unnecessary. The app shell is served with a `self`-only CSP
  (`frame-ancestors 'none'`), HSTS, `nosniff`, and `Referrer-Policy: same-origin`
  (`test/web-stack.test.mjs`).
- **Console origin**: a **vanity domain** when configured (ADR-036) — `lambdaciactions.<zone>`
  for prod, `<env>.lambdaciactions.<zone>` otherwise — with a us-east-1 ACM cert
  (`LCA-Cert-<env>`, CloudFront's only accepted cert region) and A+AAAA Route53 aliases.
  Because the origin is then known at synth time, `PUBLIC_ORIGIN` is plain config and the
  ADR-024 two-pass deploy disappears. With no domain configured the raw `*.cloudfront.net`
  origin and the two-pass bootstrap still apply.
- **API**: API Gateway (HTTP API) + one Lambda (TypeScript, arm64, Node 26), same toolchain
  as the orchestrator.
- **State**: DynamoDB (shared single table) + GSI2 for per-repo run history (ADR-023).
- **Auth**: GitHub OAuth + signed session cookie (ADR-022).

## Non-functional

- **Read latency**: every read is a keyed `GetItem` or an index `Query` — no table scans.
  Dashboard counts use `Select: COUNT` on GSI1 (paged, bounded); run history uses GSI2
  (ADR-023).
- **No secret exposure**: presence via `DescribeParameters`; the λ holds no IAM grant for
  secret paths beyond its own OAuth/session credentials (ADR-025), no `ssm:PutParameter`, and
  every settings payload passes the `assertNoSecrets` shape guard (ADR-034).
- **Least privilege**: read-mostly. `dynamodb:UpdateItem` is the only write (no
  Put/Delete), `sqs:SendMessage` only on the discovery queue, `lambda:InvokeFunction` only on
  the App-config broker's exact ARN, log read-only on one group, and **no** microVM
  launch/terminate or `iam:PassRole`. Asserted against the synthesized template in
  `test/mgmt-stack.test.mjs`, which also pins the broker's `ssm:PutParameter` blast radius to
  the exact credential + label paths (specifically *not* the console session key or the image
  ARNs). Two code paths use the DynamoDB write: repo config patches, and the ADR-037
  installation index repair (`gsi1pk`/`gsi1sk` on an installation the session already holds a
  grant for). Sign-in also writes the person's grant row (ADR-068).
- **Input allow-listing**: config bodies are validated field-by-field; unknown fields are a
  400, so a run's status/microVM id can't be patched through the config endpoint.
- **Auditability**: config writes stamp `updatedBy` (GitHub login) + `updatedAt` on the repo
  row and emit a structured log line with the actor and the patch.
- **Config takes effect in the control plane** (ADR-027): the management λ only writes repo
  config (and the ADR-037 installation index repair, which writes only index attributes —
  no field the console or control plane reads for behaviour).
  `enabled=false` / `mode='off'` are enforced by Ingest's claim gate, and
  `defaultFlavor` by `resolveFlavor`'s fallback. Both fail open, so a config read fault
  cannot stop a labeled job.
- **CSP and inline styles**: the console CSP has `style-src 'self'` with no
  `unsafe-inline`, so browsers drop `style="…"` attributes. React's `style={{…}}` compiles to
  exactly that — all layout lives in `web/src/styles.css` and `test/web-stack.test.mjs`
  fails the build if an inline style returns.

## Resolved questions

- **OQ-1** (live updates) → **polling**, ADR-026. WebSocket stays in the Phase 3 backlog.
- **OQ-2** (Cognito) → **GitHub-OAuth-only** + server-signed stateless session, ADR-022.
- **OQ-3** (cost rate card) → derived from the **flavor catalog footprint**
  (`vcpu × $/vCPU-min + GB × $/GB-min`, calibrated to the README's 2 vCPU/4 GB ≈
  $0.0044/min reference) rather than a hand-maintained rate table, so a new flavor cannot
  ship without a price. Surfaced as an explicit *estimate*.
  **Amended by ADR-038**: the catalog's `vcpu` is *descriptive* — the microVM API accepts a
  memory request (`--resources minimumMemoryInMiB`) and exposes no vCPU knob — so the vCPU
  term is a proxy for the shape a flavor is intended for, not for provisioned capacity. The
  two-term formula stays (memory is real and drives quota), but every surface must label the
  figure an estimate; the Flavors screen footnotes the `vcpu` column for this reason.
  **Amended by ADR-042**: the *duration* term is no longer wall clock. v1 had no per-phase
  timestamps, so it billed queue + provisioning time too; the watermarks below narrow it to
  `runningAt → updatedAt`. The figure stays an estimate — the rate is still derived, not billed.
- **OQ-5** (per-phase run timestamps) → **added**, ADR-042. `provisioningAt` + `runningAt` are
  stamped write-once inside the guarded status transition, which makes billable time
  `runningAt → updatedAt` instead of total wall clock and makes queue-to-start latency a real
  metric. Pre-M5 rows have no watermark and are reported as coverage, never as zero.
- **OQ-6** (**Reports screen**: windowed cost/utilisation grouped by repo, flavor or workflow)
  → **shipped**, see § Reports. The open part was how to aggregate without a scan; the answer is
  authorization-first repo fan-out over GSI2 with a read budget (ADR-043), not a new index or an
  aggregation job. The Dashboard's rolling total stays what it was — a fixed bounded sample of
  recent terminal **job** rows with no window and no grouping (ADR-032) — and is deliberately
  *not* this report; the two now share one billable-time definition so they cannot disagree.
- **Chart library** → **ECharts (Apache-2.0), pinned exact**, ADR-046. Highcharts was requested
  but is commercially licensed; the project owner declined to license it, so it is rejected
  outright rather than pending a check. Future charting extends the ECharts wrapper.
- **Generative UI shape** → **constrained spec emission**, ADR-045. The model selects from a
  closed catalog; no model-authored JS/JSX/HTML/query is ever evaluated or rendered.
- **Report model** → **Claude 3.5 Sonnet on Bedrock**, from the existing Mgmt λ, with
  `bedrock:InvokeModel` scoped to that one model id, ADR-044.

  The Dashboard's rolling total (M5) folds the same per-run estimate over a bounded sample of
  recent terminal runs, and counts **only runs that actually launched a microVM** (`microvmId`
  present) — Provision stamps `flavor` on its mint/launch failure rows for support, so pricing
  those would bill wall-clock for compute that never existed and inflate the estimate exactly
  when provisioning is broken.

  Two review fixes make the *per-run* figure agree with that:
  - **The eligibility gate lives in the estimator, not the rollup.** It was applied only by
    `summarizeCost`, so Run detail priced a job that never launched — the same page printing
    “microVM: (not launched)” showed a non-zero estimated cost, and it disagreed with the
    Dashboard total for the same job. Eligibility is now one predicate (`isCostEligible`) inside
    `estimateCostUsd`, which both callers share, so the two cannot diverge again. The predicate
    takes **two** signals, because `microvmId` alone is not sufficient in either direction:
    `stampMicrovmId` is best-effort by design (ADR-019 — the VM is already up when it runs, and
    a failed stamp must not abort the launch), so requiring it would silently drop real billable
    runs; a **post-launch status** (`running` / `completed`) is therefore accepted as evidence
    too. `failed` / `timed_out` are not: those are exactly the mint- and launch-failure rows
    that carry a flavor but no VM.
  - **A live run's estimate advances with `now`.** `updatedAt` is written only on a status
    **transition**, so a job sitting in `running` kept reporting the seconds it took to *reach*
    `running`: polling Run detail reprojected the same row and the figure was frozen, materially
    understating active spend. A non-terminal row is now measured `createdAt → now` (terminal
    rows stay pinned to `updatedAt`, since their billing window is closed), with `now` injected
    so it is deterministic in tests and one instant per API response. It remains an upper bound
    — the ADR-042 watermarks narrow it (`runningAt → now` once the job is running), but a live
    row is still measured to the current instant rather than to a closed billing window.

## Open questions

- **OQ-4**: ~~custom domain + ACM cert for the console~~ — **resolved** by
  [ADR-036](../DECISIONS.md#adr-036) (M5): config-derived vanity origin + a us-east-1 cert
  stack, with the raw-CloudFront path kept for accounts owning no domain.
- **OQ-7**: reconcile the `spend` estimate against a real microVM bill for one month so the
  error bar is a measured number rather than a stated direction. The estimate is deliberately
  labelled and its bias (overstates, for rows without a `runningAt` watermark) is known;
  the magnitude is not.
- **OQ-8**: a durable, cross-container spend budget for the Reports assistant. The current cap
  is per-λ-container (ADR-044) — adequate for a single-λ console, wrong the moment reporting
  moves to its own function or the console scales out.
