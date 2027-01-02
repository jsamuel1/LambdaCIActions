// Discovery and the rewrite λ take the repo's name from GitHub, by the repo id (ADR-068). Runs the
// real handlers against a small model of GitHub in which a name can move from one repo to another.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

Object.assign(process.env, {
  AWS_REGION: 'us-west-2',
  TABLE_NAME: 'table',
  REWRITE_ENABLED: 'true',
  APP_ID_PARAM: 'app-id',
  APP_PEM_PARAM: 'app-pem',
});
const { handler: discover } = await import('../dist/src/discover/handler.js');
const { handler: rewrite } = await import('../dist/src/rewrite/handler.js');

const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
SSMClient.prototype.send = async ({ input }) => ({
  Parameter: { Value: input.Name === 'app-id' ? '1' : privateKey },
});

const CI = '.github/workflows/ci.yml';
const wf = (name) => `name: ${name}\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n`;

let repos; // id → { name, workflow, branch, pulls }
let installedIn; // the installation the repos are in
let status; // answer for the lookup by id, when not 200
let row; // the stored repo row
let analyses;
let stored;
let updates;

beforeEach(() => {
  repos = { 101: { name: 'acme/app', workflow: wf('ours') } };
  status = 200;
  installedIn = 11;
  row = { installationId: 11, repoId: 101, repoFullName: 'acme/app', rewriteEnabled: true };
  analyses = [
    {
      repoId: 101, installationId: 11, path: CI,
      parsed: { jobs: [{ id: 'build', runs_on: ['ubuntu-latest'] }] },
      routes: { build: { flavor: 'base' } },
    },
  ];
  stored = [];
  updates = [];
});

DynamoDBDocumentClient.prototype.send = async ({ constructor: { name }, input }) => {
  if (name === 'GetCommand') return { Item: row };
  if (name === 'PutCommand') stored.push(input.Item);
  if (name === 'UpdateCommand') updates.push(input);
  return { Items: analyses };
};

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const method = init.method ?? 'GET';
  const body = init.body && JSON.parse(init.body);
  const reply = (json, code = 200) => new Response(JSON.stringify(json), { status: code });
  const missing = () => reply({ message: 'Not Found' }, 404);
  if (url.pathname.endsWith('/access_tokens')) return reply({ token: 't', expires_at: '2999-01-01T00:00:00Z' }, 201);

  const byId = /^\/repositories\/(\d+)$/.exec(url.pathname);
  if (byId) {
    const found = repos[byId[1]];
    if (status !== 200) return reply({ message: 'no' }, status);
    return found ? reply({ id: Number(byId[1]), full_name: found.name, default_branch: 'main' }) : missing();
  }
  const [, name, rest = ''] = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(url.pathname);
  const repo = Object.values(repos).find((r) => r.name === name);
  if (!repo) return missing();
  if (rest === '') return reply({ default_branch: 'main' });
  if (rest === '/installation') return installedIn ? reply({ id: installedIn }) : missing();
  if (rest === '/contents/.github/workflows') {
    return reply([{ type: 'file', name: 'ci.yml', path: CI, sha: 'f', size: 10 }]);
  }
  if (rest.startsWith('/contents/')) {
    if (method === 'PUT') {
      repo.branch = Buffer.from(body.content, 'base64').toString();
      return reply({}, 201);
    }
    const text = url.searchParams.get('ref') === 's2' ? repo.branch : repo.workflow;
    return reply({ encoding: 'base64', content: Buffer.from(text).toString('base64'), sha: 'f' });
  }
  if (rest.startsWith('/compare/')) {
    return reply({ merge_base_commit: { sha: 's1' }, files: [{ filename: CI, status: 'modified' }] });
  }
  if (rest === '/git/ref/heads/main') return reply({ object: { sha: 's1' } });
  if (rest.startsWith('/git/ref/heads/')) return repo.branch ? reply({ object: { sha: 's2' } }) : missing();
  if (rest === '/git/refs') {
    repo.branch = repo.workflow;
    return reply({}, 201);
  }
  if (rest === '/pulls' && method === 'POST') {
    repo.pulls = [body.title];
    return reply({ html_url: 'u', number: 1 }, 201);
  }
  if (rest === '/pulls') return reply([]);
  throw new Error(`unexpected ${method} ${url.pathname}`);
};

/** A request as the console queues it, with the name on the stored row. */
const send = async (handler) => {
  const [owner, repo] = row.repoFullName.split('/');
  const body = JSON.stringify({ installationId: 11, repoId: 101, repoFullName: row.repoFullName, owner, repo });
  return (await handler({ Records: [{ messageId: 'm', body }] })).batchItemFailures.length;
};
const renamed = () => {
  repos[101].name = 'acme/service';
};
const nameTaken = () => {
  renamed();
  repos[102] = { name: 'acme/app', workflow: wf('another repo') };
};

test('a scan of a repo with an unchanged name leaves its row alone', async () => {
  assert.equal(await send(discover), 0);
  assert.deepEqual(stored.map((a) => [a.repoId, a.repoFullName, a.name]), [[101, 'acme/app', 'ours']]);
  assert.deepEqual(updates, []);
});

for (const [when, change] of [['after a rename', renamed], ['after a rename, with the old name in use again', nameTaken]]) {
  test(`a scan ${when} reads the same repo and stores its current name`, async () => {
    change();
    assert.equal(await send(discover), 0);
    assert.deepEqual(stored.map((a) => [a.repoId, a.repoFullName, a.name]), [[101, 'acme/service', 'ours']]);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].Key, { pk: 'INSTALL#11', sk: 'REPO#101' });
    assert.equal(updates[0].ExpressionAttributeValues[':name'], 'acme/service');
    assert.match(updates[0].ConditionExpression, /attribute_exists/);
  });

  test(`a rewrite ${when} goes to the same repo`, async () => {
    change();
    assert.equal(await send(rewrite), 0);
    assert.match(repos[101].branch, /lambda-ci/);
    assert.equal(repos[101].pulls.length, 1);
    assert.equal(repos[102]?.branch, undefined);
    assert.equal(repos[102]?.pulls, undefined);
  });
}

test('a scan asked for by an installation the repo has left stores nothing', async () => {
  for (const now of [22, undefined]) {
    installedIn = now;
    assert.equal(await send(discover), 0);
    assert.deepEqual([stored, updates], [[], []]);
  }
});

test('a repo that no longer exists is not scanned', async () => {
  nameTaken();
  delete repos[101];
  assert.equal(await send(discover), 0);
  assert.deepEqual(stored, []);
});

test('when GitHub cannot answer, the request is retried and nothing is read or written', async () => {
  for (const code of [403, 500]) {
    nameTaken();
    status = code;
    assert.equal(await send(discover), 1);
    assert.equal(await send(rewrite), 1);
    assert.deepEqual(stored, []);
    assert.equal(repos[102].branch, undefined);
  }
});
