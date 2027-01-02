# Runbook — LambdaCIActions operations

Operational procedures for a deployed environment. Companion docs:
[QUOTAS.md](QUOTAS.md) (limits + increase requests), [DEPLOY-M4](DEPLOY-M4.md) (bootstrap),
[specs/05-infrastructure](specs/05-infrastructure.md) (topology, IAM, observability).

Every command assumes `.env.local` pins the intended account+region (ADR-018) and that
`AWS_PROFILE` resolves there. `<env>` is `dev` or `prod`. Set **`LCA_DEPLOY_ENV`** in each
checkout's pin as well: with it, a command whose `-c env=`/`--env` disagrees with the pinned
environment is refused before any AWS call, so a prod-selected deploy cannot land in the dev
account (and vice versa). One checkout per environment is the intended shape.

## Contents
- [Know your environment](#know-your-environment)
- [Alarm response](#alarm-response)
- [Common diagnoses](#common-diagnoses)
- [Adopt mode: enable, verify, roll back](#adopt-mode-enable-verify-roll-back)
- [Auto-rewrite PRs](#auto-rewrite-prs)
- [Deploys](#deploys)
- [Break-glass](#break-glass)

---

## Know your environment

| Thing | Where |
|---|---|
| Console | CloudFront domain from `LCA-Web-<env>` output `ConsoleUrl` |
| Webhook | `LCA-Control-<env>` output `WebhookUrl` |
| Alarms | SNS topic `lca-<env>-alarms` |
| Run (job) logs | `/aws/lambda/microvms/runs/lca-<env>`, stream per microVM id |
| Control-plane logs | `/aws/lambda/lca-<env>-{ingest,provision,discovery,reaper,hook-broker,rewrite,runner-cutoff}` |
| Metrics | CloudWatch namespace `LambdaCIActions`, dimension `env=<env>` |
| Run + config data | DynamoDB table `lca-<env>` |
| Queues | `lca-<env>-provision.fifo`, `lca-<env>-discovery`, `lca-<env>-rewrite` (DLQs: `lca-<env>-provision-dlq.fifo`, `lca-<env>-discovery-dlq`, `lca-<env>-rewrite-dlq`) |

```bash
aws cloudformation describe-stacks --stack-name LCA-Control-<env> \
  --query 'Stacks[0].Outputs' --output table
```

## Alarm response

Each alarm below states what fired, what it means, and the first command to run.

### `lca-<env>-provision-dlq-depth`
**Means**: a job failed to provision 3× and was parked. Developers are waiting on a job that
will never start.
```bash
# 1. What failed, and why?
aws sqs receive-message --queue-url <ProvisionDLQUrl> --max-number-of-messages 10 \
  --visibility-timeout 30 --query 'Messages[].Body'
# 2. The run row carries the operator-facing reason:
aws dynamodb get-item --table-name lca-<env> \
  --key '{"pk":{"S":"RUN#<repoId>#<runId>#<jobId>"},"sk":{"S":"RUN"}}' \
  --query 'Item.reason.S'
```
Then read `/aws/lambda/lca-<env>-provision` around that timestamp. Common causes in
[Common diagnoses](#common-diagnoses). Once fixed, GitHub will not re-queue the job — ask the
developer to re-run it (or re-drive the DLQ message only if the run is still `queued`).

### `lca-<env>-discovery-dlq-depth`
**Means**: workflow scans are failing, so routing and compat decisions are running on **stale**
parses. Jobs still run (Ingest fails open) but may land on the wrong flavor.
```bash
aws logs tail /aws/lambda/lca-<env>-discovery --since 1h --filter-pattern '?error ?failed'
```
Usual causes: App installation token failure (check `/lca/<env>/github/app-pem` is intact),
GitHub rate limiting, or a repo whose `.github/workflows` grew past the fetch budget. After
fixing, trigger a re-scan per repo from the console (Repo detail → Re-scan).

### `lca-<env>-rewrite-dlq-depth`
**Means**: an operator clicked "Open rewrite PR" and it never opened. Nothing else surfaces
this — the rewrite λ writes to GitHub, not to a run row or a queue we otherwise watch.
```bash
aws logs tail /aws/lambda/lca-<env>-rewrite --since 1h --filter-pattern '{ $.msg = "rewrite failed" }'
```
Usual causes: the App lacks `contents:write` / `pull_requests:write` (GitHub answers 403 — grant
the permission or tell the operator the capability is not available), a branch-protection rule
refusing the branch creation, or a concurrent edit making the sha-guarded write 409 (redrive the
message; the λ re-plans from live contents). Nothing was partially merged: the λ only ever
writes to its own branch.

### `lca-<env>-quota-throttles`
**Means**: microVM launches were **refused by a quota**, not by a bug. This is capacity, not
correctness — see [QUOTAS.md](QUOTAS.md) to request an increase. Short-term relief: lower
concurrent load, or accept the queueing (jobs wait rather than fail once the throttled message
is redelivered).

A throttled launch deliberately leaves the run row in `provisioning` and rethrows, so SQS
redelivers it — writing `failed` would be terminal and the redelivered message could never
re-attempt the launch. If every redelivery throttles, the message lands in the provisioning DLQ
(`lca-<env>-provision-dlq-depth`) and the Reaper fails the stuck row at its age threshold.

### `lca-<env>-provision-failures`
**Means**: launches are failing above the env threshold. Group the reasons first — the failure
kind is a metric dimension:
```bash
aws logs filter-log-events --log-group-name /aws/lambda/lca-<env>-provision \
  --filter-pattern '{ $.msg = "*failed*" }' --start-time $(( ($(date +%s) - 3600) * 1000 )) \
  --query 'events[].message' --output text | head -50
```
`kind=mint` ⇒ GitHub rejected JIT registration (see below). `kind=launch` ⇒ the microVM API
refused. `kind=quota` ⇒ see the quota alarm.

### `lca-<env>-provision-backlog-age`
**Means**: messages are sitting in the provisioning queue unconsumed — Provision has stopped
making progress. **This is the alarm that catches a silent stall**, since a λ that is not
invoked emits no errors.
```bash
aws lambda get-function-concurrency --function-name lca-<env>-provision
aws sqs get-queue-attributes --queue-url <ProvisionQueueUrl> \
  --attribute-names ApproximateNumberOfMessages ApproximateAgeOfOldestMessage
aws logs tail /aws/lambda/lca-<env>-provision --since 30m
```
Check for exhausted reserved concurrency, an event-source mapping that got disabled, or every
invocation timing out.

### `lca-<env>-{ingest,provision,hook-broker,reaper}-errors`
A control-plane λ is throwing. Read its log group; the handlers log structured JSON with a
`msg` field, so filter on that rather than grepping free text.

### `lca-<env>-runner-cutoff`
**Means**: GitHub's cutoff for the pinned runner agent is within 21 days or has passed, or the
scheduled check got no usable answer. Jobs may still be fine today. Diagnosis and response:
[Runner agent cutoff](#runner-agent-cutoff).

### `lca-<env>-runner-cutoff-missed`
**Means**: the scheduled runner agent check has recorded no result for 15 hours, so at least one run
was missed or crashed. Nothing is known to be wrong with the runner agent, but nobody is watching it.
Unlike most alarms here, both runner-cutoff alarms fire on missing data. Same
[section](#runner-agent-cutoff).

## Common diagnoses

**"Jobs queue in GitHub but nothing ever starts."** Start in the console: **Unclaimed**
(`#/unclaimed`) lists every job the claim gate refused, with the reason, a fix, the job's labels,
and the runner-label allowlist as it was at refusal time versus now (ADR-050). If the job is
there, the answer is there — no AWS access needed.

If it is NOT there, work the chain in order — the first missing link explains it:
1. Is the webhook arriving? GitHub App → Advanced → Recent Deliveries (expect 202).
2. Did we claim it? `aws logs filter-log-events --log-group-name /aws/lambda/lca-<env>-ingest
   --filter-pattern '{ $.msg = "job claimed" }'`. For refusals:
   `--filter-pattern '{ $.msg = "job not claimed*" }'` — the line carries `code`, `jobLabels`,
   the live `claimedLabels` snapshot, `mode`, `reason` and `fix`. A `code` of
   `label-not-allowlisted` means the job named an LCA label the live allowlist does not have.

   **An absent line here is not evidence the webhook never arrived.** A job that is not on
   Unclaimed was refused for an ordinary reason (`no-lca-label` / `no-standard-label`), and that
   lane is **sampled 1-in-100** by design — 99 of every 100 leave no log line at all (ADR-050).
   So for the un-onboarded case, go to step 1 (Recent Deliveries) for arrival evidence, or
   confirm the decision was correct by reading the repo's mode and the allowlist rather than by
   grepping for a line that is probably not there. Only actionable refusals — the ones on
   Unclaimed — are logged on every delivery.
3. Did a runner register? The run row's `status` tells you how far it got:
   `queued` (never provisioned) → `provisioning` (launch attempted) → `running`.
4. Did the VM boot? Run logs, stream = the run's `microvmId`.

**"The console says the job routes to flavor X and is eligible, but it never runs."** Routing
preview is computed from the catalog; runnability needs the LIVE control plane (ADR-051). Check
**Flavors** — the `Runnable` column reconciles both live facts, and the state names which is
missing:

| State | Meaning | Fix |
|---|---|---|
| `unroutable` | label not allowlisted AND no image | build the image, then add the label |
| `unclaimable` | image exists, label not allowlisted | add the label to `runner-labels` |
| `imageMissing` | label allowlisted, no image | `npm run build:images -- --flavor <name>` |

Read the same two facts directly if you prefer:

```sh
aws ssm get-parameter --name /lca/<env>/config/runner-labels \
  --region <lca-region> --query Parameter.Value --output text
aws ssm get-parameters-by-path --path /lca/<env>/config/ --region <lca-region> \
  --query 'Parameters[?contains(Name,`image-arn`)].[Name,Value]' --output text
```

The allowlist is consulted by the claim gate **before** routing, so a missing label produces a
silently unclaimed job; a missing image produces a claimed job that fails in provisioning. Use
the LCA deployment's own pinned region here — not the workload's.

**A run is stuck non-terminal.** The Reaper sweeps every 5 minutes and marks lifetime-capped
or orphaned runs `timed_out`/`failed`. If a run sits `running` longer than a job plausibly
takes, check `/aws/lambda/lca-<env>-reaper` — if the Reaper itself is failing, nothing reaps.

**A job sits `queued` at GitHub with no runner coming.** Ingest is webhook-one-shot, so a VM
that died without taking its job leaves the job queued forever — the Reaper's **queue
reconciler** (ADR-063) recovers this automatically: ~10 minutes after the stranding (and once
none of the row's VMs are live) it confirms the job is still queued at GitHub, resets the run
row and re-enqueues the ordinary provisioning message, at most 5 jobs per sweep and 3 attempts
per job. Each recovery emits `RequeuedJobs` and a `reconciler re-provisioned a stranded queued
job` log line — a steady nonzero rate means VMs are dying without taking jobs (check the per-run
microVM logs for why; a deprecated runner-agent version refusing sessions looked exactly like
this). If a job exhausted its 3 attempts (its row says so), fix the underlying cause, then
cancel + re-run the workflow to emit a fresh `workflow_job.queued`. Rows the Provision λ marked
`failed` (deterministic refusals — bad labels, unroutable flavor) are never auto-requeued.

**`kind=mint` failures / HTTP 422 on registration.** GitHub refused the runner labels. In
adopt mode this is the known risk in ADR-030: the hosted label (`ubuntu-latest`) may be
reserved. The run's `reason` names the fix. Immediate remedy: switch the repo back to `label`
mode (below) and add LCA labels, or open a rewrite PR.

**`kind=mint` failures naming a rate limit.** `generate-jitconfig` is a POST, so GitHub's
**secondary** rate limits meter it: a POST costs 5 points against a 900 points/minute
per-endpoint budget (≈180 mints/min), and content-creating requests are capped separately at
80/minute and **500/hour** — the hourly one binds at 500 jobs in an hour whatever the launch
rate. GitHub refuses with **403**, not 429. These are classified transient: the run stays
`provisioning`, SQS redelivers, and the job runs once the budget refills — the reason reads
`GitHub rate-limited JIT registration (retrying)`. A sustained storm DLQs after
`maxReceiveCount` 3 and the Reaper fails the row. If the *per-minute* ceiling is what you are
hitting, lower `provisionConcurrency` for the env (`lib/env-config.ts`) rather than raising it:
that ceiling is GitHub's, not ours. Lowering concurrency does **not** help against the hourly
content-creation cap — that is a volume limit, so the remedy there is fewer minting jobs per
hour (or a second App installation). A 403 that names a *permission* instead (`Resource not
accessible by integration`) is permanent — grant the App permission.

**A run fails immediately with "runs-on resolves to no usable runner label".** The job's
`runs-on` is entirely an unresolved expression (`runs-on: ${{ matrix.os }}`), which leaves
nothing we can advertise — so we refuse before minting rather than launch a VM that can never
be assigned the job. Nothing was consumed; no cleanup needed. Fix in the workflow: add a
literal label beside the expression (`runs-on: [self-hosted, lambda-ci, "${{ matrix.os }}"]`)
or make the matrix values literal labels.

**A job fails on arm64 that passed on GitHub-hosted.** Expected class of failure after
enabling adopt mode — our runners are Graviton (ADR-007). Check the repo's compat findings in
the console; each carries a `fix`. If the job genuinely needs x86, exclude it (keep it on
GitHub-hosted) by leaving the repo in `label` mode and labelling only the jobs that can move.

## Adopt mode: enable, verify, roll back

Adopt mode makes a repo's `ubuntu-*` jobs run here with no YAML changes. It is
**all-or-nothing per repo** and moves work to arm64 — treat it as a change, not a setting.

**Before enabling**: Repo detail → confirm compat shows no `risk`/`block` findings on the jobs
listed as adopt candidates. Re-scan first if the parse is stale.

**Enable**: Repo detail → Onboarding mode → `adopt`. Takes effect on the **next** queued job;
in-flight jobs are unaffected.

**Verify**: push a trivial commit and watch Dashboard → the run should appear with the flavor
resolved from adopt-mode routing (Run detail shows the reason), and finish green.

**Roll back** — instant, no deploy:
```bash
# via the console: Repo detail → mode → label   (preferred: it records the actor)
# or directly, if the console is unavailable:
aws dynamodb update-item --table-name lca-<env> \
  --key '{"pk":{"S":"INSTALL#<installationId>"},"sk":{"S":"REPO#<repoId>"}}' \
  --update-expression 'SET #m = :label, updatedAt = :now' \
  --expression-attribute-names '{"#m":"mode"}' \
  --expression-attribute-values '{":label":{"S":"label"},":now":{"S":"'"$(date -u +%FT%TZ)"'"}}'
```
Jobs already claimed keep running; new `ubuntu-latest` jobs go back to GitHub-hosted runners.
To stop claiming a repo entirely, set `mode` to `off` (or `enabled=false`).

## Auto-rewrite PRs

Disabled by default in every environment (ADR-031). Enabling it is deliberate and has three
gates:
1. Grant the GitHub App `contents:write` **and** `pull_requests:write` (elevated — a decision,
   not a checkbox).
2. Redeploy with the flag: `npx cdk deploy LCA-Control-<env> LCA-Mgmt-<env> -c env=<env> -c rewrite=true`.
3. Per repo: Repo detail → "Allow LambdaCIActions to open a rewrite PR".

The dry-run preview works with all three off — use it to show a team what the PR would do.

Auditing what it did: `aws logs filter-log-events --log-group-name /aws/lambda/lca-<env>-rewrite
--filter-pattern '{ $.msg = "rewrite PR ready" }'` — each entry records the repo, the actor who
requested it, and the PR URL. The λ never merges, never force-pushes, and reuses an existing
open PR rather than opening duplicates.

**No PR appeared but the branch exists**: click "Open rewrite PR" again. If the commits landed
and only the PR call failed (commonly an App holding `contents:write` but not
`pull_requests:write`), the re-run finds no new edits and opens the PR for the existing branch —
look for `"msg": "rewrite no-op"` with `"status": "opened"`. If the reason instead tells you to
delete the branch, that branch's rewrite is already merged (GitHub refuses a PR with no commits
between base and head); delete it and re-request to re-plan from the default branch.

**`"msg": "rewrite refused"` with `"status": "other-changes"`**: the rewrite branch holds something
besides our `runs-on:` edits (the reason names the first file), for example a review fix. Merge or
close its PR, delete the branch, and request the rewrite again.

To revoke: untick the repo toggle (immediate), or redeploy without `-c rewrite=true`
(deployment-wide), or remove the App permission (belt and braces).

## Deploys

Phased, because image ARNs must exist before the orchestrator reads them (ADR-011):

```bash
npm ci && npm run build && npm test          # gate
npx cdk deploy LCA-Image-<env> LCA-Data-<env> -c env=<env>
npm run build:images -- --env <env>          # publishes image ARNs to /lca/<env>/config/image-arn-*
npm run build:web
npx cdk deploy LCA-Control-<env> LCA-Mgmt-<env> LCA-Web-<env> -c env=<env> \
  -c alarmEmail=oncall@example.com
```
Set `LCA_RUNNER_CUTOFF_REPO` in `.env.local` first, or the Control deploy leaves out (or removes) the
[runner agent cutoff](#runner-agent-cutoff) check.

`build:images` takes its own `--env` (it is a plain node script, not the CDK app, so it does
not see `-c env=…`) and **defaults to `dev`**. Omitting it on a prod deploy publishes the image
ARNs under `/lca/dev/...`, leaving `/lca/prod/config/image-arn-*` absent — the `LCA-Control-prod`
deploy then fails resolving them. Pass `--region <region>` too when the pinned region isn't
your shell default.

Prod adds nothing but flags — the account separation is the boundary (ADR-033):
`-c env=prod`. Verify after deploy: console Settings shows every secret present, Flavors shows
every image available, and a test push completes green.

## Flavors: adding, rebuilding, and checking one against reality

A catalog entry in `microvm/flavors.json` is a **claim**, not capacity. What a job can actually
run on is the live claim allowlist plus a real image (ADR-049). Check the two against the
catalog at any time — read-only, safe to run whenever:

```bash
npm run flavors:reconcile -- --env <env>                      # exits 1 on drift
npm run --silent flavors:reconcile -- --env <env> --json       # machine-readable
npm run flavors:reconcile -- --env <env> --no-image-check      # SSM params only
```

Exit 2 means the report is **incomplete**, not that the plane is broken: either SSM could not be
read, or `get-microvm-image` failed for a reason other than `ResourceNotFoundException`
(AccessDenied, expired credentials, wrong region, or an `aws` older than 2.35.17 with no
`lambda-microvms` service) — or it succeeded but returned no `state`, which is a response we
could not interpret rather than a missing image. Those flavors are reported `image_unverified`
rather than as missing
images, and `--fix` refuses — an unreadable image is *unknown*, and rebuilding a healthy catalog
on the strength of a permissions error is the harm that avoids.

Statuses and what they mean:

| status | severity | meaning |
|---|---|---|
| `ok` | ok | label claimed, image `CREATED`/`UPDATED` — runnable |
| `image_unverified` | ok | parameters look right, image state not checked (`--no-image-check`) |
| `label_unverified` | ok | image verified but the allowlist was not read, so selectability is unknown. Not reachable from this CLI (it always reads the allowlist) — it exists for a consumer that reads only `image-arn-*`, e.g. the console health item |
| `image_building` | warn | a build is in flight; wait |
| `label_missing` | warn | image exists but no label — capacity that can never be selected |
| `image_missing` | **blocked** | label claimed with no image — jobs get claimed then fail in provisioning, with no GitHub-hosted fallback |
| `not_built` | **blocked** | advertised by the catalog, neither built nor claimed — jobs queue forever with no error |
| `image_failed` | **blocked** | the image build failed; rebuild |

**Add a flavor to a live environment** (build the image, then advertise it — never the reverse):

```bash
npm run build:images -- --env <env> --flavor <name>
npm run flavors:reconcile -- --env <env>       # expect it to go green
```

**Rebuild after a Dockerfile / patch change.** The label stays in place throughout, and the ARN
is repointed only after the new version verifies:

```bash
npm run build:images -- --env <env> --flavor <name> --rebuild
npm run build:images -- --env <env> --rebuild                 # whole set
```

Quiesce first for either — the image-hook contract is a serialized skew window, so no job may
be in flight. **`build:images` enforces this itself**: it enumerates all pages of
`lambda-microvms list-microvms` and refuses while any microVM is non-terminated (`--publish-label-only`
and `--dry-run` are exempt — neither touches an image). Only `TERMINATED` counts as terminal
(`MicrovmState` has no `FAILED`; `TERMINATING` still exists and may still be resuming), and an
unrecognized state counts as live. Observation is not a freeze, though:
pause the other writers too (this repo dogfoods its own runners, so a merge mid-window strands
its jobs). `--force-unquiesced` overrides the refusal for a VM wedged non-terminal that the
Reaper has not yet collected — only after you have frozen the writers by hand.

**Fix drift in the safe direction only:**

```bash
npm run flavors:reconcile -- --env <env> --fix
```

`--fix` builds a missing image or adds a label for an image that verifies. It **never removes a
label** — that would take routing away from jobs that may depend on it right now — and it
refuses outright if any microVM is non-terminated. Removing a flavor is a deliberate act: drop
it from `flavors.json` *and* edit the allowlist parameter by hand.

Exit codes for `--fix` follow the same 1-vs-2 rule as a plain report, and `--fix` **re-reads the
live plane after remediating** rather than trusting that each build exited 0: **1** means drift
remains, **2** means something went wrong and this report should not be trusted — an unreadable
fleet, an incomplete post-fix probe, or a remediation that failed part-way, which stops the run
rather than continuing down the list.

The re-read matters for one case in particular. If `/lca/<env>/config/runner-labels` does not
exist at all, `build:images` publishes the image ARN, warns, and refuses to *create* the
parameter (creating it from one flavor would drop every other label) — and exits 0. So a `--fix`
run can build every missing image, add no label whatsoever, and be told by each child process
that it succeeded. Scored against the plane instead, that run exits 1 and names the cause. Seed
the parameter (`docs/DEPLOY-M1.md` phase 0) and re-run.

With `--json`, `--fix` prints exactly one document: the post-fix report, matching the exit code.
A run that finds nothing safely fixable prints that same shape with an empty `attempted`, so the
output is always parseable — never prose on stdout. Everything that narrates (the deploy-pin
confirmation, `--fix` progress, and `build-images`' own output) goes to stderr under `--json`, so
`aws`-style piping works — with `--silent`, because `npm run` itself banners the script name to
stdout:

```bash
npm run --silent flavors:reconcile -- --json | jq '.rows[] | select(.severity != "ok")'
```

`attempted` is what `--fix` **ran**, not what it repaired: each entry carries `outcome`
(`applied` / `unresolved` / `unknown`) and the flavor's post-fix `now` health, scored from the
re-read above. A remediation can exit 0 having changed nothing — the absent-allowlist case is
exactly that — so read `outcome`, or the top-level `drift`, never the presence of an entry.

```bash
# which flavors did --fix actually repair?
npm run --silent flavors:reconcile -- --json --fix |
  jq -r '.attempted[] | select(.outcome == "applied") | .name'
```

Exit 2 prints no document at all: the plane could not be read, so there is no report to
serialize — read stderr for the diagnosis.

CD runs `flavors:reconcile --no-image-check` as a **report-only** step, so drift shows up in the
deploy summary. It never builds: an image build is deploy-touching, and the CD job is itself a
microVM, so it cannot honour the quiesce precondition (ADR-049).

### Runner agent cutoff

GitHub retires runner agent versions. Past the runtime cutoff the listener connects, is refused
(`Runner version v… is deprecated and cannot receive messages`) and exits, so every flavor stops
taking jobs at once. Our images are fixed snapshots, so only a rebuild moves them.

Two checks read GitHub's
[repository end-of-life schedule](https://docs.github.com/en/rest/actions/self-hosted-runners#get-runner-version-end-of-life-schedule-for-a-repository)
and apply the same rules (ADR-065). The deployment operator owns both.

| | Scheduled check | `npm run runner:freshness` |
|---|---|---|
| Runs | `lca-<env>-runner-cutoff` λ, every 12 hours, only where configured (below) | by hand, from a workstation |
| Version checked | the source pin at the last `LCA-Control-<env>` deploy | the pin in this checkout, or `--version <x.y.z>` |
| Signs in as | the environment's GitHub App, with a token for one repo and `administration: read` | your `gh` login, which needs admin on the repo |
| Tells you by | alarms `lca-<env>-runner-cutoff` (bad answer) and `lca-<env>-runner-cutoff-missed` (no answer) → SNS topic `lca-<env>-alarms` | exit code |

**Neither check looks inside an image.** Both read a source pin, and nothing records which agent an
image was built with. Only a finished job proves what an image runs.

**Keep running the manual check weekly** until the scheduled check and its notification have been
proven in dev ([drill](#prove-the-scheduled-check-dev)).

```bash
npm run runner:freshness                        # the version pinned in microvm/Dockerfile.*
npm run runner:freshness -- --version 2.335.1   # a version some published images still carry
```

| exit | meaning | do |
|---|---|---|
| 0 | supported: no cutoff scheduled, or it is more than 21 days away | nothing |
| 1 | a registration or runtime cutoff has passed or is within 21 days | [move to a new version](#move-to-a-new-runner-version) |
| 2 | unknown: no usable answer from GitHub, or a Dockerfile pin is missing, repeated, different or [not where it must be](#move-to-a-new-runner-version) | fix the read and re-run; this is not a pass |

Never run it from one of our own runners: they stop at the cutoff, and the check would stop with
them.

#### Point your shell at the environment

The AWS CLI does not read `.env.local`. Left alone it uses your profile's default region, which may
not be where this environment lives. Every AWS command in this section therefore goes through
`lca_aws`, which names the profile and region each time.

Use one `bash` shell, at the root of the checkout whose `.env.local` pins the environment. Edit the
first two lines, then paste the rest as it is:

```bash
lca_env=dev
lca_profile='your-aws-profile'
```
```bash
unset lca_target
read_pin() {
  node --input-type=module -e '
    import { loadEnvLocal, validateTarget } from "./lib/deploy-env.ts";
    const t = validateTarget(loadEnvLocal("."), { env: process.argv[1] });
    console.log(t.account, t.region, t.env ?? "unset");' "$1"
}
on_target() {
  local want=${1:-$lca_env} pin account region env
  lca_region=
  if pin=$(read_pin "$want") && read -r account region env <<< "$pin" &&
     [ "$env" = "$want" ] && [ "${lca_target:-$pin}" = "$pin" ] &&
     [ "$(aws --profile "$lca_profile" --region "$region" \
          sts get-caller-identity --query Account --output text)" = "$account" ]
  then lca_target=$pin lca_region=$region
       echo "on target: $env, account $account, region $region"
  else echo "NOT ON TARGET: check .env.local, lca_env, lca_profile and your sign-in." \
            "If you changed the pin, paste this setup again." >&2; return 1
  fi
}
lca_aws() { aws --profile "$lca_profile" --region "${lca_region:?run on_target first}" "$@"; }
on_target
```

Go on only if it prints `on target`. Every block below starts with `on_target`, which reads the pin again
with the parser the deploy uses and compares it with your sign-in. If that fails, the rest of the block
runs nothing. It also refuses once the pin differs from the one this shell started with: paste the
setup again to move to the new target. In the dev drill it is `on_target dev`, which refuses every
other environment.

#### Turn the scheduled check on

It is **off unless a repository is configured**. An environment without one has no λ, no schedule
and no alarms, so its silence says nothing about the runner agent. Check which you have:

```bash
on_target
lca_aws cloudformation describe-stacks --stack-name "LCA-Control-$lca_env" \
  --query "Stacks[0].Outputs[?OutputKey=='RunnerCutoffMonitor'].OutputValue" --output text
# the repository it reads through, or "disabled" (empty: deployed before this check existed)
```

Set the repository in `.env.local`, next to the deploy pin. It must be one the environment's GitHub
App is installed on.

```bash
# Required with the next setting.
LCA_DEPLOY_ENV=dev
# dev's target. Other environments set their own.
LCA_RUNNER_CUTOFF_REPO=jsamuel1/LambdaCIActions
```

Keep comments on their own lines: after a value, a comment becomes part of the value.

`-c runnerCutoffRepo:<env>=owner/repo` does the same for one deploy of that environment and wins over
the file. Other environments ignore it, even when it is saved in `cdk.json`; the key without an
environment stops the synth. A personal environment such as `jsam-dev` has to use the flag, because
`LCA_DEPLOY_ENV` takes only `dev` or `prod`. Otherwise prefer the file: **a later Control deploy
without the setting deletes the check and its alarms.** A malformed or empty value stops the synth,
and so does a Dockerfile pin that is missing, declared twice, different
from the others or not in the [supported place](#move-to-a-new-runner-version). CI never deploys this
stack.

#### When a runner-cutoff alarm fires

Read the last results. This separates the cases:

```bash
on_target
lca_aws logs filter-log-events --log-group-name "/aws/lambda/lca-$lca_env-runner-cutoff" \
  --filter-pattern '"runner cutoff check"' \
  --start-time $(( ($(date +%s) - 3 * 86400) * 1000 )) --query 'events[].message' --output text
```

For `lca-<env>-runner-cutoff`, go by the newest record:

| `status` | meaning | do |
|---|---|---|
| `near`, `expired` | GitHub gave a date, shown in `reason` | [move to a new version](#move-to-a-new-runner-version) |
| `unknown` | the check ran but got no usable answer; `reason` names the step | fix that step, below. Until then, run the manual check |
| `supported` | an earlier bad result is still inside the 24-hour window | read the earlier record; it clears by itself |
| no record | the check has been silent for a day or more | as for `-missed`, next |

For `lca-<env>-runner-cutoff-missed`, a run left no record. Run the manual check now, then find out
why:

- Is the rule `lca-<env>-runner-cutoff-schedule` enabled?
- What does the rest of the log group say around the missing time: a crash, a timeout, or nothing?

It clears on the next recorded result, good or bad.

| `reason` for `unknown` | look at |
|---|---|
| `app credentials: …` | `/lca/<env>/github/app-id` and `app-pem` in SSM |
| `installation lookup: HTTP 404` | the App is not installed on the configured repository |
| `HTTP 301`, `302`, `307` | the configured repository was renamed or moved. The check does not follow it; set the new `owner/repo` and redeploy |
| `token mint: HTTP 4xx` | the App is installed but lacks `administration` on that repository |
| `schedule read: HTTP 4xx` | the version is not one GitHub knows, or access was refused; compare with the manual check |
| `HTTP 5xx`, `invalid JSON`, `request failed`, `timed out` | usually GitHub or the network; wait for the next run |
| `… is missing`, `… is not a valid timestamp`, `response is not …` | GitHub's response changed; compare with the manual check and update `src/shared/runner-cutoff.ts` |

**Timing.** A run is due every 12 hours. If it cannot start within about an hour, it is dropped.

`lca-<env>-runner-cutoff` takes the worst result in a rolling 24 hours:

- A bad result alarms within a few minutes of the run.
- It returns to `OK` about 24 hours after the *last* bad result, once a healthy run is in the window.
- It cannot see a single missed run, because the healthy runs on either side share its window.

`lca-<env>-runner-cutoff-missed` fires when 15 hours pass without a result:

- One missed run is enough. The alarm comes 3 to 4 hours after the run was due, and before the next.
- The 15 hours are one 12-hour interval, up to 1 hour of late start, and 2 hours for a slow metric.
- A result recorded by hand restarts the 15 hours. Invoking the λ less than 3 hours before a
  scheduled run can therefore hide that run being missed.
- It returns to `OK` within a few minutes of the next result.

#### Move to a new runner version

The scheduled check keeps watching the old version until step 5, which is what you want while any
image still carries it.

1. Record what is live, for every catalog flavor:
   ```bash
   on_target
   for flavor in $(node -p "require('./microvm/flavors.json').flavors.map(f => f.name).join(' ')"); do
     arn=$(lca_aws ssm get-parameter --name "/lca/$lca_env/config/image-arn-$flavor" \
       --query Parameter.Value --output text)
     lca_aws lambda-microvms get-microvm-image --image-identifier "$arn" \
       --query '[name,latestActiveImageVersion,updatedAt]' --output text
   done
   ```
2. Set `RUNNER_VERSION` to the current
   [`actions/runner` release](https://github.com/actions/runner/releases) in every
   `microvm/Dockerfile.*`, check that `npm run runner:freshness` exits 0, and land it. Keep
   `ARG RUNNER_VERSION=x.y.z` as the first instruction after the file's only `FROM`; the check and the
   Control synth refuse a pin anywhere else.
3. Rebuild every flavor as above and run `npm run flavors:reconcile -- --env <env>`. Confirm that
   each version from step 1 has changed.
4. Run a real job on every catalog label and confirm in its log that it ran on the new agent
   version. The checks go green at the bump, so this is the only proof that the images moved.
5. Redeploy `LCA-Control-<env>` from that commit so the scheduled check watches the new version. Do
   this last: it ends coverage of the old one.

**If the rollout is partial or delayed,** or Control has to be redeployed before step 4 is done, the
scheduled check already watches the new version. Run
`npm run runner:freshness -- --version <old x.y.z>` weekly for every version still published, until
no image carries it.

#### Prove the scheduled check (dev)

The operator runs this once, after the first deploy. It changes no image and needs no production
deploy. It needs a workstation whose `.env.local` pins the dev account and `LCA_DEPLOY_REGION`, with
`LCA_DEPLOY_ENV=dev` and `LCA_RUNNER_CUTOFF_REPO=jsamuel1/LambdaCIActions` (ADR-018/ADR-047).

First [point your shell at dev](#point-your-shell-at-the-environment), and set the address that
should get the alarms:

```bash
alarm_email='you@example.com'
```

**0. Deploy.** Read the diff before you run the second block. Its `RunnerCutoffMonitor` output must be
`jsamuel1/LambdaCIActions`.

```bash
npm ci && npm run build && npm run build:web && on_target dev &&
  npx cdk diff LCA-Control-dev --exclusively --profile "$lca_profile" \
    -c env=dev -c alarmEmail="$alarm_email"
```
```bash
on_target dev &&
  npx cdk deploy LCA-Control-dev --exclusively --profile "$lca_profile" \
    -c env=dev -c alarmEmail="$alarm_email" &&
  deployed_at=$(date +%s) && echo "deployed_at=$deployed_at"
```

Write down the `deployed_at=…` line. Only evidence from after it counts, and you need it again if you
continue in a new shell. (In a new shell, repeat the setup above and then paste that line.) If the dev
pin itself changes, start the drill again: evidence from the old target does not count for the new one.

Repeat any other `-c` flags this environment is normally deployed with, such as `-c rewrite=true`;
the diff shows what leaving one out would undo. That includes `alarmEmail`, on every later deploy.

**1. Subscription.** Click the link in the confirmation email. An unconfirmed address receives
nothing.

```bash
on_target dev
topic=$(lca_aws cloudformation describe-stacks --stack-name LCA-Control-dev \
  --query "Stacks[0].Outputs[?OutputKey=='AlarmTopicArn'].OutputValue" --output text)
lca_aws sns list-subscriptions-by-topic --topic-arn "$topic" \
  --query 'Subscriptions[].[Endpoint,SubscriptionArn]' --output text
```

Expect your address with an ARN, not `PendingConfirmation`.

**2. Scheduled healthy run (real evidence).** Wait for the schedule, up to 12 hours; do not invoke the
λ by hand. On a first deploy both alarms start in `ALARM`, because there is no result yet.

```bash
on_target dev
lca_aws logs filter-log-events --log-group-name /aws/lambda/lca-dev-runner-cutoff \
  --filter-pattern '"runner cutoff check"' --start-time "${deployed_at:?}000" \
  --query 'events[].[timestamp,message]' --output text
```

Expect a record with `"status":"supported"`, `"runnerVersion"` equal to the pin and
`"RunnerCutoffAtRisk":0`. No output means no run since the deploy: keep waiting. Then copy the number
at the start of that record and look up its datapoint and the alarms:

```bash
run_ms=1234567890123
```
```bash
on_target dev
lca_aws cloudwatch get-metric-statistics --namespace LambdaCIActions \
  --metric-name RunnerCutoffAtRisk --dimensions Name=env,Value=dev --statistics Maximum --period 60 \
  --start-time "$(( run_ms / 60000 * 60 - 60 ))" --end-time "$(( run_ms / 60000 * 60 + 120 ))"
lca_aws cloudwatch describe-alarms \
  --alarm-names lca-dev-runner-cutoff lca-dev-runner-cutoff-missed \
  --query 'MetricAlarms[].[AlarmName,StateValue,StateUpdatedTimestamp]' --output text
```

Expect one datapoint with `Maximum` 0.0, and both alarms `OK`. On a first deploy both state times are
after the run. On a redeploy, an alarm that never left `OK` keeps its old time, so the record and the
datapoint are the proof.

**3. Notification (synthetic evidence).** Get approval first: this sends a real alarm. It writes one
false bad sample to the dev metric. That proves the alarm and the email, not the λ, so label it
synthetic wherever you record it. The block writes only if the current pin is still the dev target you
set up, your sign-in is that account, and the alarm there is `OK`.

```bash
unset injected_at
on_target dev &&
  [ "$(lca_aws cloudwatch describe-alarms --alarm-names lca-dev-runner-cutoff \
        --query 'MetricAlarms[0].StateValue' --output text)" = OK ] &&
  now=$(date +%s) &&
  lca_aws cloudwatch put-metric-data --namespace LambdaCIActions \
    --metric-name RunnerCutoffAtRisk --dimensions env=dev --unit Count --value 1 --timestamp "$now" &&
  injected_at=$now && echo "injected_at=$injected_at" || echo "nothing was written" >&2
```

Write down the `injected_at=…` line. This lists only what happened after it:

```bash
on_target dev
lca_aws cloudwatch describe-alarm-history --alarm-name lca-dev-runner-cutoff \
  --start-date "${injected_at:?}" --scan-by TimestampAscending \
  --query 'AlarmHistoryItems[].[Timestamp,HistoryItemType,HistorySummary]' --output text
```

Expect within a few minutes `Alarm updated from OK to ALARM`, then `Successfully executed action`, and
in your inbox an email with the subject `ALARM: "lca-dev-runner-cutoff"` and a later time.
`lca-dev-runner-cutoff-missed` stays `OK`. The sample counts as a result there, so a run missed in the
next 15 hours would be reported late.

**4. Recovery (real evidence).** Do nothing. About 24 hours after `injected_at`, the history command
above also shows `Alarm updated from ALARM to OK`. Confirm that real runs caused it:

```bash
on_target dev
lca_aws logs filter-log-events --log-group-name /aws/lambda/lca-dev-runner-cutoff \
  --filter-pattern '"runner cutoff check"' --start-time "${injected_at:?}000" \
  --query 'events[].[timestamp,message]' --output text
```

Expect `"status":"supported"` in every record since the injection.

When all of this holds, record it and stop the weekly manual run for dev. Keep the command for image
rollouts and for any environment whose scheduled check is off or `unknown`.

### A job that stays queued forever

Symptom: GitHub shows the job `QUEUED` indefinitely, nothing in Provision's logs, no run row.
`shouldClaim` refuses before flavor resolution and GitHub discards ingest's 202, so there is no
error anywhere by design. Diagnose in this order:

1. `npm run flavors:reconcile -- --env <env>` — this is usually the whole answer.
2. Confirm you are querying the **platform's** region, not the workload's. A
   `ParameterNotFound` from the wrong region is indistinguishable from a missing flavor.
3. If the flavor is `ok`, the problem is elsewhere: check the repo is enabled, its mode, the
   runner group (non-default groups are refused), and the workflow's labels.

## Break-glass

**Stop all claiming immediately** (platform-wide, no deploy): point the runner-labels config
at a label nothing uses. Ingest re-reads it from SSM on a **30-second** per-container cache
(`RUNNER_LABELS_TTL_MS` in `src/ingest/handler.ts` — deliberately far below `getParam`'s
5-minute default, because the Settings screen presents a label change as taking effect on the
next delivery), so it takes effect within **~30 s** — warm containers keep using the old value
until their cache entry expires. If you need it to be instant, also zero Provision's
concurrency (below) so nothing launches while the change propagates.
```bash
aws ssm put-parameter --name /lca/<env>/config/runner-labels \
  --value 'lambda-ci-DISABLED' --type String --overwrite
```
If the console is reachable and your numeric GitHub user id is in `config/platform-admins`, the same change is a
**Settings → Runner labels** edit (mandatory impact preview, audited actor + timestamp,
ADR-034). The SSM write above is the break-glass path for when the console is not available.
Adopt-mode repos are **not** covered by that (they claim by hosted label, not by our label) —
set those repos to `mode=off`. If you need to stop the platform launching anything at all
without touching per-repo config, zero Provision's concurrency. Note this does **not** stop
Ingest claiming: claimed jobs keep accumulating in SQS and start launching as soon as the
concurrency is restored (they may exceed GitHub's own job timeout while waiting).
```bash
aws lambda put-function-concurrency --function-name lca-<env>-provision \
  --reserved-concurrent-executions 0     # stop launching; jobs queue in SQS
```
Both are reversible and neither loses run history. Restore by re-setting the parameter /
concurrency to its previous value (see `lib/env-config.ts` for the env's default).

**Terminate a runaway microVM**: the Reaper handles lifetime caps automatically. For a manual
kill, get `microvmId` from the run row and use the `lambda-microvms` CLI (requires the
toolchain floor in [specs/05](specs/05-infrastructure.md) § Toolchain prerequisites).
