/**
 * JIT runner naming + job↔runner attribution (ADR-061).
 *
 * ## Why a runner NAME carries the job ids at all
 *
 * `generate-jitconfig` mints a runner, not a job assignment. GitHub matches a runner to a job
 * by **labels only** (cumulative — every label in `runs-on` must be advertised), and it picks
 * whichever queued job it likes among those that match. So when N jobs share one label set and
 * we provision one runner per `workflow_job.queued` webhook, GitHub is free to hand runner #1
 * the job we minted #7 for. One VM still drains one job, so throughput is unaffected — but the
 * run row Provision stamped `running` belongs to a job that never started, and the job that DID
 * run has no VM, no flavor and no cost against it. Everything derived from run status is then
 * wrong under backlog: active-run counts, the `RUNSTATUS#running` GSI, failure-rate and
 * billable-minutes aggregates, console run + log views, dashboard rollups.
 *
 * The runner name is the only channel that survives that reshuffle: GitHub echoes it back on
 * every `workflow_job` `in_progress`/`completed` delivery as `runner_name`, unchanged. Embedding
 * the INTENDED `runId`/`jobId` in the name therefore makes the mis-assignment *recoverable after
 * the fact* — the webhook tells us both which job ran (its own ids) and which job the runner was
 * minted for (parsed out of the name).
 *
 * This module is the single definition of that format: `mintRunnerName` writes it,
 * `parseRunnerName` reads it, `classifyAssignment` turns the pair into a decision. Pure — no I/O,
 * no AWS, no GitHub.
 *
 * ## What this does NOT try to do
 *
 * It does not attempt to make GitHub assign the job we asked for; that is not an available
 * behaviour of `generate-jitconfig` (a JIT runner is job-agnostic by construction). It only
 * repairs the bookkeeping, from evidence, and only when the evidence is unambiguous.
 */

/** Prefix that marks a runner as minted by this platform. */
const PREFIX = 'lca';

/** Hex nonce length (bytes) appended to keep each registration's name unique. */
export const RUNNER_NAME_NONCE_BYTES = 4;

/**
 * `lca-<runId>-<jobId>-<8 hex>`.
 *
 * GitHub requires a unique name per registration, so the nonce is not decoration: two jobs of
 * the same run, or a redelivered provision for one job (ADR-016: a throttled launch re-mints),
 * would otherwise collide. Ids are decimal and never negative, so `-` is an unambiguous
 * separator and the parse below can be strict.
 */
export function mintRunnerName(runId: number, jobId: number, nonceHex: string): string {
  return `${PREFIX}-${runId}-${jobId}-${nonceHex}`;
}

/** The job a runner was MINTED for, recovered from its name. */
export interface RunnerNameParts {
  runId: number;
  jobId: number;
  nonce: string;
}

/**
 * Recover the intended (runId, jobId) from a runner name, or `undefined` when the name is not
 * one of ours.
 *
 * Strict on purpose. A customer can have other self-hosted runners registered on the same repo,
 * and their names are arbitrary tenant-controlled strings — a loose parse would let a runner
 * called `lca-1-2-anything` (or a hand-registered impostor) steer our bookkeeping onto an
 * unrelated run row. Everything the caller does with the result is a WRITE to that row, so the
 * shape is validated end to end: exact prefix, exactly four `-`-separated segments, decimal
 * positive-integer ids with no sign/exponent/whitespace, and a fixed-length lowercase-hex nonce.
 *
 * Note this is authentication of a FORMAT, not of an identity: the name arrives inside an
 * HMAC-verified GitHub delivery for a repo we hold an installation on, which is what makes it
 * trustworthy at all. The strictness bounds the blast radius of a collision, not of a forgery.
 */
export function parseRunnerName(name: string | null | undefined): RunnerNameParts | undefined {
  if (typeof name !== 'string') return undefined;
  const m = /^lca-(\d{1,19})-(\d{1,19})-([0-9a-f]{8})$/.exec(name.trim());
  if (!m) return undefined;
  const runId = Number(m[1]);
  const jobId = Number(m[2]);
  if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(jobId)) return undefined;
  if (runId <= 0 || jobId <= 0) return undefined;
  return { runId, jobId, nonce: m[3] };
}

/**
 * What a delivery's `runner_name` says about who should own the VM.
 *
 *  - `match`      — the runner ran the job it was minted for. Nothing to repair.
 *  - `misattributed` — ours, but minted for a DIFFERENT job: the VM/cost belongs to this
 *                   delivery's job, and the intended row must stop claiming to be running.
 *  - `foreign`    — a self-hosted runner that is not ours (customer's own). Never touch a row
 *                   because of it.
 *  - `unknown`    — no `runner_name` on the delivery (GitHub-hosted job, a `queued` action, or
 *                   an older payload). No evidence ⇒ no repair.
 */
export type AssignmentKind = 'match' | 'misattributed' | 'foreign' | 'unknown';

export interface AssignmentClassification {
  kind: AssignmentKind;
  /** Present for `match` / `misattributed`: the job the runner was minted for. */
  intended?: { runId: number; jobId: number };
}

/**
 * Compare the job a delivery is ABOUT against the job its runner was minted FOR.
 *
 * `actual` comes from the webhook body (`workflow_job.run_id` / `.id`); `runnerName` from
 * `workflow_job.runner_name`. Both come from the same signed delivery, so they are consistent
 * with each other — this only decides whether they agree.
 */
export function classifyAssignment(
  actual: { runId: number; jobId: number },
  runnerName: string | null | undefined,
): AssignmentClassification {
  if (runnerName === undefined || runnerName === null || String(runnerName).trim() === '') {
    return { kind: 'unknown' };
  }
  const parts = parseRunnerName(runnerName);
  if (!parts) return { kind: 'foreign' };
  const intended = { runId: parts.runId, jobId: parts.jobId };
  // Both ids must agree. Comparing jobId alone would be enough in practice (job ids are
  // globally unique) but a run-id mismatch means our own key triple is wrong, and the key is
  // what every write below addresses — so treat any disagreement as a mis-attribution and let
  // the caller repair from the parsed pair.
  if (parts.runId === actual.runId && parts.jobId === actual.jobId) {
    return { kind: 'match', intended };
  }
  return { kind: 'misattributed', intended };
}

/**
 * Whether a run row is CURRENTLY released after its microVM was reassigned — i.e. waiting for
 * GitHub to give the job a runner, with no compute of its own in flight.
 *
 * Row-level rather than name-level, but it belongs with the rest of the ADR-061 repair and is kept
 * pure here so the Reaper — which must stay AWS-free — can share it without importing the
 * management plane.
 *
 * The Reaper is its only consumer, and the cost projections deliberately do NOT call it: the
 * release REMOVEs `microvmId`, so a released row already fails `hasRunMicrovm` and prices at
 * nothing on the existing definition of billable time (ADR-042). Teaching pricing a second,
 * status-shaped rule for the same fact is how the two would drift apart.
 *
 * Both halves matter. `reassignedTo` alone is not enough: it is durable history, so it is still
 * on the row after the job later runs for real — and that run IS billable. The status is what
 * says the release is the row's CURRENT state; `provisioning` is included because a redelivered
 * provision can advance a released row before GitHub assigns it.
 */
export function isAwaitingReassignment(run: {
  status: string;
  reassignedTo?: { runId: number; jobId: number };
  attributedFrom?: { runId: number; jobId: number };
}): boolean {
  if (!run.reassignedTo || run.attributedFrom) return false;
  return run.status === 'queued' || run.status === 'provisioning';
}

/** Operator-facing reason stamped on the row whose microVM was taken by another job. */
export function reassignmentReason(actual: { runId: number; jobId: number }): string {
  return (
    `microVM reassigned by GitHub to run ${actual.runId} job ${actual.jobId}: a JIT runner is ` +
    'matched by LABEL, not by job, so with several identically-labelled jobs queued GitHub may ' +
    'hand this run\'s runner to another one. This job was NOT started here; it stays queued at ' +
    'GitHub until a runner takes it.'
  );
}
