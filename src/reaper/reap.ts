import type { LiveMicroVM } from '../shared/microvm.js';
import { isAwaitingReassignment } from '../shared/runner-name.js';
import type { RunRecord } from '../shared/types.js';

/**
 * Pure reaping decisions (spec 02 § Reaping & timeouts). No AWS here — the handler feeds
 * these functions the live microVM list + DB run rows and acts on the results. Keeps the
 * lifetime-cap / orphan / stuck logic unit-testable.
 *
 * Correction (ADR-015): the GA `lambda-microvms` API does not tag VMs, so we cannot read a
 * `runId` off a VM. The run↔VM mapping lives in the run store (`RunRecord.microvmId`). The
 * handler builds the set of live VM ids and the map of run→microvmId; these functions work
 * purely on microvm id, never on tags.
 */

export interface ReaperConfig {
  /** Hard lifetime cap; VMs older than this are terminated. */
  maxLifetimeMs: number;
  /** A run stuck in `provisioning`/`queued` past this age is failed (likely a quota wall). */
  stuckProvisioningMs: number;
  /** A `running` run whose microVM has vanished for this long is declared orphaned. */
  orphanGraceMs: number;
  /**
   * A run RELEASED after GitHub reassigned its microVM (ADR-061) is waiting for GitHub to give
   * the job a runner — a different condition from a stuck queue, so it gets its own, longer
   * clock before being closed.
   *
   * Longer because the recovery path is real and slow: the sibling jobs still hold VMs, and as
   * each finishes GitHub can hand this job one of the *next* runners we mint for the backlog. On
   * the 15-minute `stuckProvisioningMs` clock a released row would be failed terminally while
   * that was still in progress — and `failed` is terminal, so the row could never record the run
   * it then went on to have.
   */
  reassignedGraceMs: number;
}

export const DEFAULT_REAPER_CONFIG: ReaperConfig = {
  maxLifetimeMs: 2 * 60 * 60 * 1000, // 2h — well under the 8h microVM ceiling (spec 02)
  stuckProvisioningMs: 15 * 60 * 1000, // 15m
  orphanGraceMs: 5 * 60 * 1000, // 5m
  reassignedGraceMs: 45 * 60 * 1000, // 45m — a label-backlog drains over several VM lifetimes
};

/** microVMs to terminate because they exceeded the lifetime cap (by `startedAt`). */
export function overCapVms(
  vms: LiveMicroVM[],
  cfg: ReaperConfig,
  now: number,
): LiveMicroVM[] {
  return vms.filter(
    (vm) => vm.startedAt !== undefined && now - vm.startedAt > cfg.maxLifetimeMs,
  );
}

export interface RunDisposition {
  run: RunRecord;
  to: 'timed_out' | 'failed';
  reason: string;
}

/**
 * Given the active (`provisioning`/`running`) runs and the set of microVM ids that are
 * CURRENTLY live, decide which run rows are ghosts and how to close them:
 *   - `running` with a persisted `microvmId` that is no longer live, older than the orphan
 *     grace  → timed_out (the VM vanished / self-terminated)
 *   - `running` with NO persisted `microvmId` at all, past the orphan grace → timed_out
 *     (launch never stamped an id — treat as lost)
 *   - RELEASED after a microVM reassignment (ADR-061), past `reassignedGraceMs` → timed_out
 *     with the true reason: no runner ever took the job. Checked BEFORE the stuck-queue rule
 *     and on its own longer clock, because the row is waiting on GitHub, not on capacity —
 *     calling it a quota wall would send an operator to the wrong runbook entry, and the
 *     15-minute clock would close it while the reassignment chain was still draining.
 *   - `provisioning`/`queued` older than the stuck threshold  → failed (never launched;
 *     likely a quota wall) — spec 05 stuck-queue signal.
 *
 * The mapping is by microvm id (from the run store), NOT by tag — the GA API doesn't tag VMs.
 */
export function reconcileRuns(
  activeRuns: RunRecord[],
  liveMicrovmIds: ReadonlySet<string>,
  cfg: ReaperConfig,
  now: number,
): RunDisposition[] {
  const out: RunDisposition[] = [];
  for (const run of activeRuns) {
    const ageBase = isAwaitingReassignment(run)
      ? (run.reassignedAt ?? run.updatedAt)
      : run.updatedAt;
    const ageMs = now - Date.parse(ageBase);
    if (run.status === 'running') {
      const vmLive = run.microvmId !== undefined && liveMicrovmIds.has(run.microvmId);
      if (!vmLive && ageMs > cfg.orphanGraceMs) {
        const detail = run.microvmId
          ? `microVM ${run.microvmId} no longer live`
          : 'no microVM id recorded';
        out.push({
          run,
          to: 'timed_out',
          reason: `orphaned: ${detail} for run ${run.runId} after ${Math.round(
            ageMs / 1000,
          )}s`,
        });
      }
    } else if (isAwaitingReassignment(run)) {
      // `timed_out`, not `failed`: nothing about this job was wrong — it simply never got a
      // runner. The reason has to say so in words, because the row itself carries no trace of
      // why it is sitting in `queued`: the release cleared `microvmId` (this job ran nothing) and
      // kept only `provisionedMicrovmId`, which names another job's live VM and is deliberately
      // not read here or by the handler's orphan terminate (ADR-061).
      //
      // Since ADR-063 this branch is a LAST backstop, not the recovery: the queue reconciler
      // re-provisions a released row ~`requeueGraceMs` after the release, long before this
      // 45-minute clock. A row that still reaches here is one the reconciler could not recover —
      // requeue cap exhausted, GitHub unreachable, or the sweep capped out every tick — and a
      // `timed_out` row stays requeue-eligible, so closing it does not end recovery either.
      if (ageMs > cfg.reassignedGraceMs) {
        out.push({
          run,
          to: 'timed_out',
          reason:
            `no runner took this job in ${Math.round(ageMs / 60_000)}m after its microVM was ` +
            `reassigned to run ${run.reassignedTo?.runId} job ${run.reassignedTo?.jobId}. ` +
            'The job is still queued at GitHub and ingest is webhook-only; the queue ' +
            'reconciler (ADR-063) will keep trying to re-provision it up to its cap — past ' +
            'that, cancel and re-run the job to emit a fresh workflow_job.queued.',
        });
      }
    } else if (run.status === 'provisioning' || run.status === 'queued') {
      if (ageMs > cfg.stuckProvisioningMs) {
        out.push({
          run,
          to: 'failed',
          reason: `stuck in ${run.status} for ${Math.round(
            ageMs / 1000,
          )}s (possible microVM quota wall)`,
        });
      }
    }
  }
  return out;
}
