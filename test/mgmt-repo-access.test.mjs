// Per-repository access in the console (ADR-068), through the real handler with AWS and GitHub
// stood in: what a person may see and change is what GitHub said about each repo at sign-in.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SQSClient } from '@aws-sdk/client-sqs';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

Object.assign(process.env, {
  LCA_ENV: 'test',
  PUBLIC_ORIGIN: 'https://console.example.test',
  AWS_REGION: 'us-west-2',
  TABLE_NAME: 'table',
  DISCOVERY_QUEUE_URL: 'https://sqs.test/discovery',
  REWRITE_QUEUE_URL: 'https://sqs.test/rewrite',
  REWRITE_ENABLED: 'true',
  FLAVORVAL_FUNCTION_NAME: 'flavorval',
});

// ---- AWS -------------------------------------------------------------------

const params = {};
SSMClient.prototype.send = async (command) => {
  if (command.constructor.name === 'DescribeParametersCommand') return { Parameters: [] };
  const Value = params[command.input.Name];
  if (Value === undefined) throw new Error('ParameterNotFound');
  return { Parameter: { Value } };
};

const queued = [];
SQSClient.prototype.send = async (command) => {
  queued.push(JSON.parse(command.input.MessageBody));
  return {};
};
LambdaClient.prototype.send = async () => ({});
CloudWatchLogsClient.prototype.send = async () => ({ logStreams: [], events: [] });

/** The single table: `pk|sk` to item, with just enough of DynamoDB for the console's calls. */
const table = new Map();
const writes = [];
let readFailure;
const put = (item) => table.set(`${item.pk}|${item.sk}`, item);
DynamoDBDocumentClient.prototype.send = async (command) => {
  const { Key, KeyConditionExpression: cond, ExpressionAttributeValues: v = {}, ...input } = command.input;
  const key = Key && `${Key.pk}|${Key.sk}`;
  switch (command.constructor.name) {
    case 'GetCommand':
      if (readFailure) throw readFailure;
      return { Item: table.get(key) };
    case 'QueryCommand': {
      const [, attr, value] = /^(\w+) = (:\w+)/.exec(cond);
      const prefix = /begins_with\(sk, (:\w+)\)/.exec(cond)?.[1];
      const Items = [...table.values()].filter(
        (i) => i[attr] === v[value] && (!prefix || i.sk.startsWith(v[prefix])),
      );
      if (input.Select === 'COUNT') return { Count: Items.length };
      const start = input.ExclusiveStartKey?.at ?? 0;
      const end = start + (input.Limit ?? Items.length);
      return { Items: Items.slice(start, end), ...(end < Items.length && { LastEvaluatedKey: { at: end } }) };
    }
    case 'UpdateCommand': {
      writes.push({ key, input: command.input });
      const item = table.get(key);
      if (!item && /attribute_exists/.test(input.ConditionExpression ?? '')) {
        throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
      }
      const next = { ...(item ?? Key) };
      for (const [, name, ref] of input.UpdateExpression.matchAll(/([#\w]+) = (:\w+)/g)) {
        next[input.ExpressionAttributeNames?.[name] ?? name] = v[ref];
      }
      put(next);
      return { Attributes: next };
    }
    case 'PutCommand':
      writes.push({ key: `${input.Item.pk}|${input.Item.sk}`, input: command.input });
      put(input.Item);
      return {};
    case 'DeleteCommand':
      writes.push({ key, input: command.input });
      table.delete(key);
      return {};
    default:
      return assert.fail(`unexpected ${command.constructor.name}`);
  }
};

// ---- GitHub ----------------------------------------------------------------

const TOKEN = 'user-token-from-github';
/** What GitHub says: installation id to `{ account, suspended_at, repos, fail }`. */
let github;
let user;
let asked;
const repo = (id, permissions) => ({ id, permissions });
const level = {
  pull: { pull: true, triage: false, push: false, maintain: false, admin: false },
  triage: { pull: true, triage: true, push: false, maintain: false, admin: false },
  push: { pull: true, triage: true, push: true, maintain: false, admin: false },
  maintain: { pull: true, triage: true, push: true, maintain: true, admin: false },
  admin: { pull: true, triage: true, push: true, maintain: true, admin: true },
};
const reply = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** One page of `items` in GitHub's shape, with the `Link` header while there are more. */
function paged(url, field, items) {
  const size = Number(url.searchParams.get('per_page'));
  const page = Number(url.searchParams.get('page') ?? 1);
  const next = new URL(url);
  next.searchParams.set('page', page + 1);
  const more = items.length > page * size;
  return reply(
    { total_count: items.length, [field]: items.slice((page - 1) * size, page * size) },
    200,
    more ? { link: `<${next}>; rel="next"` } : {},
  );
}

const signals = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  signals.push(init?.signal);
  asked.push(url.pathname);
  if (url.pathname === '/login/oauth/access_token') return reply({ access_token: TOKEN });
  if (url.pathname === '/user') return reply(user);
  if (url.pathname === '/user/installations') {
    if (github.fail) return github.fail();
    return paged(
      url,
      'installations',
      Object.entries(github.installations).map(([id, i]) => ({
        id: Number(id),
        account: i.account,
        suspended_at: i.suspended_at ?? null,
      })),
    );
  }
  const id = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname)?.[1];
  const inst = github.installations[id] ?? assert.fail(`unexpected request to ${url.pathname}`);
  return inst.fail ? inst.fail() : paged(url, 'repositories', inst.repos);
};

// ---- the console -----------------------------------------------------------

const { handler } = await import('../dist/src/mgmt/handler.js');
const { encodeSession, serializeCookie, signState } = await import('../dist/src/mgmt/session.js');
const { _clearCache } = await import('../dist/src/shared/ssm.js');
const SECRET = 'test-signing-value';
const ORG = { login: 'acme', id: 900, type: 'Organization' };

async function call(method, path, { cookie, query, body, origin } = {}) {
  _clearCache();
  const res = await handler({
    rawPath: path,
    requestContext: { http: { path, method } },
    headers: origin === undefined ? {} : { origin },
    cookies: [cookie].flat().filter(Boolean),
    queryStringParameters: query,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const isJson = res.headers['Content-Type'] === 'application/json';
  return { ...res, json: isJson && res.body ? JSON.parse(res.body) : undefined };
}
const callback = () =>
  call('GET', '/auth/callback', {
    cookie: 'lca_oauth_state=n',
    query: { code: 'c', state: signState('n', SECRET) },
  });
const cookieOf = (res) => res.cookies?.find((c) => c.startsWith('lca_session='))?.split(';')[0];

/** Sign in with this access and return a caller that carries the session. */
async function signIn(installations) {
  github = { installations };
  const res = await callback();
  assert.equal(res.statusCode, 302, res.body);
  const cookie = cookieOf(res);
  writes.length = 0;
  return Object.assign((method, path, opts) => call(method, path, { cookie, ...opts }), { cookie, res });
}
const org = (...repos) => ({ 11: { account: ORG, repos } });
const at11 = { installation: '11' };

const NOW = new Date().toISOString();
function seedRepo(repoId, installationId = 11, extra = {}) {
  put({
    pk: `INSTALL#${installationId}`, sk: `REPO#${repoId}`, entity: 'REPO', installationId, repoId,
    repoFullName: `acme/repo-${repoId}`, enabled: true, createdAt: NOW, updatedAt: NOW, ...extra,
  });
}
function seedRun(repoId, installationId = 11, extra = {}) {
  const run = {
    installationId, repoId, repoFullName: `acme/repo-${repoId}`, runId: 5, jobId: repoId * 10 + installationId,
    status: 'completed', labels: [], createdAt: NOW, updatedAt: NOW, ...extra,
  };
  put({
    pk: `RUN#${repoId}#${run.runId}#${run.jobId}`, sk: 'RUN', ...run,
    gsi1pk: `RUNSTATUS#${run.status}`, gsi1sk: NOW, gsi2pk: `REPORUNS#${repoId}`, gsi2sk: NOW,
  });
  return `/api/runs/${repoId}/${run.runId}/${run.jobId}`;
}
function seedWorkflow(repoId, installationId, path) {
  put({
    pk: `REPO#${repoId}`, sk: `WF#${path}`, entity: 'WORKFLOW', repoId, installationId, path, name: path,
    repoFullName: `acme/repo-${repoId}`, compat: { level: 'ok', jobs: {} }, updatedAt: NOW,
  });
}
function seedRefusal(repoId, jobId = 1) {
  put({
    pk: `REFUSAL#${repoId}#5#${jobId}`, sk: 'REFUSAL', installationId: 11, repoId, repoFullName: `acme/repo-${repoId}`,
    runId: 5, jobId, code: 'x', reason: 'r', labels: [], claimedLabels: [], mode: 'label',
    firstSeenAt: NOW, lastSeenAt: NOW, attempts: 1,
    gsi1pk: 'REFUSALS', gsi1sk: NOW, gsi2pk: `REPOREFUSALS#${repoId}`, gsi2sk: NOW,
  });
}
const grantRow = () => table.get('GRANT#42|GRANT');
const ids = (rows) => rows.map((r) => r.repoId).sort((a, b) => a - b);

beforeEach(() => {
  for (const k of Object.keys(params)) delete params[k];
  Object.assign(params, {
    '/lca/test/mgmt/session-secret': SECRET,
    '/lca/test/github/client-id': 'client',
    '/lca/test/github/client-secret': 'not-a-real-value',
    '/lca/test/config/console-user-ids': '42',
    '/lca/test/config/runner-labels': 'lambda-ci',
  });
  table.clear();
  writes.length = 0;
  queued.length = 0;
  readFailure = undefined;
  asked = [];
  user = { login: 'dev', id: 42 };
});

// ---- reading ---------------------------------------------------------------

test('a reader sees their repo, and every other repo looks like one that does not exist', async () => {
  seedRepo(1);
  seedRepo(2);
  const mine = seedRun(1);
  const other = seedRun(2);
  const as = await signIn(org(repo(1, level.pull)));

  for (const sub of ['workflows', 'flavor-map', 'rewrite-pr']) {
    assert.equal((await as('GET', `/api/repos/1/${sub}`, { query: at11 })).statusCode, 200, sub);
    const hidden = await as('GET', `/api/repos/2/${sub}`, { query: at11 });
    const missing = await as('GET', `/api/repos/999/${sub}`, { query: at11 });
    assert.equal(hidden.statusCode, 404, sub);
    assert.equal(hidden.body, missing.body);
  }
  for (const suffix of ['', '/logs']) {
    assert.equal((await as('GET', mine + suffix)).statusCode, 200);
    const hidden = await as('GET', other + suffix);
    assert.equal(hidden.statusCode, 404);
    assert.equal(hidden.body, (await as('GET', `/api/runs/9/9/9${suffix}`)).body);
  }
});

test('every list, sample and report holds only readable repos', async () => {
  const old = new Date(Date.now() - 3600_000).toISOString();
  for (const id of [1, 2]) {
    seedRepo(id);
    seedRun(id);
    seedRun(id, 11, { jobId: id * 1000, status: 'running', createdAt: old, updatedAt: old });
    seedRefusal(id);
  }
  const as = await signIn(org(repo(1, level.pull)));
  const get = async (path, query) => (await as('GET', path, { query })).json;

  assert.deepEqual(ids((await get('/api/repos', at11)).repos), [1]);
  assert.deepEqual(ids((await get('/api/runs')).runs), [1, 1]);
  assert.deepEqual(ids((await get('/api/runs', { status: 'completed' })).runs), [1]);
  assert.deepEqual(ids((await get('/api/runs', { repo: '1' })).runs), [1, 1]);
  assert.deepEqual((await get('/api/runs', { repo: '2' })).runs, []);
  assert.deepEqual(ids((await get('/api/unclaimed')).unclaimed), [1]);
  assert.deepEqual((await get('/api/unclaimed', { repo: '2' })).unclaimed, []);
  assert.deepEqual(ids((await get('/api/health')).stuck), [1]);
  assert.deepEqual(ids((await get('/api/reports/catalog')).repos), [1]);

  const spec = { metric: 'runCount', dimension: 'repo', preset: '24h' };
  const report = await get('/api/reports/run', spec);
  assert.ok(report, 'the report ran');
  assert.ok(!JSON.stringify(report).includes('acme/repo-2'));
  assert.equal(report.resolved.repoCount, 1);
  const csv = await as('GET', '/api/reports/export', { query: spec });
  assert.equal(csv.statusCode, 200);
  assert.ok(csv.body.includes('acme/repo-1'));
  assert.ok(!csv.body.includes('acme/repo-2'));
});

test('a list for an unreadable repo is the same one empty page as for a missing repo', async () => {
  for (const id of [1, 2]) {
    for (let job = 1; job <= 12; job++) {
      seedRun(id, 11, { jobId: id * 1000 + job });
      seedRefusal(id, job);
    }
  }
  const as = await signIn(org(repo(1, level.pull)));
  for (const [path, field] of [['/api/runs', 'runs'], ['/api/unclaimed', 'unclaimed']]) {
    for (const extra of path === '/api/runs' ? [{}, { status: 'completed' }] : [{}]) {
      const list = (id, cursor) =>
        as('GET', path, { query: { repo: String(id), limit: '1', ...extra, ...(cursor && { cursor }) } });
      const hidden = await list(2);
      assert.equal(hidden.statusCode, 200);
      assert.deepEqual(hidden.json[field], []);
      assert.equal(hidden.body, (await list(999)).body);

      // A readable repo still pages to its end.
      let rows = 0;
      let cursor;
      do {
        const { json } = await list(1, cursor);
        rows += json[field].length;
        cursor = json.nextCursor;
      } while (cursor);
      assert.equal(rows, 12, path);
    }
  }
});

test('after a repo moves, each installation sees only what was recorded under it', async () => {
  // Repo 1 was under 11 and is now under 22. The row under 11 stays, switched off.
  seedRepo(1, 11, { enabled: false });
  seedRepo(1, 22);
  seedWorkflow(1, 22, '.github/workflows/new.yml');
  seedWorkflow(1, 11, '.github/workflows/old.yml');
  seedRun(1, 11);
  const newRun = seedRun(1, 22);
  const spec = { metric: 'runCount', dimension: 'repo', preset: '24h' };

  // Someone whose last sign-in was before the move.
  const before = await signIn(org(repo(1, level.admin)));
  const wf = (await before('GET', '/api/repos/1/workflows', { query: at11 })).json;
  assert.deepEqual(wf.workflows.map((w) => w.path), ['.github/workflows/old.yml']);
  assert.equal((await before('GET', '/api/repos', { query: at11 })).json.repos[0].compat.ok, 1);
  assert.equal((await before('GET', newRun)).statusCode, 404);
  const rows = (await before('GET', '/api/reports/export', { query: { ...spec, format: 'json' } })).json.rows;
  assert.equal(rows.length, 1);

  // GitHub no longer lists the repo under 11.
  const after = await signIn({ 22: { account: ORG, repos: [repo(1, level.admin)] } });
  const moved = (await after('GET', '/api/repos/1/workflows', { query: { installation: '22' } })).json;
  assert.deepEqual(moved.workflows.map((w) => w.path), ['.github/workflows/new.yml']);
  assert.equal((await after('GET', newRun)).statusCode, 200);
  assert.equal((await after('GET', '/api/repos/1/workflows', { query: at11 })).statusCode, 403);
});

// ---- changing --------------------------------------------------------------

const CHANGES = [
  ['PATCH', '/api/repos/1', { enabled: false }],
  ['PATCH', '/api/repos/1', { mode: 'adopt' }],
  ['PATCH', '/api/repos/1', { rewriteEnabled: true }],
  ['PUT', '/api/repos/1/flavor-map', { flavorMap: { x: 'base' } }],
  ['POST', '/api/repos/1/rescan', {}],
  ['POST', '/api/repos/1/rewrite-pr', {}],
];

test("a request that changes something is accepted from the console's own pages only", async () => {
  seedRepo(1, 11, { rewriteEnabled: true });
  const as = await signIn(org(repo(1, level.admin)));
  const own = process.env.PUBLIC_ORIGIN;
  const others = ['https://other.example.test', 'http://console.example.test', `${own}.test`, 'null', ''];
  for (const [method, path, body] of [...CHANGES, ['POST', '/auth/logout', {}]]) {
    for (const origin of others) {
      const res = await as(method, path, { query: at11, body, origin });
      assert.equal(res.statusCode, 403, `${method} ${path} from ${origin}`);
      assert.equal(res.cookies, undefined);
    }
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(queued, []);

  for (const origin of [own, undefined]) {
    for (const [method, path, body] of CHANGES) {
      const res = await as(method, path, { query: at11, body, origin });
      assert.ok(res.statusCode < 300, `${method} ${path}: ${res.statusCode} ${res.body}`);
    }
    assert.equal((await as('POST', '/auth/logout', { origin })).statusCode, 200);
  }
  // Reading is not affected.
  assert.equal((await as('GET', '/api/me', { origin: others[0] })).statusCode, 200);
});

test('changing a repo needs admin on it', async () => {
  for (const name of ['pull', 'triage', 'push', 'maintain']) {
    table.clear();
    seedRepo(1, 11, { rewriteEnabled: true });
    const as = await signIn(org(repo(1, level[name]), repo(2, level.admin)));
    for (const [method, path, body] of CHANGES) {
      const res = await as(method, path, { query: at11, body });
      assert.equal(res.statusCode, 403, `${name} ${method} ${path}`);
      assert.match(res.json.error, /repository admin on GitHub/);
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(queued, []);
    assert.equal((await as('GET', '/api/repos', { query: at11 })).json.repos[0].canConfigure, false);
  }
});

test('a repo admin can make every change', async () => {
  seedRepo(1, 11, { rewriteEnabled: true });
  const as = await signIn(org(repo(1, level.admin)));
  for (const [method, path, body] of CHANGES) {
    const res = await as(method, path, { query: at11, body });
    assert.ok([200, 202].includes(res.statusCode), `${method} ${path}: ${res.body}`);
  }
  assert.equal(writes.length, 4);
  assert.deepEqual(new Set(writes.map((w) => w.key)), new Set(['INSTALL#11|REPO#1']));
  assert.deepEqual(queued.map((m) => m.reason ?? 'rewrite'), ['manual', 'manual', 'rewrite']);
  assert.equal((await as('GET', '/api/repos', { query: at11 })).json.repos[0].canConfigure, true);
});

test('changing a repo the person cannot read looks like changing one that does not exist', async () => {
  seedRepo(2);
  const as = await signIn(org(repo(1, level.admin)));
  const body = { enabled: false };
  const hidden = await as('PATCH', '/api/repos/2', { query: at11, body });
  assert.equal(hidden.statusCode, 404);
  assert.equal(hidden.body, (await as('PATCH', '/api/repos/999', { query: at11, body })).body);
  assert.deepEqual(writes, []);
});

test('a switched-off repo is still listed and its admin can switch it on', async () => {
  seedRepo(1, 11, { enabled: false });
  const as = await signIn(org(repo(1, level.admin)));
  assert.equal((await as('GET', '/api/repos', { query: at11 })).json.repos[0].enabled, false);
  const res = await as('PATCH', '/api/repos/1', { query: at11, body: { enabled: true } });
  assert.equal(res.json.repo.enabled, true);
});

// ---- flavors and the platform ----------------------------------------------

const ARN = 'arn:aws:lambda:us-west-2:123456789012:microvm-image:lca-11-mine';
const FLAVOR = { name: 'gpu', vcpu: 2, memoryMb: 4096, capabilities: [], description: 'An image', imageArn: ARN };
async function flavorStatuses(as) {
  const register = await as('POST', '/api/flavors', { query: at11, body: FLAVOR });
  const preview = await as('POST', '/api/flavors/preview', { query: at11, body: FLAVOR });
  const again = await as('POST', '/api/flavors/custom-gpu/revalidate', { query: at11, body: {} });
  const remove = await as('DELETE', '/api/flavors/custom-gpu', { query: at11 });
  return [register, preview, again, remove].map((r) => r.statusCode);
}

test('flavors are managed by the account owner, or a platform admin with access there', async () => {
  const own = { 11: { account: { login: 'dev', id: 42, type: 'User' }, repos: [repo(1, level.admin)] } };
  assert.deepEqual(await flavorStatuses(await signIn(own)), [201, 200, 202, 200]);

  const inOrg = await signIn(org(repo(1, level.admin)));
  assert.deepEqual(await flavorStatuses(inOrg), [403, 403, 403, 403]);
  assert.deepEqual(writes, []);
  // The account id decides, not its name or its number alone.
  for (const account of [{ login: 'dev', id: 43, type: 'User' }, { login: 'dev', id: 42, type: 'Organization' }]) {
    const as = await signIn({ 11: { account, repos: [repo(1, level.admin)] } });
    assert.deepEqual(await flavorStatuses(as), [403, 403, 403, 403]);
  }

  params['/lca/test/config/platform-admins'] = '42';
  assert.deepEqual(await flavorStatuses(await signIn(org(repo(1, level.pull)))), [201, 200, 202, 200]);
  const elsewhere = await signIn({ 22: { account: ORG, repos: [] } });
  assert.deepEqual(await flavorStatuses(elsewhere), [403, 403, 403, 403]);
});

test('the image behind a flavor is shown to those who manage it', async () => {
  const own = { 11: { account: { login: 'dev', id: 42, type: 'User' }, repos: [repo(1, level.pull)] } };
  const owner = await signIn(own);
  await owner('POST', '/api/flavors', { query: at11, body: FLAVOR });
  const list = async (as) => {
    const { json } = await as('GET', '/api/flavors', { query: at11 });
    return [json.canManageFlavors, json.flavors.find((f) => f.name === 'custom-gpu')];
  };
  const [canManage, full] = await list(owner);
  assert.equal(canManage, true);
  assert.equal(full.imageArn, ARN);

  const [cannot, brief] = await list(await signIn(org(repo(1, level.admin))));
  assert.equal(cannot, false);
  assert.equal(brief.validationState, 'pending');
  assert.equal(brief.imageAvailable, true);
  assert.ok(!('imageArn' in brief) && !('validationReason' in brief));

  // A valid flavor whose image is named for no installation (ADR-069): the reason is theirs too.
  const row = [...table.values()].find((r) => r.name === 'custom-gpu');
  Object.assign(row, { state: 'valid', imageArn: ARN.replace('lca-11-', '') });
  const [, seen] = await list(await signIn(org(repo(1, level.admin))));
  assert.equal(seen.routable, false);
  assert.ok(!('imageArn' in seen) && !('validationReason' in seen));
  const [, managed] = await list(await signIn(own));
  assert.equal(managed.routable, false);
  assert.match(managed.validationReason, /must start with 'lca-11-'/);
});

test('platform settings go by the numeric user id', async () => {
  const as = await signIn(org(repo(1, level.admin)));
  const labels = () =>
    as('PUT', '/api/settings/runner-labels', { body: { labels: ['lambda-ci'], dryRun: true } });
  for (const [list, status] of [[undefined, 403], ['dev', 403], ['42,dev', 403], ['43', 403], ['42', 200]]) {
    params['/lca/test/config/platform-admins'] = list;
    const res = await labels();
    assert.equal(res.statusCode, status, String(list));
    assert.equal((await as('GET', '/api/settings')).json.canAdminPlatform, status === 200);
  }
  params['/lca/test/config/platform-admins'] = 'dev';
  assert.match((await labels()).json.error, /has an entry that is not a numeric GitHub user id/);
  params['/lca/test/config/platform-admins'] = undefined;
  assert.match((await labels()).json.error, /no platform administrators are configured/);
});

// ---- the stored grants -----------------------------------------------------

test('without a usable grant row the person is asked to sign in', async () => {
  seedRepo(1);
  const as = await signIn(org(repo(1, level.pull)));
  const list = () => as('GET', '/api/repos', { query: at11 });
  assert.equal((await list()).statusCode, 200);
  const good = grantRow();
  const bad = [
    undefined,
    { ...good, expiresAt: Date.now() / 1000 - 1 },
    { ...good, expiresAt: undefined },
    { ...good, installations: undefined },
    { ...good, installations: [{ installationId: 11, accountLogin: 'acme' }] },
    { ...good, installations: [{ ...good.installations[0], read: 'all' }] },
    { ...good, installations: [null] },
  ];
  for (const row of bad) {
    table.delete('GRANT#42|GRANT');
    if (row) put(row);
    assert.equal((await list()).statusCode, 401, JSON.stringify(row));
    assert.equal((await as('GET', '/api/me')).statusCode, 401);
  }
  put(good);
  readFailure = new Error('unavailable');
  const res = await list();
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json, { error: 'internal error' });
});

test('access listed in the cookie itself is not used', async () => {
  seedRepo(1);
  const all = [{ installationId: 11, accountLogin: 'acme', ownAccount: true, read: [1], admin: [1] }];
  const cookie = serializeCookie('lca_session', encodeSession({ userId: 42, login: 'dev', installations: all }, SECRET)).split(';')[0];
  assert.equal((await call('GET', '/api/repos', { cookie, query: at11 })).statusCode, 401);
  await signIn({});
  assert.equal((await call('GET', '/api/repos', { cookie, query: at11 })).statusCode, 403);
});

test('a later sign-in with less access applies to sessions that are already open', async () => {
  seedRepo(1);
  const first = await signIn(org(repo(1, level.admin)));
  assert.equal((await first('GET', '/api/repos/1/workflows', { query: at11 })).statusCode, 200);
  await signIn(org(repo(2, level.pull)));
  assert.equal((await first('GET', '/api/repos/1/workflows', { query: at11 })).statusCode, 404);
});

// ---- signing in ------------------------------------------------------------

test('every page of installations and repos is read', async () => {
  const installations = {};
  for (let i = 1; i <= 120; i++) installations[i] = { account: ORG, repos: [] };
  installations[7].repos = Array.from({ length: 170 }, (_, i) => repo(i + 1, i % 2 ? level.admin : level.pull));
  const as = await signIn(installations);
  const row = grantRow();
  assert.equal(row.installations.length, 120);
  const g = row.installations.find((i) => i.installationId === 7);
  assert.equal(g.read.length, 170);
  assert.equal(g.admin.length, 85);
  assert.equal(row.ttl, row.expiresAt);
  const me = (await as('GET', '/api/me')).json;
  assert.equal(me.installations.length, 120);
  assert.deepEqual(Object.keys(me.installations[0]).sort(), ['accountLogin', 'installationId']);
});

test('an incomplete answer from GitHub gives no session and keeps what was stored', async () => {
  seedRepo(1);
  const open = await signIn(org(repo(1, level.pull)));
  const before = grantRow();
  const timeout = () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  const broken = () => reply({ message: 'Server Error' }, 502);
  const endless = () =>
    reply({ installations: [], repositories: [] }, 200, {
      link: '<https://api.github.com/user/installations?page=2>; rel="next"',
    });
  const limited = (status) => () => reply({ message: 'You have exceeded a secondary rate limit.' }, status);
  const good = { account: ORG, repos: [repo(1, level.admin)] };
  const cases = [timeout, broken, limited(429)].flatMap((fail) => [
    { fail, installations: {} },
    { installations: { 11: good, 22: { account: ORG, fail } } },
  ]);
  cases.push({ fail: endless, installations: {} });
  cases.push({ installations: { 11: good, 22: { account: ORG, fail: limited(403) } } });
  for (const state of cases) {
    github = state;
    const res = await callback();
    assert.equal(res.statusCode, 503);
    assert.match(res.json.error, /could not read your access from GitHub/);
    assert.equal(cookieOf(res), undefined);
    assert.match(res.cookies.join(), /lca_oauth_state=;.*Max-Age=0/);
    assert.deepEqual(writes, []);
  }
  assert.equal(grantRow(), before);
  assert.equal((await open('GET', '/api/repos', { query: at11 })).statusCode, 200);
});

test('an installation GitHub will not open gives no repos, and the others still work', async () => {
  seedRepo(1);
  seedRepo(2, 22);
  for (const closed of [
    { account: ORG, fail: () => reply({ message: 'Forbidden' }, 403) },
    { account: ORG, fail: () => reply({ message: 'Not Found' }, 404) },
    { account: ORG, suspended_at: NOW, repos: [repo(2, level.admin)] },
  ]) {
    const as = await signIn({ 22: closed, ...org(repo(1, level.pull)) });
    assert.deepEqual(ids((await as('GET', '/api/repos', { query: at11 })).json.repos), [1]);
    assert.deepEqual((await as('GET', '/api/repos', { query: { installation: '22' } })).json.repos, []);
  }
});

test('with installations but no readable repo, platform totals and reports are refused', async () => {
  const as = await signIn({ 22: { account: ORG, suspended_at: NOW, repos: [repo(2, level.admin)] } });
  for (const path of ['/api/health', '/api/reports/run', '/api/reports/export']) {
    assert.equal((await as('GET', path)).statusCode, 403, path);
  }
});

test('one time limit covers every GitHub request of a sign-in', async () => {
  signals.length = 0;
  await signIn(org(repo(1, level.pull)));
  assert.ok(signals.length >= 4 && signals[0] instanceof AbortSignal);
  assert.equal(new Set(signals).size, 1);
});

test('with no installations the person reaches Setup, and older access is replaced', async () => {
  seedRepo(1);
  const first = await signIn(org(repo(1, level.admin)));
  const as = await signIn({});
  assert.match(as.res.headers.Location, /#\/setup\?reason=no-installations$/);
  assert.equal((await as('GET', '/api/me')).statusCode, 200);
  assert.deepEqual((await as('GET', '/api/installations')).json.installations, []);
  assert.equal((await first('GET', '/api/repos', { query: at11 })).statusCode, 403);
});

test('a permission that is missing or not exactly true grants nothing', async () => {
  for (const permissions of [undefined, {}, { pull: 'true', admin: 1 }, { admin: true }, { pull: false, admin: true }]) {
    await signIn(org(repo(1, permissions)));
    const [g] = grantRow().installations;
    assert.deepEqual([g.read, g.admin], [[], []], JSON.stringify(permissions));
  }
});

test('the GitHub token is kept nowhere', async () => {
  const lines = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(saved)) console[k] = (...a) => lines.push(a.join(' '));
  let results;
  try {
    const ok = await signIn(org(repo(1, level.pull)));
    github = { fail: () => reply({ message: `bad ${TOKEN.slice(0, 4)}` }, 500), installations: {} };
    results = [ok.res, await callback()];
  } finally {
    Object.assign(console, saved);
  }
  assert.ok(lines.length >= 2);
  const everything = JSON.stringify([lines, results, [...table.values()]]);
  assert.ok(!everything.includes(TOKEN));
  const [body] = decodeURIComponent(cookieOf(results[0]).split('=')[1]).split('.');
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url')).installations, []);
});
