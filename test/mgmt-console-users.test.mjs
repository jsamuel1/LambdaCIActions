// The console's own list of people, through the real handler with AWS and GitHub stood in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

process.env.LCA_ENV = 'test';
process.env.PUBLIC_ORIGIN = 'https://console.example.test';
process.env.AWS_REGION = 'us-west-2';
process.env.TABLE_NAME = 'table';

const params = {
  '/lca/test/mgmt/session-secret': 'test-signing-value',
  '/lca/test/github/client-id': 'client',
  '/lca/test/github/client-secret': 'not-a-real-value',
};
SSMClient.prototype.send = async (command) => {
  const Value = params[command.input.Name];
  if (Value === undefined) throw new Error('ParameterNotFound');
  return { Parameter: { Value } };
};

// Everyone here has signed in before, with access to nothing.
const writes = [];
DynamoDBDocumentClient.prototype.send = async (command) => {
  if (command.constructor.name !== 'GetCommand') {
    writes.push(command.input);
    return {};
  }
  return { Item: { installations: [], expiresAt: Date.now() / 1000 + 3600 } };
};

const asked = [];
let user = { login: 'owner', id: 42 };
globalThis.fetch = async (url) => {
  const path = new URL(String(url)).pathname;
  asked.push(path);
  const body =
    path === '/login/oauth/access_token' ? { access_token: 'user-token', token_type: 'bearer' }
    : path === '/user' ? user
    : path === '/user/installations' ? { total_count: 0, installations: [] }
    : assert.fail(`unexpected request to ${path}`);
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

const { handler } = await import('../dist/src/mgmt/handler.js');
const { encodeSession, serializeCookie, signState } = await import('../dist/src/mgmt/session.js');
const { _clearCache } = await import('../dist/src/shared/ssm.js');
const SECRET = params['/lca/test/mgmt/session-secret'];

const call = (path, { cookies = [], query } = {}) => {
  _clearCache();
  return handler({
    rawPath: path,
    requestContext: { http: { path, method: 'GET' } },
    headers: {},
    cookies,
    queryStringParameters: query,
  });
};
const allow = (value) => {
  if (value === undefined) delete params['/lca/test/config/console-user-ids'];
  else params['/lca/test/config/console-user-ids'] = value;
};
const signIn = () =>
  call('/auth/callback', { cookies: ['lca_oauth_state=n'], query: { code: 'c', state: signState('n', SECRET) } });
const session = (res) => (res.cookies ?? []).find((c) => c.startsWith('lca_session='));

test('a listed person signs in', async () => {
  allow('42');
  user = { login: 'owner', id: 42 };
  const res = await signIn();
  assert.equal(res.statusCode, 302);
  assert.ok(session(res));
  const me = await call('/api/me', { cookies: [session(res).split(';')[0]] });
  assert.equal(me.statusCode, 200);
});

test('anyone else gets no session, and GitHub is not asked what they can see', async () => {
  for (const [list, who] of [['42', { login: 'owner', id: 43 }], [undefined, { login: 'owner', id: 42 }], ['', { login: 'owner', id: 42 }]]) {
    allow(list);
    user = who;
    asked.length = 0;
    writes.length = 0;
    const res = await signIn();
    assert.equal(res.statusCode, 403);
    assert.equal(session(res), undefined);
    assert.ok(!asked.includes('/user/installations'));
    assert.deepEqual(writes, []);
  }
});

test('taking someone off the list ends their session', async () => {
  const cookie = serializeCookie('lca_session', encodeSession({ userId: 42, login: 'owner', installations: [] }, SECRET)).split(';')[0];
  allow('42');
  assert.equal((await call('/api/me', { cookies: [cookie] })).statusCode, 200);
  allow('43');
  assert.equal((await call('/api/me', { cookies: [cookie] })).statusCode, 403);
  allow(undefined);
  assert.equal((await call('/api/me', { cookies: [cookie] })).statusCode, 403);
});
