# M1 deploy runbook — one microVM runs one job

The phased deploy for ROADMAP **M1** (ADR-011). Bootstraps the control + compute plane for
a single test repo. `<env>` is `dev` unless noted; region `us-west-2` or `us-east-1`
(default quota → ~256 concurrent @4 GB, no increase needed).

Prereqs: Node ≥ 24.15.0, a GitHub account/org you can install an App on, and an **AWS CLI
that has the `lambda-microvms` service** (GA API `2025-09-09`, a separate namespace from
`aws lambda`). That means **AWS CLI ≥ 2.35.17** — the Amazon Linux 2023 `awscli-2` dnf
package (2.33.15) is too old and the image-build phase will fail. Check + install:

```sh
aws --version                                   # want ≥ 2.35.17
aws lambda-microvms help >/dev/null && echo OK   # must succeed
# if too old, install the standalone v2 to a user prefix (no root):
curl -sL https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip -o /tmp/awscliv2.zip
unzip -q /tmp/awscliv2.zip -d /tmp/awscli-install
/tmp/awscli-install/aws/install --install-dir "$HOME/.local/aws-cli" --bin-dir "$HOME/.local/bin" --update
export PATH="$HOME/.local/bin:$PATH"
```
Any boto3/botocore used alongside must be ≥ 1.43.44. Full matrix: `docs/specs/05-infrastructure.md` § Toolchain prerequisites.

```sh
npm install
npm run build          # tsc → dist/
npm test               # builds + runs unit tests
```

## Phase -1 — pin the deploy target (ADR-018)

Every deploy-touching command (cdk deploy/diff, `build:images`, `app:create`) refuses to
run without a `.env.local` pinning the target account + region — and refuses if your
credentials resolve to a different account:

```sh
cp .env.local.example .env.local
# edit: LCA_DEPLOY_ACCOUNT=<12-digit account>  LCA_DEPLOY_REGION=us-west-2
#       (optional) AWS_PROFILE=<profile to use when the shell doesn't set one>
```

`.env.local` is gitignored — never commit it. If you pass `--region`/`-c region`
anywhere, it must match the pin (or just omit it — the pin wins). Each git worktree needs
its own copy.

Two credential traps make the pin check refuse a deploy. Both fail closed — the guards
compare the *resolved* account (`CDK_DEFAULT_ACCOUNT` in `bin/lca.ts`, `sts
get-caller-identity` in `assertDeployTarget`) against the pin, so a wrong-account shell can
never deploy silently; it just blocks you:

- **Ambient `AWS_*` env vars beat `AWS_PROFILE`.** A shell carrying
  `AWS_ACCESS_KEY_ID`/`AWS_SESSION_TOKEN` for another account resolves to that account and
  the deploy refuses with `Deploy-target mismatch`. Unset them (`unset AWS_ACCESS_KEY_ID
  AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_CREDENTIAL_EXPIRATION`) rather than editing
  the pin.
- **Stale static credentials in `~/.aws/credentials` shadow a `credential_process`** in
  `~/.aws/config` under the same profile name, so `sts get-caller-identity` returns
  `ExpiredToken` even though the helper works. `ada credentials update … --once` rewrites
  the entries and fixes it.

Credential-less `cdk synth` and `--dry-run` are exempt from the pin check (the CI path).

## Phase 0 — secrets (out-of-band, ADR-008)

The webhook secret + App PEM are SecureStrings that CloudFormation can't create. The
GitHub App bootstrap script (phase 3) writes them. Nothing to do here yet — just know CDK
only *references* `/lca/<env>/github/*`.

Also seed the claimed-labels config the Ingest λ reads. This is the **claim allowlist**:
`shouldClaim` (`src/ingest/filter.ts`) drops any `workflow_job` whose `runs-on` contains none
of these labels, *before* flavor resolution runs. A flavor label that is missing here is a
silent dead end — the job is acked 202 `claimed:false`, no runner is ever provisioned, and the
job just sits queued on GitHub with no error anywhere.

Seed **exactly one label, `lambda-ci`** — and nothing else. The parameter has to exist before
phase 2, because `build:images` appends to it and deliberately will not create it (creating it
from one flavor would drop everything else an operator had seeded):

```sh
aws ssm put-parameter --name /lca/dev/config/runner-labels \
  --type String --overwrite --region us-west-2 \
  --value 'lambda-ci'
```

**Do not pre-seed a label for a flavor you have not built** (ADR-049). It is not a harmless
head start: ingest would CLAIM those jobs and then fail in provisioning, and a claimed job has
already lost its GitHub-hosted fallback — strictly worse than staying queued. From phase 2 on,
`build:images` adds each label itself, only after that flavor's image verifies.

That rule makes this one-label seed look like an exception, so be clear about why it is not a
precedent to generalise from: on a **fresh** environment there is no ingest λ yet. The webhook
endpoint and the GitHub App do not exist until phase 3, so between phase 0 and phase 2 there is
nothing that can claim a job and no repo that could send one. The bootstrap value is inert until
long after phase 2 has built the base image behind it. On a **live** environment that reasoning
is gone — every label in this parameter is claimable the moment it is written, so never add one
by hand for a flavor that is not already built. Use `npm run build:images -- --flavor <name>`
(or `--publish-label-only` for an image that already verified), which enforces the ordering.

The full set, for reference — **not** a value to seed (`test/filter.test.mjs` pins this list
against the catalog, so a new flavor fails there rather than in a queued-forever job):

```
lambda-ci,lambda-ci-node,lambda-ci-python,lambda-ci-java,lambda-ci-go,lambda-ci-rust,lambda-ci-docker
```

Add any non-LCA label you intend to claim via a repo `FlavorMap` (e.g. `ubuntu-latest`) to
this parameter by hand — the map is consulted during *resolution*, which the claim gate runs
before. `build:images` is append-only and preserves such labels.

Check the result at any time with `npm run flavors:reconcile` (ADR-049), which compares the
catalog against the live allowlist, the `image-arn-*` parameters and the real image state, and
exits non-zero on drift.

## Phase 1 — infra (image build bucket + role)

```sh
npx cdk deploy LCA-Image-dev -c env=dev -c region=us-west-2
```

Publishes `/lca/dev/config/image-code-bucket` to SSM. No orchestrator yet (image ARNs
don't exist).

## Phase 2 — build the microVM images

Per flavor: stages `microvm/Dockerfile.<flavor>`, zips the context, uploads it, runs
`create-microvm-image` (or `update-microvm-image` when it already exists), polls to
`CREATED`/`UPDATED`, publishes the image ARN to `/lca/dev/config/image-arn-<flavor>`, **and
only then** adds the flavor's label to `/lca/dev/config/runner-labels`.

```sh
# whole catalog
npm run build:images -- --env dev --region us-west-2
# one flavor (the normal way to add or rebuild one)
npm run build:images -- --env dev --region us-west-2 --flavor python
# preview only:
npm run build:images -- --env dev --region us-west-2 --dry-run
```

**Image first, label second is enforced (ADR-049).** The script refuses to add a label whose
image is not in a usable state, because the two intermediate states are not symmetric: an
image with no label leaves the job queued and still runnable by a GitHub-hosted runner, while
a label with no image makes ingest *claim* the job and then fail in provisioning, with the
fallback already given away.

Pruning old versions briefly puts the image back into `UPDATING`; the script waits up to 5
minutes for it to clear. If that wait times out, the image is built and its ARN is published, so
do not rebuild: once it reads `UPDATED`, run the same command with `--flavor <name>
--publish-label-only`, then build any flavors the run had not reached.

Other flags:

| flag | effect |
|---|---|
| `--flavor <name>` | build/rebuild one flavor |
| `--all` | explicit whole catalog (the default) |
| `--rebuild` | intent marker for a patch-day rebuild; repoints the ARN after the new version verifies and leaves the label in place |
| `--skip-label` | publish the ARN but do not advertise the flavor yet (leaves `label_missing` drift) |
| `--publish-label-only` | no build: verify an already-published image and add its label |
| `--force-unquiesced` | override the quiesce refusal below. For a VM wedged non-terminal with every writer already frozen by hand |

**The quiesce gate is enforced, not advisory.** Before staging or uploading anything, the
script enumerates **all pages** of non-terminated microVMs and refuses if any exist — replacing
an image that a resuming VM boots from fails `/run` rather than running degraded (see the freeze
gate below). `--publish-label-only` is exempt: it writes one label and touches no image, so it
cannot skew a running VM. `--dry-run` is exempt because it calls nothing.

Confirm afterwards:

```sh
npm run flavors:reconcile -- --env dev
```

**arm64 only** (AGENTS.md / ADR-007) — the base image + runner tarball are Graviton.

The run-hook payload contract is baked into the image, so on any change to it the image and
the control plane must move together (ADR-021 replaced `table` with `broker` + `token`): on
an existing env, rebuild the images in the same window as the Phase 3 deploy, with no
in-flight jobs. A version-skewed pair fails `/run` (400) instead of running degraded.

The freeze gate is "zero non-`TERMINATED` microVMs", `build:images` enforces it itself, and it
has one sharp edge:
`list-microvms` paginates (page 1 caps at 10) and the CLI evaluates `--query` **per page**,
printing one result per page. A first-page-only read can call the window quiet while a live
VM sits on page 2, so filter for the non-terminated set and read every page:

```sh
aws lambda-microvms list-microvms --region us-west-2 \
  --query 'items[?state!=`TERMINATED`].microvmId' --output text   # expect empty, ALL pages
```

Observation alone is not a freeze if anything else can queue work. This repo dogfoods its
own runners (`.github/workflows/ci.yml`), so a PR merged mid-window strands its jobs —
pause the other writers (agents, merge queues) for the duration, don't just check that it
looks idle. Recovery from a skewed job is `gh run cancel` + `gh run rerun` once both planes
agree; see [`VERIFY-DEPLOY-ADR021-M4.md`](VERIFY-DEPLOY-ADR021-M4.md) for a window that was
hit and failed closed.

## Phase 3 — orchestrator + GitHub App

Deploy the control plane, then register the App against the now-live webhook URL.

```sh
npx cdk deploy LCA-Control-dev -c env=dev -c region=us-west-2
# note the WebhookUrl output, e.g. https://<id>.execute-api.us-west-2.amazonaws.com/webhook
```

Register the App (one interactive browser click — the manifest flow can't be headless;
see scripts/README.md). This writes `app-id` / `app-pem` / `webhook-secret` to SSM:

```sh
node scripts/create-github-app.mjs \
  --console-url https://example.com \
  --webhook-url https://<id>.execute-api.us-west-2.amazonaws.com/webhook \
  --env dev --region us-west-2
```

`--console-url` is only the App's homepage link, not the OAuth callback (that is registered
in [DEPLOY-M4](DEPLOY-M4.md) Phase 4). If you already know the console's vanity hostname
([ADR-036](DECISIONS.md#adr-036) — it is config, so it is knowable before any console
resource exists), pass it here so the App never advertises a placeholder.

Install the App on the test repo (the script prints the exact URL).

## Verify (M1 exit criterion)

1. In the test repo, add a workflow job with `runs-on: lambda-ci`.
2. Push / trigger it → GitHub sends `workflow_job=queued` → Ingest λ (HMAC ✓, label ✓) →
   SQS → Provision λ mints a JIT config and `run-microvm`s the base image.
3. The microVM's `/run` hook launches the runner; the job runs and reports success in
   GitHub; the VM self-terminates.

Capture boot latency, job duration, and per-job cost (2nd M1 exit criterion) from the
Provision λ logs + CloudWatch runner log stream.

## Teardown (dev)

```sh
npx cdk destroy LCA-Control-dev LCA-Image-dev -c env=dev -c region=us-west-2
# then delete built images + SSM params if fully resetting:
#   aws lambda-microvms delete-microvm-image --image-identifier <arn>
#   aws ssm delete-parameters --names /lca/dev/config/image-arn-base ...
```
