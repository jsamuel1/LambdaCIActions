// Limits on one workflow file (ADR-017, spec 03 § Discovery): the parser's own, and what the
// Discovery λ does with a file over them. SSM, DynamoDB and GitHub are stubbed at the client.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

process.env.APP_ID_PARAM = '/t/app-id';
process.env.APP_PEM_PARAM = '/t/app-pem';
process.env.TABLE_NAME = 't';
process.env.AWS_REGION ??= 'us-west-2';

const { parseWorkflow } = await import('../dist/src/ingest/workflow-parser.js');
const { WorkflowParseError } = await import('../dist/src/shared/types.js');
const { handler } = await import('../dist/src/discover/handler.js');

const PATH = '.github/workflows/ci.yml';
const jobs = (n, body) => Array.from({ length: n }, (_, i) => `  j${i}: ${body}`).join('\n');

test('a shared matrix used by many jobs is refused once its full size is over the limit', () => {
  const dims = Array.from({ length: 5_000 }, (_, i) => `a${i}`).join(',');
  const yaml =
    `x-dims: &d [${dims}]\n` +
    'x-job: &j {runs-on: ubuntu-latest, strategy: {matrix: {v: *d}}}\n' +
    `jobs:\n${jobs(900, '*j')}\n`;
  assert.throws(() => parseWorkflow(PATH, yaml), (e) => e instanceof WorkflowParseError && /expanded/.test(e.message));
});

test('a shared long script used by many jobs is refused the same way', () => {
  const yaml =
    `x-job: &j {runs-on: ubuntu-latest, steps: [{run: "${'A'.repeat(100_000)}"}]}\n` +
    `jobs:\n${jobs(500, '*j')}\n`;
  assert.throws(() => parseWorkflow(PATH, yaml), (e) => e instanceof WorkflowParseError && /expanded/.test(e.message));
});

test('aliases of aliases are measured without being expanded', () => {
  let yaml = 'x0: &x0 [a, a]\n';
  for (let i = 1; i <= 60; i++) yaml += `x${i}: &x${i} [*x${i - 1}, *x${i - 1}]\n`;
  assert.throws(() => parseWorkflow(PATH, `${yaml}jobs: {}\n`), WorkflowParseError);
});

test('alias count, nesting through aliases and file size each have a limit', () => {
  assert.throws(
    () => parseWorkflow(PATH, `x: &x {runs-on: ubuntu-latest}\njobs:\n${jobs(1_001, '*x')}\n`),
    (e) => e instanceof WorkflowParseError && /maxAliases/.test(e.message),
  );
  let deep = 'x0: &x0 [a]\n';
  for (let i = 1; i <= 120; i++) deep += `x${i}: &x${i} [*x${i - 1}]\n`;
  assert.throws(
    () => parseWorkflow(PATH, `${deep}jobs: {}\n`),
    (e) => e instanceof WorkflowParseError && /nested deeper/.test(e.message),
  );
  assert.throws(
    () => parseWorkflow(PATH, `jobs: {}\n# ${'x'.repeat(600 * 1024)}\n`),
    (e) => e instanceof WorkflowParseError && /larger than/.test(e.message),
  );
});

test('a workflow may hold 500 jobs, and no more', () => {
  const yaml = (n) => `jobs:\n${jobs(n, '{runs-on: ubuntu-latest}')}\n`;
  assert.equal(parseWorkflow(PATH, yaml(500)).jobs.length, 500);
  for (const text of [yaml(501), `jobs:\n${Array.from({ length: 50_000 }, (_, i) => ` j${i}:`).join('\n')}\n`]) {
    assert.throws(() => parseWorkflow(PATH, text), (e) => e instanceof WorkflowParseError && /too many jobs/.test(e.message));
  }
});

test('a very long runs-on list does not stop the scan', () => {
  const list = Array.from({ length: 150_000 }, () => 'a').join(',');
  let parsed;
  try {
    parsed = parseWorkflow(PATH, `jobs: {j: {runs-on: [${list}]}}`);
  } catch (e) {
    assert.ok(e instanceof WorkflowParseError, String(e));
  }
  assert.ok(!parsed || parsed.jobs.length === 1);
});

test('a workflow that contains an alias to its own parent is refused', () => {
  assert.throws(() => parseWorkflow(PATH, 'x: &x [*x]\njobs: {}\n'), WorkflowParseError);
});

test('ordinary YAML anchors still resolve', () => {
  const wf = parseWorkflow(
    PATH,
    [
      'on: push',
      'jobs:',
      '  a: &job',
      '    runs-on: ubuntu-latest',
      '    strategy: {matrix: {node: ["22", "24"]}}',
      '    steps: [{run: docker build .}]',
      '  b: *job',
    ].join('\n'),
  );
  assert.equal(wf.jobs.length, 2);
  assert.deepEqual(wf.jobs[1], { ...wf.jobs[0], id: 'b' });
  assert.deepEqual(wf.jobs[1].matrix_dims, { node: ['22', '24'] });
  assert.equal(wf.jobs[1].step_signals.needs_docker, true);
});

test('a large workflow without aliases still parses', () => {
  const yaml = `jobs:\n${jobs(300, `{runs-on: ubuntu-latest, steps: [{run: "${'x'.repeat(1_000)}"}]}`)}\n`;
  assert.equal(parseWorkflow(PATH, yaml).jobs.length, 300);
});

// ---- the Discovery λ ----------------------------------------------------------

const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const real = {
  fetch: globalThis.fetch,
  ssm: SSMClient.prototype.send,
  ddb: DynamoDBDocumentClient.prototype.send,
};
let files;
let stored;
let fetched;
let onFetch;

beforeEach(() => {
  files = {};
  stored = new Map();
  fetched = [];
  onFetch = undefined;
  SSMClient.prototype.send = async (cmd) => ({
    Parameter: { Value: cmd.input.Name.endsWith('pem') ? privateKey : '1' },
  });
  DynamoDBDocumentClient.prototype.send = async (cmd) => {
    if (cmd.constructor.name === 'PutCommand') {
      // The service's own rule.
      if (JSON.stringify(cmd.input.Item).length > 400 * 1024) throw new Error('Item size has exceeded the maximum');
      stored.set(cmd.input.Item.path, cmd.input.Item);
    }
    return { Items: [] };
  };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  globalThis.fetch = async (url) => {
    const p = new URL(url).pathname;
    if (p.endsWith('/access_tokens')) {
      return reply({ token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
    }
    if (p === '/repositories/2') return reply({ id: 2, full_name: 'o/r', default_branch: 'main' });
    if (p === '/repos/o/r/installation') return reply({ id: 1 });
    if (p.endsWith('/contents/.github/workflows')) {
      return reply(
        Object.entries(files).map(([name, f]) => ({
          type: 'file', name, path: `.github/workflows/${name}`, sha: `sha-${name}`, size: f.size ?? f.length,
        })),
      );
    }
    const name = p.split('/').pop();
    fetched.push(name);
    onFetch?.(name);
    if (files[name].size) return reply({ encoding: 'none', content: '', sha: 'x' });
    return reply({ encoding: 'base64', content: Buffer.from(files[name]).toString('base64'), sha: `sha-${name}` });
  };
});
afterEach(() => {
  globalThis.fetch = real.fetch;
  SSMClient.prototype.send = real.ssm;
  DynamoDBDocumentClient.prototype.send = real.ddb;
});

const scan = () =>
  handler({
    Records: [
      {
        messageId: 'm1',
        body: JSON.stringify({ installationId: 1, repoId: 2, owner: 'o', repo: 'r', repoFullName: 'o/r', reason: 'push' }),
      },
    ],
  });

test('files over a limit get a parseError row and the rest of the repo is still scanned', async () => {
  files['1-aliases.yml'] =
    `x-d: &d [${'a,'.repeat(5_000)}a]\nx-j: &j {runs-on: x, strategy: {matrix: {v: *d}}}\njobs:\n${jobs(900, '*j')}\n`;
  files['2-many-jobs.yml'] = `jobs:\n${jobs(4_000, '{runs-on: ubuntu-latest}')}\n`;
  files['2a-large-values.yml'] = `jobs:\n${jobs(400, `{runs-on: ubuntu-latest, services: {${'s'.repeat(1_000)}: {image: x}}}`)}\n`;
  files['3-huge.yml'] = { size: 2_000_000 };
  files['3a-long-alias.yml'] = `jobs: *${'a'.repeat(450_000)}\n`;
  files['3b-long-tag.yml'] = `jobs: !<${'a'.repeat(450_000)}> x\n`;
  files['4-good.yml'] = 'name: good\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n';

  assert.deepEqual(await scan(), { batchItemFailures: [] });

  const row = (n) => stored.get(`.github/workflows/${n}`);
  assert.match(row('1-aliases.yml').parseError, /expanded/);
  assert.match(row('2-many-jobs.yml').parseError, /too many jobs/);
  assert.match(row('2a-large-values.yml').parseError, /to store its analysis/);
  assert.match(row('3-huge.yml').parseError, /larger than/);
  for (const n of ['3a-long-alias.yml', '3b-long-tag.yml']) {
    assert.match(row(n).parseError, /malformed YAML/);
    assert.ok(row(n).parseError.length < 400, `${n}: ${row(n).parseError.length}`);
  }
  assert.equal(row('3-huge.yml').lastParsedSha, 'sha-3-huge.yml');
  assert.equal(fetched.includes('3-huge.yml'), false, 'an oversized file is not downloaded');
  assert.equal(row('4-good.yml').parseError, undefined);
  assert.deepEqual(row('4-good.yml').parsed.jobs.map((j) => j.id), ['build']);
});

test('an ordinary YAML error is kept whole', () => {
  assert.throws(
    () => parseWorkflow(PATH, 'on: push\njobs:\n  a: [1, 2\n'),
    (e) => e instanceof WorkflowParseError && /malformed YAML: .*\(\d+:\d+\)/s.test(e.message) && !e.message.endsWith('…'),
  );
});

const GOOD = 'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n';
const notScanned = () => [...stored.values()].filter((r) => /not scanned/.test(r.parseError ?? ''));

test('one scan reads at most 300 files and lists the others as not scanned', async () => {
  for (let i = 0; i < 320; i++) files[`w${String(i).padStart(3, '0')}.yml`] = GOOD;
  assert.deepEqual(await scan(), { batchItemFailures: [] });
  assert.equal(fetched.length, 300);
  assert.equal(stored.size, 320);
  assert.equal(notScanned().length, 20);
  assert.match(stored.get('.github/workflows/w300.yml').parseError, /at most 300 workflow files/);
  assert.equal(stored.get('.github/workflows/w299.yml').parsed.jobs.length, 1);
});

test('a scan stops reading at its time limit, and the next one starts with a full limit', async (t) => {
  for (let i = 0; i < 10; i++) files[`w${i}.yml`] = GOOD;
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  onFetch = () => (clock += 50_000);
  assert.deepEqual(await scan(), { batchItemFailures: [] });
  assert.equal(fetched.length, 4);
  assert.equal(stored.size, 10);
  assert.equal(notScanned().length, 6);
  assert.match(stored.get('.github/workflows/w9.yml').parseError, /time limit/);

  onFetch = undefined;
  await scan();
  assert.deepEqual(notScanned(), []);
});
