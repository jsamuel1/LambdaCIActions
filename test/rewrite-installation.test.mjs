// The rewrite λ plans only from workflows scanned under the installation in the request (ADR-068),
// through the real handler with AWS and GitHub stood in.
import test from 'node:test';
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
const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
SSMClient.prototype.send = async ({ input }) => ({
  Parameter: { Value: input.Name === 'app-id' ? '1' : privateKey },
});

const analysis = (installationId, path) => ({
  repoId: 1,
  installationId,
  path,
  parsed: { jobs: [{ id: 'build', runs_on: ['ubuntu-latest'] }] },
  routes: { build: { flavor: 'base' } },
});
let analyses;
DynamoDBDocumentClient.prototype.send = async (command) =>
  command.constructor.name === 'GetCommand'
    ? { Item: { installationId: 11, repoId: 1, repoFullName: 'octo/repo', rewriteEnabled: true } }
    : { Items: analyses };

const content = Buffer.from('jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps: []\n').toString('base64');
let calls;
let committed; // path → content on the rewrite branch, or undefined until the branch exists
globalThis.fetch = async (input, init = {}) => {
  const path = new URL(String(input)).pathname;
  const method = init.method ?? 'GET';
  calls.push(`${method} ${path}`);
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  if (path.endsWith('/access_tokens')) return reply({ token: 't', expires_at: '2999-01-01T00:00:00Z' }, 201);
  if (path === '/repositories/1') return reply({ id: 1, full_name: 'octo/repo', default_branch: 'main' });
  if (path.includes('/contents/')) {
    const file = path.split('/contents/')[1];
    if (method === 'PUT') {
      committed[file] = JSON.parse(init.body).content;
      return reply({}, 201);
    }
    const onBranch = new URL(String(input)).searchParams.get('ref') === 's2';
    return reply({ content: (onBranch && committed[file]) || content, encoding: 'base64', sha: 'f1', type: 'file' });
  }
  if (path.includes('/compare/')) {
    const files = Object.keys(committed).map((filename) => ({ filename, status: 'modified' }));
    return reply({ merge_base_commit: { sha: 's1' }, files });
  }
  if (path.endsWith('/heads/main')) return reply({ object: { sha: 's1' } });
  if (path.includes('/git/ref/heads/') && committed) return reply({ object: { sha: 's2' } });
  if (path.endsWith('/git/refs')) {
    committed = {};
    return reply({}, 201);
  }
  if (path.endsWith('/pulls')) return method === 'POST' ? reply({ html_url: 'u', number: 1 }, 201) : reply([]);
  return reply({ message: 'Not Found' }, 404);
};

const { handler } = await import('../dist/src/rewrite/handler.js');
async function run(rows) {
  analyses = rows;
  calls = [];
  committed = undefined;
  const body = JSON.stringify({
    installationId: 11, repoId: 1, repoFullName: 'octo/repo', owner: 'octo', repo: 'repo', actor: 'dev',
  });
  const res = await handler({ Records: [{ messageId: 'm', body }] });
  assert.deepEqual(res.batchItemFailures, []);
  return {
    files: calls.filter((c) => c.startsWith('PUT')).map((c) => c.split('/contents/')[1]),
    opened: calls.includes('POST /repos/octo/repo/pulls'),
  };
}

test('workflows scanned under this installation are rewritten', async () => {
  const res = await run([analysis(11, '.github/workflows/a.yml'), analysis(22, '.github/workflows/b.yml')]);
  assert.deepEqual(res, { files: ['.github/workflows/a.yml'], opened: true });
});

test('with only workflows from another installation nothing is written', async () => {
  const res = await run([analysis(22, '.github/workflows/b.yml')]);
  assert.deepEqual(res, { files: [], opened: false });
});
