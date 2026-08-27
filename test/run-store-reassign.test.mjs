// The DynamoDB writes behind the ADR-061 attribution repair, tested through their pure builders.
//
// These two writes are the only ones in the platform that (a) credit a run row with compute it did
// not itself provision and (b) move a run row BACKWARDS. Both properties are load-bearing, so the
// exact expression shape is pinned: an accidental plain `SET` where `if_not_exists` was meant would
// silently overwrite an ADR-042 watermark, and a lost guard would let a stale redelivery release a
// row that has since been given a different VM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAttributeUpdate,
  buildRecordReassignmentUpdate,
  buildReleaseUpdate,
  buildReserveRunnerNameUpdate,
  buildStampUpdate,
  buildProtectedStampUpdate,
} from '../dist/src/shared/run-store.js';

const NOW = new Date('2026-08-08T06:15:00.000Z');
const FROM = { runId: 31242242937, jobId: 93065894535 };
const TO = { runId: 31201136485, jobId: 92941132890 };

// ---- launch prerequisite ----------------------------------------------------

test('runner name reservation is a pre-launch ownership fence', () => {
  const { updateExpression, condition, names, values } =
    buildReserveRunnerNameUpdate('lca-1-2-deadbeef', NOW);
  assert.match(updateExpression, /provisionedRunnerName = :runnerName/);
  assert.equal(names['#s'], 'status');
  assert.match(condition, /#s = :provisioning/);
  assert.match(condition, /attribute_not_exists\(provisionedMicrovmId\)/);
  assert.match(condition, /attribute_not_exists\(reassignedTo\)/);
  assert.match(condition, /attribute_not_exists\(attributedFrom\)/);
  assert.equal(values[':runnerName'], 'lca-1-2-deadbeef');
});

// ---- crediting the job that actually ran ------------------------------------

test('attribute OVERWRITES microvmId, flavor and runningAt', () => {
  const { updateExpression, values } = buildAttributeUpdate(
    {
      repoId: 1,
      runId: TO.runId,
      jobId: TO.jobId,
      microvmId: 'microvm-89816926',
      flavor: 'python',
      attributedFrom: FROM,
      runningAt: '2026-08-08T05:50:32.945Z',
    },
    NOW,
  );
  // NOT if_not_exists. An existing `microvmId` on this row is Provision's stamp of the VM we
  // LAUNCHED for this job — under a backlog that VM is running someone ELSE's job. Preserving it
  // would leave the row pointing at a VM it never ran while `attributedFrom` said otherwise, and
  // would let two rows claim one VM as the reassignment chain continues.
  assert.match(updateExpression, /(?:SET |, )microvmId = :mid/);
  assert.match(updateExpression, /, flavor = :flavor/);
  assert.match(updateExpression, /, runningAt = :ra/);
  assert.ok(!/if_not_exists/.test(updateExpression), updateExpression);
  assert.deepEqual(values[':from'], FROM);
  assert.equal(values[':mid'], 'microvm-89816926');
  assert.equal(values[':ra'], '2026-08-08T05:50:32.945Z');
});

test('attribute never touches provisionedMicrovmId', () => {
  // That is the id the brokered self-terminate resolves (ADR-021/053): the VM launched under THIS
  // row's ref. Overwriting it with the VM that happened to run this job would make an ordinary
  // end-of-job terminate kill another job's live VM.
  const { updateExpression } = buildAttributeUpdate(
    { repoId: 1, runId: TO.runId, jobId: TO.jobId, microvmId: 'vm', attributedFrom: FROM },
    NOW,
  );
  assert.ok(!/provisionedMicrovmId/.test(updateExpression), updateExpression);
});

test('attribute never touches status or the status GSI', () => {
  // GitHub's own deliveries own this row's status; the credit only supplies missing facts. Writing
  // gsi1pk here without a status change would desynchronize the index from the row.
  const { updateExpression } = buildAttributeUpdate(
    { repoId: 1, runId: TO.runId, jobId: TO.jobId, microvmId: 'vm', attributedFrom: FROM },
    NOW,
  );
  assert.ok(!/status/.test(updateExpression), updateExpression);
  assert.ok(!/gsi1/.test(updateExpression), updateExpression);
});

test('attribute omits absent optional fields rather than writing undefined', () => {
  // A bare `SET flavor = :flavor` with no `:flavor` value is a DynamoDB validation error.
  const { updateExpression, values } = buildAttributeUpdate(
    { repoId: 1, runId: TO.runId, jobId: TO.jobId, microvmId: 'vm', attributedFrom: FROM },
    NOW,
  );
  assert.ok(!updateExpression.includes('flavor'));
  assert.ok(!updateExpression.includes('runningAt'));
  assert.equal(values[':flavor'], undefined);
  assert.equal(values[':ra'], undefined);
});

test('attribute never copies the hook capability hash', () => {
  // The brokered self-terminate (ADR-021) authorizes against the row of the run the VM was
  // provisioned FOR. Mirroring the verifier onto a second partition widens the token for no gain.
  const { updateExpression, values } = buildAttributeUpdate(
    {
      repoId: 1,
      runId: TO.runId,
      jobId: TO.jobId,
      microvmId: 'vm',
      flavor: 'python',
      attributedFrom: FROM,
    },
    NOW,
  );
  assert.ok(!/hookTokenHash/.test(updateExpression));
  assert.ok(!Object.values(values).some((v) => typeof v === 'string' && v.includes('hookToken')));
});

// ---- releasing the row whose VM was taken -----------------------------------

function release(overrides = {}) {
  return buildReleaseUpdate(
    {
      repoId: 1,
      runId: FROM.runId,
      jobId: FROM.jobId,
      reassignedTo: TO,
      expectedMicrovmId: 'microvm-89816926',
      expectedProvisionedMicrovmId: 'microvm-89816926',
      reason: 'microVM reassigned by GitHub to run 31201136485 job 92941132890',
      ...overrides,
    },
    NOW,
  );
}

test('release moves the row back to queued and re-points the status GSI', () => {
  const { updateExpression, values, names } = release();
  assert.match(updateExpression, /#s = :queued/);
  assert.equal(values[':queued'], 'queued');
  assert.equal(values[':gpk'], 'RUNSTATUS#queued');
  assert.equal(names['#s'], 'status');
  // Both GSI1 components move with the status, or the reaper's status query would miss the row.
  assert.match(updateExpression, /gsi1pk = :gpk/);
  assert.match(updateExpression, /gsi1sk = :now/);
});

test('release clears the billing watermark', () => {
  // `runningAt` is the billing start (ADR-042) and now belongs to the job that got the VM. Kept,
  // the same VM-minute is billed twice AND the write-once guard would refuse to stamp the real
  // start when this job finally runs.
  const { updateExpression } = release();
  assert.match(updateExpression, /REMOVE [\s\S]*\brunningAt\b/);
  // Both removals live in ONE clause — DynamoDB allows a single REMOVE per expression.
  assert.equal(updateExpression.match(/REMOVE/g).length, 1);
});

test('release clears the VM the row claimed to have run, and only that one', () => {
  const { updateExpression, values } = release();
  // REMOVEd, not parked: `microvmId` means "the VM that RAN this job", and this job ran nothing.
  assert.match(updateExpression, /REMOVE [\s\S]*\bmicrovmId\b/);
  // `provisionedMicrovmId` survives untouched — its VM is alive and resolves self-terminate here.
  assert.ok(!/provisionedMicrovmId/.test(updateExpression), updateExpression);
  assert.equal(values[':expected'], 'microvm-89816926');
});

test('release records where the VM went, when, and why', () => {
  const { updateExpression, values } = release();
  assert.match(updateExpression, /reassignedTo = :to/);
  assert.match(updateExpression, /reassignedAt = :now/);
  assert.match(updateExpression, /reason = :reason/);
  assert.deepEqual(values[':to'], TO);
  assert.equal(values[':now'], NOW.toISOString());
});

test('release only applies to an uncredited row that still claims its provisioned VM', () => {
  const { condition, values } = release();
  assert.match(condition, /attribute_exists\(pk\)/);
  assert.match(condition, /#s IN \(:running, :provisioning\)/);
  assert.match(condition, /attribute_not_exists\(attributedFrom\)/);
  assert.match(condition, /microvmId = :expected/);
  assert.match(condition, /provisionedMicrovmId = :expected/);
  assert.equal(values[':running'], 'running');
  assert.equal(values[':provisioning'], 'provisioning');
  // In a reassignment chain the row may already run on a third VM. That genuine assignment wins.
});

test('release with no known VM id asserts the row really has none', () => {
  const { updateExpression, condition, values } = release({
    expectedMicrovmId: undefined,
    expectedProvisionedMicrovmId: undefined,
  });
  assert.equal(values[':expected'], undefined);
  // Still clears the watermark and still releases — the row is falsely `running` either way.
  assert.match(updateExpression, /REMOVE runningAt/);
  // Nothing to remove: there is no id on the row to clear.
  assert.ok(!/REMOVE [\s\S]*microvmId/.test(updateExpression), updateExpression);
  assert.match(condition, /#s IN \(:running, :provisioning\)/);
  // The asymmetry that makes this branch safe. The caller PLANNED from a point-in-time read of a
  // row Provision may still be mid-flight on (`provisioning` → launch → stamp → `running`), while
  // this write evaluates against the row as it is now. Unguarded, a stamp landing in between would
  // leave the row `queued` while still holding the id of the VM that is at that moment running the
  // OTHER job — priced here (`hasRunMicrovm` reads an id on any status), with this row's log link
  // and Reaper correlation pointed at a live, unrelated VM, and no credit anywhere for the job
  // that actually ran. Refusing is recoverable: the `completed` delivery replays from a fresh read.
  assert.match(condition, /attribute_not_exists\(microvmId\)/);
  assert.match(condition, /attribute_not_exists\(provisionedMicrovmId\)/);
  assert.match(condition, /attribute_not_exists\(attributedFrom\)/);
  // And it must NOT have been turned into an equality guard on an absent value.
  assert.ok(!/microvmId = :expected/.test(condition), condition);
});

test('release with launch-only evidence can still clear false status safely', () => {
  const { updateExpression, condition, values } = release({
    expectedMicrovmId: undefined,
    expectedProvisionedMicrovmId: 'microvm-launched',
  });
  assert.doesNotMatch(updateExpression, /REMOVE [\s\S]*microvmId/);
  assert.match(condition, /attribute_not_exists\(microvmId\)/);
  assert.match(condition, /provisionedMicrovmId = :expectedProvisioned/);
  assert.equal(values[':expectedProvisioned'], 'microvm-launched');
});

test('audit-only reassignment does not refresh duplicate evidence', () => {
  const { updateExpression, condition, values } = buildRecordReassignmentUpdate(
    {
      repoId: 1,
      runId: FROM.runId,
      jobId: FROM.jobId,
      reassignedTo: TO,
      reason: 'runner went elsewhere',
    },
    NOW,
  );
  assert.match(updateExpression, /reassignmentHistory = :to/);
  assert.match(updateExpression, /reassignmentHistoryAt = :now/);
  assert.doesNotMatch(updateExpression, /(?:SET |, )reassignedTo =/);
  assert.match(condition, /attribute_not_exists\(reassignmentHistory\)/);
  assert.match(condition, /reassignmentHistory <> :to/);
  assert.deepEqual(values[':to'], TO);
  assert.equal(values[':now'], NOW.toISOString());
});

// ---- the launch stamp writes both meanings ----------------------------------

test('the launch stamp fills both VM meanings without overwriting assignment evidence', () => {
  const now = new Date('2026-08-08T05:50:32.945Z');
  const { updateExpression, condition, values } = buildStampUpdate(
    'microvm-89816926',
    'a'.repeat(64),
    'python',
    'lca-31242242937-93065894535-b4b89214',
    now,
  );
  assert.match(
    updateExpression,
    /microvmId = if_not_exists\(microvmId, :mid\)/,
  );
  assert.match(
    updateExpression,
    /provisionedMicrovmId = if_not_exists\(provisionedMicrovmId, :mid\)/,
  );
  assert.match(
    updateExpression,
    /provisionedAt = if_not_exists\(provisionedAt, :now\)/,
  );
  assert.match(
    updateExpression,
    /provisionedRunnerName = if_not_exists\(provisionedRunnerName, :runnerName\)/,
  );
  assert.match(updateExpression, /flavor = if_not_exists\(flavor, :flavor\)/);
  assert.match(
    updateExpression,
    /provisionedFlavor = if_not_exists\(provisionedFlavor, :flavor\)/,
  );
  assert.match(condition, /attribute_not_exists\(reassignedTo\)/);
  assert.equal(values[':mid'], 'microvm-89816926');
  assert.equal(values[':hth'], 'a'.repeat(64));
  assert.equal(values[':flavor'], 'python');
  assert.equal(values[':runnerName'], 'lca-31242242937-93065894535-b4b89214');
  assert.equal(values[':now'], now.toISOString());
});

test('post-release fallback records launch identity but never repopulates ran-VM', () => {
  const { updateExpression, condition } = buildProtectedStampUpdate(
    'microvm-89816926',
    'a'.repeat(64),
    'python',
    'lca-31242242937-93065894535-b4b89214',
    NOW,
  );
  assert.doesNotMatch(updateExpression, /(?:SET |, )microvmId =/);
  assert.match(
    updateExpression,
    /provisionedMicrovmId = if_not_exists\(provisionedMicrovmId, :mid\)/,
  );
  assert.match(
    updateExpression,
    /provisionedAt = if_not_exists\(provisionedAt, :now\)/,
  );
  assert.match(updateExpression, /hookTokenHash = :hth/);
  assert.match(condition, /attribute_exists\(reassignedTo\)/);
});
