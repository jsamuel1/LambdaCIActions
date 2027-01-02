// Ingest and Provision use the workflow analyses scanned under the job's own installation
// (ADR-068), through the real handlers with AWS stood in.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

Object.assign(process.env, {
  AWS_REGION: 'us-west-2',
  TABLE_NAME: 'table',
  WEBHOOK_SECRET_PARAM: '/t/webhook',
  RUNNER_LABELS_PARAM: '/t/labels',
  QUEUE_URL: 'https://sqs.test/queue',
  HOOK_BROKER_NAME: 'broker',
  APP_ID_PARAM: '/t/app-id',
  APP_PEM_PARAM: '/t/app-pem',
  IMAGE_ARN_PARAM_PREFIX: '/t/image-arn-',
});

let analyses;
let queued;
let images;
beforeEach(() => {
  queued = [];
  images = [];
});
SSMClient.prototype.send = async ({ input: { Name } }) => {
  if (Name.startsWith('/t/image-arn-')) {
    images.push(Name.slice('/t/image-arn-'.length));
    throw new Error('the test ends here, once the flavor is chosen');
  }
  return { Parameter: { Value: { '/t/webhook': 'test-signing-value', '/t/labels': 'lambda-ci' }[Name] ?? 'x' } };
};
SQSClient.prototype.send = async ({ input }) => {
  queued.push(JSON.parse(input.MessageBody));
  return {};
};
DynamoDBDocumentClient.prototype.send = async ({ constructor: { name }, input }) =>
  name === 'QueryCommand' && JSON.stringify(input.ExpressionAttributeValues).includes('WF#')
    ? { Items: analyses }
    : {};

const { handler: ingest } = await import('../dist/src/ingest/handler.js');
const { handler: provision } = await import('../dist/src/provision/handler.js');

const analysis = (installationId, { runner_group = null, needs_docker = false } = {}) => ({
  installationId,
  repoId: 1,
  path: `.github/workflows/${installationId}.yml`,
  name: 'CI',
  parsed: {
    path: `.github/workflows/${installationId}.yml`,
    name: 'CI',
    on: ['push'],
    jobs: [
      {
        id: 'build', name: null, runs_on: ['self-hosted', 'lambda-ci'], runner_group, container: null, services: [],
        uses: null, matrix_dims: {}, step_signals: { needs_docker, arch_hints: [], known_actions: [] },
      },
    ],
  },
});

async function claim() {
  const body = JSON.stringify({
    action: 'queued',
    installation: { id: 22 },
    repository: { id: 1, name: 'r', full_name: 'acme/r', owner: { login: 'acme' } },
    workflow_job: { id: 6, run_id: 5, name: 'build', workflow_name: 'CI', labels: ['self-hosted', 'lambda-ci'] },
  });
  const signature = crypto.createHmac('sha256', 'test-signing-value').update(body).digest('hex');
  const res = await ingest({
    body,
    headers: { 'x-github-event': 'workflow_job', 'x-hub-signature-256': `sha256=${signature}`, 'x-github-delivery': 'd' },
  });
  return JSON.parse(res.body);
}

test('a claim is decided by the analysis from the job’s installation', async () => {
  analyses = [analysis(11, { runner_group: 'group-a' })];
  assert.equal((await claim()).claimed, true);
  assert.equal(queued.length, 1);

  analyses = [analysis(11), analysis(22, { runner_group: 'group-b' })];
  const refused = await claim();
  assert.equal(refused.claimed, false);
  assert.match(refused.reason, /group-b/);
});

async function flavorOf() {
  images = [];
  const body = JSON.stringify({
    installationId: 22, repoId: 1, repoFullName: 'acme/r', owner: 'acme', repo: 'r', runId: 5, jobId: 6,
    workflowName: 'CI', jobName: 'build', labels: ['self-hosted', 'lambda-ci'], claimVia: 'label',
  });
  await provision({ Records: [{ messageId: 'm', body }] }).catch(() => {});
  return images[0];
}

test('a job is routed by the signals from its own installation', async () => {
  analyses = [analysis(11, { needs_docker: true })];
  assert.equal(await flavorOf(), 'base');
  analyses = [analysis(11), analysis(22, { needs_docker: true })];
  assert.equal(await flavorOf(), 'docker');
});
