# Spec 02 — microVM Runners

Status: **Draft** · Plane: Compute

How LambdaCIActions builds runner images, provisions ephemeral microVMs, boots the GitHub
Actions runner agent, and reaps them. This is the compute engine.

## Contents
- [What is a Lambda microVM here](#what-is-a-lambda-microvm-here)
- [Runner flavors](#runner-flavors)
- [Image build & snapshot pipeline](#image-build--snapshot-pipeline)
- [Runner bootstrap](#runner-bootstrap)
- [Provisioning lifecycle](#provisioning-lifecycle)
- [Reaping & timeouts](#reaping--timeouts)
- [Caching & pre-warming](#caching--pre-warming)
- [Custom flavors (bring-your-own image)](#custom-flavors-bring-your-own-image)
- [Constraints](#constraints)

---

## What is a Lambda microVM here

An ephemeral, snapshot-booted VM (Graviton/arm64) that hosts a **single** GitHub Actions
job then self-terminates. Compared to CodeBuild: faster start (snapshot boot), a real full
OS, VPC-attachable, and per-second billed. Compared to shared Lambda: full VM isolation.

> **API surface** (confirmed; see [ADR-012](../DECISIONS.md)): images are built with
> `create-microvm-image` (Dockerfile → `CREATED` image ARN); a microVM is launched with
> `run-microvm --image-identifier <ARN>` and an optional `--run-hook-payload` (≤16 KB).
> The image implements HTTP **lifecycle hooks** (default `:8080`): `/run` (post-boot,
> gates traffic until 200), `/terminate` (pre-teardown), `/suspend` `/resume` (idle;
> unused for single-use). Teardown is `terminate-microvm`. Per-VM endpoints need a JWE
> from `create-microvm-auth-token`. Quota = total memory of `RUNNING`/`SUSPENDED` VMs
> per region.

Key numbers (from reference + AWS docs, to validate in [ROADMAP](../ROADMAP.md) M1):

- Boot from snapshot: seconds.
- Max lifetime: up to 8h (we cap lower by default).
- Size: e.g. 2 vCPU / 4 GB ≈ \$0.0044/min, per-second billing.
- Arch: **arm64 only**.

> **Sizing (ADR-038)**: only **memory** is requestable, and only at *image build* time —
> `create-microvm-image --resources minimumMemoryInMiB=<memoryMb>` plus
> `--cpu-configurations architecture=ARM_64` (whose sole permitted value is `ARM_64`).
> `run-microvm` has **no** sizing parameter at all, so a VM's shape is fixed by its image, and
> the API exposes **no vCPU knob**. The catalog's `vcpu` is therefore **descriptive** — the
> shape a flavor is intended for, and the tie-break when picking the smallest flavor with a
> capability — not a request. Every vCPU-derived cost figure is an estimate.

## Runner flavors

A **flavor** = a named runner image + resource shape + label. Selected per job from
`runs-on` labels (see [03](03-workflow-ingestion.md)).

| Flavor | Label | Base | vCPU†/Mem | Contents |
|---|---|---|---|---|
| `base` | `lambda-ci` | Ubuntu arm64 + runner agent | 2 / 4 GB | git, curl, common toolchain |
| `docker` | `lambda-ci-docker` | base + dockerd (DinD) | 4 / 8 GB | Docker daemon, buildx. **Privileged** — built with `additionalOsCapabilities=ALL` + root entrypoint (ADR-020) |
| `node` | `lambda-ci-node` | base + Node LTS + pnpm | 2 / 4 GB | Node, package managers; tool-cache prebaked; Playwright Chromium+WebKit host libs (ADR-062) |
| `python` | `lambda-ci-python` | base + CPython 3.12 | 2 / 4 GB | Python + pip; tool-cache prebaked |
| `java` | `lambda-ci-java` | base + Temurin JDK 21 LTS | 2 / 8 GB | JDK, `JAVA_HOME` set; tool-cache prebaked |
| `go` | `lambda-ci-go` | base + pinned Go | 2 / 4 GB | Go + cgo C toolchain; tool-cache prebaked |
| `rust` | `lambda-ci-rust` | base + pinned Rust stable | 4 / 8 GB | rustc/cargo/clippy/rustfmt via rustup |
| `custom-*` | per-installation | operator-supplied image | configurable | operator-specified; **implemented** — must pass an ADR-041 smoke run before it is routable (ADR-040/041) |

† descriptive only — see the sizing note above.

The standard language set is deliberately **one toolchain per flavor** (ADR-039): a combined
"kitchen sink" image would make every job pay every toolchain's snapshot cost. `dotnet` is
intentionally **not** shipped — it is the largest candidate with no verified consumer; it
belongs on the custom-flavor path until a real workload justifies it.

Flavors are defined once globally; a repo may **override** the mapping (e.g. `ubuntu-latest`
→ `node`) or an operator may register a `custom-*` image for their installation. The
built-in catalog is `microvm/flavors.json`, compiled into the Lambdas at build time; custom
flavors live in the shared table and are **merged over** the built-in set, which always wins
a name collision (ADR-040). Per-repo label mapping is stored in DynamoDB `FlavorMap`.

### Prebaked runner tool cache

The wall-clock win for a language flavor is not the runtime binary — it is skipping the
`setup-*` download. Each tool-cache flavor installs its toolchain into the layout
`@actions/tool-cache` `find()` expects, so `actions/setup-node@v4`, `actions/setup-python@v5`,
`actions/setup-java@v4` and `actions/setup-go` resolve from cache:

```
${RUNNER_TOOL_CACHE}/<toolName>/<version>/<arch>/      # the toolchain
${RUNNER_TOOL_CACHE}/<toolName>/<version>/<arch>.complete   # SIBLING marker file
```

Three details are load-bearing, and each is pinned by `test/image-content.test.mjs`:

1. **`RUNNER_TOOL_CACHE` must be set explicitly** in the image. A self-hosted runner does
   *not* default to `/opt/hostedtoolcache`: `actions/runner` resolves `RUNNER_TOOL_CACHE ??
   RUNNER_TOOLSDIRECTORY ?? AGENT_TOOLSDIRECTORY ?? agent.ToolsDirectory` and otherwise falls
   back to `_work/_tool`. Unset, the prebaked cache sits in a directory the agent never reads.
2. **The `.complete` marker is a sibling of the arch directory**, not a file inside it.
   Without it `find()` returns empty and every job re-downloads — silently, at full speed,
   with no error.
3. **`toolName` is a case-sensitive path**: `Python` (capitalized), `node`, `go`, and
   `Java_<distribution>_<packageType>`. For `distribution: temurin` that is
   **`Java_Temurin-Hotspot_jdk`**, NOT `Java_temurin_jdk`: `<distribution>` is the installer
   class's own name (`super(`Temurin-${jvmImpl}`, ...)`, jvmImpl defaults to `hotspot`), not the
   `distribution:` workflow input. Baking the input's spelling is a silent miss — observed live
   on `lca-dev-java` (run 31261348449), where setup-java logged `Trying to download...` and
   installed to `Java_Temurin-Hotspot_jdk/21.0.12-8.0.LTS/arm64` while the baked entry sat
   unused. The Java version directory stores `21.0.12+8` as `21.0.12-8`, because a `+` in
   `JAVA_HOME` breaks some toolchains; `findInToolcache` maps it back with `replace('-', '+')`,
   so `java-version: '21'` resolves to it.

The `python` flavor installs via the **upstream `setup.sh`** shipped inside the
`actions/python-versions` tarball — the same artifact `setup-python` downloads — rather than
reimplementing the layout, symlinks and marker by hand.

`rust` has **no** tool-cache entry on purpose: there is no first-party `setup-rust` that reads
the runner tool cache; the ecosystem standard (`dtolnay/rust-toolchain`) drives **rustup**,
which manages its own store. That flavor bakes rustup + the pinned toolchain onto `PATH`
instead. Both `RUSTUP_HOME` (`/opt/rust/rustup`) and `CARGO_HOME` must be **writable by the
runner user**: `dtolnay/rust-toolchain` runs `rustup toolchain install` + `rustup default`,
which write `toolchains/` and `settings.toml` under `RUSTUP_HOME`, and cargo writes the
registry index and crate cache under `CARGO_HOME` (root-owned, every dependency fetch fails
with `Permission denied (os error 13)`). `RUSTUP_HOME` is therefore chowned to the runner and
`CARGO_HOME` is repointed at `/home/runner/.cargo` at runtime. The microVM is single-use and
runs exactly one job, so there is no later job for a compromised one to poison.

The `go` flavor deliberately does **not** export a global `GOROOT`. `actions/setup-go` sets
`GOROOT` only for Go < 1.9; otherwise it just adds the cache entry's `bin` to `PATH`. A baked
`GOROOT` would survive the action and win, driving a job's chosen `go` binary against the
baked version's stdlib — so only the toolchain's `bin` goes on `PATH`, and each `go` derives
its own `GOROOT`. `JAVA_HOME` is safe to bake by contrast: `setup-java` `exportVariable`s it.

The `node`, `python`, `go` and `rust` flavors also carry a **C toolchain**
(`build-essential`). A prebaked runtime does not make a job self-sufficient: an `npm ci` that
falls through to **node-gyp** (npm's path whenever a dependency ships no prebuilt binary for the
platform — and arm64 is where prebuilds are most often absent), a `pip install` of a source-only
sdist (arm64 wheels are still missing for plenty of packages), a `go build` touching cgo, and
every `cargo` link step all shell out to a compiler the shared apt line does not provide.
Verified in a container: that line yields no `gcc`/`cc`/`g++`/`make`/`ld` (only `python3`, which
node-gyp also needs). Without it the failure lands mid-job (`command 'gcc' failed: No such file
or directory`, or `gyp ERR! ... not found: make`) after the download has already been paid.
`base`/`java`/`docker` deliberately skip it — `base` carries no language runtime to compile
against, Temurin builds consume published JARs, and a docker job compiles inside its own
container; it is ~200 MB of snapshot each. The prebuilt CPython ships its own headers, so no
`python3-dev` is needed on top.

Toolchain versions are **pinned** in each Dockerfile so rebuilds are reproducible — which
makes them a patch-day obligation: a stale pin ages silently.

## Image build & snapshot pipeline

Mirrors the reference's staged approach, generalized to a flavor catalog.

```
microvm/
  Dockerfile.base        # base flavor
  Dockerfile.docker      # DinD flavor
  Dockerfile.node        # node flavor
  Dockerfile.python      # python flavor
  Dockerfile.java        # java flavor
  Dockerfile.go          # go flavor
  Dockerfile.rust        # rust flavor
  bootstrap/             # runner bootstrap scripts (shared)
  flavors.json           # flavor catalog: name, dockerfile, size, arch, label
scripts/build-images.ts  # build + snapshot + publish ARNs
```

Each `Dockerfile.<flavor>` is **self-contained** — `create-microvm-image` builds a snapshot
from a single staged `Dockerfile` in an uploaded context, not from a registry base image, so a
flavor cannot `FROM` the base flavor. The base layers are duplicated in each file and
`test/image-content.test.mjs` guards that they stay consistent (identical runner agent
version, run-hook wiring, arm64-only artifacts).

Build steps (per flavor):

1. Stage the flavor's `Dockerfile.<flavor>` as the build `Dockerfile`; zip `microvm/`.
2. Upload to the microVM **code bucket**.
3. Trigger microVM image build → snapshot, requesting the catalog's memory floor
   (`--resources minimumMemoryInMiB`) and `--cpu-configurations architecture=ARM_64`, plus
   `--additional-os-capabilities` for flavors that declare `osCapabilities` (ADR-020/038).
4. Poll to completion; prune old image versions (keep last N).
5. Write the resulting **image ARN** to config (SSM/DynamoDB): `MICROVM_IMAGE_ARN_<FLAVOR>`.

Because image ARNs must exist before the orchestrator can launch runners, deploy is
**phased** (see [05-infrastructure](05-infrastructure.md)): infra → build images → deploy orchestrator.

## Runner bootstrap

Baked into the image as a **run-hook HTTP server** (default `:8080`), not a plain boot
script — this matches the real `run-microvm` contract (see [ADR-012](../DECISIONS.md)).
Provision λ passes the JIT config + job metadata as the `--run-hook-payload` JSON; Lambda
delivers it to `POST /run` after the snapshot boots.

```
POST /run   { ref, region, broker, token }  (≤ 4 KB payload — JIT config by reference, ADR-016)
  ├─ resolve ref → { jitConfig, runId, jobId, … } by invoking the hook broker λ with the
  │  run's capability token (ADR-021 — the VM holds no DynamoDB permission)
  ├─ (flavor pre-run hook, if present: ${RUNNER_DIR}/pre-run.sh — docker flavor starts dockerd)
  ├─ cd /opt/actions-runner
  ├─ ./run.sh --jitconfig <jitConfig>     # runs exactly ONE job, then exits
  │    (when the entrypoint is root: setpriv --reuid/--regid/--init-groups runner)
  ├─ return 200 quickly so Lambda un-gates traffic; run the job in the background
  └─ on agent exit → ask the broker to terminate this VM; the broker reads `microvmId`
     off the run row (Provision stamped it post-launch, ADR-019) and calls
     `terminate-microvm`; Reaper backstops

POST /terminate   # fires pre-teardown; best-effort final status report
```

- The image declares `microvmHooks.run` with **`runTimeoutInSeconds: 60`** — the API maximum
  for that field (`MicrovmHooksRunTimeoutInSecondsInteger`: min 1, max 60; the image hooks'
  `readyTimeoutInSeconds` is a different shape and allows up to 3600 s). The hook's boot broker
  call is therefore bounded at **15 s per invoke × 2 attempts** (2 s backoff, 32 s worst case),
  so the retry budget fits the deadline with room for another full-length attempt. Both numbers
  are sized for a **cold `aws` CLI** in a snapshot-resumed guest, which is the dominant cost —
  not the broker ([ADR-028](../DECISIONS.md); the original 6 s/30 s pair left zero retry margin
  in live measurement, and the 60 s cap means the deadline cannot be raised to buy margin
  instead). The `ready` **image** hook pre-warms the CLI before the snapshot is captured, so a
  healthy boot resolves on attempt 1 and the raised bound is unused headroom. The warmup passes
  an explicit region (without one the CLI exits at `NoRegion` before the expensive
  endpoint/HTTP work) and logs `warmed` — whether it actually reached the connect attempt —
  alongside its duration. It cannot warm the credential/SigV4 path (no role in the build
  guest), which is part of why the boot bound stays generous. Every broker attempt logs its
  measured `ms`.

- There is **no in-guest id source** for the VM's own `microvmId` (no metadata file, no
  env var — verified from live runs, ADR-019). Self-terminate therefore goes through the
  hook broker, which reads the id off the run row keyed by the same `ref` the VM's
  capability token is bound to (ADR-021). The VM never sees any `microvmId`.

- JIT config is **single-use** (see [01](01-github-app.md)); it arrives in the payload,
  never in surviving env/user-data, and nothing long-lived lands on disk.
- The hook emits lifecycle signals (`booted`, `running`, `job_done`) so the UI shows live
  status without polling GitHub.
- The `docker` flavor runs its **pre-run hook** (`${RUNNER_DIR}/pre-run.sh`) before the
  agent: it mounts cgroup2 and starts `dockerd`, then the run-hook drops root → `runner`
  with `setpriv`. That flavor is the only one built with `additionalOsCapabilities=ALL`
  and the only one whose entrypoint stays root — a default microVM has an empty capability
  set, a read-only `/sys` and no writable cgroup hierarchy, so a rootful daemon cannot
  start, and in-guest `sudo` can never escalate (`NoNewPrivs: 1`). See **ADR-020** and
  `docs/VERIFY-M3.md`. Cold `dockerd` init measures ~40 s on Graviton (the vCPU count is not
  established — the API exposes no vCPU request, see ADR-038).

## Provisioning lifecycle

Owned by **Provision λ** (SQS consumer):

```
receive msg {installation_id, repo_id, run_id, job_id, labels}
  ├─ dedupe on (repo_id, run_id, job_id)            # idempotency
  ├─ resolve flavor  → image ARN                     # FlavorMap + flavors.json
  ├─ mint installation token → JIT config            # GitHub App (01)
  ├─ run-microvm(--image-identifier <ARN>,           # no VM tags on GA API (ADR-015)
  │              --run-hook-payload <JSON ref>)        # ≤ 4 KB — by reference (ADR-016)
  ├─ stamp Run.microvmId (unconditional, ADR-019)     # hook readback + Reaper correlation
  ├─ write Run: status=provisioning → running
  └─ on launch error → throw → SQS retry → DLQ; Run=failed(reason)
```

State machine: `queued → provisioning → running → completed | failed | timed_out`.
Transitions written to DynamoDB `Run` rows for the UI.

### `running` means "a microVM launched for this job", not "this job started" (ADR-054)

`generate-jitconfig` mints a **runner**, not a job assignment. GitHub matches a runner to a job by
**labels only** and then dispatches whichever queued job it likes to the next runner that appears.
So with several identically-labelled jobs queued, the runner minted for job A can be handed job B.
One VM still drains one job (throughput is unaffected), but the row stamped `running` above may
belong to a job that never started — while the job that ran carries no `microvmId`, no `flavor` and
no cost.

Every later `workflow_job` delivery echoes assigned runner name. Name shape locates intended ids,
but exact persisted mint evidence authenticates it: repo admins can create arbitrary runner names,
so an `lca-*` lookalike is ignored. Provision reserves exact name on run row before launch (plus JIT
side-store copy for early-webhook races). Ingest repairs verified mismatches on `in_progress`
(timely) and `completed` (backstop):

```
workflow_job in_progress|completed  {run_id, job_id, runner_name}
  ├─ classifyAssignment(runner_name)          # locate candidate intended row
  ├─ verify exact name against JIT/run-row mint evidence
  └─ if verified misattribution:
       ├─ ensure a row exists for the job that RAN
       ├─ credit destination from immutable launch facts
       └─ only after credit, release false source ownership → queued
             guarded on ran + launched VM evidence and absence of a real assignment
             REMOVE microvmId; KEEP provisionedMicrovmId for self-terminate
  then: ordinary status transition
```

Two identity families move together: `microvmId` / `flavor` / `runningAt` describe VM that ran
this job; `provisionedMicrovmId` / `provisionedFlavor` / `provisionedImageVersion` / `provisionedAt` describe VM launched under
this row's ref. Brokered self-terminate resolves provisioned id. Provision's late stamp/status and
stale SQS redelivery are fenced once assignment evidence exists. Reassignment chains can therefore
record both directions without erasing genuine assigned compute; audit-only history is separate
from current `reassignedTo` release state.

This and the reconciler's requeue (ADR-063) are the only backwards run transitions in the platform,
and both are evidence-driven: here the delivery proves the job never started (GitHub still lists it
queued, `runner_name: ""`), so `queued` is the true state. No new status is introduced. The
**queue** is repaired separately: the Reaper's queue reconciler (ADR-063, § Reaping below)
re-provisions a released job that no later runner picks up; only past its per-job cap does the
row's `reason` fall back to asking for a manual cancel + re-run.

## Reaping & timeouts

- **Per-runner cap**: `MAX_RUNNER_LIFETIME` (default well under 8h) enforced by the runner itself and by the Reaper.
- **Reaper λ** (EventBridge schedule): lists live microVMs (no tags on the GA API — correlates by the run store's persisted `microvmId`, ADR-015; TERMINATED/TERMINATING entries the listing still shows are filtered out of the live set, ADR-063); terminates any past cap; closes `Run` rows with no live microVM (`timed_out`/`orphaned`). Backstop only — the primary teardown is the hook's self-terminate (ADR-019). The same tick releases custom-flavor validation claims whose lease expired (a smoke run that wrote no verdict) back to `pending` with a durable restart marker, and (re)sends any owed validation run no claim has taken up yet — so a refused or dropped invoke is retried on a later tick. Capped at 3 consecutive automatic recoveries of runs that died, and 3 accepted sends that never started a run; past either cap the row stays `pending` with a reason asking for a re-validate (ADR-041).
- **Queue reconciler** (ADR-063): the same tick re-provisions **stranded queued jobs** — ingest is webhook-one-shot, so a job whose microVM died without taking it (or whose runner GitHub handed to another job, ADR-061) would otherwise stay queued at GitHub forever. Candidates are run rows in `queued`/`timed_out` (never `failed` — those are deterministic refusals) past `REQUEUE_GRACE_MS` (default 10 min) with none of their VMs live; each is confirmed still `queued` via `GET /actions/jobs/{job_id}` (App installation token), then reset by one guarded write (launch identity, `reassignedTo`, terminal `ttl` cleared; `requeuedAt`/`requeueCount` stamped) and re-enqueued onto the ordinary provisioning queue under Ingest's dedupe key. Capped at 5 replacements per sweep (`MAX_REQUEUES_PER_SWEEP`) and 3 per job ever; installations take turns within the cap, and a GitHub failure for one leaves the others' turns unchanged; a job GitHub does not list as queued rests for an hour (`notQueuedAt`), and rows not checked before come first; each emits `RequeuedJobs`. Past the per-job cap the 45-minute close below is final and cancel + re-run is the manual remedy.
- **Stuck-queue signal**: `Run` in `provisioning` beyond threshold ⇒ UI health warning (likely a quota wall — see [05](05-infrastructure.md)).
- **Released after a microVM reassignment** (ADR-054): current `reassignedTo` release state while `queued`/`provisioning` is waiting on GitHub, not capacity. Normally recovered by the queue reconciler at ~10 min; the 45m close (anchored to immutable `reassignedAt`, not later metadata writes) remains the last backstop. Audit-only chain history cannot trigger this branch.

## Caching & pre-warming

The biggest reference win was baking dependencies into the snapshot:

- Pre-install language toolchains, common CLIs, and **Docker layers** into the flavor image → saves minutes/build.
- Populate the **runner tool cache** so `setup-*` actions short-circuit rather than downloading a toolchain the image already has (see § Prebaked runner tool cache).
- Optional job-level cache: mount an EFS/S3-backed cache dir for package managers (Phase 3).
- Warm pool intentionally out of scope for v1 (single-use only); revisit if boot latency proves painful.

## Custom flavors (bring-your-own image)

> **Status: implemented.** Registration, storage, installation-scoped resolution, claim-time label
> resolution, every routability *refusal*, the smoke-run λ and the console surface are all shipped —
> see ADR-040/041 for the exact seams. A flavor becomes routable only by passing a smoke run, and the
> λ that performs one (`src/flavorval/handler.ts`, deployed by ControlStack as
> `lca-<env>-flavorval`) is what makes `valid` reachable. Registration reports whether validation
> could be started; when the λ is not deployed in an environment the flavor stays `pending` and is
> not routable, which remains the safe direction.

An operator may register a `custom-*` flavor for their own installation (ADR-040):
`POST /api/flavors?installation=<id>`, stored as a per-installation row in the shared table
(`pk=INSTALL#<id>`, `sk=FLAVOR#<name>`), since the static JSON is compiled into the Lambdas and stays
read-only. Resolution composes `builtin ++ custom` through the single seam
`src/shared/flavor-catalog.ts`; built-in names always win, and a custom flavor that collides with one
(on **name or label**) is rejected at registration rather than silently shadowing (or being shadowed
by) it. Custom flavors are visible only to their own installation — a cross-tenant read is not
"denied" but unaddressable, because the scope is the partition key. Requested memory is
bounds-checked (against a fixed sanity ceiling today — the region's live microVM quota is not yet
read) and the derived per-minute rate is surfaced before save via a no-write preview
endpoint; per ADR-038 that rate is an **estimate** for the requested shape and `vcpu` is descriptive,
so a description advertising a vCPU shape is refused.

The image must be **named for the installation that uses it** (ADR-069): `lca-<installationId>-<name>`,
for example `lca-12345678-gpu-builder`. Registration, preview and repoint refuse any other name, the
static gate checks it again, and so do catalog composition and every launch. A `valid` flavor whose
image has another name is shown as not routable, with the reason. To bring such a flavor back, build
the image again under the right name and repoint the flavor to it.

A custom flavor is **not routable until it has demonstrably run a job** (ADR-041):
`pending → validating → valid | invalid(reason)`, and only `valid` flavors are selectable in a
`FlavorMap`/`defaultFlavor` or resolvable from a label. Transitions are enforced in the DynamoDB
condition expression, so only one run can win `pending → validating` and a stale verdict cannot
overwrite a newer one — and non-`valid` is refused in three independent places (catalog composition,
config validation, and immediately before launch, since resolution and launch are separate reads).
Validation is (1) static checks — arm64, image ARN resolves and is readable by the provisioner,
capabilities drawn from the closed vocabulary (`docker`, `node`, `python`, `java`, `go`, `rust`),
memory bounds-checked. The image probe (`getMicroVMImageState`) runs here, inside the validation λ;
the console's pre-save preview deliberately probes nothing, so a preview pass is explicitly not
validation. The memory bound is a fixed sanity ceiling rather than the region's live microVM quota:
nothing reads that quota yet, so an obvious typo is caught but a request that merely exceeds the
account's real headroom is not (ADR-040). And (2) a **smoke run**: one microVM launched from the
image with a synthetic JIT-registered runner — minted with **only** a one-shot nonce label, outside
the `lambda-ci*` namespace, so it can neither be claimed by ingest nor take a real queued job — which
must register, execute a trivial dispatched job, and self-terminate through the hook broker. The
dispatched run is identified by that **nonce**, not by dispatch time: `workflow_dispatch` returns no
run id, so a candidate is confirmed by the nonce appearing in its job's resolved `runs-on` labels, or
by the minted runner name having served it. A timestamp window alone would let a concurrent or manual
dispatch of the same workflow lend a green conclusion to an image that never ran anything. All
three are positively observed; a `success` conclusion alone is not sufficient, because an image that
runs jobs but never self-terminates leaks a VM per job until the Reaper's cap. Static checks alone
are not sufficient evidence either: the `docker` flavor built fine, published its ARN and routed
correctly while failing *every* job because nothing could start `dockerd` (ADR-019/020) — which is
why a static pass is never reported as validation. A fault in the orchestration itself (a GitHub
5xx, a throttle, the λ losing its budget) returns the flavor to `pending`, never to terminal
`invalid`: that verdict is reserved for evidence about the image. Re-validation is automatic when the
image ARN changes (atomically repointing and resetting to `pending`) and manually triggerable from
the console.

Custom labels are deliberately **not** added to `/lca/<env>/config/runner-labels`: that parameter is
environment-scoped while a custom flavor is per-installation, so seeding it would let one
installation's label be claimed for another's jobs and routed to the wrong image. Ingest resolves
custom labels against the job's own installation at claim time instead, gated on the job carrying a
`lambda-ci-custom-*` label so installations using only built-ins pay nothing, and failing closed so
a job whose flavor cannot be confirmed stays runnable on GitHub-hosted.

## Constraints

- **arm64 only** — native x86 deps need arm64 builds or (slow) emulation. Flag at ingestion.
- **No runner reuse** — clean isolation, but every job pays boot; mitigated by snapshots.
- **Quota-bound concurrency** — request microVM quota increases early.
- **Snapshot storage** — small fixed monthly cost per flavor image; prune old versions.
