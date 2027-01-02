// Unit tests for the Reaper's queue reconciler (ADR-063): the pure eligibility/request logic
// (src/reaper/reconcile.ts), the guarded requeue write (src/shared/run-store.ts), the live-fleet
// filter (src/shared/microvm.ts) and the GitHub job probe (src/shared/github-app.ts).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  DEFAULT_RECONCILER_CONFIG,
  requeueEligibility,
  buildReprovisionRequest,
  requeueReason,
  reconcileStrandedJobs,
  recentTimedOutRuns,
} from '../dist/src/reaper/reconcile.js';
import {
  buildRequeueUpdate,
  MAX_JOB_REQUEUES,
} from '../dist/src/shared/run-store.js';
import { isLiveMicroVM } from '../dist/src/shared/microvm.js';
import { getWorkflowJob, _clearTokenCache } from '../dist/src/shared/github-app.js';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const cfg = DEFAULT_RECONCILER_CONFIG;
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

/** A released-after-reassignment row (ADR-061) — the canonical stranded shape. */
function strandedRow(overrides = {}) {
  return {
    repoId: 1,
    repoFullName: 'octo/repo',
    installationId: 42,
    runId: 100,
    jobId: 1000,
    status: 'queued',
    labels: ['lambda-ci'],
    reassignedTo: { runId: 99, jobId: 999 },
    reassignedAt: iso(cfg.requeueGraceMs + 60_000),
    provisionedMicrovmId: 'vm-dead',
    createdAt: iso(cfg.requeueGraceMs + 120_000),
    updatedAt: iso(cfg.requeueGraceMs + 60_000),
    ...overrides,
  };
}

// ---- live-fleet filter (the TERMINATED re-terminate fix) ---------------------

test('isLiveMicroVM: TERMINATED/TERMINATING listings are not live; others are', () => {
  assert.equal(isLiveMicroVM({ state: 'TERMINATED' }), false);
  assert.equal(isLiveMicroVM({ state: 'TERMINATING' }), false);
  assert.equal(isLiveMicroVM({ state: 'RUNNING' }), true);
  assert.equal(isLiveMicroVM({ state: 'PENDING' }), true);
  // Fail safe: an unknown state must never read as "the VM is gone".
  assert.equal(isLiveMicroVM({ state: 'SOME_FUTURE_STATE' }), true);
});

// ---- row-side eligibility ----------------------------------------------------

test('a released row past the grace with no live VM is eligible', () => {
  assert.deepEqual(requeueEligibility(strandedRow(), new Set(), cfg, NOW), { eligible: true });
});

test('a timed_out row is eligible even when freshly closed (its wait already happened)', () => {
  const run = strandedRow({ status: 'timed_out', updatedAt: iso(10_000) });
  assert.deepEqual(requeueEligibility(run, new Set(), cfg, NOW), { eligible: true });
});

test('failed / provisioning / running rows are never eligible', () => {
  for (const status of ['failed', 'provisioning', 'running', 'completed']) {
    const v = requeueEligibility(strandedRow({ status }), new Set(), cfg, NOW);
    assert.equal(v.eligible, false, status);
  }
});

test('a row whose launched VM is still live is deferred (self-terminate must stay resolvable)', () => {
  const v = requeueEligibility(strandedRow(), new Set(['vm-dead']), cfg, NOW);
  assert.equal(v.eligible, false);
  assert.match(v.why, /ADR-021/);
});

test('a row whose ran-VM id is still live is deferred', () => {
  const run = strandedRow({ status: 'timed_out', microvmId: 'vm-ran' });
  const v = requeueEligibility(run, new Set(['vm-ran']), cfg, NOW);
  assert.equal(v.eligible, false);
});

test('an attributed row (the job ran) is never eligible', () => {
  const run = strandedRow({ attributedFrom: { runId: 7, jobId: 70 } });
  assert.equal(requeueEligibility(run, new Set(), cfg, NOW).eligible, false);
});

test('the per-job requeue cap is enforced row-side', () => {
  const run = strandedRow({ requeueCount: cfg.maxRequeuesPerJob });
  const v = requeueEligibility(run, new Set(), cfg, NOW);
  assert.equal(v.eligible, false);
  assert.match(v.why, /cap/);
});

test('a recently-touched queued row is inside the row-side grace', () => {
  const run = strandedRow({ updatedAt: iso(60_000) });
  assert.equal(requeueEligibility(run, new Set(), cfg, NOW).eligible, false);
});

test('a recently-requeued timed_out row waits out the cooldown', () => {
  const run = strandedRow({
    status: 'timed_out',
    requeueCount: 1,
    requeuedAt: iso(60_000),
  });
  assert.equal(requeueEligibility(run, new Set(), cfg, NOW).eligible, false);
});

// ---- provision message reconstruction ----------------------------------------

test('buildReprovisionRequest rebuilds the Ingest-shaped message from the row', () => {
  const req = buildReprovisionRequest(
    strandedRow({ jobName: 'build', workflowName: 'CI' }),
  );
  assert.deepEqual(req, {
    installationId: 42,
    repoId: 1,
    repoFullName: 'octo/repo',
    owner: 'octo',
    repo: 'repo',
    runId: 100,
    jobId: 1000,
    labels: ['lambda-ci'],
    jobName: 'build',
    workflowName: 'CI',
    claimVia: 'label',
  });
});

test('claimVia is adopt when the stored labels carry no explicit lambda-ci label', () => {
  const req = buildReprovisionRequest(strandedRow({ labels: ['ubuntu-latest'] }));
  assert.equal(req.claimVia, 'adopt');
});

test('a row that cannot name its repo yields no message', () => {
  assert.equal(buildReprovisionRequest(strandedRow({ repoFullName: 'norepo' })), undefined);
});

// ---- the guarded requeue write -----------------------------------------------

test('buildRequeueUpdate resets the row to a provisionable queued', () => {
  const { updateExpression, condition, names, values } = buildRequeueUpdate(
    { repoId: 1, runId: 100, jobId: 1000, reason: 'r', cooldownFloor: iso(cfg.requeueGraceMs) },
    new Date(NOW),
  );
  // Moves to queued + restamps the status index and the requeue bookkeeping.
  assert.match(updateExpression, /#s = :queued/);
  assert.match(updateExpression, /gsi1pk = :gpk/);
  assert.match(updateExpression, /requeuedAt = :now/);
  assert.match(updateExpression, /requeueCount = if_not_exists\(requeueCount, :zero\) \+ :one/);
  assert.equal(values[':gpk'], 'RUNSTATUS#queued');
  // Clears EVERY launch identity + the released/terminal residue, or Provision's fenced
  // writes (reserve runner name, stamp) would refuse the second launch.
  const removed = updateExpression.split('REMOVE')[1];
  for (const attr of [
    'microvmId',
    'provisionedMicrovmId',
    'provisionedAt',
    'provisionedRunnerName',
    'provisionedFlavor',
    'provisionedImageVersion',
    'hookTokenHash',
    'runningAt',
    'reassignedTo',
    'reassignedAt',
    'notQueuedAt',
    '#ttl',
  ]) {
    assert.ok(removed.includes(attr), `REMOVE must include ${attr}`);
  }
  assert.equal(names['#ttl'], 'ttl');
  // Fences: only queued/timed_out, never an attributed row, capped and cooled down.
  assert.match(condition, /#s IN \(:queued, :timed_out\)/);
  assert.match(condition, /attribute_not_exists\(attributedFrom\)/);
  assert.match(condition, /requeueCount < :max/);
  assert.match(condition, /requeuedAt < :floor/);
  assert.equal(values[':max'], MAX_JOB_REQUEUES);
});

test('requeueReason names the reconciler, the attempt and the queue age', () => {
  const reason = requeueReason(14 * 60_000, 2);
  assert.match(reason, /ADR-063/);
  assert.match(reason, /attempt 2\/3/);
  assert.match(reason, /14m/);
});

// ---- the sweep orchestration (injected effects) -------------------------------

function fakeDeps(overrides = {}) {
  const calls = { marked: [], checked: [], requeued: [], enqueued: [], metrics: [], logs: [] };
  const deps = {
    jobStatus: async (run) => {
      calls.checked.push(run.jobId);
      return { status: 'queued', createdAt: NOW - cfg.requeueGraceMs - 60_000 };
    },
    requeue: async (run, reason, floor) => {
      calls.requeued.push({ jobId: run.jobId, reason, floor });
      return true;
    },
    enqueue: async (req) => {
      calls.enqueued.push(req);
    },
    markNotQueued: async (run) => {
      calls.marked.push(run.jobId);
    },
    emitRequeued: (run) => calls.metrics.push(run.jobId),
    log: (r) => calls.logs.push(r),
    ...overrides,
  };
  return { deps, calls };
}

test('requeues a confirmed-stranded job and re-enqueues its provisioning message', async () => {
  const { deps, calls } = fakeDeps();
  const { result, requeuedKeys } = await reconcileStrandedJobs(
    deps, [strandedRow()], new Set(), cfg, NOW,
  );
  assert.deepEqual(result, { candidates: 1, checked: 1, requeued: 1 });
  assert.ok(requeuedKeys.has('1:100:1000'));
  assert.equal(calls.enqueued[0].jobId, 1000);
  assert.deepEqual(calls.metrics, [1000]);
  assert.match(calls.requeued[0].reason, /ADR-063/);
});

test('a job GitHub no longer lists as queued is left alone', async () => {
  const { deps, calls } = fakeDeps({
    jobStatus: async () => ({ status: 'in_progress', createdAt: NOW - 3_600_000 }),
  });
  const { result } = await reconcileStrandedJobs(deps, [strandedRow()], new Set(), cfg, NOW);
  assert.deepEqual(result, { candidates: 1, checked: 1, requeued: 0 });
  assert.equal(calls.enqueued.length, 0);
});

test('a job deleted at GitHub (404) is left alone', async () => {
  const { deps, calls } = fakeDeps({ jobStatus: async () => undefined });
  const { result } = await reconcileStrandedJobs(deps, [strandedRow()], new Set(), cfg, NOW);
  assert.equal(result.requeued, 0);
  assert.equal(calls.requeued.length, 0);
});

test('a job queued at GitHub for less than the grace is deferred', async () => {
  const { deps, calls } = fakeDeps({
    jobStatus: async () => ({ status: 'queued', createdAt: NOW - 60_000 }),
  });
  const { result } = await reconcileStrandedJobs(deps, [strandedRow()], new Set(), cfg, NOW);
  assert.equal(result.requeued, 0);
  assert.equal(calls.requeued.length, 0);
});

test('refused requeue fences mean no enqueue', async () => {
  const { deps, calls } = fakeDeps({ requeue: async () => false });
  const { result, requeuedKeys } = await reconcileStrandedJobs(
    deps, [strandedRow()], new Set(), cfg, NOW,
  );
  assert.equal(result.requeued, 0);
  assert.equal(calls.enqueued.length, 0);
  assert.equal(requeuedKeys.size, 0);
});

test('oldest job first, capped per sweep', async () => {
  const rows = [1, 2, 3, 4, 5, 6, 7].map((i) =>
    strandedRow({
      runId: 100 + i,
      jobId: 1000 + i,
      createdAt: iso(i * 60_000 + cfg.requeueGraceMs + 60_000), // larger i = older
    }),
  );
  const { deps, calls } = fakeDeps();
  const { result } = await reconcileStrandedJobs(deps, rows, new Set(), cfg, NOW);
  assert.equal(result.requeued, cfg.maxRequeuesPerSweep);
  // Oldest (largest i) first.
  assert.deepEqual(calls.enqueued.map((r) => r.jobId), [1007, 1006, 1005, 1004, 1003]);
});

test('duplicate rows (active load + timed_out page) are reconciled once', async () => {
  const { deps, calls } = fakeDeps();
  const row = strandedRow();
  await reconcileStrandedJobs(deps, [row, { ...row, status: 'timed_out' }], new Set(), cfg, NOW);
  assert.equal(calls.checked.length, 1);
});

test('a GitHub probe failure aborts the pass instead of hammering the API', async () => {
  const rows = [strandedRow(), strandedRow({ runId: 101, jobId: 1001 })];
  const { deps, calls } = fakeDeps({
    jobStatus: async () => {
      throw new Error('rate limited');
    },
  });
  const { result } = await reconcileStrandedJobs(deps, rows, new Set(), cfg, NOW);
  assert.equal(result.checked, 1);
  assert.equal(result.requeued, 0);
  assert.ok(calls.logs.some((l) => /pass aborted/.test(l.msg)));
});

// ---- installations are independent ---------------------------------------------

/** One eligible row per (installation, n); larger n = older. */
const rowOf = (installationId, n) =>
  strandedRow({
    installationId,
    repoId: installationId,
    runId: installationId * 1000 + n,
    jobId: installationId * 1000 + n,
    createdAt: iso(cfg.requeueGraceMs + n * 60_000),
  });

test("one installation's failed GitHub check leaves the others' jobs recovered", async () => {
  const { deps, calls } = fakeDeps();
  const probe = deps.jobStatus;
  let failedReads = 0;
  deps.jobStatus = async (run) => {
    if (run.installationId === 7) {
      failedReads++;
      throw new Error('GitHub /app/installations/7/access_tokens failed HTTP 404: Not Found');
    }
    return probe(run);
  };
  // Installation 7 holds the oldest rows.
  const rows = [rowOf(7, 50), rowOf(7, 49), rowOf(8, 2), rowOf(9, 1)];
  const { result } = await reconcileStrandedJobs(deps, rows, new Set(), cfg, NOW);
  assert.deepEqual(calls.enqueued.map((r) => r.installationId).sort(), [8, 9]);
  assert.equal(result.requeued, 2);
  assert.equal(failedReads, 1, 'the failing installation is not read again this sweep');
});

test("one installation's failed row reset leaves the others' jobs recovered", async () => {
  const { deps, calls } = fakeDeps();
  const reset = deps.requeue;
  deps.requeue = async (run, ...rest) => {
    if (run.installationId === 7) throw new Error('write failed');
    return reset(run, ...rest);
  };
  const { requeuedKeys } = await reconcileStrandedJobs(
    deps, [rowOf(7, 50), rowOf(8, 1)], new Set(), cfg, NOW,
  );
  assert.deepEqual(calls.enqueued.map((r) => r.installationId), [8]);
  assert.deepEqual([...requeuedKeys], ['8:8001:8001']);
});

test('the checks of one sweep are shared between installations', async () => {
  const { deps, calls } = fakeDeps();
  const probe = deps.jobStatus;
  deps.jobStatus = async (run) =>
    run.installationId === 7 ? { status: 'completed', createdAt: 0 } : probe(run);
  const many = Array.from({ length: cfg.maxChecksPerSweep + 5 }, (_, i) => rowOf(7, 100 + i));
  const { result } = await reconcileStrandedJobs(deps, [...many, rowOf(8, 1)], new Set(), cfg, NOW);
  assert.deepEqual(calls.enqueued.map((r) => r.installationId), [8]);
  assert.equal(result.checked, cfg.maxChecksPerSweep, 'the cap itself is unchanged');
});

test('with more installations than checks, successive sweeps reach every one', async () => {
  const n = cfg.maxChecksPerSweep * 3;
  const rows = Array.from({ length: n }, (_, i) => rowOf(i + 1, 5));
  const seen = new Set();
  const { deps } = fakeDeps({
    jobStatus: async (run) => {
      seen.add(run.installationId);
      return { status: 'completed', createdAt: 0 };
    },
  });
  for (let sweep = 0; sweep < 10; sweep++) {
    await reconcileStrandedJobs(deps, rows, new Set(), cfg, NOW + sweep * 5 * 60_000);
  }
  assert.equal(seen.size, n);
});

// ---- jobs GitHub does not list as queued ---------------------------------------

test('finished jobs do not keep a newer stranded job from being checked', async () => {
  for (const answer of [{ status: 'completed', createdAt: 0 }, undefined]) {
    const old = Array.from({ length: cfg.maxChecksPerSweep * 2 }, (_, i) => ({
      ...rowOf(7, 100 + i),
      status: 'timed_out',
    }));
    const stranded = rowOf(7, 1);
    let now = NOW;
    const { deps, calls } = fakeDeps({
      jobStatus: async (run) =>
        run === stranded ? { status: 'queued', createdAt: NOW - cfg.requeueGraceMs - 60_000 } : answer,
      markNotQueued: async (run) => {
        run.notQueuedAt = new Date(now).toISOString();
      },
    });
    for (let sweep = 0; sweep < 3; sweep++, now += 5 * 60_000) {
      const { result } = await reconcileStrandedJobs(deps, [...old, stranded], new Set(), cfg, now);
      assert.ok(result.checked <= cfg.maxChecksPerSweep);
    }
    assert.deepEqual(calls.enqueued.map((r) => r.jobId), [stranded.jobId]);
  }
});

test('a checked row rests for an hour, then comes after the rows not checked before', async () => {
  const checked = { ...rowOf(7, 50), notQueuedAt: iso(59 * 60_000) };
  const verdict = requeueEligibility(checked, new Set(), cfg, NOW);
  assert.equal(verdict.eligible, false);
  assert.match(verdict.why, /not queued/);

  checked.notQueuedAt = iso(61 * 60_000);
  const { deps, calls } = fakeDeps();
  await reconcileStrandedJobs(deps, [checked, rowOf(7, 1)], new Set(), cfg, NOW);
  assert.deepEqual(calls.enqueued.map((r) => r.jobId), [7001, 7050], 'it is recovered too');
});

test('only a job that is not queued at GitHub is recorded as such', async () => {
  const { deps, calls } = fakeDeps();
  await reconcileStrandedJobs(deps, [rowOf(7, 1)], new Set(), cfg, NOW);
  deps.jobStatus = async () => ({ status: 'queued', createdAt: NOW - 60_000 });
  await reconcileStrandedJobs(deps, [rowOf(7, 2)], new Set(), cfg, NOW);
  assert.deepEqual(calls.marked, []);
  deps.jobStatus = async () => ({ status: 'completed', createdAt: 0 });
  await reconcileStrandedJobs(deps, [rowOf(7, 3)], new Set(), cfg, NOW);
  assert.deepEqual(calls.marked, [7003]);
});

test('a failed record of it is logged and the sweep goes on', async () => {
  const { deps, calls } = fakeDeps({
    markNotQueued: async () => {
      throw new Error('write failed');
    },
  });
  const probe = deps.jobStatus;
  deps.jobStatus = async (run) => (run.jobId === 7050 ? undefined : probe(run));
  await reconcileStrandedJobs(deps, [rowOf(7, 50), rowOf(7, 1)], new Set(), cfg, NOW);
  assert.deepEqual(calls.enqueued.map((r) => r.jobId), [7001]);
  assert.ok(calls.logs.some((l) => /could not record/.test(l.msg)));
});

test('timed_out rows are read page by page while their jobs can still be queued', async () => {
  const hours = (n) => ({ updatedAt: iso(n * 3600_000) });
  const read = async (pages) => {
    let reads = 0;
    const out = await recentTimedOutRuns(async (cursor = 0) => {
      reads++;
      return { runs: pages[cursor], nextCursor: cursor + 1 < pages.length ? cursor + 1 : undefined };
    }, NOW);
    return [reads, out.runs.length, out.complete];
  };
  assert.deepEqual(await read([[hours(1)], [hours(2), hours(3)], [hours(25)], [hours(26)]]), [3, 4, true]);
  assert.deepEqual(await read([[hours(30)], [hours(31)]]), [1, 1, true]);
  assert.deepEqual(await read([[]]), [1, 0, true]);
  assert.deepEqual(await read(Array.from({ length: 30 }, () => [hours(1)])), [10, 10, false]);
});

test('an enqueue failure still reports the row as requeued (the reset stands)', async () => {
  const { deps, calls } = fakeDeps({
    enqueue: async () => {
      throw new Error('sqs down');
    },
  });
  const { requeuedKeys } = await reconcileStrandedJobs(deps, [strandedRow()], new Set(), cfg, NOW);
  assert.ok(requeuedKeys.has('1:100:1000'));
  assert.ok(calls.logs.some((l) => /enqueue failed/.test(l.msg)));
});

// ---- the GitHub job probe -----------------------------------------------------

const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const AUTH = { appId: '1', pem: privateKey, installationId: 42, owner: 'octo', repo: 'repo' };

const realFetch = globalThis.fetch;
let routes;

beforeEach(() => {
  _clearTokenCache();
  routes = new Map();
  routes.set('/app/installations/42/access_tokens', {
    status: 201,
    body: { token: 'ghs_test', expires_at: new Date(Date.now() + 3600_000).toISOString() },
  });
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    const route = routes.get(path);
    if (!route) return new Response('{"message":"Not Found"}', { status: 404 });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test('getWorkflowJob maps a queued job', async () => {
  routes.set('/repos/octo/repo/actions/jobs/555', {
    body: {
      id: 555,
      run_id: 77,
      status: 'queued',
      conclusion: null,
      created_at: '2026-12-19T11:00:00Z',
      runner_name: '',
      labels: ['lambda-ci'],
    },
  });
  const job = await getWorkflowJob({ ...AUTH, jobId: 555 });
  assert.equal(job.status, 'queued');
  assert.equal(job.runId, 77);
  assert.equal(job.createdAt, Date.parse('2026-12-19T11:00:00Z'));
  assert.equal(job.runnerName, undefined);
  assert.deepEqual(job.labels, ['lambda-ci']);
});

test('getWorkflowJob returns undefined for a deleted job (404)', async () => {
  assert.equal(await getWorkflowJob({ ...AUTH, jobId: 404404 }), undefined);
});
