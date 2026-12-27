// Unit tests for the microVM image content contract (flavor Dockerfiles + bootstrap hooks).
//
// The docker flavor's daemon can only start because run-hook.mjs executes
// ${RUNNER_DIR}/pre-run.sh before the runner agent, and Dockerfile.docker bakes
// bootstrap/pre-run.docker.sh in at that path. M3 verification found this missing (jobs
// failed with "dial unix /var/run/docker.sock: no such file or directory"), so pin the wiring.
//
// Run: node --test test/   (or: npm test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPinnedRunnerVersion } from '../src/shared/runner-cutoff.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MICROVM = path.join(REPO_ROOT, 'microvm');
const read = (p) => fs.readFileSync(path.join(MICROVM, p), 'utf8');

test('run-hook runs ${RUNNER_DIR}/pre-run.sh before the runner agent', () => {
  const hook = instructions('bootstrap/run-hook.mjs');
  assert.match(hook, /\$\{RUNNER_DIR\}\/pre-run\.sh/);
  // The hook must be invoked before run.sh --jitconfig is spawned.
  assert.ok(
    hook.indexOf('pre-run.sh') < hook.indexOf("'--jitconfig'"),
    'pre-run hook must be executed before the runner agent is spawned',
  );
});

test('docker flavor bakes the dockerd pre-run hook in at pre-run.sh', () => {
  const df = instructions('Dockerfile.docker');
  assert.match(df, /COPY bootstrap\/pre-run\.docker\.sh \$\{RUNNER_DIR\}\/pre-run\.sh/);
  assert.match(df, /chmod 0755 \$\{RUNNER_DIR\}\/pre-run\.sh/);
});

test('the dockerd pre-run hook starts dockerd and waits for the API', () => {
  const sh = instructions('bootstrap/pre-run.docker.sh');
  assert.match(sh, /nohup dockerd/, 'must start dockerd in the background');
  assert.match(sh, /docker version --format/, 'must poll the daemon API for readiness');
  // The snapshot has no init: dockerd needs the unified cgroup hierarchy mounted or it dies
  // with "Devices cgroup isn't mounted".
  assert.match(sh, /mount -t cgroup2/, 'must mount cgroup2 (no init in the snapshot)');
  // sudo can NEVER escalate in-guest (kernel no_new_privs) — the hook must already be root.
  const commands = sh
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  assert.ok(
    !commands.some((l) => /^sudo\s/.test(l)),
    'must not invoke sudo (it cannot escalate under no_new_privs)',
  );
  assert.match(sh, /id -u/, 'must assert it is running as root');
  // A hung daemon must fail the job fast rather than stall the whole microVM lifetime.
  assert.match(sh, /deadline|SECONDS/, 'must bound the readiness wait');
});

test('run-hook drops root to the runner user with setpriv (agent refuses root)', () => {
  const hook = instructions('bootstrap/run-hook.mjs');
  assert.match(hook, /setpriv/, 'must use setpriv for the downward privilege change');
  assert.match(hook, /--init-groups/, 'must keep supplementary groups (docker)');
  assert.match(hook, /process\.getuid\(\) === 0/, 'must only drop privileges when running as root');
});

test('docker flavor keeps a root entrypoint; base/node stay unprivileged', () => {
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    const df = instructions(flavor.dockerfile);
    const rootEntrypoint = !/^USER runner$/m.test(df);
    assert.equal(
      rootEntrypoint,
      flavor.capabilities.includes('docker'),
      `flavor ${flavor.name}: only docker-capable flavors may keep a root entrypoint`,
    );
  }
});

test('extra OS capabilities are scoped to docker-capable flavors (ADR-020)', () => {
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    const wants = flavor.osCapabilities ?? [];
    assert.equal(
      wants.length > 0,
      flavor.capabilities.includes('docker'),
      `flavor ${flavor.name}: only docker-capable flavors may request extra OS capabilities`,
    );
    // ALL is the only value the GA lambda-microvms API accepts today.
    for (const cap of wants) assert.equal(cap, 'ALL', `unsupported osCapability '${cap}'`);
  }
  // The catalog is the single source of truth for build-time capability grants (ADR-020):
  // FlavorDef must model every key flavors.json actually carries, or a typed consumer
  // silently loses it.
  const catalogKeys = new Set(catalog.flavors.flatMap((f) => Object.keys(f)));
  const flavorTs = fs.readFileSync(path.join(REPO_ROOT, 'src', 'provision', 'flavor.ts'), 'utf8');
  const iface = flavorTs.slice(
    flavorTs.indexOf('export interface FlavorDef'),
    flavorTs.indexOf('const FLAVORS'),
  );
  for (const key of catalogKeys) {
    // `dockerfile` is build-script-only and deliberately absent from the routing type.
    if (key === 'dockerfile' || key === 'runHookPort') continue;
    assert.match(iface, new RegExp(`\\b${key}\\??:`), `FlavorDef is missing catalog key '${key}'`);
  }
  // The build script must actually forward them.
  const build = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build-images.mjs'), 'utf8');
  assert.match(build, /--additional-os-capabilities/);
  assert.match(build, /flavor\.osCapabilities/);
});

test('the build script requests the catalog memory + arm64 CPU config (ADR-038)', () => {
  // `memoryMb` was inert until this was sent: run-microvm has NO sizing parameter, and
  // create-microvm-image takes memory only via --resources minimumMemoryInMiB. Without these
  // flags every flavor — including the 8 GB ones — builds at the service default.
  const build = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'build-images.mjs'), 'utf8');
  assert.match(build, /--resources/);
  assert.match(build, /minimumMemoryInMiB=\$\{flavor\.memoryMb\}/);
  assert.match(build, /--cpu-configurations/);
  assert.match(build, /architecture=ARM_64/);
  // There is no vCPU knob on the API — don't invent one.
  assert.doesNotMatch(build, /minimumVcpu|vcpuCount|--vcpu/);
});

test('only docker-capable flavors ship a pre-run hook', () => {
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    const df = instructions(flavor.dockerfile);
    const shipsHook = /pre-run\.\w+\.sh \$\{RUNNER_DIR\}\/pre-run\.sh/.test(df);
    assert.equal(
      shipsHook,
      flavor.capabilities.includes('docker'),
      `flavor ${flavor.name}: pre-run hook presence must match its docker capability`,
    );
  }
});

test('the pre-run hook failure path still starts the agent so GitHub reports the failure', () => {
  const hook = instructions('bootstrap/run-hook.mjs');
  // A nonzero pre-hook must be LOGGED, not fatal: the agent still starts and the job fails
  // at its first `docker` step. Bailing here would leave the GitHub job hanging until its
  // own timeout with no runner attached.
  assert.match(hook, /pre-run hook nonzero exit/);
});

test('every flavor Dockerfile is arm64-only (AGENTS.md hard rule)', () => {
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    assert.equal(flavor.arch, 'arm64', `flavor ${flavor.name} must be arm64`);
    const df = instructions(flavor.dockerfile);
    assert.match(df, /FROM --platform=linux\/arm64 /, `${flavor.dockerfile} must pin linux/arm64`);
    assert.doesNotMatch(df, /arch=amd64|linux\/amd64|x86_64\.tar\.gz/, `${flavor.dockerfile} has an x86 artifact`);
  }
});

test('every catalog flavor is built from ubuntu:26.04 on linux/arm64', () => {
  // The base OS decides which apt package names exist and which CPython artifact matches, so a
  // single flavor left behind (or a second FROM) is a build failure or an ABI mismatch.
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    assert.deepEqual(
      instructions(flavor.dockerfile).match(/^FROM .*$/gm),
      ['FROM --platform=linux/arm64 ubuntu:26.04'],
      `${flavor.dockerfile} must have exactly one FROM, the shared base`,
    );
  }
});

test('no flavor installs a previous-layer package name absent from Ubuntu 26.04', () => {
  // Every name here is absent from Resolute's arm64 index (renamed for the 64-bit time_t
  // transition or an soname bump), so one survivor fails the image build.
  const jammyOnly = [
    'libicu70', 'libasound2', 'libatk-bridge2.0-0', 'libatk1.0-0', 'libatspi2.0-0', 'libavif13',
    'libcups2', 'libevent-2.1-7', 'libffi7', 'libglib2.0-0', 'libpng16-16', 'libx264-163',
    'libxml2',
  ];
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    // Whole tokens, not substrings: `libasound2` is a prefix of the valid `libasound2t64`.
    const tokens = new Set(instructions(flavor.dockerfile).split(/[\s\\]+/));
    assert.deepEqual(
      jammyOnly.filter((name) => tokens.has(name)),
      [],
      `${flavor.dockerfile} installs a 22.04-only package`,
    );
  }
});

test('the python flavor downloads the CPython built for its own base OS', () => {
  // actions/python-versions publishes one artifact per OS release; another release's build links
  // against that release's shared libraries.
  const df = instructions('Dockerfile.python');
  const os = df.match(/^FROM --platform=linux\/arm64 ubuntu:(\S+)$/m)?.[1];
  assert.equal(os, '26.04');
  assert.deepEqual(
    [...df.matchAll(/python-\$\{PYTHON_VERSION\}-(linux-[\d.]+-\w+)\.tar\.gz/g)].map((m) => m[1]),
    [`linux-${os}-arm64`],
  );
});

// The guest CLI is Ubuntu 26.04's apt `awscli`, i.e. aws-cli v2 (2.31.35) — NOT the deploy
// host's. The >=2.35.17 floor in spec 05 is a deployer requirement (it needs the
// `lambda-microvms` service model); the guest only calls plain `lambda invoke`.
//
// Pin the provenance, because two things depend on which binary this is: run-hook.mjs decides
// `warmed` by matching its connect-error wording (captured from 2.31.35 in run-hook.test.mjs),
// and ADR-028's boot budget depends on its cold start. Neither failure is visible at build time
// — a mismatched regex just reports `warmed:false` forever, and an unmeasured cold cost is
// exactly how the original zero-margin budget shipped. Swapping in another distribution of the
// CLI must fail here, so the change comes with a re-check of both.
test('flavors install the apt awscli of the base image, not another CLI distribution', () => {
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    const df = instructions(flavor.dockerfile);
    assert.match(
      df,
      /^\s+libicu78 lsb-release awscli \\$/m,
      `${flavor.dockerfile} must install libicu78 and the apt awscli package`,
    );
    assert.doesNotMatch(
      df,
      /awscli\.amazonaws\.com|awscli-exe-linux|awscliv2|aws\/install|snap install|pip3? install[^\n]*awscli/,
      `${flavor.dockerfile} installs a non-apt AWS CLI — re-check the prewarm \`warmed\` regex ` +
        'and the ADR-028 cold cost before allowing this',
    );
    // ...and the reason must travel with the line, or the next reader deletes it as noise.
    // Deliberately against the RAW file: this one asserts the presence of a COMMENT.
    assert.match(
      read(flavor.dockerfile),
      /aws-cli \*\*v2\*\*/,
      `${flavor.dockerfile} must state which CLI apt awscli is — see ADR-028`,
    );
  }
});

// --- Expanded standard set (ADR-039) -----------------------------------------

/** Flavors whose toolchain is meant to be resolvable from the runner tool cache. */
const TOOLCACHE_FLAVORS = ['node', 'python', 'java', 'go'];

/**
 * A file with every comment line stripped, i.e. only what is actually EXECUTED.
 *
 * Every assertion about image content must run against this, not the raw text. These
 * Dockerfiles document their own pitfalls in prose ("the marker is a SIBLING...", "setup-python
 * looks up Python"), so a whole-file `assert.match` can be satisfied by the COMMENT that
 * explains a requirement and stay green even when the instruction implementing it is deleted.
 * Verified: replacing python's `bash ./setup.sh` with a hand-rolled `cp -R` (which writes no
 * `arm64.complete`) left the marker guard passing, because the paragraph above it still said
 * "setup.sh". `#` covers Dockerfiles + shell; `//` covers run-hook.mjs.
 */
const instructions = (p) =>
  read(p)
    .split('\n')
    .filter((l) => !/^\s*(#|\/\/)/.test(l))
    .join('\n');

test('every catalog flavor has a Dockerfile that exists', () => {
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    assert.doesNotThrow(() => read(flavor.dockerfile), `missing ${flavor.dockerfile}`);
  }
});

test('flavor names, labels and dockerfiles are unique', () => {
  const catalog = JSON.parse(read('flavors.json'));
  for (const key of ['name', 'label', 'dockerfile']) {
    const values = catalog.flavors.map((f) => f[key]);
    assert.equal(new Set(values).size, values.length, `duplicate flavor ${key}`);
  }
});

test('every flavor label starts with the base lambda-ci label', () => {
  // Resolution matches the LONGEST catalog label present in runs-on; a label outside this
  // namespace would not be recognizable as ours.
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    assert.match(flavor.label, /^lambda-ci(-[a-z0-9]+)?$/, `odd label '${flavor.label}'`);
  }
});

test('tool-cache flavors set RUNNER_TOOL_CACHE explicitly', () => {
  // A self-hosted runner does NOT default to /opt/hostedtoolcache — actions/runner resolves
  // RUNNER_TOOL_CACHE ?? RUNNER_TOOLSDIRECTORY ?? AGENT_TOOLSDIRECTORY and otherwise falls
  // back to _work/_tool. Without this the prebaked cache is in a directory the agent never
  // looks at, and every setup-* step silently re-downloads.
  for (const name of TOOLCACHE_FLAVORS) {
    const df = instructions(`Dockerfile.${name}`);
    assert.match(df, /RUNNER_TOOL_CACHE=\/opt\/hostedtoolcache/, `${name}: must pin RUNNER_TOOL_CACHE`);
  }
});

test('every prebaked tool-cache entry writes the sibling .complete marker', () => {
  // @actions/tool-cache find() requires BOTH <tool>/<version>/<arch>/ and the sibling file
  // <tool>/<version>/<arch>.complete. Omitting the marker is the classic silent failure:
  // the toolchain is on disk but the action re-downloads it anyway.
  for (const name of TOOLCACHE_FLAVORS) {
    const df = instructions(`Dockerfile.${name}`);
    const hasMarker =
      // either the Dockerfile creates the marker itself...
      /arm64\.complete/.test(df) ||
      // ...or it EXECUTES the upstream actions/python-versions installer, which writes the
      // marker itself (`touch $PYTHON_TOOLCACHE_VERSION_PATH/$ARCH.complete`). Match the
      // invocation, not the word: this is comment-stripped text, so a prose mention of
      // setup.sh can no longer stand in for running it.
      /\bbash\s+\.?\/?setup\.sh\b/.test(df);
    assert.ok(hasMarker, `${name}: no sibling arm64.complete marker is created`);
  }
});

test('tool-cache entries use the exact toolName the setup action looks up', () => {
  // These strings are case-sensitive filesystem paths. `Python` is capitalized;
  // `node`/`go` are not; setup-java uses Java_<distribution>_<packageType>.
  const py = instructions('Dockerfile.python');
  assert.match(py, /\/Python\//, 'setup-python looks up "Python"');
  assert.match(
    instructions('Dockerfile.node'),
    /\/node\/\$\{NODE_VERSION\}/,
    'setup-node looks up "node"',
  );
  assert.match(instructions('Dockerfile.go'), /\/go\/\$\{GO_VERSION\}/, 'setup-go looks up "go"');
  // `Java_<distribution>_<packageType>`, where <distribution> is the INSTALLER CLASS name,
  // not the `distribution:` workflow input: temurin's installer is
  // `super(`Temurin-${jvmImpl}`, ...)` with jvmImpl defaulting to hotspot. Baking the input's
  // spelling (`Java_temurin_jdk`) is a silent cache MISS — proven live on lca-dev-java in run
  // 31261348449, where setup-java logged `Trying to download...` and installed to
  // Java_Temurin-Hotspot_jdk/21.0.12-8.0.LTS/arm64, ignoring the baked JDK entirely.
  assert.match(
    instructions('Dockerfile.java'),
    /Java_Temurin-Hotspot_jdk/,
    'setup-java looks up Java_<installer-class>_<pkg>, i.e. Java_Temurin-Hotspot_jdk',
  );
  assert.doesNotMatch(
    instructions('Dockerfile.java'),
    /Java_temurin_jdk/,
    'Java_temurin_jdk is the workflow-input spelling and is never scanned',
  );
});

test('the java tool-cache version dir uses - not + for the build separator', () => {
  // setup-java stores 21.0.12+8 as `21.0.12-8` (a '+' in JAVA_HOME breaks toolchains) and maps
  // it back when scanning via replace('-', '+'). A '+' on disk means findAllVersions never sees
  // the entry. The path is assembled from ${JDK_TOOLCACHE_NAME}, so assert on that ARG and
  // separately assert the ARG's value, rather than on a literal folder name spliced into a path.
  const df = instructions('Dockerfile.java');
  assert.match(df, /ARG JDK_TOOLCACHE_NAME=Java_Temurin-Hotspot_jdk/);
  assert.match(df, /\$\{JDK_TOOLCACHE_NAME\}\/\$\{JDK_CACHE_VERSION\}\/aarch64/);
  assert.doesNotMatch(df, /\$\{JDK_TOOLCACHE_NAME\}\/\$\{JDK_VERSION\}\+/);
  // The completion marker is a SIBLING of the arch dir; without it the entry is invisible.
  assert.match(
    df,
    /touch \$\{RUNNER_TOOL_CACHE\}\/\$\{JDK_TOOLCACHE_NAME\}\/\$\{JDK_CACHE_VERSION\}\/aarch64\.complete/,
  );
  // Older setup-java versions look for `arm64`, current ones for `aarch64` (ADR-067).
  assert.match(df, /ln -s aarch64 \S+\/\$\{JDK_CACHE_VERSION\}\/arm64 /);
  assert.match(df, /touch \S+\/\$\{JDK_CACHE_VERSION\}\/arm64\.complete/);
  // The folder must name the pinned release: 21.0.13.1+2 is stored as 21.0.13-100000002.
  const [, version, build] = df.match(/ARG JDK_VERSION=(\S+)\nARG JDK_BUILD=(\d+)/) ?? [];
  const [major, minor, patch, extra] = version.split('.');
  const suffix = extra ? Number(extra) * 100_000_000 + Number(build) : build;
  assert.ok(df.includes(`ARG JDK_CACHE_VERSION=${major}.${minor}.${patch}-${suffix}\n`));
  // JAVA_HOME must be derived from the same ARGs, so a version bump cannot leave it dangling.
  assert.match(
    df,
    /ENV JAVA_HOME=\$\{RUNNER_TOOL_CACHE\}\/\$\{JDK_TOOLCACHE_NAME\}\/\$\{JDK_CACHE_VERSION\}\/aarch64/,
  );
});

test('toolchain versions are pinned, not latest (reproducible rebuilds)', () => {
  // ADR-039: a `latest`/`stable` toolchain makes two builds of the same commit differ.
  const pins = {
    python: /ARG PYTHON_VERSION=\d+\.\d+\.\d+/,
    java: /ARG JDK_VERSION=\d+\.\d+\.\d+/,
    go: /ARG GO_VERSION=\d+\.\d+\.\d+/,
    rust: /ARG RUST_VERSION=\d+\.\d+\.\d+/,
    node: /ARG NODE_VERSION=\d+\.\d+\.\d+/,
  };
  for (const [name, re] of Object.entries(pins)) {
    assert.match(
      instructions(`Dockerfile.${name}`),
      re,
      `${name}: toolchain version must be pinned`,
    );
  }
  // The rust toolchain must not be installed as a floating channel.
  assert.doesNotMatch(instructions('Dockerfile.rust'), /--default-toolchain stable/);
});

test('no flavor installs a floating @latest / @stable package version', () => {
  // The reproducibility claim in ADR-039 covers the whole image, not just the language
  // runtime: `corepack prepare pnpm@latest` and `npm install -g npm@latest` resolve at BUILD
  // time, so two builds of the SAME commit ship different package managers and a job that
  // breaks on a new pnpm/npm major cannot be reproduced from the Dockerfile. A pinned runtime
  // beside a floating package manager is a half-kept promise.
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    const floating = [...instructions(flavor.dockerfile).matchAll(/[A-Za-z0-9@/._-]+@(?:latest|stable|next)\b/g)].map(
      (m) => m[0],
    );
    assert.deepEqual(
      floating,
      [],
      `${flavor.dockerfile} installs a floating version (${floating.join(', ')}) — pin it via an ` +
        'ARG so a rebuild of this commit is reproducible (ADR-039)',
    );
  }
});

test('the node flavor pins its package managers via ARGs it actually uses', () => {
  // A pin that is declared but not referenced is decoration — the RUN line must consume it.
  const df = instructions('Dockerfile.node');
  for (const [arg, tool] of [
    ['PNPM_VERSION', 'pnpm'],
    ['YARN_VERSION', 'yarn'],
    ['NPM_VERSION', 'npm'],
  ]) {
    assert.match(df, new RegExp(`ARG ${arg}=\\d+\\.\\d+\\.\\d+`), `node: must pin ${tool}`);
    assert.match(
      df,
      new RegExp(`${tool}@\\$\\{${arg}\\}`),
      `node: ${tool} install must consume \${${arg}}, not a literal or a floating tag`,
    );
  }
});

test('every flavor Dockerfile bakes the run-hook server and exposes its port', () => {
  // The whole boot contract (ADR-012/016): no run-hook, no job.
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    const df = instructions(flavor.dockerfile);
    assert.match(df, /COPY bootstrap\/run-hook\.mjs \$\{RUNNER_DIR\}\/run-hook\.mjs/, flavor.name);
    // tini reaps orphans; node as PID 1 leaves them as zombies (ADR-066).
    assert.match(df, /ENTRYPOINT \["\/usr\/bin\/tini", "-s", "--", "node", "\/opt\/actions-runner\/run-hook\.mjs"\]/, flavor.name);
    assert.match(df, /^      ca-certificates .*\btini\b/m, flavor.name);
    assert.match(df, /EXPOSE 8080/, flavor.name);
  }
});

test('every flavor pins the same runner agent version', () => {
  // A flavor that drifts to a different agent version is a support problem that only shows
  // up on that one flavor's jobs.
  assert.match(readPinnedRunnerVersion(MICROVM), /^\d+\.\d+\.\d+$/);
});

test('no flavor chowns a directory nothing created (image build would fail)', () => {
  // `chown -R` on a missing path is a hard, non-obvious image-build failure: the rust flavor
  // bakes no tool-cache entry, so nothing else in that Dockerfile creates
  // ${RUNNER_TOOL_CACHE} and the final chown aborted the build. Every chowned path must be
  // created earlier in the same Dockerfile.
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    const df = instructions(flavor.dockerfile);
    const chowned = new Set(
      [...df.matchAll(/chown -R runner:runner ([^\n\\]+)/g)].flatMap((m) => m[1].trim().split(/\s+/)),
    );
    const made = [...df.matchAll(/mkdir -p ([^\n\\]+)/g)].flatMap((m) =>
      m[1].trim().split(/\s+/),
    );
    for (const target of chowned) {
      // A mkdir of a SUBPATH also creates the parent, so a prefix match counts.
      assert.ok(
        made.some((m) => m === target || m.startsWith(`${target}/`)),
        `${flavor.dockerfile}: chowns '${target}' but never mkdir -p's it (or a subpath) — the ` +
          `build fails with "chown: cannot access ...: No such file or directory"`,
      );
    }
  }
});

test('rustup-init passes one --component per occurrence', () => {
  // rustup-init's clap parser takes a SINGLE value per --component: `--component clippy rustfmt`
  // exits with "unexpected argument 'rustfmt' found" and fails the image build. Verified against
  // a real rustup-init run.
  // Comment lines document the wrong form on purpose — only inspect real instructions.
  const components = [...instructions('Dockerfile.rust').matchAll(/--component[ \t]+([^\s\\]+)([ \t]+[^\s\\-][^\s\\]*)?/g)];
  assert.ok(components.length >= 2, 'rust must install clippy + rustfmt');
  for (const m of components) {
    assert.equal(
      m[2],
      undefined,
      `--component takes one value per flag; found a second bare value '${m[2]?.trim()}'`,
    );
  }
});

test('no flavor bakes a global GOROOT (it would override a setup-go install)', () => {
  // `actions/setup-go` exports GOROOT only for Go < 1.9 (main.ts); for every modern version it
  // just addPath()s the cache entry's bin. So a baked global GOROOT SURVIVES the action and
  // wins: `go` prefers $GOROOT over the directory it was executed from, and a job that pins a
  // different version would drive that binary against the baked version's stdlib. Unset, each
  // `go` derives its own GOROOT from its own path, which is right for both cases.
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    for (const line of instructions(flavor.dockerfile).split('\n')) {
      assert.doesNotMatch(
        line,
        /^\s*(?:ENV\s+)?GOROOT=/,
        `${flavor.dockerfile}: sets a global GOROOT — put the toolchain's bin on PATH instead`,
      );
    }
  }
  // ...and the go flavor must still reach its prebaked toolchain.
  assert.match(
    instructions('Dockerfile.go'),
    /PATH=\$\{RUNNER_TOOL_CACHE\}\/go\/\$\{GO_VERSION\}\/arm64\/bin:/,
    'the go flavor must put the cached toolchain bin on PATH',
  );
});

test('the rust flavor gives the job a WRITABLE RUSTUP_HOME', () => {
  // The action this flavor exists to serve (`dtolnay/rust-toolchain`) runs
  // `rustup toolchain install` + `rustup default`, both of which WRITE into RUSTUP_HOME
  // (toolchains/, settings.toml). Root-owned, every workflow that pins a toolchain fails with a
  // permission error. The VM is single-use and runs one job, so there is no later job to poison.
  const df = instructions('Dockerfile.rust');
  const home = df.match(/^ *(?:ENV )?RUSTUP_HOME=(\S+)/m)?.[1];
  assert.ok(home, 'rust must set RUSTUP_HOME');
  const chowned = [...df.matchAll(/chown -R runner:runner ([^\n\\]+)/g)]
    .flatMap((m) => m[1].trim().split(/\s+/))
    // The Dockerfile chowns through the variable; resolve it so the assertion compares paths.
    .map((p) => p.replace('${RUSTUP_HOME}', home));
  assert.ok(
    chowned.includes(home),
    `RUSTUP_HOME (${home}) must be chowned to the runner user — rustup writes into it`,
  );
});

test('the rust flavor gives the job a WRITABLE CARGO_HOME', () => {
  // cargo
  // ALSO writes the registry index + crate cache into CARGO_HOME. Left pointing at
  // /opt/rust/cargo, every dependency fetch fails with "failed to download replaced source
  // registry `crates-io`: Permission denied (os error 13)" — verified in a container as the
  // unprivileged runner user. The final CARGO_HOME must be under the runner's home.
  const df = instructions('Dockerfile.rust');
  const values = [...df.matchAll(/^ *(?:ENV )?CARGO_HOME=(\S+)/gm)].map((m) => m[1]);
  assert.ok(values.length >= 1, 'rust must set CARGO_HOME');
  assert.match(
    values[values.length - 1],
    /^\/home\/runner\//,
    'the effective (last) CARGO_HOME must be writable by the runner user',
  );
  // ...and the baked rustup shims must stay reachable.
  assert.match(df, /PATH=\/opt\/rust\/cargo\/bin:/);
});

test('tool-cache paths are derived from the version pin, never a repeated literal', () => {
  // A hardcoded GOROOT/JAVA_HOME/PATH copy of the pinned version silently points at a
  // nonexistent directory the moment the ARG above it is bumped — the image still builds and
  // the flavor ships with a broken default toolchain.
  let inspected = 0;
  for (const name of TOOLCACHE_FLAVORS) {
    const df = instructions(`Dockerfile.${name}`);
    for (const line of df.split('\n')) {
      // Match the cache root in EVERY form it is written: the Dockerfiles reference it as
      // ${RUNNER_TOOL_CACHE}, so a filter that only looked for the literal `hostedtoolcache`
      // string skipped every real instruction and the assertion below could never fire.
      for (const m of line.matchAll(
        /(?:\$\{RUNNER_TOOL_CACHE\}|\$RUNNER_TOOL_CACHE|\/opt\/hostedtoolcache)\/([A-Za-z_][A-Za-z0-9_]*)\/([^\s/\\]+)/g,
      )) {
        inspected += 1;
        const [, toolName, versionSegment] = m;
        assert.doesNotMatch(
          versionSegment,
          /^\d/,
          `${name}: hardcoded ${toolName} version '${versionSegment}' in '${line.trim()}' — ` +
            'derive it from the ARG, or the path silently points at a nonexistent directory ' +
            'the moment the pin is bumped',
        );
      }
    }
  }
  // The guard is only worth anything if it actually looked at the tool-cache paths. Zero
  // inspected means the matcher stopped agreeing with how the Dockerfiles are written.
  assert.ok(
    inspected >= TOOLCACHE_FLAVORS.length,
    `found only ${inspected} tool-cache path(s) to check across ${TOOLCACHE_FLAVORS.length} ` +
      'flavors — the matcher no longer recognizes how these Dockerfiles reference the cache root',
  );
});

test('the node flavor\'s tool-cache pin agrees with its apt NODE_MAJOR', () => {
  // Dockerfile.node carries BOTH pins: NODE_MAJOR drives the nodesource apt repo (the Node the
  // run-hook + the agent's node actions run on) and NODE_VERSION is the tool-cache entry
  // setup-node resolves. If they drift, a `setup-node` with `node-version: 24` gets a cache hit
  // on a major the rest of the image does not have — a comment asking to keep them in sync does
  // not enforce anything.
  const df = instructions('Dockerfile.node');
  const major = df.match(/ARG NODE_MAJOR=(\d+)/)?.[1];
  const version = df.match(/ARG NODE_VERSION=(\d+)\.\d+\.\d+/)?.[1];
  assert.ok(major && version, 'node must pin both NODE_MAJOR and NODE_VERSION');
  assert.equal(version, major, `NODE_VERSION major (${version}) must match NODE_MAJOR (${major})`);
});

test('this repo\'s own CI asks setup-node for the major the node flavor prebaked', () => {
  // The dogfood workflow runs on `lambda-ci-node` and then calls actions/setup-node. setup-node
  // resolves `node-version` against ${RUNNER_TOOL_CACHE}/node/<semver>/arm64, so a request for a
  // major the image did not bake is a SILENT cache miss: the job downloads Node at full speed
  // and our own CI stops exercising the prebaked cache that ADR-039 exists to provide. Nothing
  // else catches this — the workflow still passes, just slower.
  const baked = instructions('Dockerfile.node').match(/ARG NODE_MAJOR=(\d+)/)?.[1];
  const ci = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const requested = [...ci.matchAll(/node-version:\s*'?"?(\d+)/g)].map((m) => m[1]);
  assert.ok(requested.length > 0, 'ci.yml should pin a node-version for setup-node');
  for (const want of requested) {
    assert.equal(
      want,
      baked,
      `ci.yml asks setup-node for Node ${want} but the node flavor prebakes ${baked} — that is a ` +
        'silent tool-cache miss; bump one to match the other',
    );
  }
});

test('flavors whose jobs compile native code ship a C toolchain', () => {
  // A prebaked interpreter/toolchain is not a self-sufficient job environment: any
  // `pip install` of a source-only sdist (arm64 manylinux wheels are still commonly absent),
  // any `npm ci` that falls through to node-gyp (same story for arm64 prebuilds — node-gyp
  // needs g++/make/ld), any `go build` touching cgo, and every `cargo` link step shell out to
  // a compiler. Verified in a container that a bare ubuntu:26.04 plus the shared apt line has
  // NO gcc/cc/g++/make/ld, so without this the failure lands mid-job ("command 'gcc' failed:
  // No such file or directory" / "gyp ERR! ... not found: make") after the download cost is
  // already paid, in someone else's build.
  // `base`/`java`/`docker` are excluded deliberately: `base` ships no language runtime to
  // compile against, Temurin builds consume published JARs, and a docker job compiles inside
  // its own container — and build-essential is ~200 MB of snapshot per flavor.
  for (const name of ['node', 'python', 'go', 'rust']) {
    assert.match(
      instructions(`Dockerfile.${name}`),
      /^\s+build-essential\b/m,
      `${name}: needs build-essential — its jobs compile native code`,
    );
  }
  // ...and the exclusions are deliberate, not drift: a flavor that gained a runtime without
  // gaining its compiler is the regression this pins from the other side.
  for (const name of ['base', 'java', 'docker']) {
    assert.doesNotMatch(
      instructions(`Dockerfile.${name}`),
      /^\s+build-essential\b/m,
      `${name}: carries build-essential — if that is intended, move it to the list above ` +
        'with a reason (it is ~200 MB of snapshot)',
    );
  }
});

test('image-content assertions read EXECUTED instructions, not comments', () => {
  // These Dockerfiles document their own pitfalls in prose, so a whole-file `assert.match` can
  // be satisfied by the comment EXPLAINING a requirement while the instruction implementing it
  // is gone. That was real: python's `.complete` marker guard accepted the word "setup.sh" from
  // a comment paragraph, so replacing `bash ./setup.sh` with a hand-rolled `cp -R` (which
  // writes no marker) stayed green. Pin the helper that closes it.
  const df = 'Dockerfile.python';
  const raw = read(df);
  const exec = instructions(df);
  assert.ok(raw.length > exec.length, 'the stripper must actually remove comment lines');
  assert.doesNotMatch(exec, /^\s*#/m, 'no comment line may survive');
  // A distinctive phrase that exists ONLY in a comment must be invisible to assertions.
  assert.match(raw, /KNOWN GAP \(deliberate\)/);
  assert.doesNotMatch(exec, /KNOWN GAP \(deliberate\)/);
  // ...while the instructions the guards care about are still there.
  assert.match(exec, /\bbash\s+\.?\/?setup\.sh\b/);
});

test('the catalog memory values are plausible microVM requests', () => {
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    assert.ok(Number.isInteger(flavor.memoryMb), `${flavor.name}: memoryMb must be an integer MiB`);
    assert.ok(flavor.memoryMb >= 1024, `${flavor.name}: memoryMb too small`);
    assert.ok(flavor.memoryMb <= 32768, `${flavor.name}: memoryMb beyond a sane per-VM bound`);
    assert.ok(Number.isInteger(flavor.vcpu) && flavor.vcpu > 0, `${flavor.name}: vcpu`);
  }
});

test('no flavor description advertises a vCPU shape (ADR-038)', () => {
  // `description` is rendered VERBATIM under the flavor name on the console's Flavors screen,
  // so it is the most operator-facing string in the catalog. A "4 vCPU / 8 GB" footprint there
  // restates exactly the claim ADR-038 retracts — and it does so on the same page as that
  // screen's own dagger footnote saying vCPU is indicative, so the two disagree in one view.
  // The catalog's `vcpu` FIELD stays (it is the documented tie-break in
  // `smallestWithCapability`); it is the prose promise of provisioned capacity that must not
  // ship. This is the sweep ADR-038 asked for, enforced instead of remembered.
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    assert.doesNotMatch(
      flavor.description,
      /vcpu/i,
      `flavor ${flavor.name}: description names a vCPU count — the API accepts no vCPU ` +
        'request (ADR-038). State the requested memory instead.',
    );
  }
});

test('no flavor description names a tool-cache folder its Dockerfile does not bake', () => {
  // Same reason as the vCPU sweep above: `description` renders VERBATIM on the console's
  // Flavors screen, so it is documentation we ship. ADR-053's defect was four artefacts
  // agreeing on `Java_temurin_jdk` while the runner scanned `Java_Temurin-Hotspot_jdk` — and
  // this catalog was the FIFTH copy, missed by that fix because nothing checked it. A cache
  // folder named here but absent from the image documents a path that does not exist, which is
  // exactly how the original wrong spelling stayed plausible.
  const catalog = JSON.parse(read('flavors.json'));
  for (const flavor of catalog.flavors) {
    // setup-java's folder shape: `Java_<installer-class>_<packageType>`.
    const named = flavor.description.match(/Java_[A-Za-z0-9_.-]+/g) ?? [];
    for (const folder of named) {
      assert.ok(
        instructions(flavor.dockerfile).includes(folder),
        `flavor ${flavor.name}: description names tool-cache folder ${folder}, but ` +
          `${flavor.dockerfile} never creates it — the console would document a path the ` +
          'image does not have (ADR-053)',
      );
    }
  }
});

test('the flavor smoke workflow asserts the versions its images actually bake', () => {
  // flavor-smoke.yml is the only thing that can observe a tool-cache HIT (ADR-053), and it does
  // so against HARDCODED paths (`.../go/1.27.5/arm64`, `21.0.12-8`, `1\.97\.1`). Those are
  // copies of Dockerfile ARGs, so bumping a toolchain desynchronises them silently — and the
  // resulting smoke failure reads as a broken image rather than a stale workflow. ADR-053
  // decision 2 says a cache path is derived from one ARG and never repeated; YAML cannot
  // interpolate a Dockerfile ARG, so this test is what closes that gap. Same shape as the
  // ci.yml node-version guard above.
  const wf = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'flavor-smoke.yml'),
    'utf8',
  );
  // Comment lines are stripped first: this file documents the wrong-folder defect in prose and
  // uses `<ver>` placeholders, so a whole-file scan would grade the commentary rather than the
  // assertions — the same trap the executed-instructions test below pins for Dockerfiles.
  const executed = wf
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  // The rust job greps with escaped dots (`1\.97\.1`) — the same literal for our purposes.
  const plain = executed.replace(/\\\./g, '.');
  const arg = (flavor, name) => {
    const df = instructions(`Dockerfile.${flavor}`);
    const value = df.match(new RegExp(`ARG ${name}=([^\\s\\\\]+)`))?.[1];
    assert.ok(value, `Dockerfile.${flavor} must pin ARG ${name}`);
    return value;
  };

  // java: both the folder name and the version directory come from ARGs.
  const toolcache = arg('java', 'JDK_TOOLCACHE_NAME');
  const jdkDir = arg('java', 'JDK_CACHE_VERSION');
  const javaPaths = [...plain.matchAll(/(Java_[A-Za-z0-9_.-]+)\/([^/\s"']+)\/aarch64/g)];
  assert.ok(javaPaths.length > 0, 'the java smoke job must assert a concrete tool-cache path');
  for (const [, folder, version] of javaPaths) {
    assert.equal(folder, toolcache, `smoke asserts ${folder}, image bakes ${toolcache}`);
    assert.equal(version, jdkDir, `smoke asserts JDK ${version}, image bakes ${jdkDir}`);
  }

  // go: the cache path and the `go version` line must both track GO_VERSION. Every version is
  // captured as a COMPLETE token from the go job alone and compared for equality: a substring
  // search accepts go1.27.50 for a 1.27.5 pin, and a whole-file one accepts another job's text.
  const goVersion = arg('go', 'GO_VERSION');
  const goJob = executed.match(/^ {2}go:\n(?:(?: {3,}.*)?\n)*/m)?.[0];
  assert.ok(goJob, 'flavor-smoke.yml must define a go job');
  const goPaths = [...goJob.matchAll(/\/go\/([^/\s"']+)\/arm64/g)].map((m) => m[1]);
  assert.ok(goPaths.length > 0, 'the go smoke job must assert a concrete tool-cache path');
  for (const version of goPaths) {
    assert.equal(version, goVersion, `smoke asserts go ${version}, image bakes ${goVersion}`);
  }
  // `-Fx` (fixed string, whole line) is part of the contract: without it the smoke run itself
  // would accept a longer patch number.
  assert.deepEqual(
    [...goJob.matchAll(/^\s*grep -Fxq '([^']*)' \/tmp\/go-version$/gm)].map((m) => m[1]),
    [`go version go${goVersion} linux/arm64`],
    `the go smoke job must assert the whole \`go version\` line reports go${goVersion}`,
  );
  // The requested line must be the baked one, or setup-go misses the cache and downloads.
  const goLine = goVersion.split('.').slice(0, 2).join('.');
  assert.equal(
    goJob.match(/go-version:\s*'([^']+)'/)?.[1],
    goLine,
    `the go smoke job must request Go ${goLine}, the line Dockerfile.go bakes`,
  );

  // rust: no tool cache is involved, so the pin is the rustc version the smoke job greps for.
  const rustVersion = arg('rust', 'RUST_VERSION');
  assert.ok(
    plain.includes(rustVersion),
    `the rust smoke job must assert rustc ${rustVersion} (Dockerfile.rust's RUST_VERSION)`,
  );

  // Every smoke job must target a label the catalog publishes: a misspelled or unbuilt label
  // leaves the job QUEUED indefinitely, which reads as slow CI rather than as a failure.
  const labels = new Set(JSON.parse(read('flavors.json')).flavors.map((f) => f.label));
  const targeted = [...wf.matchAll(/runs-on:\s*\[self-hosted,\s*([A-Za-z0-9._-]+)\]/g)].map(
    (m) => m[1],
  );
  assert.ok(targeted.length >= 3, 'expected a smoke job per built flavor');
  for (const label of targeted) {
    assert.ok(labels.has(label), `smoke workflow targets ${label}, absent from the flavor catalog`);
  }
});

test('the Playwright host-library layer is identical in the node and docker flavors (ADR-062 v3)', () => {
  // pihole-agent's repo label routes to the docker flavor (its jobs need the daemon), while
  // other browser E2E lands on node — both must carry the same Chromium+WebKit host set,
  // because in-guest sudo can never install it per job (ADR-020). Extract the package list
  // from each file's Playwright layer and compare as SETS so formatting can differ but
  // membership cannot drift.
  const layerPackages = (file) => {
    const text = read(file);
    const start = text.indexOf('Playwright browser host libraries (ADR-062)');
    assert.ok(start !== -1, `${file}: missing the ADR-062 Playwright layer`);
    const run = text.slice(start);
    const m = run.match(/RUN apt-get update && apt-get install -y --no-install-recommends \\\n([\s\S]*?)\n\s*&& rm -rf \/var\/lib\/apt\/lists/);
    assert.ok(m, `${file}: Playwright layer RUN not in canonical shape`);
    return new Set(m[1].split(/[\s\\]+/).filter(Boolean));
  };
  const node = layerPackages('Dockerfile.node');
  const docker = layerPackages('Dockerfile.docker');
  const required = [
    // Engine stack, carried over from the previous layer.
    'libnss3', 'libgtk-4-1', 'libgstreamer1.0-0',
    // Updated names in playwright-core v1.66.1's `ubuntu26.04-arm64` lists.
    'libasound2t64', 'libicu78', 'libvpx12', 'libxml2-16', 'libx264-165',
    // ADR-062's deliberate packages, kept whether or not upstream lists them.
    'fonts-liberation', 'fonts-unifont', 'libflite1', 'libgraphene-1.0-0', 'libwebpmux3',
  ];
  for (const p of required) assert.ok(node.has(p), `node layer missing ${p}`);
  // Deliberately out of scope (ADR-062): Firefox's extra libraries and an X server.
  for (const p of ['libgtk-3-0t64', 'libavcodec62', 'xvfb']) {
    assert.ok(!node.has(p), `node layer gained ${p} — see ADR-062 before widening the set`);
  }
  assert.deepEqual([...node].sort(), [...docker].sort(),
    'node and docker Playwright layers have drifted apart');
});
