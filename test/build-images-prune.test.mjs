// build:images across the post-build prune (ADR-049).
//
// Deleting an old image version puts the whole image back into `UPDATING` for a few seconds, so
// the label step used to read `UPDATING` and abort a rebuild that had succeeded.
//
// These tests run the real script against a stateful stub `aws`. Time is virtual: a preload
// replaces both clocks, and only a `sleep` or a read marked `takes` moves them.
//
// The script mutates AWS, so a run must be unable to reach the real one. It gets a repo root of
// its own (so no `.env.local`), a synthetic pin, no inherited environment, and a PATH holding
// nothing but the stubs: a stub that cannot start is an ENOENT, not the next `aws` along.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { catalogFlavors } from '../dist/src/shared/flavor-reconcile.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLAVORS = catalogFlavors();
const FIRST = FLAVORS[0];
const ALL_LABELS = FLAVORS.map((f) => f.label).join(',');

const ENV = 'dev';
const ACCOUNT = '111122223333';
const REGION = 'us-west-2';
const LABELS_PARAM = `/lca/${ENV}/config/runner-labels`;
const arnParam = (name) => `/lca/${ENV}/config/image-arn-${name}`;

/**
 * Runs inside the stub `aws`. Each image holds a queue of states: a read consumes one, and the
 * last repeats forever. `ABSENT` and `DENIED` are failed reads, and `{ state, takes }` is a read
 * that takes that many virtual seconds. Every call is logged.
 */
function stubMain(fs, dir, argv) {
  const file = `${dir}/plane.json`;
  const plane = JSON.parse(fs.readFileSync(file, 'utf8'));
  const opt = (name) => argv[argv.indexOf(name) + 1];
  const op = `${argv[0]} ${argv[1]}`;
  const entry = { op };
  const finish = (out, err) => {
    fs.writeFileSync(file, JSON.stringify(plane));
    fs.appendFileSync(`${dir}/calls.jsonl`, `${JSON.stringify(entry)}\n`);
    if (err) {
      console.error(`An error occurred (${err}) when calling the operation`);
      process.exit(254);
    }
    console.log(typeof out === 'string' ? out : JSON.stringify(out));
    process.exit(0);
  };
  const arn = argv.includes('--image-identifier') ? opt('--image-identifier') : null;
  if (arn) entry.image = arn.split(':').pop();

  switch (op) {
    case 'sts get-caller-identity':
      return finish(plane.account);
    case 's3 cp':
      return finish('');
    case 'ssm get-parameter': {
      const name = opt('--name');
      return name in plane.params ? finish(plane.params[name]) : finish(null, 'ParameterNotFound');
    }
    case 'ssm put-parameter':
      entry.name = opt('--name');
      entry.value = opt('--value');
      plane.params[entry.name] = entry.value;
      return finish({ Version: 2 });
    case 'lambda-microvms list-microvms':
      return finish({ items: [] });
    case 'lambda-microvms list-managed-microvm-images':
      return finish({ items: [{ imageArn: 'arn:aws:lambda:us-west-2:aws:microvm-image:al2023-1' }] });
    case 'lambda-microvms get-microvm-image': {
      const queue = plane.states[arn] ?? ['UPDATED'];
      const { state, takes = 0 } = queue[0].state ? queue[0] : { state: queue[0] };
      fs.writeFileSync(`${dir}/took`, String(takes));
      plane.states[arn] = queue.length > 1 ? queue.slice(1) : queue;
      entry.state = state;
      if (state === 'ABSENT') return finish(null, 'ResourceNotFoundException');
      if (state === 'DENIED') return finish(null, 'AccessDeniedException');
      return finish({ state });
    }
    case 'lambda-microvms update-microvm-image':
      plane.states[arn] = ['UPDATING', 'UPDATED'];
      return finish({ imageArn: arn });
    case 'lambda-microvms list-microvm-image-versions':
      return finish({
        items: [1, 2, 3, 4].map((v) => ({
          imageVersion: String(v),
          createdAt: `2026-01-0${v}T00:00:00Z`,
        })),
      });
    case 'lambda-microvms delete-microvm-image-version':
      entry.version = opt('--image-version');
      plane.states[arn] = plane.afterPrune;
      return finish({});
    default:
      return finish(null, `UnstubbedCall: ${op}`);
  }
}

/**
 * Preloaded into the script: a virtual clock that advances by what each child process "took". A
 * child that outlasts its `timeout` is reported the way Node reports one, at the moment it would
 * have been killed.
 */
function virtualTime(cp, fs, syncBuiltinESMExports, dir) {
  let now = 0;
  const epoch = 1_800_000_000_000;
  Date.now = () => epoch + now;
  performance.now = () => now;
  const { spawnSync } = cp;
  cp.spawnSync = (cmd, args, { timeout = Infinity, ...options } = {}) => {
    fs.writeFileSync(`${dir}/took`, '0');
    const r = spawnSync(cmd, args, options);
    const seconds = cmd === 'sleep' ? args[0] : fs.readFileSync(`${dir}/took`, 'utf8');
    const took = 1000 * Number(seconds);
    now += Math.min(took, timeout);
    fs.writeFileSync(`${dir}/elapsed`, String(now / 1000));
    if (took <= timeout) return r;
    const error = Object.assign(new Error(`spawnSync ${cmd} ETIMEDOUT`), { code: 'ETIMEDOUT' });
    return { ...r, status: null, signal: options.killSignal ?? 'SIGTERM', stdout: '', error };
  };
  syncBuiltinESMExports();
}

/** Run the script. `afterPrune` is what the image reports once a version has been deleted. */
function run(t, args, { afterPrune, labels = ALL_LABELS, states = {}, awsShebang = '#!/bin/sh' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-build-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  // Copied, not linked: the script finds its repo root from its own real path.
  const script = path.join(root, 'scripts', 'build-images.mjs');
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'build-images.mjs'), script);
  for (const d of ['dist', 'microvm']) fs.symlinkSync(path.join(REPO_ROOT, d), path.join(root, d));

  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const exe = (name, body) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  const stub = path.join(dir, 'aws.cjs');
  fs.writeFileSync(
    stub,
    `(${stubMain})(require('node:fs'), ${JSON.stringify(dir)}, process.argv.slice(2));\n`,
  );
  exe('aws', `${awsShebang}\nexec '${process.execPath}' '${stub}' "$@"\n`);
  exe('sleep', '#!/bin/sh\nexit 0\n');
  exe('zip', '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(dir, 'elapsed'), '0');
  fs.writeFileSync(path.join(dir, 'calls.jsonl'), '');
  const clock = path.join(dir, 'clock.mjs');
  fs.writeFileSync(
    clock,
    `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
(${virtualTime})(cp, fs, syncBuiltinESMExports, ${JSON.stringify(dir)});
`,
  );
  fs.writeFileSync(
    path.join(dir, 'plane.json'),
    JSON.stringify({
      account: ACCOUNT,
      afterPrune,
      states,
      params: {
        ...(labels === null ? {} : { [LABELS_PARAM]: labels }),
        [`/lca/${ENV}/config/image-code-bucket`]: 'bucket',
        [`/lca/${ENV}/config/image-build-role-arn`]: `arn:aws:iam::${ACCOUNT}:role/build`,
        [arnParam(FIRST.name)]: imageArn(FIRST.name),
      },
    }),
  );

  const r = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(clock).href, script, '--env', ENV, ...args],
    {
      encoding: 'utf8',
      cwd: root,
      timeout: 120_000, // a hung poll fails here instead of hanging the suite
      env: {
        PATH: bin,
        HOME: dir,
        TMPDIR: dir, // the script's staged contexts are removed with the fixture
        LCA_DEPLOY_ACCOUNT: ACCOUNT,
        LCA_DEPLOY_REGION: REGION,
        LCA_DEPLOY_ENV: ENV,
      },
    },
  );
  const lines = (f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean);
  const calls = lines('calls.jsonl').map((l) => JSON.parse(l));
  const of = (op) => calls.filter((c) => c.op.endsWith(op));
  return {
    status: r.status,
    out: `${r.stdout}\n${r.stderr}`,
    calls,
    elapsed: Number(lines('elapsed')[0]), // virtual seconds
    updated: of('update-microvm-image').map((c) => c.image),
    deleted: of('delete-microvm-image-version'),
    labelWrites: of('put-parameter').filter((c) => c.name === LABELS_PARAM),
    arnWrites: of('put-parameter').filter((c) => c.name !== LABELS_PARAM),
  };
}

const imageName = (name) => `lca-${ENV}-${name}`;
const imageArn = (name) =>
  `arn:aws:lambda:${REGION}:${ACCOUNT}:microvm-image:${imageName(name)}`;
const ONE = ['--flavor', FIRST.name, '--rebuild'];
const TRANSIENT = ['UPDATING', 'UPDATING', 'UPDATED'];

test('single flavor: a prune that briefly reports UPDATING does not fail the rebuild', (t) => {
  const r = run(t, ONE, { afterPrune: TRANSIENT });
  assert.equal(r.status, 0, r.out);
  // The transition was really driven: one stale version of four deleted, then the image was read
  // through UPDATING back to UPDATED.
  assert.deepEqual(r.deleted.map((c) => c.version), ['1'], 'the newest three versions are kept');
  const reads = r.calls
    .slice(r.calls.indexOf(r.deleted[0]))
    .filter((c) => c.op.endsWith('get-microvm-image'))
    .map((c) => c.state);
  assert.deepEqual(reads, TRANSIENT);
  // Already claimed: the allowlist is not rewritten.
  assert.deepEqual(r.labelWrites, []);
});

test('an update without --rebuild takes the same path', (t) => {
  const r = run(t, ['--flavor', FIRST.name], { afterPrune: TRANSIENT });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.deleted.length, 1);
});

test('catalog: every flavor is built although each prune reports UPDATING', (t) => {
  const r = run(t, ['--rebuild'], { afterPrune: TRANSIENT });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.updated, FLAVORS.map((f) => imageName(f.name)));
  assert.equal(r.deleted.length, FLAVORS.length);
});

test('a missing label is appended after the ARN write, on a usable read', (t) => {
  const r = run(t, ONE, { afterPrune: TRANSIENT, labels: 'ubuntu-latest' });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.labelWrites.map((c) => c.value), [`ubuntu-latest,${FIRST.label}`]);
  assert.deepEqual(r.arnWrites.map((c) => [c.name, c.value]), [
    [arnParam(FIRST.name), imageArn(FIRST.name)],
  ]);
  const at = r.calls.indexOf(r.labelWrites[0]);
  assert.ok(r.calls.indexOf(r.arnWrites[0]) < at, 'the ARN must be written before the label');
  const lastRead = r.calls.slice(0, at).findLast((c) => c.op.endsWith('get-microvm-image'));
  assert.equal(lastRead.state, 'UPDATED', 'the read behind the label write must be usable');
});

// Virtual seconds: the build poll waits 15 before the prune, and the settle budget is 300.
const SETTLE_START = 15;
const SETTLE_END = SETTLE_START + 300;
const TIMEOUT = /post-prune settle timeout/;

test('a slow read that answers inside the settle budget is accepted', (t) => {
  const r = run(t, ONE, { afterPrune: ['UPDATING', { state: 'UPDATED', takes: 294 }] });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.elapsed, SETTLE_END - 1);
});

for (const [name, afterPrune, message, elapsed] of [
  ['UPDATE_FAILED', ['UPDATING', 'UPDATE_FAILED'], /is UPDATE_FAILED, not a usable state/, SETTLE_START + 5],
  ['an absent image', ['ABSENT'], /is absent, not a usable state/, SETTLE_START],
  ['an unreadable image', ['DENIED'], /could NOT be read/, SETTLE_START],
  ['an image stuck in UPDATING', ['UPDATING'], TIMEOUT, SETTLE_END],
  // The read is cut off at the deadline, whatever it would have said.
  ['a read that hangs', ['UPDATING', { state: 'UPDATED', takes: 3600 }], TIMEOUT, SETTLE_END],
  // The read completes, but only as the budget runs out.
  ['a usable read that is too late', ['UPDATING', { state: 'UPDATED', takes: 295 }], TIMEOUT, SETTLE_END],
  // Two seconds are left, so the 5 s delay is cut short too.
  ['a delay that would overrun', [{ state: 'UPDATING', takes: 298 }, 'UPDATED'], TIMEOUT, SETTLE_END],
]) {
  test(`${name} after the prune stops the catalog run and writes no label`, (t) => {
    const r = run(t, ['--rebuild'], { afterPrune, labels: 'ubuntu-latest' });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, message);
    assert.equal(r.elapsed, elapsed);
    assert.equal(r.deleted.length, 1, 'the failure must come after the prune');
    assert.deepEqual(r.updated, [imageName(FIRST.name)], 'no later flavor may be built');
    assert.deepEqual(r.labelWrites, []);
  });
}

test('the settle timeout names the no-rebuild recovery', (t) => {
  const r = run(t, ONE, { afterPrune: ['UPDATING'] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, new RegExp(`--env ${ENV} --flavor ${FIRST.name} --publish-label-only`));
});

test('fixture: a stub aws that cannot start fails the run instead of finding another aws', (t) => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-other-aws-'));
  const reached = path.join(elsewhere, 'reached');
  fs.writeFileSync(path.join(elsewhere, 'aws'), `#!/bin/sh\necho x > '${reached}'\n`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${elsewhere}${path.delimiter}${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });
  const r = run(t, ONE, { afterPrune: TRANSIENT, awsShebang: '#!/nonexistent/interpreter' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Cannot resolve caller identity/);
  assert.deepEqual(r.calls, []);
  assert.equal(fs.existsSync(reached), false, 'another aws on the caller PATH was executed');
});

test('--skip-label still settles the image but never touches the allowlist', (t) => {
  const args = [...ONE, '--skip-label'];
  const ok = run(t, args, { afterPrune: TRANSIENT, labels: 'ubuntu-latest' });
  assert.equal(ok.status, 0, ok.out);
  assert.equal(ok.arnWrites.length, 1);
  assert.deepEqual(ok.labelWrites, []);

  const failed = run(t, args, { afterPrune: ['UPDATING', 'UPDATE_FAILED'] });
  assert.equal(failed.status, 1, 'a failed image must not be reported as a successful build');
});

test('--publish-label-only refuses an UPDATING image at once, without waiting', (t) => {
  const r = run(t, ['--flavor', FIRST.name, '--publish-label-only'], {
    labels: 'ubuntu-latest',
    states: { [imageArn(FIRST.name)]: ['UPDATING', 'UPDATED'] },
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /refusing to add .* is UPDATING, not a usable state/);
  assert.equal(r.elapsed, 0);
  assert.deepEqual(r.labelWrites, []);
});

test('--dry-run makes no AWS call and does not wait', (t) => {
  const r = run(t, ['--rebuild', '--dry-run'], {});
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, []);
  assert.equal(r.elapsed, 0);
});
