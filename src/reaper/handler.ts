import { randomBytes } from 'node:crypto';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { isLiveMicroVM, listMicroVMs, terminateMicroVM } from '../shared/microvm.js';
import {
  listRunsByStatus,
  listRunsByStatusPaged,
  markNotQueued,
  requeueRunForReprovision,
  transitionRun,
} from '../shared/run-store.js';
import { getParam } from '../shared/ssm.js';
import { getWorkflowJob } from '../shared/github-app.js';
import { emitMetrics } from '../shared/metrics.js';
import { dedupeKey } from '../ingest/filter.js';
import {
  reconcileStrandedJobs,
  recentTimedOutRuns,
  DEFAULT_RECONCILER_CONFIG,
  type ReconcilerConfig,
  type ReconcileResult,
} from './reconcile.js';
import {
  FLAVOR_RETRIGGER_BACKOFF_MS,
  MAX_FLAVOR_AUTO_RECOVERIES,
  MAX_FLAVOR_RETRIGGER_SENDS,
  abandonFlavorRetrigger,
  listDueFlavorRecoveries,
  markFlavorRetriggerSent,
  rearmFlavorRetrigger,
  releaseExpiredFlavorClaim,
} from '../shared/flavor-store.js';
import { sweepExpiredFlavorClaims, type SweepResult } from '../flavorval/sweep.js';
import {
  reconcileRuns,
  overCapVms,
  DEFAULT_REAPER_CONFIG,
  type ReaperConfig,
} from './reap.js';
import type { RunRecord } from '../shared/types.js';

/**
 * Reaper λ — EventBridge-scheduled sweep (spec 02 § Reaping, spec 05 observability).
 *
 * Each tick:
 *   1. List live microVMs (GA API cannot filter by tag, so this is all VMs in the region).
 *      Terminate any past the lifetime cap (by startedAt).
 *   2. Load active (`provisioning`/`queued`/`running`) run rows from the status GSI.
 *   3. Queue reconciler (ADR-063): find rows whose job GitHub still lists as `queued` with no
 *      live VM of ours to serve it — the webhook-one-shot stranding gap — and re-provision them
 *      through the ordinary SQS path (guarded row reset + re-enqueue, capped per sweep).
 *      Isolated: a fault there never affects the rest of the sweep.
 *   4. Reconcile via the run store's persisted `microvmId` (NOT tags — the GA API doesn't
 *      tag VMs, ADR-015): `running` runs whose VM id is no longer live → `timed_out`
 *      (orphan); runs stuck in `queued`/`provisioning` → `failed` (likely a quota wall).
 *      Rows the reconciler just requeued are excluded — their clocks restarted.
 *   5. If a closed ghost run still has a live VM (by its stored id), terminate it too.
 *   6. Release custom-flavor validation claims whose lease expired, and (re)send validation runs
 *      that are owed but never started (ADR-041, `src/flavorval/sweep.ts`). Isolated: a fault there
 *      never affects 1–5.
 *
 * The VM listing is filtered to the LIVE fleet (`isLiveMicroVM`): ListMicrovms keeps TERMINATED
 * entries visible for a while, and counting those as live both re-"terminated" them every sweep
 * and postponed orphan/reconciler recovery until the entry aged out of the listing (ADR-063).
 *
 * Idempotent: transitions are guarded (forward-only) so re-running the sweep is safe, and
 * terminating an already-gone VM is treated as success.
 *
 * Env: TABLE_NAME, [FLAVORVAL_FUNCTION_NAME], [MAX_LIFETIME_MS], [STUCK_PROVISIONING_MS],
 *      [ORPHAN_GRACE_MS], [REASSIGNED_GRACE_MS]; for the queue reconciler: [APP_ID_PARAM],
 *      [APP_PEM_PARAM], [PROVISION_QUEUE_URL], [LCA_ENV], [REQUEUE_GRACE_MS],
 *      [MAX_REQUEUES_PER_SWEEP] (the reconciler skips, loudly, when its env is absent).
 */

const lambda = new LambdaClient({});
const sqs = new SQSClient({});
const LCA_ENV = process.env.LCA_ENV ?? 'dev';

function configFromEnv(): ReaperConfig {
  const num = (v: string | undefined, d: number) => {
    const n = v !== undefined ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  return {
    maxLifetimeMs: num(process.env.MAX_LIFETIME_MS, DEFAULT_REAPER_CONFIG.maxLifetimeMs),
    stuckProvisioningMs: num(
      process.env.STUCK_PROVISIONING_MS,
      DEFAULT_REAPER_CONFIG.stuckProvisioningMs,
    ),
    orphanGraceMs: num(process.env.ORPHAN_GRACE_MS, DEFAULT_REAPER_CONFIG.orphanGraceMs),
    reassignedGraceMs: num(
      process.env.REASSIGNED_GRACE_MS,
      DEFAULT_REAPER_CONFIG.reassignedGraceMs,
    ),
  };
}

export async function handler(): Promise<{
  terminated: number;
  reconciled: number;
  requeue?: ReconcileResult;
  flavorClaims?: SweepResult;
}> {
  const cfg = configFromEnv();
  const now = Date.now();

  // 1. lifetime-cap sweep over the LIVE fleet. The raw listing still contains recently
  //    TERMINATED VMs; those must be neither re-terminated nor counted as live anywhere below.
  const vms = (await listMicroVMs(lambda)).filter(isLiveMicroVM);
  const liveMicrovmIds = new Set<string>(vms.map((v) => v.microvmId));
  const overCap = overCapVms(vms, cfg, now);
  let terminated = 0;
  for (const vm of overCap) {
    try {
      await terminateMicroVM(lambda, vm.microvmId);
      terminated++;
      console.log(
        JSON.stringify({ msg: 'reaper terminated over-cap microVM', microvmId: vm.microvmId }),
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          msg: 'reaper terminate failed',
          microvmId: vm.microvmId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  // 2. active runs from the status GSI
  const active: RunRecord[] = [
    ...(await listRunsByStatus('running')),
    ...(await listRunsByStatus('provisioning')),
    ...(await listRunsByStatus('queued')),
  ];

  // 3. queue reconciler (ADR-063) — BEFORE the ghost closers, so a job it re-provisions is not
  //    closed in the same sweep by a clock that belonged to the row's previous life.
  const requeue = await reconcileQueue(active, liveMicrovmIds, now);

  // 4. reconcile ghosts by persisted microvm id (run store is the source of truth)
  const unrequeued = active.filter(
    (r) => !requeue.requeuedKeys.has(dedupeKey(r.repoId, r.runId, r.jobId)),
  );
  const dispositions = reconcileRuns(unrequeued, liveMicrovmIds, cfg, now);
  let reconciled = 0;
  for (const d of dispositions) {
    const moved = await transitionRun({
      repoId: d.run.repoId,
      runId: d.run.runId,
      jobId: d.run.jobId,
      to: d.to,
      reason: d.reason,
    });
    if (moved) {
      reconciled++;
      console.log(
        JSON.stringify({
          msg: 'reaper closed ghost run',
          runId: d.run.runId,
          jobId: d.run.jobId,
          to: d.to,
          reason: d.reason,
        }),
      );
      // 5. If the closed run still has a live VM (by its recorded id), terminate it too.
      //
      // A row released after a microVM reassignment (ADR-061) has no `microvmId` — the release
      // cleared it precisely so it is not read as this job's compute. Its `provisionedMicrovmId`
      // (untouched, and deliberately not read here) names a VM serving ANOTHER job, reaped by its
      // real owner's self-terminate or the lifetime cap. Reaping from here would kill a live,
      // unrelated job.
      if (d.run.microvmId && liveMicrovmIds.has(d.run.microvmId)) {
        await terminateMicroVM(lambda, d.run.microvmId).catch(() => {});
      }
    }
  }

  return {
    terminated,
    reconciled,
    requeue: requeue.result,
    flavorClaims: await sweepFlavorClaims(now),
  };
}

/**
 * Step 3 (ADR-063). Never throws: the lifetime-cap and ghost-closing work above/below is the
 * Reaper's primary job and must not be failed by a GitHub or SQS fault here. Skips (with one log
 * line) when the env is not wired — a deployment that predates the reconciler keeps its old
 * behaviour rather than erroring every 5 minutes.
 */
async function reconcileQueue(
  active: RunRecord[],
  liveMicrovmIds: ReadonlySet<string>,
  now: number,
): Promise<{ result?: ReconcileResult; requeuedKeys: Set<string> }> {
  const appIdParam = process.env.APP_ID_PARAM;
  const appPemParam = process.env.APP_PEM_PARAM;
  const queueUrl = process.env.PROVISION_QUEUE_URL;
  if (!appIdParam || !appPemParam || !queueUrl) {
    console.log(
      JSON.stringify({
        msg: 'queue reconciler not configured (APP_ID_PARAM/APP_PEM_PARAM/PROVISION_QUEUE_URL) — skipped',
      }),
    );
    return { requeuedKeys: new Set() };
  }

  try {
    const cfg = reconcilerConfigFromEnv();
    // Candidates: the queued rows already loaded + the recent timed_out rows — the rows the Reaper
    // itself closed while their job stayed queued at GitHub.
    const timedOut = await recentTimedOutRuns(
      (cursor) => listRunsByStatusPaged('timed_out', { limit: 100, cursor }),
      now,
    );
    if (!timedOut.complete) {
      console.log(
        JSON.stringify({
          msg: 'queue reconciler: only the newest timed_out rows were read',
          rows: timedOut.runs.length,
        }),
      );
    }
    // App credentials are read lazily, once, and only when a candidate actually needs GitHub.
    let creds: Promise<{ appId: string; pem: string }> | undefined;
    const getCreds = () =>
      (creds ??= Promise.all([getParam(appIdParam), getParam(appPemParam)]).then(
        ([appId, pem]) => ({ appId, pem }),
      ));

    return await reconcileStrandedJobs(
      {
        jobStatus: async (run) => {
          const [owner, repo] = run.repoFullName.split('/');
          if (!owner || !repo) return undefined;
          const { appId, pem } = await getCreds();
          const job = await getWorkflowJob({
            appId,
            pem,
            installationId: run.installationId,
            owner,
            repo,
            jobId: run.jobId,
          });
          return job ? { status: job.status, createdAt: job.createdAt } : undefined;
        },
        requeue: (run, reason, cooldownFloor) =>
          requeueRunForReprovision({
            repoId: run.repoId,
            runId: run.runId,
            jobId: run.jobId,
            reason,
            cooldownFloor,
          }),
        markNotQueued: (run) => markNotQueued(run),
        enqueue: async (req) => {
          await sqs.send(
            new SendMessageCommand({
              QueueUrl: queueUrl,
              MessageBody: JSON.stringify(req),
              // Same FIFO coordinates Ingest uses (spec 05 idempotency): the dedupe key makes a
              // duplicate send within the window a no-op, the group id keeps per-repo ordering.
              MessageDeduplicationId: dedupeKey(req.repoId, req.runId, req.jobId),
              MessageGroupId: String(req.repoId),
            }),
          );
        },
        emitRequeued: (run) =>
          emitMetrics(
            [{ name: 'RequeuedJobs', value: 1, unit: 'Count' }],
            { env: LCA_ENV },
            { repo: run.repoFullName, runId: run.runId, jobId: run.jobId },
          ),
        log: (record) => console.log(JSON.stringify(record)),
      },
      [...active, ...timedOut.runs],
      liveMicrovmIds,
      cfg,
      now,
    );
  } catch (err) {
    console.error(
      JSON.stringify({
        msg: 'queue reconciler failed — retried next tick',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return { requeuedKeys: new Set() };
  }
}

function reconcilerConfigFromEnv(): ReconcilerConfig {
  const num = (v: string | undefined, d: number) => {
    const n = v !== undefined ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  return {
    requeueGraceMs: num(process.env.REQUEUE_GRACE_MS, DEFAULT_RECONCILER_CONFIG.requeueGraceMs),
    maxRequeuesPerSweep: num(
      process.env.MAX_REQUEUES_PER_SWEEP,
      DEFAULT_RECONCILER_CONFIG.maxRequeuesPerSweep,
    ),
    maxChecksPerSweep: num(
      process.env.MAX_RECONCILER_CHECKS_PER_SWEEP,
      DEFAULT_RECONCILER_CONFIG.maxChecksPerSweep,
    ),
    maxRequeuesPerJob: DEFAULT_RECONCILER_CONFIG.maxRequeuesPerJob,
  };
}

const FLAVORVAL_FUNCTION_NAME = process.env.FLAVORVAL_FUNCTION_NAME ?? '';

/**
 * Step 6. Never throws: the run reaping above is the Reaper's primary job and must not be failed by
 * a flavor-store fault. With no smoke λ configured every send is refused, so expired claims are still
 * RELEASED (the row leaves `validating`) and their restart markers stay due until one is.
 */
async function sweepFlavorClaims(now: number): Promise<SweepResult | undefined> {
  try {
    return await sweepExpiredFlavorClaims(
      {
        listDue: (nowMs) => listDueFlavorRecoveries(nowMs),
        release: (input) => releaseExpiredFlavorClaim(input),
        markSent: (input) => markFlavorRetriggerSent(input),
        rearm: (input) => rearmFlavorRetrigger(input),
        abandon: (input) => abandonFlavorRetrigger(input),
        trigger: async (input) => {
          if (!FLAVORVAL_FUNCTION_NAME) return false;
          await lambda.send(
            new InvokeCommand({
              FunctionName: FLAVORVAL_FUNCTION_NAME,
              InvocationType: 'Event',
              Payload: Buffer.from(JSON.stringify(input), 'utf8'),
            }),
          );
          return true;
        },
        token: () => randomBytes(12).toString('hex'),
        log: (record) => console.log(JSON.stringify(record)),
      },
      now,
      {
        maxAutoRecoveries: MAX_FLAVOR_AUTO_RECOVERIES,
        maxSends: MAX_FLAVOR_RETRIGGER_SENDS,
        backoffMs: FLAVOR_RETRIGGER_BACKOFF_MS,
      },
    );
  } catch (err) {
    console.error(
      JSON.stringify({
        msg: 'reaper flavor claim sweep failed — retried next tick',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return undefined;
  }
}
