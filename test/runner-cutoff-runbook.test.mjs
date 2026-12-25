// The commands in docs/RUNBOOK.md, "Runner agent cutoff", run as written: the blocks are read out of
// the document and executed in bash against a stub `aws`, so an edit that loosens a guard fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnvFile, validateTarget } from '../dist/lib/deploy-env.js';
import { resolveRunnerCutoffRepo } from '../dist/lib/env-config.js';
import { parseCutoffRepo } from '../dist/src/shared/runner-cutoff.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const section = read('docs/RUNBOOK.md').split('\n### Runner agent cutoff\n')[1].split('\n### ')[0];
const blocksOf = (text) => [...text.matchAll(/^ *```bash\n([\s\S]*?)^ *```$/gm)].map((m) => m[1]);
const blocks = blocksOf(section);
const drill = blocksOf(section.split('\n#### Prove the scheduled check (dev)\n')[1]);
const block = (needle) => {
  const hits = blocks.filter((b) => b.includes(needle));
  assert.equal(hits.length, 1, `${hits.length} runbook blocks contain ${needle}`);
  return hits[0];
};
const SETUP = block('lca_env=dev\n') + block('on_target() {');
const INJECT = block('put-metric-data');
const READ = block('describe-alarm-history');

const DEV = { LCA_DEPLOY_ACCOUNT: '111122223333', LCA_DEPLOY_REGION: 'us-west-2', LCA_DEPLOY_ENV: 'dev' };
const envFile = (pin) => Object.entries(pin).map(([k, v]) => `${k}=${v}\n`).join('');

/** Runs `script` at a checkout pinned to DEV; `pin <text>` in it rewrites .env.local. */
function run(script, { pin = envFile(DEV), caller = '111122223333', alarm = 'OK' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-runbook-'));
  try {
    fs.symlinkSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, '.env.local'), pin);
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(
      path.join(dir, 'bin', 'aws'),
      `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  *get-caller-identity*) echo "${caller}" ;;
  *describe-alarms*) echo "${alarm}" ;;
esac
`,
      { mode: 0o755 },
    );
    const env = { ...process.env, PATH: `${dir}/bin${path.delimiter}${process.env.PATH}` };
    for (const key of Object.keys(DEV)) delete env[key];
    const r = spawnSync('bash', ['-c', `pin() { printf %s "$1" > .env.local; }\n${script}`], {
      cwd: dir,
      encoding: 'utf8',
      env,
    });
    const log = path.join(dir, 'calls');
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    return { ...r, calls, writes: calls.filter((c) => c.includes('put-metric-data')) };
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}
const change = (pin) => `pin '${envFile({ ...DEV, ...pin })}'\n`;

test('drill: on target with an OK alarm, one sample goes to the pinned region', () => {
  const r = run(SETUP + INJECT);
  assert.equal(r.writes.length, 1, r.stderr);
  assert.match(r.writes[0], /^--profile your-aws-profile --region us-west-2 cloudwatch put-metric-data /);
  assert.match(r.stdout, /injected_at=\d+/);
});

test('drill: nothing is written unless the current pin, the sign-in and the alarm all agree', () => {
  const prod = { ...DEV, LCA_DEPLOY_ENV: 'prod' };
  const cases = {
    'region pin changed': [SETUP + change({ LCA_DEPLOY_REGION: 'us-east-1' }) + INJECT],
    'account pin changed': [SETUP + change({ LCA_DEPLOY_ACCOUNT: '444455556666' }) + INJECT],
    'env pin changed': [SETUP + change({ LCA_DEPLOY_ENV: 'prod' }) + INJECT],
    'env pin removed': [SETUP + change({ LCA_DEPLOY_ENV: '' }) + INJECT],
    'pin overridden lower in the file': [
      `${SETUP}echo '  LCA_DEPLOY_REGION = us-east-1' >> .env.local\n${INJECT}`,
    ],
    'pin file removed': [`${SETUP}rm .env.local\n${INJECT}`],
    'signed in to another account': [SETUP + INJECT, { caller: '444455556666' }],
    'not signed in': [SETUP + INJECT, { caller: '' }],
    'shell set up for prod': [
      SETUP.replace('lca_env=dev', 'lca_env=prod') + INJECT,
      { pin: envFile(prod) },
    ],
    'alarm in ALARM': [SETUP + INJECT, { alarm: 'ALARM' }],
    'alarm absent': [SETUP + INJECT, { alarm: 'None' }],
  };
  for (const [name, [script, opts]] of Object.entries(cases)) {
    const r = run(script, opts);
    assert.deepEqual(r.writes, [], name);
    assert.match(r.stderr, /nothing was written/, name);
    assert.doesNotMatch(r.stdout, /injected_at=/, name);
  }
});

test('drill: pasting the setup again moves to a changed pin', () => {
  const r = run(SETUP + change({ LCA_DEPLOY_REGION: 'us-east-1' }) + SETUP + INJECT);
  assert.equal(r.writes.length, 1, r.stderr);
  assert.match(r.writes[0], /--region us-east-1 /);
});

test('a read after the pin changed is refused, not sent to the old region', () => {
  const r = run(`${SETUP}injected_at=1\n${change({ LCA_DEPLOY_REGION: 'us-east-1' })}${READ}`);
  assert.match(r.stderr, /NOT ON TARGET/);
  assert.deepEqual(r.calls.filter((c) => c.includes('describe-alarm-history')), []);
});

test('every block that reaches AWS checks its target first, and drill blocks require dev', () => {
  const guarded = (b) => /\blca_aws |\bcdk (diff|deploy)\b/.test(b) && !b.includes('on_target() {');
  const opening = (b) => b.slice(0, b.search(/\blca_aws |\bnpx cdk /));
  assert.ok(drill.filter(guarded).length >= 8);
  for (const b of blocks.filter(guarded)) {
    assert.match(opening(b), drill.includes(b) ? /\bon_target dev\b/ : /\bon_target\b/, b);
  }
  for (const b of blocks) if (!b.includes('on_target() {')) assert.doesNotMatch(b, /(^|[\s(])aws /, b);
});

test('the .env.local activation block works as pasted', () => {
  const sample = block('LCA_RUNNER_CUTOFF_REPO=');
  const { LCA_DEPLOY_ENV: _, ...rest } = DEV;
  const file = parseEnvFile(envFile(rest) + sample);
  assert.equal(validateTarget(file, { env: 'dev' }).env, 'dev');
  assert.deepEqual(parseCutoffRepo(resolveRunnerCutoffRepo('dev', () => undefined, file)), {
    owner: 'jsamuel1',
    repo: 'LambdaCIActions',
  });
});

test('no documented .env.local setting has a comment after its value', () => {
  const docs = fs.readdirSync(path.join(ROOT, 'docs'), { recursive: true }).filter((f) => f.endsWith('.md'));
  const files = [...docs.map((f) => path.join('docs', f)), 'README.md', '.env.local.example', 'lib/deploy-env.ts'];
  for (const f of files) {
    const bad = read(f).split('\n').filter((l) => /^\W*(LCA_[A-Z_]+|AWS_PROFILE)=\S*\s+#/.test(l));
    assert.deepEqual(bad, [], f);
  }
});
