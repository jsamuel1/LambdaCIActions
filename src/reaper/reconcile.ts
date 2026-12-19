import type { ProvisionRequest, RunRecord } from '../shared/types.js';
import { MAX_JOB_REQUEUES } from '../shared/run-store.js';

/**
 * Queue reconciler (ADR-063): re-provision jobs GitHub still has queued but we no longer serve.
 *
 * Ingest is webhook-one-shot — `workflow_job.queued` fires exactly once per job and GitHub never
 * re-emits it. So when a launched microVM dies WITHOUT taking its job (agent refused a session,
 * image fault, platform kill) the job stays queued at GitHub forever; worse, because GitHub hands
 * a new JIT runner to the OLDEST matching queued job, every later webhook's runner is consumed by
 * the backlog and the deficit persists one-for-one (the label cross-assignment of ADR-061).
 * ADR-061 repaired the BOOKS for that reshuffle; this module repairs the QUEUE: each Reaper sweep
 * finds run rows whose job is plausibly stranded, confirms with GitHub (the ground truth) that the
 * job is still `queued`, resets the row (`requeueRunForReprovision`) and re-enqueues the ordinary
 * provisioning message — so the replacement VM goes through exactly the mint/launch/stamp path and
 * fences a first provision does, rather than a parallel one.
 *
 * Pure decision logic lives here with the effects injected (the `flavorval/sweep` pattern), so
 * the recovery is unit-testable without AWS or GitHub.
 */

export interface ReconcilerConfig {
  /**
   * A job must have been queued at GitHub — AND its row untouched — for this long before it is
   * re-provisioned. Long enough that a healthy in-flight provision (webhook → SQS → mint → boot →
   * GitHub assignment) can never race it; short enough that a stranded PR is minutes, not hours.
   */
  requeueGraceMs: number;
  /** Replacement cap per sweep, so a large backlog drains gradually instead of stampeding the
   *  microVM quota (spec 05) the live jobs are using. */
  maxRequeuesPerSweep: number;
  /** Cap on GitHub per-job status reads per sweep (rate-limit budget). */
  maxChecksPerSweep: number;
  /** Lifetime cap on automatic replacements per job (mirrors the run-store guard). */
  maxRequeuesPerJob: number;
}

export const DEFAULT_RECONCILER_CONFIG: ReconcilerConfig = {
  requeueGraceMs: 10 * 60 * 1000, // 10m
  maxRequeuesPerSweep: 5,
  maxChecksPerSweep: 15,
  maxRequeuesPerJob: MAX_JOB_REQUEUES,
};

export type RequeueEligibility = { eligible: true } | { eligible: false; why: string };

/**
 * Row-side eligibility for a requeue — everything decidable WITHOUT calling GitHub. The GitHub
 * check (job still `queued`, queued past the grace) happens after, and only for rows that pass
 * here, so an ineligible row costs no API budget.
 *
 * Eligible statuses are exactly `queued` and `timed_out`:
 *   - `queued` covers a row released after a reassignment (ADR-061) and a claim whose provision
 *     message was lost — both are waiting on a runner that will never come.
 *   - `timed_out` covers a row the Reaper already closed (orphan / released past its grace) whose
 *     job is nevertheless still queued at GitHub.
 *   - `failed` is deliberately NOT eligible: Provision writes it for deterministic refusals
 *     (unroutable flavor, bad labels), and re-provisioning would relaunch the same failure.
 *     Cancel + re-run (after fixing the cause) stays the remedy there.
 *   - `provisioning`/`running` are in flight — owned by SQS redelivery and the orphan rule.
 *
 * The LIVE-VM check covers BOTH identities and is load-bearing beyond "a runner is coming":
 * re-provisioning rewrites the row's launch identity and capability-token hash, so doing it while
 * `provisionedMicrovmId` still names a live VM (one serving ANOTHER job after a reassignment)
 * would orphan that VM's brokered self-terminate (ADR-021) until the lifetime cap. We wait the
 * few minutes until that VM finishes and vanishes; the next sweep picks the row up.
 */
export function requeueEligibility(
  run: RunRecord,
  liveMicrovmIds: ReadonlySet<string>,
  cfg: ReconcilerConfig,
  now: number,
): RequeueEligibility {
  if (run.status !== 'queued' && run.status !== 'timed_out') {
    return { eligible: false, why: `status is ${run.status}` };
  }
  if (run.attributedFrom) {
    return { eligible: false, why: 'job already ran on an attributed microVM' };
  }
  if ((run.requeueCount ?? 0) >= cfg.maxRequeuesPerJob) {
    return {
      eligible: false,
      why: `requeue cap reached (${run.requeueCount}/${cfg.maxRequeuesPerJob})`,
    };
  }
  if (run.microvmId && liveMicrovmIds.has(run.microvmId)) {
    return { eligible: false, why: `microVM ${run.microvmId} is still live` };
  }
  if (run.provisionedMicrovmId && liveMicrovmIds.has(run.provisionedMicrovmId)) {
    return {
      eligible: false,
      why: `launched microVM ${run.provisionedMicrovmId} is still live (self-terminate must stay resolvable, ADR-021)`,
    };
  }
  // Row-side quiet period. For a `queued` row, `updatedAt` moved on creation, release or requeue —
  // after each of which a full grace of waiting is correct (a provision may be in flight). A
  // `timed_out` row's own closure already proves the wait happened, so only a prior requeue
  // (`requeuedAt`) re-arms the clock there.
  const quietBase =
    run.status === 'queued'
      ? Math.max(Date.parse(run.updatedAt), Date.parse(run.requeuedAt ?? run.updatedAt))
      : run.requeuedAt !== undefined
        ? Date.parse(run.requeuedAt)
        : undefined;
  if (quietBase !== undefined && now - quietBase < cfg.requeueGraceMs) {
    return { eligible: false, why: 'inside the row-side grace period' };
  }
  return { eligible: true };
}

/**
 * Rebuild the SQS provisioning message for a requeued job from its run row (pure).
 *
 * Same shape Ingest enqueues (`toProvisionRequest`), reconstructed from persisted facts so the
 * replacement goes through the one provisioning path there is. `claimVia` is re-derived from the
 * stored labels (an explicit `lambda-ci*` label ⇒ `label`, else the job was adopt-claimed): the
 * original decision's provenance is not persisted on the row, and Provision only uses the field
 * for metric dimensions and as a repo-mode fallback.
 *
 * Returns `undefined` when the row cannot name its repo (`owner/repo`) — nothing safe to send.
 */
export function buildReprovisionRequest(run: RunRecord): ProvisionRequest | undefined {
  const [owner, repo] = (run.repoFullName ?? '').split('/');
  if (!owner || !repo) return undefined;
  const labels = run.labels ?? [];
  const via = labels.some((l) => l.toLowerCase().startsWith('lambda-ci')) ? 'label' : 'adopt';
  return {
    installationId: run.installationId,
    repoId: run.repoId,
    repoFullName: run.repoFullName,
    owner,
    repo,
    runId: run.runId,
    jobId: run.jobId,
    labels,
    ...(run.jobName ? { jobName: run.jobName } : {}),
    ...(run.workflowName ? { workflowName: run.workflowName } : {}),
    claimVia: via,
  };
}

/** Operator-facing reason stamped on a requeued row. */
export function requeueReason(queuedForMs: number, attempt: number): string {
  return (
    `re-provisioned by the Reaper's queue reconciler (attempt ${attempt}/${MAX_JOB_REQUEUES}, ` +
    `ADR-063): GitHub still lists this job as queued after ${Math.round(queuedForMs / 60_000)}m ` +
    'with no live microVM to serve it, and ingest is webhook-only so no fresh ' +
    'workflow_job.queued will come.'
  );
}

/** What GitHub says about one job right now (the slice the sweep consumes). */
export interface JobProbe {
  status: string;
  /** Epoch ms the job (this attempt) entered the queue. */
  createdAt: number;
}

export interface ReconcileDeps {
  /** GitHub ground truth for one job; `undefined` = the run is gone (404). */
  jobStatus(run: RunRecord): Promise<JobProbe | undefined>;
  /** Guarded row reset (`requeueRunForReprovision`); false = fences refused (benign). */
  requeue(run: RunRecord, reason: string, cooldownFloor: string): Promise<boolean>;
  /** Send the provisioning message (SQS FIFO, same dedupe key as Ingest). */
  enqueue(req: ProvisionRequest): Promise<void>;
  /** Count one successful requeue (EMF `RequeuedJobs`). */
  emitRequeued(run: RunRecord): void;
  log(record: Record<string, unknown>): void;
}

export interface ReconcileResult {
  /** Rows that passed row-side eligibility. */
  candidates: number;
  /** GitHub status reads performed. */
  checked: number;
  /** Jobs re-enqueued for provisioning. */
  requeued: number;
}

/**
 * One reconciliation pass. `rows` is the union the handler already holds (active `queued` rows +
 * a recent page of `timed_out` rows); ordering, caps and the GitHub confirmation happen here.
 *
 * Oldest row first: under a backlog GitHub assigns a new runner to the OLDEST matching queued job
 * anyway, so recovering in that order means each replacement VM is most likely to be handed the
 * very job it was minted for (no further reshuffle to repair).
 *
 * Returns the dedupe keys of requeued rows so the handler can exclude them from this sweep's
 * ghost-closing dispositions — the fresh `queued` row must not be immediately re-closed by the
 * clock that was running on its previous life.
 *
 * A GitHub read failure aborts the pass (logged) rather than hammering a rate-limited API; the
 * next sweep retries. Everything is idempotent: the row reset is fenced (cooldown + cap) and the
 * SQS message reuses Ingest's dedupe key.
 */
export async function reconcileStrandedJobs(
  deps: ReconcileDeps,
  rows: RunRecord[],
  liveMicrovmIds: ReadonlySet<string>,
  cfg: ReconcilerConfig,
  now: number,
): Promise<{ result: ReconcileResult; requeuedKeys: Set<string> }> {
  const requeuedKeys = new Set<string>();
  const result: ReconcileResult = { candidates: 0, checked: 0, requeued: 0 };

  // De-dupe by key (a row can arrive via both the active load and the timed_out page after an
  // in-sweep transition), then keep only row-side-eligible candidates, oldest first.
  const byKey = new Map<string, RunRecord>();
  for (const run of rows) byKey.set(`${run.repoId}:${run.runId}:${run.jobId}`, run);
  const candidates: { key: string; run: RunRecord }[] = [];
  for (const [key, run] of byKey) {
    const verdict = requeueEligibility(run, liveMicrovmIds, cfg, now);
    if (verdict.eligible) candidates.push({ key, run });
  }
  candidates.sort((a, b) => Date.parse(a.run.createdAt) - Date.parse(b.run.createdAt));
  result.candidates = candidates.length;

  const cooldownFloor = new Date(now - cfg.requeueGraceMs).toISOString();
  for (const { key, run } of candidates) {
    if (result.requeued >= cfg.maxRequeuesPerSweep || result.checked >= cfg.maxChecksPerSweep) {
      deps.log({
        msg: 'reconciler sweep cap reached — remaining candidates deferred to the next sweep',
        requeued: result.requeued,
        checked: result.checked,
        remaining: candidates.length - result.checked,
      });
      break;
    }

    let probe: JobProbe | undefined;
    try {
      result.checked++;
      probe = await deps.jobStatus(run);
    } catch (err) {
      deps.log({
        msg: 'reconciler GitHub job check failed — pass aborted, retried next sweep',
        runId: run.runId,
        jobId: run.jobId,
        repo: run.repoFullName,
        error: err instanceof Error ? err.message : String(err),
      });
      break;
    }

    if (!probe) {
      deps.log({
        msg: 'reconciler: job no longer exists at GitHub — nothing to recover',
        runId: run.runId,
        jobId: run.jobId,
        repo: run.repoFullName,
      });
      continue;
    }
    if (probe.status !== 'queued') {
      // In progress / completed / waiting: a runner (or an operator) got there — the ordinary
      // webhook + attribution paths own the books.
      deps.log({
        msg: 'reconciler: job is not queued at GitHub — skipping',
        runId: run.runId,
        jobId: run.jobId,
        repo: run.repoFullName,
        githubStatus: probe.status,
      });
      continue;
    }
    const queuedForMs = now - probe.createdAt;
    if (probe.createdAt > 0 && queuedForMs < cfg.requeueGraceMs) {
      deps.log({
        msg: 'reconciler: job queued at GitHub for less than the grace period — skipping',
        runId: run.runId,
        jobId: run.jobId,
        repo: run.repoFullName,
        queuedForMs,
      });
      continue;
    }

    const req = buildReprovisionRequest(run);
    if (!req) {
      deps.log({
        msg: 'reconciler: row cannot name its repo — skipping',
        runId: run.runId,
        jobId: run.jobId,
      });
      continue;
    }

    const attempt = (run.requeueCount ?? 0) + 1;
    const moved = await deps.requeue(run, requeueReason(queuedForMs, attempt), cooldownFloor);
    if (!moved) {
      // Fences refused: another writer advanced the row, the cooldown is still running, or the
      // cap was hit between read and write. All benign — do NOT enqueue, the row did not reset.
      deps.log({
        msg: 'reconciler: requeue fences refused — skipping',
        runId: run.runId,
        jobId: run.jobId,
        repo: run.repoFullName,
      });
      continue;
    }

    // Row reset FIRST, enqueue second: if the send fails the row is a plain `queued` candidate
    // again next sweep (one grace period later), whereas the reverse order could double-launch.
    // The row HAS reset either way, so it joins `requeuedKeys` before the send — a failed send
    // must still exclude it from this sweep's ghost-closing dispositions.
    requeuedKeys.add(key);
    try {
      await deps.enqueue(req);
    } catch (err) {
      deps.log({
        msg: 'reconciler: provision enqueue failed — row reset stands, resent after the cooldown',
        runId: run.runId,
        jobId: run.jobId,
        repo: run.repoFullName,
        error: err instanceof Error ? err.message : String(err),
      });
      break; // SQS is unhealthy; do not spend further requeues this sweep
    }
    result.requeued++;
    deps.emitRequeued(run);
    deps.log({
      msg: 'reconciler re-provisioned a stranded queued job',
      runId: run.runId,
      jobId: run.jobId,
      repo: run.repoFullName,
      attempt,
      queuedForMinutes: Math.round(queuedForMs / 60_000),
      previousStatus: run.status,
    });
  }

  return { result, requeuedKeys };
}
