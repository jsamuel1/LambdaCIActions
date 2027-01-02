import {
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  GetCommand,
} from '@aws-sdk/lib-dynamodb';
import type { RunRecord, RunStatus } from './types.js';
import { asRawCursor, type RawCursor } from './cursor.js';

/**
 * Run store (ADR-009, spec 02 state machine). Persists + transitions run rows in the
 * shared DynamoDB table, keyed by the (repoId, runId, jobId) idempotency triple.
 *
 * The state machine is strictly forward:
 *   queued(0) \u2192 provisioning(1) \u2192 running(2) \u2192 completed|failed|timed_out(3, terminal)
 *
 * Every mutation is guarded by a conditional expression so:
 *   - a duplicate delivery of the same status is a no-op (idempotent), and
 *   - an out-of-order / late webhook can NEVER regress a run (e.g. a `running` webhook
 *     arriving after `completed` is dropped).
 *
 * The pure helpers (keys, ranks, canTransition) are exported for unit testing without AWS.
 */

const client = DynamoDBClient ? new DynamoDBClient({}) : undefined;
const doc = client ? DynamoDBDocumentClient.from(client) : undefined;

const TABLE = process.env.TABLE_NAME;

/**
 * Terminal run age-out (DynamoDB TTL), in seconds.
 *
 * Per-environment (ADR-033): the writers are given `RUN_RETENTION_DAYS` by CDK from
 * `envConfig` (dev 30 / prod 90). Falls back to 90 days when unset so a pre-M5 deployment,
 * or a caller that doesn't set the var, keeps today's behaviour rather than silently
 * shortening retention on existing run history.
 *
 * Read per call rather than captured at module load: the Lambda runtime sets env vars before
 * the handler runs either way, but this keeps the value testable and makes a misconfigured
 * value (`0`, `abc`) fall back instead of poisoning every write in the container's lifetime.
 */
export const DEFAULT_RUN_RETENTION_DAYS = 90;

export function terminalTtlSeconds(): number {
  const raw = process.env.RUN_RETENTION_DAYS;
  const days = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  const effective = Number.isSafeInteger(days) && days > 0 ? days : DEFAULT_RUN_RETENTION_DAYS;
  return effective * 24 * 60 * 60;
}

// ---- pure helpers (no AWS) -------------------------------------------------

/** Ordered rank of each status; forward-only transitions and idempotent re-writes. */
const STATUS_RANK: Record<RunStatus, number> = {
  queued: 0,
  provisioning: 1,
  running: 2,
  completed: 3,
  failed: 3,
  timed_out: 3,
};

const TERMINAL: ReadonlySet<RunStatus> = new Set(['completed', 'failed', 'timed_out']);

/**
 * Run-row attribute that records first entry into a phase (ADR-042). Only the two phases
 * reporting needs are stamped: `provisioningAt` (claim → launch) and `runningAt` (the
 * queue-to-start boundary AND the start of billable microVM time). `createdAt` already
 * marks `queued` and `updatedAt` the terminal transition, so no third attribute is needed.
 */
const PHASE_WATERMARK: Partial<Record<RunStatus, string>> = {
  provisioning: 'provisioningAt',
  running: 'runningAt',
};

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL.has(status);
}

/**
 * Whether a transition from → to is allowed. Same-rank rewrites are only allowed when the
 * status is identical (idempotent). A move into a strictly higher rank is a real advance.
 * Moving backwards, or between two different terminal states, is rejected.
 */
export function canTransition(from: RunStatus, to: RunStatus): boolean {
  if (from === to) return true; // idempotent re-write
  if (TERMINAL.has(from)) return false; // terminal is final
  return STATUS_RANK[to] > STATUS_RANK[from];
}

export function runPk(repoId: number, runId: number, jobId: number): string {
  return `RUN#${repoId}#${runId}#${jobId}`;
}
export const RUN_SK = 'RUN';

export function statusGsiKeys(status: RunStatus, updatedAt: string): {
  gsi1pk: string;
  gsi1sk: string;
} {
  return { gsi1pk: `RUNSTATUS#${status}`, gsi1sk: updatedAt };
}

/**
 * GSI2 (repo/time) keys — the M4 run-history index (ADR-023). Written ONCE at row
 * creation and never touched by transitions, because both components are immutable
 * (`repoId`, `createdAt`). That keeps every status write a single SET with no extra
 * index churn while giving the UI a per-repo, newest-first run history without a scan.
 */
export function repoGsiKeys(repoId: number, createdAt: string): {
  gsi2pk: string;
  gsi2sk: string;
} {
  return { gsi2pk: `REPORUNS#${repoId}`, gsi2sk: createdAt };
}

/** Build the full item for a freshly-queued run. Pure — used by tests + the writer. */
export function buildQueuedItem(
  input: Pick<
    RunRecord,
    | 'repoId'
    | 'repoFullName'
    | 'installationId'
    | 'runId'
    | 'jobId'
    | 'labels'
    | 'workflowName'
    | 'jobName'
  >,
  now: Date = new Date(),
): Record<string, unknown> {
  const iso = now.toISOString();
  return {
    pk: runPk(input.repoId, input.runId, input.jobId),
    sk: RUN_SK,
    ...statusGsiKeys('queued', iso),
    ...repoGsiKeys(input.repoId, iso),
    entity: 'RUN',
    status: 'queued' satisfies RunStatus,
    repoId: input.repoId,
    repoFullName: input.repoFullName,
    installationId: input.installationId,
    runId: input.runId,
    jobId: input.jobId,
    labels: input.labels,
    // Tenant-controlled strings, stored so reports can group by workflow/job without a
    // second GitHub call. Omitted when absent rather than written as undefined (a DynamoDB
    // validation error), so pre-M5 rows and rows from an event without them stay valid.
    ...(input.workflowName ? { workflowName: input.workflowName } : {}),
    ...(input.jobName ? { jobName: input.jobName } : {}),
    createdAt: iso,
    updatedAt: iso,
  };
}

// ---- DynamoDB operations ---------------------------------------------------

function requireDoc(): DynamoDBDocumentClient {
  if (!doc || !TABLE) {
    throw new Error('run-store not configured: TABLE_NAME env + DynamoDB SDK required');
  }
  return doc;
}

/**
 * Idempotently create a `queued` run row. If the row already exists (duplicate webhook
 * delivery), the conditional write fails and we treat it as a no-op.
 *
 * @returns true if a new row was written, false if it already existed.
 */
export async function putQueuedRun(
  input: Pick<
    RunRecord,
    | 'repoId'
    | 'repoFullName'
    | 'installationId'
    | 'runId'
    | 'jobId'
    | 'labels'
    | 'workflowName'
    | 'jobName'
  >,
): Promise<boolean> {
  const item = buildQueuedItem(input);
  try {
    await requireDoc().send(
      new PutCommand({
        TableName: TABLE,
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailed(err)) return false;
    throw err;
  }
}

export interface TransitionInput {
  repoId: number;
  runId: number;
  jobId: number;
  to: RunStatus;
  /** Optional fields to stamp alongside the transition. */
  flavor?: string;
  microvmId?: string;
  reason?: string;
  /**
   * Provision-only fence (ADR-054). Once GitHub has supplied assignment evidence, Provision's
   * late post-launch status write must not overwrite the repaired status/flavor/watermark.
   */
  requireProvisionOwnership?: boolean;
}

/**
 * Build the guarded transition write (pure, so the forward-only condition and the ADR-042
 * watermark semantics are unit-testable without AWS).
 */
export function buildTransitionUpdate(
  input: TransitionInput,
  now: Date = new Date(),
): {
  updateExpression: string;
  condition: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const iso = now.toISOString();

  // Statuses from which `to` is a legal transition (per canTransition).
  const allowedFrom = (Object.keys(STATUS_RANK) as RunStatus[]).filter((s) =>
    canTransition(s, input.to),
  );

  const setParts = ['#s = :to', 'updatedAt = :now', 'gsi1pk = :gpk', 'gsi1sk = :now'];
  const names: Record<string, string> = { '#s': 'status' };
  const values: Record<string, unknown> = {
    ':to': input.to,
    ':now': iso,
    ':gpk': `RUNSTATUS#${input.to}`,
  };

  // Phase watermarks (ADR-042): stamped on the FIRST entry to a phase and never moved.
  // `if_not_exists` rather than a plain SET because a status can be re-written idempotently
  // (duplicate webhook delivery), and a moving watermark would corrupt both the
  // queue-to-start latency report and the billable-minutes cost basis. Written inside the
  // same guarded UpdateItem as the transition, so a watermark can never exist for a phase
  // the run did not actually enter.
  const phaseAttr = PHASE_WATERMARK[input.to];
  if (phaseAttr) {
    setParts.push(`${phaseAttr} = if_not_exists(${phaseAttr}, :now)`);
  }

  if (input.flavor !== undefined) {
    setParts.push('flavor = :flavor');
    values[':flavor'] = input.flavor;
  }
  if (input.microvmId !== undefined) {
    setParts.push('microvmId = :mid');
    values[':mid'] = input.microvmId;
  }
  if (input.reason !== undefined) {
    setParts.push('reason = :reason');
    values[':reason'] = input.reason;
  }
  if (TERMINAL.has(input.to)) {
    setParts.push('#ttl = :ttl');
    names['#ttl'] = 'ttl';
    values[':ttl'] = Math.floor(now.getTime() / 1000) + terminalTtlSeconds();
  }

  // Build the allowed-status IN (...) list for the condition.
  const inNames = allowedFrom.map((_, i) => `:from${i}`);
  allowedFrom.forEach((s, i) => {
    values[`:from${i}`] = s;
  });

  let condition = `attribute_exists(pk) AND #s IN (${inNames.join(', ')})`;
  if (input.requireProvisionOwnership) {
    // A status webhook may arrive while Provision is still between RunMicrovm and its final write.
    // `reassignedTo` means this row's launched VM went elsewhere; `attributedFrom` means this job
    // is already running on someone else's VM. In either case GitHub's evidence owns the row now.
    condition +=
      ' AND attribute_not_exists(reassignedTo) AND attribute_not_exists(attributedFrom)';
  }

  return {
    updateExpression: `SET ${setParts.join(', ')}`,
    condition,
    names,
    values,
  };
}

/**
 * Advance a run to a new status, guarded so it can only move forward (or idempotently
 * re-write the same status). Returns true if the row moved (or a same-status idempotent
 * write applied), false if the guard rejected a regression / the row is missing.
 *
 * We express the forward-only rule as a condition on the stored status: the write applies
 * only if the current status is one from which `to` is reachable.
 */
export async function transitionRun(input: TransitionInput): Promise<boolean> {
  const { updateExpression, condition, names, values } = buildTransitionUpdate(input);

  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: runPk(input.repoId, input.runId, input.jobId), sk: RUN_SK },
        UpdateExpression: updateExpression,
        ConditionExpression: condition,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailed(err)) return false; // regression / missing row → guarded no-op
    throw err;
  }
}

export interface ReserveRunnerNameInput {
  repoId: number;
  runId: number;
  jobId: number;
  runnerName: string;
}

/**
 * Persist the exact minted runner name before RunMicrovm.
 *
 * This is a launch prerequisite, not best-effort metadata: assignment repair uses the name to
 * authorize cross-row writes after the short-lived JIT item expires. Retries may replace the name
 * while no VM has launched; once launch or assignment evidence exists, the condition refuses.
 */
export function buildReserveRunnerNameUpdate(
  runnerName: string,
  now: Date = new Date(),
): {
  updateExpression: string;
  condition: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  return {
    updateExpression:
      'SET provisionedRunnerName = :runnerName, updatedAt = :now, gsi1sk = :now',
    condition:
      'attribute_exists(pk) AND #s = :provisioning' +
      ' AND attribute_not_exists(provisionedMicrovmId)' +
      ' AND attribute_not_exists(reassignedTo)' +
      ' AND attribute_not_exists(attributedFrom)',
    names: { '#s': 'status' },
    values: {
      ':runnerName': runnerName,
      ':now': now.toISOString(),
      ':provisioning': 'provisioning' satisfies RunStatus,
    },
  };
}

export async function reserveProvisionedRunnerName(
  input: ReserveRunnerNameInput,
): Promise<boolean> {
  const { updateExpression, condition, names, values } =
    buildReserveRunnerNameUpdate(input.runnerName);
  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: runPk(input.repoId, input.runId, input.jobId), sk: RUN_SK },
        UpdateExpression: updateExpression,
        ConditionExpression: condition,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailed(err)) return false;
    throw err;
  }
}

/**
 * Stamp the run→launched-VM identity even if status raced ahead (ADR-015/019/053). The ordinary
 * update fills ran-VM fields only when assignment repair has not already supplied stronger
 * evidence; after a release it falls back to a launch-only stamp so self-termination stays bound
 * to this row without repopulating another job's VM into `microvmId`.
 *
 * Also mirrors the run's hook capability token hash (ADR-021) onto the row. The JIT config
 * item carrying the same hash ages out after 30 min (JITCONFIG_TTL_SECONDS), but a job may
 * legitimately run for hours (Reaper's cap is 2h), and self-terminate fires at job END — so
 * the durable run row, not the short-lived JIT item, has to be what authorizes `terminate`.
 */
export async function stampMicrovmId(input: {
  repoId: number;
  runId: number;
  jobId: number;
  microvmId: string;
  hookTokenHash?: string;
  /** Exact GitHub runner name minted with this launched VM. */
  runnerName?: string;
  /** Flavor of this launched VM; persisted in the same fenced write as its identity. */
  flavor?: string;
  /** Image version of this launched VM. */
  imageVersion?: string;
}): Promise<boolean> {
  const key = { pk: runPk(input.repoId, input.runId, input.jobId), sk: RUN_SK };
  const stamp = buildStampUpdate(
    input.microvmId,
    input.hookTokenHash,
    input.flavor,
    input.runnerName,
    new Date(),
    input.imageVersion,
  );
  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key,
        UpdateExpression: stamp.updateExpression,
        ConditionExpression: stamp.condition,
        ExpressionAttributeValues: stamp.values,
      }),
    );
    return true;
  } catch (err) {
    if (!isConditionalFailed(err)) throw err;
  }

  // The assignment webhook can release the row before this post-launch write lands. Preserve the
  // launch identity + capability verifier (the live VM still needs to self-terminate), but never
  // repopulate `microvmId`: that field now belongs only to the job GitHub actually assigned.
  const protectedStamp = buildProtectedStampUpdate(
    input.microvmId,
    input.hookTokenHash,
    input.flavor,
    input.runnerName,
    new Date(),
    input.imageVersion,
  );
  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key,
        UpdateExpression: protectedStamp.updateExpression,
        ConditionExpression: protectedStamp.condition,
        ExpressionAttributeValues: protectedStamp.values,
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailed(err)) return false; // row missing or no reassignment evidence
    throw err;
  }
}

interface StampUpdate {
  updateExpression: string;
  condition: string;
  values: Record<string, unknown>;
}

function buildLaunchStampParts(
  microvmId: string,
  hookTokenHash: string | undefined,
  flavor: string | undefined,
  runnerName: string | undefined,
  now: Date,
  includeRanVm: boolean,
  imageVersion: string | undefined,
): { setParts: string[]; values: Record<string, unknown> } {
  const setParts = [
    ...(includeRanVm ? ['microvmId = if_not_exists(microvmId, :mid)'] : []),
    'provisionedMicrovmId = if_not_exists(provisionedMicrovmId, :mid)',
    'provisionedAt = if_not_exists(provisionedAt, :now)',
  ];
  const values: Record<string, unknown> = {
    ':mid': microvmId,
    ':now': now.toISOString(),
  };
  if (flavor !== undefined) {
    // Keep both meanings. `flavor` prices the VM that ran this job and may already contain stronger
    // assignment evidence; `provisionedFlavor` follows the immutable launched VM when a chain is
    // repaired onto another row.
    setParts.push('flavor = if_not_exists(flavor, :flavor)');
    setParts.push(
      'provisionedFlavor = if_not_exists(provisionedFlavor, :flavor)',
    );
    values[':flavor'] = flavor;
  }
  if (runnerName !== undefined) {
    setParts.push(
      'provisionedRunnerName = if_not_exists(provisionedRunnerName, :runnerName)',
    );
    values[':runnerName'] = runnerName;
  }
  if (imageVersion !== undefined) {
    setParts.push(
      'provisionedImageVersion = if_not_exists(provisionedImageVersion, :imageVersion)',
    );
    values[':imageVersion'] = imageVersion;
  }
  if (hookTokenHash) {
    setParts.push('hookTokenHash = :hth');
    values[':hth'] = hookTokenHash;
  }
  return { setParts, values };
}

/**
 * Build the ordinary post-launch stamp (pure, so its race fences are unit-testable).
 *
 * Both identities and the launch clock are write-once. `microvmId` may already contain stronger
 * GitHub assignment evidence (a sibling runner reached this job before this write), so even on the
 * ordinary branch the launch stamp only fills an absence. `reassignedTo` blocks this branch after
 * the row was released; `stampMicrovmId` then uses the protected launch-only write below.
 */
export function buildStampUpdate(
  microvmId: string,
  hookTokenHash?: string,
  flavor?: string,
  runnerName?: string,
  now: Date = new Date(),
  imageVersion?: string,
): StampUpdate {
  const { setParts, values } = buildLaunchStampParts(
    microvmId,
    hookTokenHash,
    flavor,
    runnerName,
    now,
    true,
    imageVersion,
  );
  return {
    updateExpression: `SET ${setParts.join(', ')}`,
    condition: 'attribute_exists(pk) AND attribute_not_exists(reassignedTo)',
    values,
  };
}

/** Launch-only fallback after an assignment webhook released the source row first. */
export function buildProtectedStampUpdate(
  microvmId: string,
  hookTokenHash?: string,
  flavor?: string,
  runnerName?: string,
  now: Date = new Date(),
  imageVersion?: string,
): StampUpdate {
  const { setParts, values } = buildLaunchStampParts(
    microvmId,
    hookTokenHash,
    flavor,
    runnerName,
    now,
    false,
    imageVersion,
  );
  return {
    updateExpression: `SET ${setParts.join(', ')}`,
    condition: 'attribute_exists(pk) AND attribute_exists(reassignedTo)',
    values,
  };
}

// ---- Mis-attributed microVM repair (ADR-054) -------------------------------
// GitHub matches a JIT runner by LABEL, not by job. With N identically-labelled jobs queued,
// the runner we minted for job A can be handed job B. These two writes move the bookkeeping
// onto the truth the `runner_name` on B's webhook proves, WITHOUT inventing a new status and
// without widening what counts as terminal.

export interface AttributeMicrovmInput {
  repoId: number;
  runId: number;
  jobId: number;
  /** The VM that actually ran this job (provisioned for `attributedFrom`). */
  microvmId: string;
  /** Flavor the VM was launched as — without it the run cannot be priced at all. */
  flavor?: string;
  /** Image version the VM runs, for its log stream name (ADR-048). */
  imageVersion?: string;
  /** The job the VM was provisioned for. */
  attributedFrom: { runId: number; jobId: number };
  /** Immutable launch clock copied from `provisionedAt` (legacy fallback: `runningAt`). */
  runningAt?: string;
}

/**
 * Build the write that credits a run row with the microVM that actually ran it (pure).
 *
 * Deliberately NOT a status transition: GitHub's own `in_progress`/`completed` deliveries drive
 * this row's status, and they are the authority on when the job ran. This write only corrects
 * WHICH VM the row's compute belongs to — `microvmId` (log links, Reaper correlation,
 * `hasRunMicrovm`), `flavor` (the rate), `runningAt` (the billing start) — plus the
 * `attributedFrom` audit pair.
 *
 * These are OVERWRITES, not `if_not_exists` fills, and that is the whole point. An existing
 * `microvmId` on this row is Provision's stamp of the VM it LAUNCHED for this job — not evidence
 * that VM ran it. Under a backlog both are true at once: runner A and runner B are launched, then
 * GitHub gives runner A to job B. Preserving B's own stamp would leave B pointing at runner B
 * (which is running job A) while `attributedFrom` says otherwise — corrupting B's cost, its log
 * link and Reaper's correlation, and letting two rows claim the same VM once the chain continues.
 * The delivery's `runner_name` is direct evidence from GitHub about which VM ran this job; the
 * row's own stamp is only evidence about which VM we launched. Evidence wins.
 *
 * `runningAt` moves WITH the id, and this is the one sanctioned exception to ADR-042's write-once
 * watermark. The watermark exists to price the VM the row ran on; once that VM changes, keeping the
 * old instant would price VM-B's window against VM-A's clock. It is not a re-stamp of the same
 * fact but a correction of provenance, and it is idempotent — a redelivery carries the same runner
 * name and therefore writes the same values.
 *
 * `provisionedMicrovmId` is deliberately NOT touched: this row still owns the VM launched under its
 * own ref, and the brokered self-terminate must keep resolving it (ADR-021).
 *
 * `hookTokenHash` is likewise not copied — duplicating a bearer-secret verifier onto a second
 * partition would widen the token's blast radius for no gain.
 */
export function buildAttributeUpdate(
  input: AttributeMicrovmInput,
  now: Date = new Date(),
): { updateExpression: string; values: Record<string, unknown> } {
  const setParts = ['microvmId = :mid', 'attributedFrom = :from', 'updatedAt = :now'];
  const values: Record<string, unknown> = {
    ':mid': input.microvmId,
    ':from': { runId: input.attributedFrom.runId, jobId: input.attributedFrom.jobId },
    ':now': now.toISOString(),
  };
  if (input.flavor !== undefined) {
    setParts.push('flavor = :flavor');
    values[':flavor'] = input.flavor;
  }
  if (input.imageVersion !== undefined) {
    setParts.push('attributedImageVersion = :iv');
    values[':iv'] = input.imageVersion;
  }
  if (input.runningAt !== undefined) {
    setParts.push('runningAt = :ra');
    values[':ra'] = input.runningAt;
  }
  return { updateExpression: `SET ${setParts.join(', ')}`, values };
}

/**
 * Credit a run row with the microVM that actually ran it.
 *
 * Requires the row to EXIST, and the caller ensures that first (`plan.ensureRow` → `putQueuedRun`)
 * because a job GitHub gave our VM to may never have been claimed here. The existence condition is
 * kept rather than made an upsert on purpose: an upsert would have to invent `repoFullName`,
 * `installationId`, `labels`, `createdAt` and the GSI2 keys from nothing, producing a half-formed
 * row that the Runs screen and the repo-history index would both render wrong. A missing row is
 * therefore reported (`false`), logged, and repaired by the next delivery for the same job — the
 * `completed` backstop re-runs the whole plan.
 *
 * Note this does NOT touch `gsi1pk`: status is unchanged, so the status index must not move.
 */
export async function attributeMicrovmToRun(input: AttributeMicrovmInput): Promise<boolean> {
  const { updateExpression, values } = buildAttributeUpdate(input);
  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: runPk(input.repoId, input.runId, input.jobId), sk: RUN_SK },
        UpdateExpression: updateExpression,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailed(err)) return false;
    throw err;
  }
}

export interface ReleaseRunInput {
  repoId: number;
  runId: number;
  jobId: number;
  /** The job GitHub gave this run's microVM to. */
  reassignedTo: { runId: number; jobId: number };
  /**
   * The VM id we believe this row RAN (its `microvmId`). The release only applies if the stored id
   * still matches, so a stale/duplicate delivery cannot release a row that has since been credited
   * with a different VM. Omit only when the row never recorded one.
   */
  expectedMicrovmId?: string;
  /** Launch identity observed by the planner; used to distinguish no-launch from launch-only rows. */
  expectedProvisionedMicrovmId?: string;
  reason: string;
}

/**
 * Build the write that releases a run whose microVM went to another job (pure).
 *
 * This is the ONE place a run row moves BACKWARDS (`provisioning`/`running` → `queued`), so the
 * reasoning has to be explicit. The forward-only rule (ADR-009) exists to stop a late or
 * duplicate webhook from regressing a row on no evidence. This write is the opposite case: a
 * signed delivery has PROVEN the job never started here — GitHub still lists it as queued with
 * no runner — so `running` is the false state and `queued` is the true one. Leaving it
 * `running` is the defect (a row stranded until the Reaper times it out, inflating the error
 * rate and the cost of a job that never ran); inventing a new terminal state would be worse,
 * because the job is genuinely still going to run.
 *
 * What is cleared, and why:
 *   - `runningAt` — REMOVEd. It is the billing start (ADR-042) and this row's copy belongs to the
 *     other job's compute, which now carries it. Left in place the same VM-minute would be billed
 *     twice, and it would price a window this row never had.
 *   - `microvmId` — REMOVEd. It means "the VM that RAN this job", and this job ran nothing. Left
 *     in place, cost projections would price another job's compute here and the Reaper would
 *     orphan-close this row the moment that VM died — even though the job might by then be
 *     genuinely running on a different runner.
 *   - `provisionedMicrovmId` — KEPT, untouched. The VM launched under this row's ref is alive and
 *     its brokered self-terminate resolves through this row (ADR-021/ADR-054). Clearing it would
 *     strand a live VM until the lifetime cap.
 *   - `flavor` — kept. It is what the job WILL be routed to, and support reads it on a queued row.
 *
 * Guarded so it is safe to replay: it applies only from `provisioning`/`running` (the states the
 * mis-attribution could have left behind) and only while the stored `microvmId` is the one we are
 * clearing. A second delivery finds the row already `queued` and is a no-op.
 *
 * When the caller saw NO `microvmId` on the row, the guard becomes `attribute_not_exists(microvmId)`
 * rather than nothing, and that asymmetry is load-bearing. The planner reads the source row while
 * Provision may still be mid-flight on it (`provisioning` → launch → stamp → `running`), and the
 * read is a point-in-time observation while this write evaluates against the row as it is NOW. Were
 * the no-VM branch unguarded, a stamp landing in between would leave the row `queued` while still
 * holding the id of the VM that is at that moment running the OTHER job — pricing another job's
 * compute here (`hasRunMicrovm` reads a `microvmId` on any status) and pointing this row's log link
 * and Reaper correlation at a live, unrelated VM. Worse, that same stale read produced no credit
 * for the job that ran, so the VM would be attributed to nobody. Refusing instead is recoverable:
 * the caller reports `false` and the `completed` delivery replays the whole plan from a fresh read,
 * which then sees the id and takes the guarded path.
 */
export function buildReleaseUpdate(
  input: ReleaseRunInput,
  now: Date = new Date(),
): { updateExpression: string; condition: string; names: Record<string, string>; values: Record<string, unknown> } {
  const iso = now.toISOString();
  const names: Record<string, string> = { '#s': 'status' };
  const values: Record<string, unknown> = {
    ':queued': 'queued' satisfies RunStatus,
    ':now': iso,
    ':gpk': 'RUNSTATUS#queued',
    ':to': { runId: input.reassignedTo.runId, jobId: input.reassignedTo.jobId },
    ':reason': input.reason,
    ':running': 'running' satisfies RunStatus,
    ':provisioning': 'provisioning' satisfies RunStatus,
  };
  const setParts = [
    '#s = :queued',
    'updatedAt = :now',
    'gsi1pk = :gpk',
    'gsi1sk = :now',
    'reassignedTo = :to',
    'reassignedAt = :now',
    'reason = :reason',
  ];
  const removeParts = ['runningAt'];
  // A row already credited from another provision is genuinely running on that other VM. Its own
  // launched VM may still have gone elsewhere, but that is audit history — never a reason to erase
  // the actual assignment or regress its status. The absence fence also catches an attribution
  // write that races this release after the planner's read.
  let condition =
    'attribute_exists(pk) AND #s IN (:running, :provisioning)' +
    ' AND attribute_not_exists(attributedFrom)';
  if (input.expectedMicrovmId !== undefined) {
    removeParts.push('microvmId');
    // Release only while the row still claims the SAME VM it provisioned. In a reassignment chain
    // `provisionedMicrovmId` can be A while `microvmId` is C; clearing C would corrupt a genuine
    // run merely because A was assigned to another job.
    condition +=
      ' AND microvmId = :expected' +
      ' AND (provisionedMicrovmId = :expected OR attribute_not_exists(provisionedMicrovmId))';
    values[':expected'] = input.expectedMicrovmId;
  } else if (input.expectedProvisionedMicrovmId !== undefined) {
    // A protected post-release stamp can record launch identity without claiming that this row ran
    // the VM. Permit that exact shape, but still fence any concurrent assigned-VM write.
    condition +=
      ' AND attribute_not_exists(microvmId)' +
      ' AND provisionedMicrovmId = :expectedProvisioned';
    values[':expectedProvisioned'] = input.expectedProvisionedMicrovmId;
  } else {
    // We believe this row recorded neither launch nor ran-VM. Assert both absences: a launch stamp
    // or attribution landing after the read must refuse the release and leave a later delivery to
    // re-plan from the new evidence.
    condition +=
      ' AND attribute_not_exists(microvmId)' +
      ' AND attribute_not_exists(provisionedMicrovmId)';
  }
  return {
    updateExpression: `SET ${setParts.join(', ')} REMOVE ${removeParts.join(', ')}`,
    condition,
    names,
    values,
  };
}

export function buildRecordReassignmentUpdate(
  input: ReleaseRunInput,
  now: Date = new Date(),
): {
  updateExpression: string;
  condition: string;
  values: Record<string, unknown>;
} {
  const values = {
    ':to': { runId: input.reassignedTo.runId, jobId: input.reassignedTo.jobId },
    ':now': now.toISOString(),
    ':reason': input.reason,
  };
  return {
    updateExpression:
      'SET reassignmentHistory = :to, reassignmentHistoryAt = :now, reassignmentReason = :reason',
    condition:
      'attribute_exists(pk) AND (attribute_not_exists(reassignmentHistory) OR reassignmentHistory <> :to)',
    values,
  };
}

export async function recordReassignment(
  input: ReleaseRunInput,
): Promise<boolean> {
  const { updateExpression, condition, values } =
    buildRecordReassignmentUpdate(input);
  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: runPk(input.repoId, input.runId, input.jobId), sk: RUN_SK },
        UpdateExpression: updateExpression,
        ConditionExpression: condition,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailed(err)) return false;
    throw err;
  }
}

/**
 * Release a run whose microVM GitHub gave to another job: back to `queued`, marked with where
 * the VM went. Returns false when the guard rejected it (already released, or the row now holds
 * a different VM) — both are no-ops, not errors.
 */
export async function releaseReassignedRun(input: ReleaseRunInput): Promise<boolean> {
  const { updateExpression, condition, names, values } = buildReleaseUpdate(input);
  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: runPk(input.repoId, input.runId, input.jobId), sk: RUN_SK },
        UpdateExpression: updateExpression,
        ConditionExpression: condition,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailed(err)) return false;
    throw err;
  }
}

// ---- Stranded-queued-job requeue (ADR-063) ----------------------------------
// Ingest is webhook-one-shot: GitHub emits `workflow_job.queued` exactly once, so a job whose
// microVM died without taking it (or was reassigned, ADR-061) stays queued at GitHub forever.
// The Reaper's queue reconciler verifies such a job is STILL queued at GitHub and then resets its
// row so the ordinary provisioning path can run again. This is the write that makes the second
// provision possible at all: Provision's launch prerequisites (`reserveProvisionedRunnerName`,
// `stampMicrovmId`) are fenced on the ABSENCE of launch evidence, so a row still carrying its
// first launch's identity can never be provisioned twice.

/** Hard cap on automatic re-provisions per job (ADR-063). Past it, cancel + re-run is the remedy. */
export const MAX_JOB_REQUEUES = 3;

export interface RequeueRunInput {
  repoId: number;
  runId: number;
  jobId: number;
  /** Operator-facing reason recorded on the row (why it was requeued). */
  reason: string;
  /**
   * Per-job cooldown floor (ISO). The write refuses if `requeuedAt` is at/after this instant, so
   * a job is requeued at most once per grace period even if the sweep re-selects it (e.g. the
   * SQS send failed, or provisioning is slow). ISO-8601 compares correctly as a string.
   */
  cooldownFloor: string;
  /** Cap on total requeues for this job; defaults to {@link MAX_JOB_REQUEUES}. */
  maxRequeues?: number;
}

/**
 * Build the guarded requeue write (pure, so the fences are unit-testable).
 *
 * This is the SECOND sanctioned backwards move in the state machine (the first is
 * `buildReleaseUpdate`, ADR-061), and it is justified the same way: the forward-only rule exists
 * to stop a late/duplicate webhook from regressing a row on no evidence, while this write is made
 * only after the caller verified — via the GitHub API, authenticated as the App — that the job is
 * genuinely still `queued` with no runner. `queued` is the TRUE state; the row's `timed_out` (or
 * its released-`queued`-with-`reassignedTo` shape) is the stale one.
 *
 * What is cleared, and why:
 *   - launch identity (`microvmId`, `provisionedMicrovmId`, `provisionedAt`,
 *     `provisionedRunnerName`, `provisionedFlavor`, `provisionedImageVersion`, `hookTokenHash`)
 *     — REMOVEd. Every launch prerequisite in Provision is fenced on these being ABSENT, and `stampMicrovmId` only fills
 *     absences, so a stale id left behind would both refuse the new launch and mis-attribute the
 *     new VM. The caller MUST have verified none of these name a live VM first: clearing
 *     `provisionedMicrovmId`/`hookTokenHash` while that VM is alive would orphan its brokered
 *     self-terminate (ADR-021) until the lifetime cap.
 *   - `runningAt` — REMOVEd; the billing start belongs to a launch this row no longer has.
 *   - `reassignedTo`/`reassignedAt` — REMOVEd; the release is resolved by the requeue, and
 *     leaving them would keep the row in `isAwaitingReassignment` (the Reaper would close the
 *     fresh provision on the 45-minute clock). `reassignmentHistory` (audit) is untouched.
 *   - `ttl` — REMOVEd; a previously-terminal row carries an age-out clock that must not delete
 *     the row mid-provision.
 *
 * Guards: only from `queued` (a released or never-provisioned row) or `timed_out` (the Reaper
 * closed it, e.g. orphaned when its VM died before taking the job). NEVER from `failed` —
 * Provision writes `failed` for deterministic refusals (unroutable flavor, bad labels), and
 * relaunching those would loop the same failure. `attributedFrom` must be absent (the job ran).
 * `requeueCount`/`requeuedAt` bound retries and enforce the cooldown.
 */
export function buildRequeueUpdate(
  input: RequeueRunInput,
  now: Date = new Date(),
): {
  updateExpression: string;
  condition: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const iso = now.toISOString();
  const names: Record<string, string> = { '#s': 'status', '#ttl': 'ttl' };
  const values: Record<string, unknown> = {
    ':queued': 'queued' satisfies RunStatus,
    ':timed_out': 'timed_out' satisfies RunStatus,
    ':now': iso,
    ':gpk': 'RUNSTATUS#queued',
    ':reason': input.reason,
    ':zero': 0,
    ':one': 1,
    ':max': input.maxRequeues ?? MAX_JOB_REQUEUES,
    ':floor': input.cooldownFloor,
  };
  const setParts = [
    '#s = :queued',
    'updatedAt = :now',
    'gsi1pk = :gpk',
    'gsi1sk = :now',
    'reason = :reason',
    'requeuedAt = :now',
    'requeueCount = if_not_exists(requeueCount, :zero) + :one',
  ];
  const removeParts = [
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
  ];
  const condition =
    'attribute_exists(pk) AND #s IN (:queued, :timed_out)' +
    ' AND attribute_not_exists(attributedFrom)' +
    ' AND (attribute_not_exists(requeueCount) OR requeueCount < :max)' +
    ' AND (attribute_not_exists(requeuedAt) OR requeuedAt < :floor)';
  return {
    updateExpression: `SET ${setParts.join(', ')} REMOVE ${removeParts.join(', ')}`,
    condition,
    names,
    values,
  };
}

/**
 * Reset a stranded run row to a provisionable `queued` (ADR-063). Returns false when the guard
 * refused — already re-provisioned, ran after all, over the requeue cap, or inside the cooldown —
 * all of which are no-ops for the caller, not errors.
 */
export async function requeueRunForReprovision(input: RequeueRunInput): Promise<boolean> {
  const { updateExpression, condition, names, values } = buildRequeueUpdate(input);
  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: runPk(input.repoId, input.runId, input.jobId), sk: RUN_SK },
        UpdateExpression: updateExpression,
        ConditionExpression: condition,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalFailed(err)) return false;
    throw err;
  }
}

/**
 * Record that GitHub does not list this job as queued (ADR-063), so the reconciler looks at other
 * rows first. `updatedAt` stays as it is: the run itself did not change.
 */
export async function markNotQueued(
  run: Pick<RunRecord, 'repoId' | 'runId' | 'jobId'>,
  now: Date = new Date(),
): Promise<void> {
  try {
    await requireDoc().send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: runPk(run.repoId, run.runId, run.jobId), sk: RUN_SK },
        UpdateExpression: 'SET notQueuedAt = :now',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':now': now.toISOString() },
      }),
    );
  } catch (err) {
    if (!isConditionalFailed(err)) throw err; // the row aged out in the meantime
  }
}

/**
 * List runs currently in a non-terminal status, for the Reaper's reconciliation sweep.
 * Uses GSI1 (status index) so it never scans the table.
 */
export async function listRunsByStatus(status: RunStatus, limit = 100): Promise<RunRecord[]> {
  const res = await requireDoc().send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :gpk',
      ExpressionAttributeValues: { ':gpk': `RUNSTATUS#${status}` },
      Limit: limit,
    }),
  );
  return (res.Items ?? []) as unknown as RunRecord[];
}

/**
 * Store-internal pagination cursor: base64url of a DynamoDB `LastEvaluatedKey`.
 *
 * **This value is NOT fit to hand a client.** The key names the last row SCANNED, which on a
 * post-query-authorized list is routinely a row the session may not see, and base64url is an
 * encoding rather than a protection. It is typed `RawCursor` so a declared response body
 * (`nextCursor: string | null`) rejects it, and it throws if anything serializes it, so an
 * undeclared body fails closed too. Cross the boundary with `sealCursor` (ADR-052).
 */
export function encodeCursor(key: Record<string, unknown> | undefined): RawCursor | undefined {
  if (!key) return undefined;
  return asRawCursor(Buffer.from(JSON.stringify(key)).toString('base64url'));
}

export function decodeCursor(cursor: RawCursor | undefined): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor.raw, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined; // malformed cursor → start from the top rather than 500
  }
}

export interface RunPage {
  runs: RunRecord[];
  nextCursor?: RawCursor;
}

/**
 * Paginated per-repo run history, newest first, via GSI2 (ADR-023). Used by the M4 Runs
 * screen when a repo filter is applied and by Repo detail.
 */
export async function listRunsByRepo(
  repoId: number,
  opts: { limit?: number; cursor?: RawCursor } = {},
): Promise<RunPage> {
  const res = await requireDoc().send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi2',
      KeyConditionExpression: 'gsi2pk = :gpk',
      ExpressionAttributeValues: { ':gpk': `REPORUNS#${repoId}` },
      ScanIndexForward: false, // newest first
      Limit: opts.limit ?? 50,
      ExclusiveStartKey: decodeCursor(opts.cursor),
    }),
  );
  return {
    runs: (res.Items ?? []) as unknown as RunRecord[],
    nextCursor: encodeCursor(res.LastEvaluatedKey),
  };
}

/**
 * Paginated run list for a single status, newest first, via GSI1.
 * (The unfiltered "recent runs" view is a bounded fan-out over statuses — see mgmt/store.)
 */
export async function listRunsByStatusPaged(
  status: RunStatus,
  opts: { limit?: number; cursor?: RawCursor } = {},
): Promise<RunPage> {
  const res = await requireDoc().send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :gpk',
      ExpressionAttributeValues: { ':gpk': `RUNSTATUS#${status}` },
      ScanIndexForward: false,
      Limit: opts.limit ?? 50,
      ExclusiveStartKey: decodeCursor(opts.cursor),
    }),
  );
  return {
    runs: (res.Items ?? []) as unknown as RunRecord[],
    nextCursor: encodeCursor(res.LastEvaluatedKey),
  };
}

/**
 * Count rows in a status without materializing them (dashboard aggregates).
 *
 * A single `Select: COUNT` query only counts what fits in one 1 MB scan pass, so a status
 * with a long history would silently under-report. We follow `LastEvaluatedKey` up to a
 * bounded number of pages; `exact: false` tells the caller the number is a floor.
 */
export async function countRunsByStatus(
  status: RunStatus,
  opts: { maxPages?: number } = {},
): Promise<{ count: number; exact: boolean }> {
  const maxPages = opts.maxPages ?? 10;
  let count = 0;
  let startKey: Record<string, unknown> | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await requireDoc().send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :gpk',
        ExpressionAttributeValues: { ':gpk': `RUNSTATUS#${status}` },
        Select: 'COUNT',
        ExclusiveStartKey: startKey,
      }),
    );
    count += res.Count ?? 0;
    startKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!startKey) return { count, exact: true };
  }
  return { count, exact: false };
}

/**
 * Read one run row (Run detail screen).
 *
 * `consistent` forces a strongly consistent read. Default OFF — the Run detail screen is happy
 * with an eventually consistent row. Set it when the row is about to be used to DECIDE A WRITE
 * against itself: the attribution repair (ADR-054) plans from this row's `microvmId`, and a stale
 * read there both loses the credit for the job that ran and slips past the release guard.
 */
export async function getRun(
  repoId: number,
  runId: number,
  jobId: number,
  consistent = false,
): Promise<RunRecord | undefined> {
  const res = await requireDoc().send(
    new GetCommand({
      TableName: TABLE,
      Key: { pk: runPk(repoId, runId, jobId), sk: RUN_SK },
      ConsistentRead: consistent,
    }),
  );
  return res.Item as unknown as RunRecord | undefined;
}

function isConditionalFailed(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: string }).name === 'ConditionalCheckFailedException'
  );
}

// ---- JIT config side-store (ADR-016: run-hook payload cap is 4 KB) ---------
// The GA lambda-microvms `runHookPayload` hard cap is 4096 bytes, but a GitHub
// encoded_jit_config alone is ~4 KB — it does not fit inline. So Provision stashes the
// JIT config (+ minimal metadata) here, keyed by an opaque ref, and passes ONLY the ref
// in the launch payload; the microVM's /run hook fetches it. Short TTL so the secret-ish
// JIT config doesn't linger. Stored as a separate item under the run's pk.

/** JIT config item TTL: 30 min (a runner claims its JIT config within seconds of boot). */
const JITCONFIG_TTL_SECONDS = 30 * 60;

export const JITCONFIG_SK = 'JITCONFIG';

export interface JitConfigPayload {
  jitConfig: string;
  runId: number;
  jobId: number;
  repoFullName: string;
  labels: string[];
  /** Exact name registered by generate-jitconfig; authenticates later assignment evidence. */
  runnerName?: string;
  /**
   * SHA-256 of the per-run hook capability token (ADR-021). Only the hash is stored; the
   * plaintext is handed to the microVM in its launch payload and never persisted. The hook
   * broker compares a presented token against this to authorize jitconfig/terminate on
   * THIS run only.
   */
  hookTokenHash?: string;
}

/** The opaque reference handed to the microVM (small; fits the 4 KB payload trivially). */
export function jitConfigRef(repoId: number, runId: number, jobId: number): string {
  return `${runPk(repoId, runId, jobId)}#${JITCONFIG_SK}`;
}

/** Stash the JIT config for a run; returns the ref to embed in runHookPayload. */
export async function putJitConfig(
  repoId: number,
  payload: JitConfigPayload,
  now: Date = new Date(),
): Promise<string> {
  const pk = runPk(repoId, payload.runId, payload.jobId);
  await requireDoc().send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk,
        sk: JITCONFIG_SK,
        entity: 'JITCONFIG',
        jitConfig: payload.jitConfig,
        runId: payload.runId,
        jobId: payload.jobId,
        repoFullName: payload.repoFullName,
        labels: payload.labels,
        ...(payload.runnerName ? { runnerName: payload.runnerName } : {}),
        ...(payload.hookTokenHash
          ? { hookTokenHash: payload.hookTokenHash }
          : {}),
        ttl: Math.floor(now.getTime() / 1000) + JITCONFIG_TTL_SECONDS,
      },
    }),
  );
  return jitConfigRef(repoId, payload.runId, payload.jobId);
}

/** Fetch a stashed JIT config by ref (used by the microVM /run hook). */
export async function getJitConfigByRef(ref: string): Promise<JitConfigPayload | undefined> {
  const [pk] = ref.split(`#${JITCONFIG_SK}`);
  const res = await requireDoc().send(
    new GetCommand({
      TableName: TABLE,
      Key: { pk: `${pk}`, sk: JITCONFIG_SK },
    }),
  );
  if (!res.Item) return undefined;
  const i = res.Item;
  return {
    jitConfig: i.jitConfig as string,
    runId: i.runId as number,
    jobId: i.jobId as number,
    repoFullName: i.repoFullName as string,
    labels: (i.labels as string[]) ?? [],
    runnerName: i.runnerName as string | undefined,
    hookTokenHash: i.hookTokenHash as string | undefined,
  };
}

/**
 * Read the `microvmId` off a run row addressed by its EXPLICIT key (ADR-021). Used by the
 * hook broker, which derives the key from the caller's capability-token-bound ref rather
 * than from caller-supplied ids, so a microVM can never address another run's row.
 */
export async function getRunFieldsByKey(
  pk: string,
  sk: string = RUN_SK,
): Promise<{ microvmId?: string; status?: RunStatus; hookTokenHash?: string } | undefined> {
  const res = await requireDoc().send(
    new GetCommand({
      TableName: TABLE,
      Key: { pk, sk },
      ProjectionExpression: 'microvmId, provisionedMicrovmId, hookTokenHash, #s',
      ExpressionAttributeNames: { '#s': 'status' },
    }),
  );
  if (!res.Item) return undefined;
  return {
    // `provisionedMicrovmId` FIRST, and this order is the security property, not a preference
    // (ADR-054). A microVM reaches the broker with the ref of the run it was PROVISIONED for, so
    // "the VM asking through this row" is the one launched under this ref. `microvmId` is the VM
    // that RAN this job, which under a label reshuffle is a DIFFERENT, live VM belonging to another
    // job — resolving that would make a routine self-terminate kill someone else's running job.
    // Falls back to `microvmId` for rows written before the split, where the two were one field.
    microvmId: (res.Item.provisionedMicrovmId ?? res.Item.microvmId) as string | undefined,
    status: res.Item.status as RunStatus | undefined,
    hookTokenHash: res.Item.hookTokenHash as string | undefined,
  };
}
