// The rewrite λ builds on, and opens a PR from, a branch that holds only its own `runs-on:` edits
// (ADR-031). Runs the real handler against a small model of a GitHub repository.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

process.env.APP_ID_PARAM = '/t/app-id';
process.env.APP_PEM_PARAM = '/t/app-pem';
process.env.TABLE_NAME = 't';
process.env.LCA_ENV = 'dev';
process.env.REWRITE_ENABLED = 'true';
process.env.AWS_REGION ??= 'us-west-2';

const { handler } = await import('../dist/src/rewrite/handler.js');
const { isRewriteOf, rewriteBranchName } = await import('../dist/src/mgmt/rewrite.js');
const { parseWorkflow } = await import('../dist/src/ingest/workflow-parser.js');

const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const BRANCH = rewriteBranchName('dev');
const CI = '.github/workflows/ci.yml';
const LINT = '.github/workflows/lint.yml';
const wf = (runsOn, step = 'npm test') =>
  `# build\non: push\njobs:\n  build:\n    runs-on: ${runsOn}\n    steps:\n      - run: ${step}\n`;
const OURS = '[self-hosted, lambda-ci]';

const real = {
  fetch: globalThis.fetch,
  log: console.log,
  error: console.error,
  ssm: SSMClient.prototype.send,
  ddb: DynamoDBDocumentClient.prototype.send,
};

/** commits: sha → { parents, files }; branches: name → sha. */
let repo;
let logs;
let onWrite;

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
function commit(branch, changes, { from, parents } = {}) {
  const tip = repo.branches[branch] ?? repo.branches[from];
  const files = { ...repo.commits[tip]?.files, ...changes };
  for (const [k, v] of Object.entries(files)) if (v === null) delete files[k];
  const sha = sha1(`${Object.keys(repo.commits).length}`);
  repo.commits[sha] = { parents: parents ?? (tip ? [tip] : []), files };
  repo.branches[branch] = sha;
  return sha;
}
function ancestors(sha) {
  const out = [];
  const queue = [sha];
  while (queue.length) {
    const s = queue.shift();
    if (out.includes(s)) continue;
    out.push(s);
    queue.push(...repo.commits[s].parents);
  }
  return out;
}

function github(method, url, body) {
  const u = new URL(url);
  const p = decodeURIComponent(u.pathname).replace('/repos/octo/repo', '');
  if (p.endsWith('/access_tokens')) {
    return [201, { token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() }];
  }
  if (p === '/repositories/2') return [200, { id: 2, full_name: 'octo/repo', default_branch: 'main' }];
  if (p.startsWith('/git/ref/heads/')) {
    const sha = repo.branches[p.slice('/git/ref/heads/'.length)];
    return sha ? [200, { object: { sha } }] : [404, { message: 'Not Found' }];
  }
  if (p === '/git/refs') {
    repo.branches[body.ref.replace('refs/heads/', '')] = body.sha;
    return [201, {}];
  }
  if (p.startsWith('/compare/')) {
    const [base, head] = p.slice('/compare/'.length).split('...');
    const baseLine = ancestors(repo.branches[base]);
    const mergeBase = ancestors(head).find((s) => baseLine.includes(s));
    const a = repo.commits[mergeBase].files;
    const b = repo.commits[head].files;
    const files = [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .filter((f) => a[f] !== b[f])
      .map((f) => ({
        filename: f,
        status: a[f] === undefined ? 'added' : b[f] === undefined ? 'removed' : 'modified',
      }))
      .slice(0, 300);
    return [200, { merge_base_commit: { sha: mergeBase }, files }];
  }
  if (p.startsWith('/contents/')) {
    const file = p.slice('/contents/'.length);
    if (method === 'PUT') {
      const tip = repo.commits[repo.branches[body.branch]];
      if (sha1(tip.files[file]) !== body.sha) return [409, { message: 'sha mismatch' }];
      commit(body.branch, { [file]: Buffer.from(body.content, 'base64').toString() });
      onWrite?.();
      return [200, {}];
    }
    const ref = u.searchParams.get('ref');
    const content = repo.commits[repo.branches[ref] ?? ref].files[file];
    if (content === undefined) return [404, { message: 'Not Found' }];
    return [200, { encoding: 'base64', content: Buffer.from(content).toString('base64'), sha: sha1(content) }];
  }
  if (p === '/pulls' && method === 'GET') {
    return [200, repo.pulls.filter((x) => `octo:${x.head}` === u.searchParams.get('head'))];
  }
  if (p === '/pulls') {
    if (repo.branches[body.head] === repo.branches[body.base]) {
      return [422, { message: 'No commits between main and it' }];
    }
    const pull = { number: repo.pulls.length + 1, html_url: `https://github.test/pull/${repo.pulls.length + 1}`, ...body };
    repo.pulls.push(pull);
    return [201, pull];
  }
  throw new Error(`unexpected ${method} ${p}`);
}

beforeEach(() => {
  repo = { commits: {}, branches: {}, pulls: [] };
  logs = [];
  onWrite = undefined;
  commit('main', { [CI]: wf('ubuntu-latest'), [LINT]: wf('ubuntu-latest'), 'README.md': 'hi\n' });
  SSMClient.prototype.send = async (cmd) => ({
    Parameter: { Value: cmd.input.Name.endsWith('pem') ? privateKey : '1' },
  });
  DynamoDBDocumentClient.prototype.send = async (cmd) =>
    cmd.constructor.name === 'GetCommand'
      ? { Item: { repoId: 2, rewriteEnabled: true } }
      : {
          Items: [CI, LINT].map((path) => ({
            installationId: 1,
            path,
            parsed: parseWorkflow(path, wf('ubuntu-latest')),
            routes: { build: { flavor: 'base' } },
          })),
        };
  globalThis.fetch = async (url, init = {}) => {
    const [status, body] = github(init.method ?? 'GET', url, init.body && JSON.parse(init.body));
    return new Response(JSON.stringify(body), { status });
  };
  console.log = (line) => logs.push(JSON.parse(line));
  console.error = () => {};
});
afterEach(() => {
  Object.assign(console, { log: real.log, error: real.error });
  globalThis.fetch = real.fetch;
  SSMClient.prototype.send = real.ssm;
  DynamoDBDocumentClient.prototype.send = real.ddb;
});

async function request() {
  const res = await handler({
    Records: [
      {
        messageId: 'm1',
        body: JSON.stringify({ installationId: 1, repoId: 2, owner: 'octo', repo: 'repo', repoFullName: 'octo/repo', actor: 'a' }),
      },
    ],
  });
  return { failed: res.batchItemFailures.length, last: logs.at(-1) };
}

test('a first request commits the rewrite and opens its PR', async () => {
  const { failed, last } = await request();
  assert.equal(failed, 0);
  assert.equal(last.status, 'opened');
  assert.equal(repo.pulls.length, 1);
  assert.equal(repo.commits[repo.branches[BRANCH]].files[CI], wf(OURS));
});

test('the PR text names the commit it describes, also when the commits came earlier', async () => {
  const describes = (sha) => new RegExp(`At commit ${sha}, only .runs-on. lines differ`);
  await request();
  const checked = repo.branches[BRANCH];
  assert.match(repo.pulls[0].body, describes(checked));
  commit(BRANCH, { 'README.md': 'changed\n' });
  assert.equal((await request()).last.status, 'other-changes');
  assert.match(repo.pulls[0].body, describes(checked));

  repo.pulls = [];
  delete repo.branches[BRANCH];
  const earlier = commit(BRANCH, { [CI]: wf(OURS), [LINT]: wf(OURS) }, { from: 'main' });
  await request();
  assert.match(repo.pulls[0].body, describes(earlier));
});

test('a second request, and one after the default branch moved on, reuse the same PR', async () => {
  await request();
  assert.match((await request()).last.reason, /already open/);
  // "Update branch" on GitHub: main moves, then is merged into the rewrite branch.
  const main = commit('main', { 'README.md': 'new\n', [LINT]: wf('ubuntu-latest', 'npm run lint') });
  commit(BRANCH, { 'README.md': 'new\n', [LINT]: wf(OURS, 'npm run lint') }, { parents: [repo.branches[BRANCH], main] });
  assert.match((await request()).last.reason, /already open/);
  assert.equal(repo.pulls.length, 1);
});

test('a rewrite that was only partly committed is completed', async () => {
  commit(BRANCH, { [CI]: wf(OURS) }, { from: 'main' });
  const { last } = await request();
  assert.equal(last.status, 'opened');
  assert.equal(repo.commits[repo.branches[BRANCH]].files[LINT], wf(OURS));
});

test('a complete rewrite whose PR never opened gets its PR', async () => {
  commit(BRANCH, { [CI]: wf(OURS), [LINT]: wf(OURS) }, { from: 'main' });
  assert.equal((await request()).last.status, 'opened');
  assert.equal(repo.pulls.length, 1);
});

const other = {
  'another file': { 'README.md': 'changed\n' },
  'a new workflow': { '.github/workflows/new.yml': wf(OURS) },
  'a removed workflow': { [LINT]: null },
  'another line of a workflow': { [CI]: wf(OURS, 'npm run other') },
  'a runs-on value we would not write': { [CI]: wf('[self-hosted, big]') },
};
for (const [name, change] of Object.entries(other)) {
  test(`an existing branch with ${name} is left alone and gets no PR`, async () => {
    const tip = commit(BRANCH, change, { from: 'main' });
    const { failed, last } = await request();
    assert.equal(failed, 0, 'an answer, not a retry');
    assert.equal(last.status, 'other-changes');
    assert.match(last.reason, /delete the branch/);
    assert.equal(repo.branches[BRANCH], tip, 'nothing is committed to it');
    assert.equal(repo.pulls.length, 0);
  });
}

test('a complete rewrite plus another change gets no PR either', async () => {
  commit(BRANCH, { [CI]: wf(OURS), [LINT]: wf(OURS), 'README.md': 'changed\n' }, { from: 'main' });
  assert.equal((await request()).last.status, 'other-changes');
  assert.equal(repo.pulls.length, 0);
});

test('a change that arrives while the rewrite is being committed stops the PR', async () => {
  onWrite = () => {
    onWrite = undefined;
    commit(BRANCH, { 'README.md': 'changed\n' });
  };
  assert.equal((await request()).last.status, 'other-changes');
  assert.equal(repo.pulls.length, 0);
});

test('isRewriteOf accepts only a selector line that the planner writes', () => {
  const before = wf('ubuntu-latest # fast');
  assert.equal(isRewriteOf(before, before), true);
  assert.equal(isRewriteOf(before, wf(`${OURS} # fast`)), true);
  assert.equal(isRewriteOf(before, wf('[self-hosted, lambda-ci-docker] # fast')), true);
  assert.equal(isRewriteOf(before.replace(/\n/g, '\r\n'), wf(`${OURS} # fast`).replace(/\n/g, '\r\n')), true);
  assert.equal(isRewriteOf(before, wf(OURS)), false, 'the comment is kept');
  assert.equal(isRewriteOf(before, `${wf(`${OURS} # fast`)}x: 1\n`), false);
  assert.equal(isRewriteOf(before, wf(`${OURS} # fast`).replace(/\n/g, '\r\n')), false);
  // A `runs-on:` line that is not a job's selector.
  const script = (v) => `jobs:\n  a:\n    runs-on: ${OURS}\n    steps:\n      - run: |\n          runs-on: ${v}\n`;
  assert.equal(isRewriteOf(script('ubuntu-latest'), script(OURS)), false);
});
