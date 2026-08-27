// JIT runner attribution (ADR-061): a runner is matched by LABEL, not bound to a job, so GitHub
// can hand the runner we minted for job A to job B. These tests pin the two halves of the repair:
// the name format (mint ⇄ parse ⇄ classify) and the write PLAN derived from one status delivery.
//
// The defect this guards against, observed in dev on 2026-08-08: runner
// `lca-31242242937-93065894535-b4b89214` (minted for run 31242242937 / job 93065894535) was given
// job 92941132890 of run 31201136485. The job that ran had no VM/flavor/cost against it, and the
// provisioning row sat `running` long after its VM had self-terminated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mintRunnerName,
  parseRunnerName,
  classifyAssignment,
  isAwaitingReassignment,
  reassignmentReason,
  RUNNER_NAME_NONCE_BYTES,
} from '../dist/src/shared/runner-name.js';
import {
  executeAttributionTransfer,
  isTrustedRunnerName,
  planAttributionRepair,
} from '../dist/src/ingest/attribution.js';

// ---- name format -----------------------------------------------------------

test('a minted runner name round-trips through the parser', () => {
  const name = mintRunnerName(31242242937, 93065894535, 'b4b89214');
  assert.equal(name, 'lca-31242242937-93065894535-b4b89214');
  assert.deepEqual(parseRunnerName(name), {
    runId: 31242242937,
    jobId: 93065894535,
    nonce: 'b4b89214',
  });
});

test('the nonce length the mint side uses is what the parser accepts', () => {
  // A drift here (4 bytes → 8 hex chars) silently turns every one of our runners `foreign`,
  // disabling the whole repair without a single test failing elsewhere.
  const nonce = 'a'.repeat(RUNNER_NAME_NONCE_BYTES * 2);
  assert.ok(parseRunnerName(mintRunnerName(1, 2, nonce)));
});

test('parseRunnerName refuses names that are not ours', () => {
  for (const bad of [
    undefined,
    null,
    '',
    'my-own-runner',
    'lca-1-2', // too few segments
    'lca-1-2-3-4-abcdef01', // too many
    'lca-abc-2-abcdef01', // non-numeric run id
    'lca-1-2-XYZ12345', // non-hex nonce
    'lca-1-2-abcdef0', // nonce too short
    'lca-0-2-abcdef01', // zero id — never a real GitHub id
    'lca--1-2-abcdef01', // signed
    'LCA-1-2-abcdef01', // wrong case prefix
    'prefix-lca-1-2-abcdef01', // not anchored
  ]) {
    assert.equal(parseRunnerName(bad), undefined, `should refuse ${JSON.stringify(bad)}`);
  }
});

test('parseRunnerName tolerates surrounding whitespace only', () => {
  assert.ok(parseRunnerName('  lca-1-2-abcdef01  '));
});

// ---- classification --------------------------------------------------------

const RAN = { runId: 31201136485, jobId: 92941132890 };
const MINTED_FOR = { runId: 31242242937, jobId: 93065894535 };

test('a runner that ran the job it was minted for is a match', () => {
  const cls = classifyAssignment(RAN, mintRunnerName(RAN.runId, RAN.jobId, 'deadbeef'));
  assert.equal(cls.kind, 'match');
  assert.deepEqual(cls.intended, RAN);
});

test('a runner minted for a different job is mis-attributed, and names that job', () => {
  const cls = classifyAssignment(
    RAN,
    mintRunnerName(MINTED_FOR.runId, MINTED_FOR.jobId, 'b4b89214'),
  );
  assert.equal(cls.kind, 'misattributed');
  assert.deepEqual(cls.intended, MINTED_FOR);
});

test('a run-id mismatch alone is still a mis-attribution', () => {
  // Job ids are globally unique so this should not happen, but the key triple we would WRITE to
  // is wrong, so it must not be treated as a match.
  const cls = classifyAssignment(RAN, mintRunnerName(999, RAN.jobId, 'b4b89214'));
  assert.equal(cls.kind, 'misattributed');
  assert.deepEqual(cls.intended, { runId: 999, jobId: RAN.jobId });
});

test("a customer's own self-hosted runner is foreign, never a repair target", () => {
  assert.equal(classifyAssignment(RAN, 'their-bare-metal-box-3').kind, 'foreign');
  assert.equal(classifyAssignment(RAN, 'lca-1-2-nothex!!').kind, 'foreign');
});

test('no runner name is unknown, not foreign — absence of evidence is not evidence', () => {
  assert.equal(classifyAssignment(RAN, undefined).kind, 'unknown');
  assert.equal(classifyAssignment(RAN, null).kind, 'unknown');
  assert.equal(classifyAssignment(RAN, '').kind, 'unknown');
  assert.equal(classifyAssignment(RAN, '   ').kind, 'unknown');
});

test('runner shape never authenticates assignment without exact mint evidence', () => {
  const shaped = mintRunnerName(MINTED_FOR.runId, MINTED_FOR.jobId, 'b4b89214');
  assert.equal(isTrustedRunnerName(shaped, undefined, undefined), false);
  assert.equal(
    isTrustedRunnerName(shaped, 'different', 'also-different'),
    false,
  );
  assert.equal(isTrustedRunnerName(shaped, shaped, undefined), true);
  assert.equal(isTrustedRunnerName(shaped, undefined, shaped), true);
});

// ---- released-row predicate ------------------------------------------------

test('isAwaitingReassignment is true only while a released row is still waiting', () => {
  const to = { runId: 1, jobId: 2 };
  assert.equal(
    isAwaitingReassignment({ status: 'queued', reassignedTo: to }),
    true,
  );
  assert.equal(
    isAwaitingReassignment({ status: 'provisioning', reassignedTo: to }),
    true,
  );
  assert.equal(
    isAwaitingReassignment({ status: 'queued', reassignmentHistory: to }),
    false,
    'audit-only history must not look like current released state',
  );
  // Chain evidence can leave both directions on one row. A credited row is not awaiting GitHub,
  // even if an older/status-racing write left it in a pre-running status.
  assert.equal(
    isAwaitingReassignment({
      status: 'queued',
      reassignedTo: to,
      attributedFrom: { runId: 3, jobId: 4 },
    }),
    false,
  );
  // Durable history: the row LATER ran for real, and that run is billable + reapable normally.
  assert.equal(isAwaitingReassignment({ status: 'running', reassignedTo: to }), false);
  assert.equal(isAwaitingReassignment({ status: 'completed', reassignedTo: to }), false);
  // An ordinary queued row is not awaiting anything.
  assert.equal(isAwaitingReassignment({ status: 'queued' }), false);
});

test('the release reason names the job that took the VM and states the truth about the queue', () => {
  const reason = reassignmentReason(RAN);
  assert.match(reason, /31201136485/);
  assert.match(reason, /92941132890/);
  assert.match(reason, /LABEL, not by job/);
  assert.match(reason, /stays queued at GitHub/);
});

// ---- repair plan -----------------------------------------------------------

function delivery(overrides = {}) {
  // `runnerName: undefined` must mean "no runner name", not "use the default" — the absent case is
  // one of the branches under test, and a destructuring default would silently skip it.
  const { runnerName, ...rest } = overrides;
  const name = 'runnerName' in overrides
    ? runnerName
    : mintRunnerName(MINTED_FOR.runId, MINTED_FOR.jobId, 'b4b89214');
  return {
    action: 'in_progress',
    workflow_job: {
      id: RAN.jobId,
      run_id: RAN.runId,
      labels: ['self-hosted', 'lambda-ci-python'],
      name: 'lint + offline tests',
      status: 'in_progress',
      workflow_name: 'CI',
      runner_name: name,
      ...rest,
    },
    repository: {
      id: 1326532617,
      name: 'SauhsojVideo',
      full_name: 'jsamuel1/SauhsojVideo',
      owner: { login: 'jsamuel1' },
    },
    installation: { id: 42 },
  };
}

function sourceRow(overrides = {}) {
  return {
    repoId: 1326532617,
    repoFullName: 'jsamuel1/SauhsojVideo',
    installationId: 42,
    runId: MINTED_FOR.runId,
    jobId: MINTED_FOR.jobId,
    status: 'running',
    flavor: 'python',
    provisionedFlavor: 'python',
    microvmId: 'microvm-89816926',
    provisionedMicrovmId: 'microvm-89816926',
    labels: ['self-hosted', 'lambda-ci-python'],
    createdAt: '2026-08-08T05:50:12.000Z',
    provisionedAt: '2026-08-08T05:50:32.945Z',
    runningAt: '2026-08-08T05:50:32.945Z',
    updatedAt: '2026-08-08T05:50:32.945Z',
    ...overrides,
  };
}

test('a matched delivery plans nothing (no read, no writes, no metric)', () => {
  const wf = delivery({ runnerName: mintRunnerName(RAN.runId, RAN.jobId, 'deadbeef') });
  assert.deepEqual(planAttributionRepair(wf, undefined), { repair: false });
});

test('a foreign or nameless runner plans nothing', () => {
  assert.equal(planAttributionRepair(delivery({ runnerName: 'their-box' }), undefined).repair, false);
  assert.equal(planAttributionRepair(delivery({ runnerName: '' }), undefined).repair, false);
  assert.equal(planAttributionRepair(delivery({ runnerName: undefined }), undefined).repair, false);
});

test('a mis-attributed delivery credits the job that ran with the VM it actually used', () => {
  const plan = planAttributionRepair(delivery(), sourceRow());
  assert.equal(plan.repair, true);
  assert.deepEqual(plan.intended, MINTED_FOR);

  // The row for the job that ran may not exist (never claimed here) — ensure it from the delivery.
  assert.equal(plan.ensureRow.runId, RAN.runId);
  assert.equal(plan.ensureRow.jobId, RAN.jobId);
  assert.equal(plan.ensureRow.repoFullName, 'jsamuel1/SauhsojVideo');
  assert.equal(plan.ensureRow.installationId, 42);
  assert.equal(plan.ensureRow.jobName, 'lint + offline tests');
  assert.equal(plan.ensureRow.workflowName, 'CI');

  // …then credit it with everything the provision earned.
  assert.equal(plan.credit.runId, RAN.runId);
  assert.equal(plan.credit.jobId, RAN.jobId);
  assert.equal(plan.credit.microvmId, 'microvm-89816926');
  assert.equal(plan.credit.flavor, 'python');
  assert.equal(plan.credit.runningAt, '2026-08-08T05:50:32.945Z');
  assert.deepEqual(plan.credit.attributedFrom, MINTED_FOR);
});

test('the release targets the intended row and pins the VM id being moved', () => {
  const plan = planAttributionRepair(delivery(), sourceRow());
  assert.equal(plan.release.runId, MINTED_FOR.runId);
  assert.equal(plan.release.jobId, MINTED_FOR.jobId);
  assert.deepEqual(plan.release.reassignedTo, RAN);
  assert.equal(plan.release.expectedMicrovmId, 'microvm-89816926');
  assert.equal(plan.release.expectedProvisionedMicrovmId, 'microvm-89816926');
  assert.match(plan.release.reason, /reassigned by GitHub/);
});

test('a source row with no recorded microVM is released but never credited', () => {
  // Provision stamps the ids best-effort (ADR-019), and stamps `flavor` on mint/launch FAILURES
  // too — so flavor alone must not be read as evidence a VM ran.
  const plan = planAttributionRepair(
    delivery(),
    sourceRow({ microvmId: undefined, provisionedMicrovmId: undefined }),
  );
  assert.equal(plan.repair, true);
  assert.equal(plan.credit, undefined);
  assert.equal(plan.ensureRow, undefined);
  assert.ok(plan.release);
  assert.equal(plan.release.expectedMicrovmId, undefined);
  assert.equal(plan.release.expectedProvisionedMicrovmId, undefined);
});

test('a launch-only source credits the destination and releases against launch identity', () => {
  const plan = planAttributionRepair(
    delivery(),
    sourceRow({
      microvmId: undefined,
      provisionedMicrovmId: 'microvm-launched',
    }),
  );
  assert.equal(plan.credit.microvmId, 'microvm-launched');
  assert.equal(plan.release.expectedMicrovmId, undefined);
  assert.equal(plan.release.expectedProvisionedMicrovmId, 'microvm-launched');
});

test('the credit uses the immutable launch clock, not a later running status clock', () => {
  const plan = planAttributionRepair(
    delivery(),
    sourceRow({
      provisionedAt: '2026-08-08T05:50:20.000Z',
      runningAt: '2026-08-08T05:50:32.945Z',
    }),
  );
  assert.equal(plan.credit.runningAt, '2026-08-08T05:50:20.000Z');
});

test('the credit uses the LAUNCHED VM, not whatever the source was credited with', () => {
  // Reassignment chain: the intended run itself ran on someone else's VM (`microvmId`), while the
  // VM it LAUNCHED (`provisionedMicrovmId`) is the one that ran this delivery's job. Crediting the
  // former would make two rows claim one VM and double-count it — the failure a second-model
  // review caught in the first cut of this repair.
  const plan = planAttributionRepair(
    delivery(),
    sourceRow({
      microvmId: 'microvm-someone-else',
      provisionedMicrovmId: 'microvm-ours',
      flavor: 'go',
      provisionedFlavor: 'python',
    }),
  );
  assert.equal(plan.credit.microvmId, 'microvm-ours');
  assert.equal(plan.credit.flavor, 'python');
  // …and the release guard still pins what the source row currently claims to have RUN, so a stale
  // delivery cannot release a row that has since been credited with a different VM.
  assert.equal(plan.release.expectedMicrovmId, 'microvm-someone-else');
});

test('a pre-split source row falls back to its single VM id', () => {
  // Rows written before `provisionedMicrovmId` existed carry one field meaning both things.
  const plan = planAttributionRepair(
    delivery(),
    sourceRow({ provisionedMicrovmId: undefined, microvmId: 'microvm-legacy' }),
  );
  assert.equal(plan.credit.microvmId, 'microvm-legacy');
});

test('a vanished source row still plans the release (the false `running` is the defect)', () => {
  const plan = planAttributionRepair(delivery(), undefined);
  assert.equal(plan.repair, true);
  assert.equal(plan.credit, undefined);
  assert.ok(plan.release);
});

test('transfer never releases source when destination credit fails', async () => {
  const calls = [];
  const result = await executeAttributionTransfer(
    planAttributionRepair(delivery(), sourceRow()),
    {
      ensureRun: async () => {
        calls.push('ensure');
        return false; // Existing row is normal; credit decides ownership.
      },
      creditRun: async () => {
        calls.push('credit');
        return false;
      },
      releaseRun: async () => {
        calls.push('release');
        return true;
      },
      recordReassignment: async () => {
        calls.push('record');
        return true;
      },
    },
  );
  assert.deepEqual(calls, ['ensure', 'credit']);
  assert.equal(result.credited, false);
  assert.equal(result.releaseAttempted, false);
});

test('guarded release refusal records audit evidence without a second release', async () => {
  const calls = [];
  const result = await executeAttributionTransfer(
    planAttributionRepair(delivery(), sourceRow()),
    {
      ensureRun: async () => true,
      creditRun: async () => {
        calls.push('credit');
        return true;
      },
      releaseRun: async () => {
        calls.push('release');
        return false;
      },
      recordReassignment: async () => {
        calls.push('record');
        return true;
      },
    },
  );
  assert.deepEqual(calls, ['credit', 'release', 'record']);
  assert.equal(result.credited, true);
  assert.equal(result.released, false);
  assert.equal(result.reassignmentRecorded, true);
});

test('the completed delivery is a backstop for a lost in_progress, planning the same repair', () => {
  const wf = delivery({ status: 'completed', conclusion: 'success' });
  wf.action = 'completed';
  const plan = planAttributionRepair(wf, sourceRow());
  assert.equal(plan.credit.microvmId, 'microvm-89816926');
  assert.equal(plan.release.jobId, MINTED_FOR.jobId);
});

test('a delivery with no labels still yields a usable ensure-row', () => {
  const plan = planAttributionRepair(delivery({ labels: undefined }), sourceRow());
  assert.deepEqual(plan.ensureRow.labels, []);
});
