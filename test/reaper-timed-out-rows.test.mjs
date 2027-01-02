// The Reaper λ's queue reconciler over a table with many closed rows (ADR-063), through the real
// handler with AWS and GitHub stood in.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

Object.assign(process.env, {
  AWS_REGION: 'us-west-2',
  TABLE_NAME: 'table',
  APP_ID_PARAM: '/t/app-id',
  APP_PEM_PARAM: '/t/app-pem',
  PROVISION_QUEUE_URL: 'https://sqs.test/provision.fifo',
});
const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const table = new Map();
LambdaClient.prototype.send = async () => ({ items: [] });
SSMClient.prototype.send = async (cmd) => ({
  Parameter: { Value: cmd.input.Name.endsWith('pem') ? privateKey : '1' },
});
const sent = [];
SQSClient.prototype.send = async (cmd) => {
  sent.push(JSON.parse(cmd.input.MessageBody).jobId);
  return {};
};
DynamoDBDocumentClient.prototype.send = async (cmd) => {
  const { input } = cmd;
  const v = input.ExpressionAttributeValues ?? {};
  if (cmd.constructor.name === 'QueryCommand') {
    const rows = [...table.values()]
      .filter((r) => r.gsi1pk === v[':gpk'])
      .sort((a, b) => a.gsi1sk.localeCompare(b.gsi1sk));
    if (input.ScanIndexForward === false) rows.reverse();
    const start = input.ExclusiveStartKey?.at ?? 0;
    const end = start + (input.Limit ?? rows.length);
    return { Items: rows.slice(start, end), ...(end < rows.length && { LastEvaluatedKey: { at: end } }) };
  }
  if (cmd.constructor.name === 'UpdateCommand') {
    const row = table.get(input.Key.pk);
    for (const [, name, ref] of input.UpdateExpression.matchAll(/([#\w]+) = (:\w+)/g)) {
      row[input.ExpressionAttributeNames?.[name] ?? name] = v[ref];
    }
  }
  return {};
};
let checked = [];
globalThis.fetch = async (url) => {
  const { pathname } = new URL(String(url));
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  if (pathname.endsWith('/access_tokens')) {
    return reply({ token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
  }
  const id = Number(pathname.split('/').pop());
  checked.push(id);
  return reply({
    id, run_id: 1, status: id === STRANDED ? 'queued' : 'completed', labels: ['lambda-ci'],
    created_at: new Date(Date.now() - 3600_000).toISOString(),
  });
};

const STRANDED = 9999;
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
function seed(installationId, jobId, closedMinutesAgo) {
  const pk = `RUN#${installationId}#1#${jobId}`;
  const at = ago(closedMinutesAgo);
  table.set(pk, {
    pk, sk: 'RUN', installationId, repoId: installationId, repoFullName: `acme/r${installationId}`, runId: 1,
    jobId, status: 'timed_out', labels: ['lambda-ci'], createdAt: ago(closedMinutesAgo + 50), updatedAt: at,
    gsi1pk: 'RUNSTATUS#timed_out', gsi1sk: at,
  });
  return table.get(pk);
}

const { handler } = await import('../dist/src/reaper/handler.js');

test('a stranded job is recovered behind many newer closed rows of another installation', async () => {
  const stranded = seed(8, STRANDED, 300);
  for (let i = 0; i < 130; i++) seed(7, 100 + i, 10 + i);
  const newest = table.get('RUN#7#1#100');
  const closedAt = newest.updatedAt;

  const { requeue } = await handler();
  assert.deepEqual(sent, [STRANDED]);
  assert.equal(stranded.status, 'queued');
  assert.equal(requeue.checked, 15, 'the cap is unchanged');

  // The finished rows that were checked are recorded, and the next sweep looks at other ones.
  const first = new Set(checked);
  checked = [];
  await handler();
  assert.equal(checked.length, 15);
  assert.ok(checked.every((id) => !first.has(id)));
  assert.equal(newest.updatedAt, closedAt);
  const marked = [...table.values()].filter((r) => r.notQueuedAt);
  assert.equal(marked.length, 29);
  assert.ok(marked.every((r) => r.updatedAt === r.gsi1sk && r.status === 'timed_out'));
});
