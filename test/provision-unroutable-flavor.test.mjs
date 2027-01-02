// The reason on a job whose custom flavor is not routable (ADR-041, ADR-069), through the real
// Provision handler with AWS stood in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

Object.assign(process.env, {
  AWS_REGION: 'us-west-2',
  TABLE_NAME: 'table',
  HOOK_BROKER_NAME: 'broker',
  APP_ID_PARAM: '/t/app-id',
  APP_PEM_PARAM: '/t/app-pem',
});

let flavor;
let updates;
DynamoDBDocumentClient.prototype.send = async (cmd) => {
  if (cmd.constructor.name === 'QueryCommand') return { Items: flavor ? [flavor] : [] };
  if (cmd.constructor.name === 'UpdateCommand') updates.push(cmd.input.ExpressionAttributeValues);
  return {};
};
const { handler } = await import('../dist/src/provision/handler.js');

const body = JSON.stringify({
  installationId: 42, repoId: 1, repoFullName: 'acme/r', owner: 'acme', repo: 'r', runId: 5, jobId: 6,
  labels: ['self-hosted', 'lambda-ci-custom-gpu'], claimVia: 'label',
});

test('the refused job names every cause, including the image name, and where to look', async () => {
  const row = {
    pk: 'INSTALL#42', sk: 'FLAVOR#custom-gpu', entity: 'FLAVOR', installationId: 42, name: 'custom-gpu',
    base: 'gpu', label: 'lambda-ci-custom-gpu', arch: 'arm64', vcpu: 2, memoryMb: 4096, capabilities: [],
    state: 'valid', imageArn: 'arn:aws:lambda:us-west-2:123456789012:microvm-image:gpu-builder',
  };
  for (const stored of [row, undefined]) {
    flavor = stored;
    updates = [];
    const res = await handler({ Records: [{ messageId: 'm', body }] });
    assert.deepEqual(res?.batchItemFailures ?? [], []);
    const reason = updates.map((v) => v[':reason'] ?? v[':r']).find(Boolean);
    assert.match(reason, /'.*custom-gpu' is not routable/);
    assert.match(reason, /deleted/);
    assert.match(reason, /image is not named for this installation/);
    assert.match(reason, /Flavors screen/);
  }
});
