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

  return {
    updateExpression: `SET ${setParts.join(', ')}`,
    condition: `attribute_exists(pk) AND #s IN (${inNames.join(', ')})`,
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

/**
 * Unconditionally stamp the run↔VM mapping on a run row (ADR-015/019). Separate from
 * transitionRun because the mapping must be recorded even if the status already advanced
 * (e.g. an ultra-fast job whose `completed` webhook beat the `running` transition) — the
 * hook broker reads this back at job end to self-terminate on the VM's behalf, and the
 * Reaper correlates live VMs against it. Only requires the row to exist.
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
}): Promise<boolean> {
  const { updateExpression, values } = buildStampUpdate(input.microvmId, input.hookTokenHash);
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
    if (isConditionalFailed(err)) return false; // row missing — nothing to stamp
    throw err;
  }
}

/**
 * Build the stamp write's update expression (pure, so the ADR-021 mirror is unit-testable).
 * `hookTokenHash` is optional and must be OMITTED from the expression when absent rather
 * than written as undefined: a plain `SET hookTokenHash = :hth` with no value is a DynamoDB
 * validation error, and writing an empty value would strand the brokered terminate on a
 * hash that can never match (silently regressing ADR-019 to Reaper-only reaping).
 *
 * Writes the id TWICE, to two attributes with different meanings (ADR-061):
 *   - `microvmId` — the VM that RAN this job. Plain SET; the attribution repair may later correct
 *     it when GitHub proves the job ran on someone else's VM.
 *   - `provisionedMicrovmId` — the VM LAUNCHED under this row's ref. `if_not_exists`, because it
 *     is the identity the brokered self-terminate resolves and must never move once a VM exists
 *     holding this ref. (A quota-throttled redelivery re-mints and re-launches, ADR-016; the FIRST
 *     launch under this ref is the one whose VM can still be alive asking to terminate.)
 */
export function buildStampUpdate(
  microvmId: string,
  hookTokenHash?: string,
): { updateExpression: string; values: Record<string, unknown> } {
  const setParts = [
    'microvmId = :mid',
    'provisionedMicrovmId = if_not_exists(provisionedMicrovmId, :mid)',
  ];
  const values: Record<string, unknown> = { ':mid': microvmId };
  if (hookTokenHash) {
    setParts.push('hookTokenHash = :hth');
    values[':hth'] = hookTokenHash;
  }
  return { updateExpression: `SET ${setParts.join(', ')}`, values };
}

// ---- Mis-attributed microVM repair (ADR-061) -------------------------------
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
  /** The job the VM was provisioned for. */
  attributedFrom: { runId: number; jobId: number };
  /** The intended row's `runningAt` — the real launch instant, used only to FILL a gap. */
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
 *     its brokered self-terminate resolves through this row (ADR-021/ADR-061). Clearing it would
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
  let condition = 'attribute_exists(pk) AND #s IN (:running, :provisioning)';
  if (input.expectedMicrovmId !== undefined) {
    removeParts.push('microvmId');
    condition += ' AND microvmId = :expected';
    values[':expected'] = input.expectedMicrovmId;
  } else {
    // We believe this row never recorded a ran-VM. Assert it, so a stamp that landed after the
    // caller's read refuses the release instead of stranding its id on a `queued` row.
    condition += ' AND attribute_not_exists(microvmId)';
  }
  return {
    updateExpression: `SET ${setParts.join(', ')} REMOVE ${removeParts.join(', ')}`,
    condition,
    names,
    values,
  };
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

/** An opaque, caller-supplied pagination cursor (base64url of a DynamoDB LastEvaluatedKey). */
export function encodeCursor(key: Record<string, unknown> | undefined): string | undefined {
  if (!key) return undefined;
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined; // malformed cursor → start from the top rather than 500
  }
}

export interface RunPage {
  runs: RunRecord[];
  nextCursor?: string;
}

/**
 * Paginated per-repo run history, newest first, via GSI2 (ADR-023). Used by the M4 Runs
 * screen when a repo filter is applied and by Repo detail.
 */
export async function listRunsByRepo(
  repoId: number,
  opts: { limit?: number; cursor?: string } = {},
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
  opts: { limit?: number; cursor?: string } = {},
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
 * against itself: the attribution repair (ADR-061) plans from this row's `microvmId`, and a stale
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
        ...(payload.hookTokenHash ? { hookTokenHash: payload.hookTokenHash } : {}),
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
    // (ADR-061). A microVM reaches the broker with the ref of the run it was PROVISIONED for, so
    // "the VM asking through this row" is the one launched under this ref. `microvmId` is the VM
    // that RAN this job, which under a label reshuffle is a DIFFERENT, live VM belonging to another
    // job — resolving that would make a routine self-terminate kill someone else's running job.
    // Falls back to `microvmId` for rows written before the split, where the two were one field.
    microvmId: (res.Item.provisionedMicrovmId ?? res.Item.microvmId) as string | undefined,
    status: res.Item.status as RunStatus | undefined,
    hookTokenHash: res.Item.hookTokenHash as string | undefined,
  };
}
