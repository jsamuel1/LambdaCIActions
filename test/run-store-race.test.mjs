// Wiring-level race tests for ADR-054. Pure expression tests pin syntax; these drive real
// run-store functions through the DocumentClient seam so fallback/strong-read wiring cannot drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TABLE_NAME = 'lca-run-store-race-test';
const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
const store = await import('../dist/src/shared/run-store.js');

function conditionalFailure() {
  return Object.assign(new Error('conditional failed'), {
    name: 'ConditionalCheckFailedException',
  });
}

test('late launch stamp falls back to launch-only fields after reassignment release', async () => {
  const sent = [];
  const original = DynamoDBDocumentClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = async (cmd) => {
    sent.push(cmd.input);
    if (sent.length === 1) throw conditionalFailure();
    return {};
  };
  try {
    assert.equal(
      await store.stampMicrovmId({
        repoId: 1,
        runId: 2,
        jobId: 3,
        microvmId: 'microvm-launched',
        hookTokenHash: 'a'.repeat(64),
        flavor: 'python',
        runnerName: 'lca-2-3-deadbeef',
      }),
      true,
    );
  } finally {
    DynamoDBDocumentClient.prototype.send = original;
  }

  assert.equal(sent.length, 2);
  assert.match(
    sent[0].ConditionExpression,
    /attribute_not_exists\(reassignedTo\)/,
  );
  assert.match(sent[0].UpdateExpression, /microvmId = if_not_exists/);
  assert.match(sent[1].ConditionExpression, /attribute_exists\(reassignedTo\)/);
  assert.doesNotMatch(sent[1].UpdateExpression, /(?:SET |, )microvmId =/);
  assert.match(
    sent[1].UpdateExpression,
    /provisionedMicrovmId = if_not_exists/,
  );
  assert.match(
    sent[1].UpdateExpression,
    /provisionedRunnerName = if_not_exists/,
  );
  assert.match(sent[1].UpdateExpression, /hookTokenHash = :hth/);
});

test('attribution planner source read is strongly consistent at the store seam', async () => {
  const sent = [];
  const original = DynamoDBDocumentClient.prototype.send;
  DynamoDBDocumentClient.prototype.send = async (cmd) => {
    sent.push(cmd.input);
    return {};
  };
  try {
    assert.equal(await store.getRun(1, 2, 3, true), undefined);
  } finally {
    DynamoDBDocumentClient.prototype.send = original;
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ConsistentRead, true);
});
