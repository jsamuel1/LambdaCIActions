// build:images across the post-build prune (ADR-049).
//
// Deleting an old image version puts the whole image back into `UPDATING` for a few seconds, so
// the label step used to read `UPDATING` and abort a rebuild that had succeeded.
//
// These tests run the real script against a stateful stub `aws`. Time is virtual: the script
// waits by spawning `sleep`, so a stub `sleep` records the seconds and a preload makes
// `Date.now()` advance by exactly that much.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { catalogFlavors } from '../dist/src/shared/flavor-reconcile.js';
import { loadEnvLocal, validateTarget } from '../dist/lib/deploy-env.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLAVORS = catalogFlavors();
const FIRST = FLAVORS[0];
const ALL_LABELS = FLAVORS.map((f) => f.label).join(',');

// The script resolves its pin from a machine-local `.env.local` first, so the stub has to answer
// for whatever that names. A pin the script would itself reject skips with the reason.
const RAW_PIN = loadEnvLocal(REPO_ROOT) ?? {
  LCA_DEPLOY_ACCOUNT: '111122223333',
  LCA_DEPLOY_REGION: 'us-west-2',
};
let pin = null;
let skip = false;
try {
  pin = validateTarget(RAW_PIN);
} catch (e) {
  skip = `unusable deploy pin: ${e.message}`;
}
const ENV = pin?.env ?? 'dev';
const LABELS_PARAM = `/lca/${ENV}/config/runner-labels`;
const arnParam = (name) => `/lca/${ENV}/config/image-arn-${name}`;

/**
 * Runs inside the stub `aws`. Each image holds a queue of states: a read consumes one, and the
 * last repeats forever. `ABSENT` and `DENIED` are failed reads. Every call is logged.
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
      const state = queue[0];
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

/** Run the script. `afterPrune` is what the image reports once a version has been deleted. */
function run(t, args, { afterPrune, labels = ALL_LABELS, states = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-build-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const exe = (name, body) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  exe(
    'aws',
    `#!${process.execPath}\n(${stubMain})(require('node:fs'), ${JSON.stringify(dir)}, process.argv.slice(2));\n`,
  );
  exe('sleep', `#!/bin/sh\necho "$1" >> '${dir}/slept'\n`);
  exe('zip', '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(dir, 'slept'), '');
  fs.writeFileSync(path.join(dir, 'calls.jsonl'), '');
  const sleptSeconds = `fs.readFileSync(${JSON.stringify(path.join(dir, 'slept'))}, 'utf8')
    .split('\\n').reduce((sum, s) => sum + Number(s), 0)`;
  const clock = path.join(dir, 'clock.mjs');
  fs.writeFileSync(
    clock,
    `import fs from 'node:fs';\nDate.now = () => 1_800_000_000_000 + 1000 * ${sleptSeconds};\n`,
  );
  fs.writeFileSync(
    path.join(dir, 'plane.json'),
    JSON.stringify({
      account: pin.account,
      afterPrune,
      states,
      params: {
        ...(labels === null ? {} : { [LABELS_PARAM]: labels }),
        [`/lca/${ENV}/config/image-code-bucket`]: 'bucket',
        [`/lca/${ENV}/config/image-build-role-arn`]: 'arn:aws:iam::111122223333:role/build',
        [arnParam(FIRST.name)]: imageArn(FIRST.name),
      },
    }),
  );

  const r = spawnSync(
    process.execPath,
    [
      '--import',
      pathToFileURL(clock).href,
      path.join(REPO_ROOT, 'scripts', 'build-images.mjs'),
      '--env',
      ENV,
      ...args,
    ],
    {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      timeout: 120_000, // a hung poll fails here instead of hanging the suite
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        TMPDIR: dir, // the script's staged contexts are removed with the fixture
        LCA_DEPLOY_ACCOUNT: pin.account,
        LCA_DEPLOY_REGION: pin.region,
        LCA_DEPLOY_ENV: pin.env ?? '',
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
    slept: lines('slept').reduce((sum, s) => sum + Number(s), 0),
    updated: of('update-microvm-image').map((c) => c.image),
    deleted: of('delete-microvm-image-version'),
    labelWrites: of('put-parameter').filter((c) => c.name === LABELS_PARAM),
    arnWrites: of('put-parameter').filter((c) => c.name !== LABELS_PARAM),
  };
}

const imageName = (name) => `lca-${ENV}-${name}`;
const imageArn = (name) =>
  `arn:aws:lambda:${pin.region}:${pin.account}:microvm-image:${imageName(name)}`;
const ONE = ['--flavor', FIRST.name, '--rebuild'];
const TRANSIENT = ['UPDATING', 'UPDATING', 'UPDATED'];

test('single flavor: a prune that briefly reports UPDATING does not fail the rebuild', { skip }, (t) => {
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

test('an update without --rebuild takes the same path', { skip }, (t) => {
  const r = run(t, ['--flavor', FIRST.name], { afterPrune: TRANSIENT });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.deleted.length, 1);
});

test('catalog: every flavor is built although each prune reports UPDATING', { skip }, (t) => {
  const r = run(t, ['--rebuild'], { afterPrune: TRANSIENT });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.updated, FLAVORS.map((f) => imageName(f.name)));
  assert.equal(r.deleted.length, FLAVORS.length);
});

test('a missing label is appended after the ARN write, on a usable read', { skip }, (t) => {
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

for (const [name, afterPrune, message] of [
  ['UPDATE_FAILED', ['UPDATING', 'UPDATE_FAILED'], /is UPDATE_FAILED, not a usable state/],
  ['an absent image', ['ABSENT'], /is absent, not a usable state/],
  ['an unreadable image', ['DENIED'], /could NOT be read/],
  ['an image stuck in UPDATING', ['UPDATING'], /post-prune settle timeout/],
]) {
  test(`${name} after the prune stops the catalog run and writes no label`, { skip }, (t) => {
    const r = run(t, ['--rebuild'], { afterPrune, labels: 'ubuntu-latest' });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, message);
    assert.equal(r.deleted.length, 1, 'the failure must come after the prune');
    assert.deepEqual(r.updated, [imageName(FIRST.name)], 'no later flavor may be built');
    assert.deepEqual(r.labelWrites, []);
  });
}

test('the settle wait is bounded, and its error names the no-rebuild recovery', { skip }, (t) => {
  const r = run(t, ONE, { afterPrune: ['UPDATING'] });
  assert.equal(r.status, 1, r.out);
  // 15 s of this is the build poll; the rest is the settle deadline, in virtual time.
  assert.equal(r.slept, 15 + 300);
  assert.match(r.out, new RegExp(`--env ${ENV} --flavor ${FIRST.name} --publish-label-only`));
});

test('--skip-label still settles the image but never touches the allowlist', { skip }, (t) => {
  const args = [...ONE, '--skip-label'];
  const ok = run(t, args, { afterPrune: TRANSIENT, labels: 'ubuntu-latest' });
  assert.equal(ok.status, 0, ok.out);
  assert.equal(ok.arnWrites.length, 1);
  assert.deepEqual(ok.labelWrites, []);

  const failed = run(t, args, { afterPrune: ['UPDATING', 'UPDATE_FAILED'] });
  assert.equal(failed.status, 1, 'a failed image must not be reported as a successful build');
});

test('--publish-label-only refuses an UPDATING image at once, without waiting', { skip }, (t) => {
  const r = run(t, ['--flavor', FIRST.name, '--publish-label-only'], {
    labels: 'ubuntu-latest',
    states: { [imageArn(FIRST.name)]: ['UPDATING', 'UPDATED'] },
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /refusing to add .* is UPDATING, not a usable state/);
  assert.equal(r.slept, 0);
  assert.deepEqual(r.labelWrites, []);
});

test('--dry-run makes no AWS call and does not wait', { skip }, (t) => {
  const r = run(t, ['--rebuild', '--dry-run'], {});
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, []);
  assert.equal(r.slept, 0);
});
