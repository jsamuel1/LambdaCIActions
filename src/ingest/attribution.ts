import type { WorkflowJobEvent, RunRecord } from '../shared/types.js';
import { classifyAssignment, reassignmentReason } from '../shared/runner-name.js';
import type { AttributeMicrovmInput, ReleaseRunInput } from '../shared/run-store.js';

/**
 * Mis-attribution repair PLAN (ADR-061) — pure.
 *
 * GitHub matches a JIT runner by label, not by job, so the runner minted for job A can be handed
 * job B. `planAttributionRepair` turns one `workflow_job` status delivery plus the intended run's
 * stored row into the exact writes that repair the books. No AWS, no ordering side effects, so
 * every branch (including the ones an integration test would never reach — a TTL'd source row, a
 * foreign runner, a source that never recorded a VM) is unit-testable.
 *
 * The handler is then a thin shell: classify → read the intended row → execute this plan.
 */

export interface AttributionRepairPlan {
  /** Whether anything needs repairing at all. */
  repair: boolean;
  /** The job the runner was minted for — present whenever the runner is ours. */
  intended?: { runId: number; jobId: number };
  /**
   * Ensure a row exists for the job that RAN before crediting it. Present only when there is
   * something to credit: the compute happened on our VM, so a job we never claimed still needs a
   * row, but inventing one with nothing to attribute would just be noise.
   */
  ensureRow?: Pick<
    RunRecord,
    | 'repoId'
    | 'repoFullName'
    | 'installationId'
    | 'runId'
    | 'jobId'
    | 'labels'
    | 'workflowName'
    | 'jobName'
  >;
  /** Credit the job that ran with the VM/flavor/launch instant its provision never performed. */
  credit?: AttributeMicrovmInput;
  /**
   * Release the intended row back to `queued`. Planned even when there was nothing to credit
   * (source row gone): the row is still falsely `running`, and that is the visible defect.
   */
  release?: ReleaseRunInput;
}

/** Nothing to do — the common case, and cheap to return. */
const NO_REPAIR: AttributionRepairPlan = { repair: false };

/**
 * Decide what to repair for one status delivery.
 *
 * `source` is the stored row of the run the runner was minted FOR (`undefined` when it no longer
 * exists — aged out by TTL, or minted by a previous deployment). A missing source still yields a
 * release plan, so the caller can be uniform; the release itself is guarded server-side and is a
 * no-op if the row really is gone.
 */
export function planAttributionRepair(
  wf: WorkflowJobEvent,
  source: RunRecord | undefined,
): AttributionRepairPlan {
  const actual = { runId: wf.workflow_job.run_id, jobId: wf.workflow_job.id };
  const cls = classifyAssignment(actual, wf.workflow_job.runner_name);
  if (cls.kind !== 'misattributed' || !cls.intended) return NO_REPAIR;
  const intended = cls.intended;
  const repoId = wf.repository.id;

  // The VM that ran this delivery's job is the one LAUNCHED under the intended run's ref — that is
  // what the runner name identifies. NOT `source.microvmId`, which is the VM the intended run
  // itself RAN on and, in a reassignment chain, is some third job's VM: crediting that would make
  // two rows claim one VM and double-count it. `microvmId` is the fallback only for rows written
  // before the split, where the two meanings shared one field.
  const ranOn = source?.provisionedMicrovmId ?? source?.microvmId;

  const plan: AttributionRepairPlan = {
    repair: true,
    intended,
    release: {
      repoId,
      runId: intended.runId,
      jobId: intended.jobId,
      reassignedTo: actual,
      // Guarded on the VM the intended row currently claims to have RUN, so a stale/duplicate
      // delivery cannot release a row that has since been credited with a different VM — and a row
      // that already completed on some other VM is not released at all (its status fails the
      // guard), keeping its own attribution intact.
      expectedMicrovmId: source?.microvmId,
      reason: reassignmentReason(actual),
    },
  };

  // Only a source row that actually launched a VM has anything to hand over. Without an id there
  // is no compute to credit, no log stream to point at, and `flavor` alone is not evidence a VM
  // ran (Provision stamps it on mint/launch FAILURES too) — crediting it would price a job
  // against a VM that never existed.
  if (ranOn) {
    plan.ensureRow = {
      repoId,
      repoFullName: wf.repository.full_name,
      installationId: wf.installation.id,
      runId: actual.runId,
      jobId: actual.jobId,
      labels: wf.workflow_job.labels ?? [],
      workflowName: wf.workflow_job.workflow_name ?? undefined,
      jobName: wf.workflow_job.name ?? undefined,
    };
    plan.credit = {
      repoId,
      runId: actual.runId,
      jobId: actual.jobId,
      microvmId: ranOn,
      flavor: source?.flavor,
      attributedFrom: intended,
      // The intended row's watermark is the launch instant of the VM this job ran on, so it is the
      // right billing start for the corrected attribution (see `buildAttributeUpdate` on why this
      // is the sanctioned exception to ADR-042's write-once rule).
      runningAt: source?.runningAt,
    };
  }

  return plan;
}
