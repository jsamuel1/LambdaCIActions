// Unit tests for the reaper's pure decision logic (src/reaper/reap.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  overCapVms,
  reconcileRuns,
  DEFAULT_REAPER_CONFIG,
} from '../dist/src/reaper/reap.js';

const NOW = Date.parse('2026-07-11T12:00:00.000Z');
const cfg = DEFAULT_REAPER_CONFIG;

function iso(msAgo) {
  return new Date(NOW - msAgo).toISOString();
}

test('overCapVms terminates only VMs past the lifetime cap', () => {
  const vms = [
    { microvmId: 'young', state: 'RUNNING', startedAt: NOW - 60_000 }, // 1m old
    { microvmId: 'old', state: 'RUNNING', startedAt: NOW - cfg.maxLifetimeMs - 1000 }, // past cap
    { microvmId: 'unknown-age', state: 'RUNNING' }, // no startedAt → skipped
  ];
  const over = overCapVms(vms, cfg, NOW);
  assert.deepEqual(over.map((v) => v.microvmId), ['old']);
});

test('reconcileRuns times out running runs with no live VM past the grace period', () => {
  const runs = [
    { repoId: 1, runId: 100, jobId: 1, status: 'running', updatedAt: iso(cfg.orphanGraceMs + 60_000), labels: [], microvmId: 'vm-100' },
  ];
  const live = new Set(); // vm-100 no longer live
  const out = reconcileRuns(runs, live, cfg, NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].to, 'timed_out');
  assert.equal(out[0].run.runId, 100);
});

test('reconcileRuns times out running runs that never recorded a microVM id', () => {
  const runs = [
    { repoId: 1, runId: 101, jobId: 1, status: 'running', updatedAt: iso(cfg.orphanGraceMs + 60_000), labels: [] },
  ];
  const out = reconcileRuns(runs, new Set(['vm-999']), cfg, NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].to, 'timed_out');
  assert.match(out[0].reason, /no microVM id recorded/);
});

test('reconcileRuns leaves running runs that still have a live VM', () => {
  const runs = [
    { repoId: 1, runId: 100, jobId: 1, status: 'running', updatedAt: iso(cfg.orphanGraceMs + 60_000), labels: [], microvmId: 'vm-100' },
  ];
  const live = new Set(['vm-100']);
  assert.equal(reconcileRuns(runs, live, cfg, NOW).length, 0);
});

test('reconcileRuns keeps recently-updated running runs within the grace window', () => {
  const runs = [
    { repoId: 1, runId: 100, jobId: 1, status: 'running', updatedAt: iso(30_000), labels: [] },
  ];
  assert.equal(reconcileRuns(runs, new Set(), cfg, NOW).length, 0);
});

test('reconcileRuns fails runs stuck in provisioning past the threshold', () => {
  const runs = [
    { repoId: 1, runId: 200, jobId: 1, status: 'provisioning', updatedAt: iso(cfg.stuckProvisioningMs + 1000), labels: [] },
  ];
  const out = reconcileRuns(runs, new Set(), cfg, NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].to, 'failed');
  assert.match(out[0].reason, /quota wall/);
});

test('reconcileRuns fails runs stuck in queued past the threshold', () => {
  const runs = [
    { repoId: 1, runId: 300, jobId: 1, status: 'queued', updatedAt: iso(cfg.stuckProvisioningMs + 1000), labels: [] },
  ];
  const out = reconcileRuns(runs, new Set(), cfg, NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].to, 'failed');
});

test('reconcileRuns leaves fresh provisioning runs alone', () => {
  const runs = [
    { repoId: 1, runId: 200, jobId: 1, status: 'provisioning', updatedAt: iso(60_000), labels: [] },
  ];
  assert.equal(reconcileRuns(runs, new Set(), cfg, NOW).length, 0);
});

// ---- released after a microVM reassignment (ADR-061) ------------------------
// GitHub matches a JIT runner by label, not by job, so a run's VM can be given to another job.
// The row is released back to `queued` and marked `reassignedTo`. It is waiting on GITHUB, not on
// capacity, so the stuck-queue rule must not claim it hit a quota wall — and must not close it on
// the 15-minute clock, which would terminally `fail` a job whose reassignment chain is still
// draining (and `failed` is terminal, so the row could never record the run it then had).

const REASSIGNED = { runId: 31201136485, jobId: 92941132890 };

test('a released row is not diagnosed as a stuck queue', () => {
  const runs = [
    {
      repoId: 1,
      runId: 31242242937,
      jobId: 93065894535,
      status: 'queued',
      reassignedTo: REASSIGNED,
      updatedAt: iso(cfg.stuckProvisioningMs + 60_000), // past the stuck threshold…
      labels: [],
    },
  ];
  // …but inside its own grace, so nothing fires at all.
  assert.equal(reconcileRuns(runs, new Set(), cfg, NOW).length, 0);
});

test('a released row past its own grace times out with the real reason', () => {
  const runs = [
    {
      repoId: 1,
      runId: 31242242937,
      jobId: 93065894535,
      status: 'queued',
      reassignedTo: REASSIGNED,
      updatedAt: iso(cfg.reassignedGraceMs + 60_000),
      labels: [],
    },
  ];
  const out = reconcileRuns(runs, new Set(), cfg, NOW);
  assert.equal(out.length, 1);
  // `timed_out`, not `failed`: nothing was wrong with the job — it never got a runner.
  assert.equal(out[0].to, 'timed_out');
  assert.match(out[0].reason, /no runner took this job/);
  assert.match(out[0].reason, /reassigned to run 31201136485 job 92941132890/);
  assert.ok(!/quota wall/.test(out[0].reason), out[0].reason);
  // The reason must state the recovery, because ingest is webhook-only and will not retry.
  assert.match(out[0].reason, /cancel and re-run/);
});

test('reassignment grace is anchored to reassignedAt, not later metadata writes', () => {
  const runs = [
    {
      repoId: 1,
      runId: 31242242937,
      jobId: 93065894535,
      status: 'queued',
      reassignedTo: REASSIGNED,
      reassignedAt: iso(cfg.reassignedGraceMs + 60_000),
      // Duplicate/audit writes may refresh updatedAt; they must not postpone recovery forever.
      updatedAt: iso(60_000),
      labels: [],
    },
  ];
  assert.equal(reconcileRuns(runs, new Set(), cfg, NOW).length, 1);
});

test('the reassignment grace is longer than the stuck-queue threshold', () => {
  // If it were not, a released row would be closed by the stuck rule's clock before its own —
  // exactly the misdiagnosis the branch exists to prevent.
  assert.ok(cfg.reassignedGraceMs > cfg.stuckProvisioningMs);
});

test('a released row that later runs for real is reaped as an ordinary run', () => {
  // `reassignedTo` is durable history. Once the job genuinely starts, the row owns its own VM and
  // must be orphan-checked normally — otherwise a real stranded run would be exempt forever.
  const runs = [
    {
      repoId: 1,
      runId: 31242242937,
      jobId: 93065894535,
      status: 'running',
      reassignedTo: REASSIGNED,
      microvmId: 'microvm-later',
      updatedAt: iso(cfg.orphanGraceMs + 60_000),
      labels: [],
    },
  ];
  const out = reconcileRuns(runs, new Set(), cfg, NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].to, 'timed_out');
  assert.match(out[0].reason, /orphaned/);
});
