import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  DescribeLogStreamsCommand,
  type LogStream,
} from '@aws-sdk/client-cloudwatch-logs';
import type { RunRecord } from '../shared/types.js';

/**
 * CloudWatch log reader for the Run detail screen (spec 04 § Management API →
 * `GET /api/runs/.../logs`).
 *
 * Runner + run-hook output for every job lands in ONE per-env log group
 * (`/aws/lambda/microvms/runs/lca-<env>`, set at launch — ADR-016), with one log STREAM
 * per microVM. So "the logs for this run" = the events in that group whose stream belongs
 * to the run's `microvmId` (persisted on the run row, ADR-019).
 *
 * The microVM id is a stream-name **suffix**, not a prefix — the service names the stream
 * `<YYYY/MM/DD>[<imageVersion>]<microvmId>` — so the stream has to be RESOLVED to its exact
 * name before it can be read (ADR-048). `logStreamNamePrefix` cannot express that and
 * silently matches nothing. Rows that carry the image version give the whole name, so their
 * stream is looked up directly; the scans below are for older rows.
 *
 * Log bodies never touch DynamoDB (spec 04); we page through CloudWatch with its own
 * `nextToken`, which the API hands back to the client verbatim as an opaque cursor.
 */

export interface LogEvent {
  timestamp: number; // epoch ms
  message: string;
  stream: string;
}

export interface LogPage {
  events: LogEvent[];
  /** Opaque CloudWatch token for the next page; absent when caught up. */
  nextToken?: string;
  /**
   * True when there is nothing to read yet: no microVM (queued / launch failed), or the VM
   * has a row but no log stream — the UI shows a "waiting for logs" hint.
   */
  pending: boolean;
  /** Exact stream name once resolved. Surfaced by the API for operator triage. */
  logStream?: string;
}

export interface FetchLogsInput {
  logGroupName: string;
  /** microVM id from the run row; when absent the run never launched → `pending`. */
  microvmId?: string;
  /**
   * Run `createdAt` (ISO). The stream name is date-stamped, so the queue date bounds the
   * stream scan to one or two `DescribeLogStreams` pages instead of walking the group.
   */
  runCreatedAt?: string;
  /** Launch facts that give the stream's whole name (see {@link launchOf}). */
  launch?: VmLaunch;
  limit?: number;
  nextToken?: string;
  /**
   * Tail watermark (epoch ms). Used when there is no `nextToken` to resume from: CloudWatch
   * omits `nextToken` once a filter is caught up, so re-sending the previous token would
   * replay the same events. The client instead asks for "everything after the newest event
   * I already have".
   */
  startTime?: number;
}

/** What, besides the microVM id, makes up a stream name. */
export interface VmLaunch {
  imageVersion: string;
  /** ISO time the VM was launched. */
  launchedAt: string;
}

/**
 * Launch facts of the VM that ran this job, or undefined when the row does not carry them (rows
 * from before they were stored). That VM is the row's own, or another job's after a reassignment
 * (ADR-061), and the row keeps the two apart.
 */
export function launchOf(run: RunRecord): VmLaunch | undefined {
  const own = run.microvmId === run.provisionedMicrovmId;
  const imageVersion = own ? run.provisionedImageVersion : run.attributedImageVersion;
  const launchedAt = own ? run.provisionedAt : run.runningAt;
  return run.microvmId && imageVersion && launchedAt ? { imageVersion, launchedAt } : undefined;
}

/** Max events per page. Keeps a single API response comfortably small. */
const DEFAULT_LIMIT = 200;

/** Streams per `DescribeLogStreams` page (CloudWatch's own maximum). */
const STREAM_PAGE_SIZE = 50;

/**
 * `DescribeLogStreams` calls one whole resolution attempt may spend, across every tier.
 *
 * A per-tier page cap is the wrong budget: it multiplies (two date prefixes plus a fallback
 * scan). One shared budget makes the worst case flat. Measured on the miss path — a
 * queued/booting VM whose stream does not exist yet — an attempt costs 2 describes on a
 * 50-stream day and 7 on a 300-stream day. With the miss TTL below, one attempt is amortised
 * over two of the pane's 4 s log polls, so the busy case is 7 calls per 8 s ≈ 0.9 TPS from one
 * viewer against an account-wide 5 TPS quota. Uncached it would be ~1.8 TPS, and a
 * `ThrottlingException` surfaces as a 500, not a "waiting for logs" pane.
 */
const STREAM_SCAN_BUDGET = 12;

/**
 * The same budget once a direct lookup by full name has found nothing. That already means "not
 * written yet" unless the service has changed its name format, so the scans are only a backstop.
 */
const STREAM_BACKSTOP_BUDGET = 5;

/**
 * Describe calls held back from the date tiers so the recency fallback can always run.
 *
 * Without a reserve the date tiers can spend the whole budget, and then the fallback — the
 * only tier that can find a stream the date scans could not rule out — is skipped for lack
 * of calls, which is exactly the case it exists for. Two pages is 100 streams: enough for a
 * *live* run, whose stream is by definition among the most recently written.
 */
const STREAM_FALLBACK_RESERVE = 2;

/**
 * Resolved `microvmId` → exact stream name, per Lambda container.
 *
 * The Run detail pane polls logs every 4 s, so without this every poll would re-scan the
 * group. Entries are immutable (a stream is never renamed), so positive results never expire.
 */
const streamNameCache = new Map<string, string>();

/**
 * microVMs whose stream did not exist yet, with the time the answer stops being trusted.
 *
 * A miss must stay retryable — "no stream yet" becomes "stream" seconds later while the VM
 * boots — but it must not be re-derived on every 4 s poll, or watching a queued run costs a
 * full group scan per poll. A TTL just over the poll interval collapses that to roughly one
 * scan per two polls while keeping the pane's worst-case lag to a few seconds.
 */
const streamMissCache = new Map<string, number>();

/** How long a "no stream yet" answer is reused before it is re-derived. */
const STREAM_MISS_TTL_MS = 5_000;

/** Keeps a long-lived container from growing either cache without bound. */
const STREAM_CACHE_MAX = 500;

/** Insertion-ordered FIFO eviction: the oldest entry is the least likely to still be polled. */
function evictOldest(cache: Map<string, unknown>): void {
  if (cache.size < STREAM_CACHE_MAX) return;
  const oldest = cache.keys().next();
  if (!oldest.done) cache.delete(oldest.value);
}

let cached: CloudWatchLogsClient | undefined;
function client(): CloudWatchLogsClient {
  cached ??= new CloudWatchLogsClient({});
  return cached;
}

/** Test hook: inject a stub client (kept out of the Lambda's hot path). */
export function _setClient(stub: Pick<CloudWatchLogsClient, 'send'> | undefined): void {
  cached = stub as CloudWatchLogsClient | undefined;
  // A different client is a different world: resolved names from the previous one are void.
  streamNameCache.clear();
  streamMissCache.clear();
}

/**
 * Whether a stream belongs to a microVM.
 *
 * Position-agnostic on purpose. The observed name is
 * `2026/08/03[10.0]microvm-98c2f28c-…` (id last), but the id is a UUID-shaped token that
 * cannot occur inside an unrelated stream's name, so containment is both sufficient and
 * immune to the service moving the date/version decoration around.
 */
export function streamBelongsTo(streamName: string, microvmId: string): boolean {
  return streamName.includes(microvmId);
}

/** `YYYY/MM/DD` in UTC — the date component the service stamps onto the stream name. */
function utcDatePrefix(at: Date): string {
  return at.toISOString().slice(0, 10).replace(/-/g, '/');
}

/**
 * Date prefixes worth trying for a run queued at `runCreatedAt`: the queue date and the
 * next one, since a VM queued near midnight UTC launches on the following day.
 */
function datePrefixes(runCreatedAt: string | undefined): string[] {
  if (!runCreatedAt) return [];
  const at = new Date(runCreatedAt);
  if (Number.isNaN(at.getTime())) return [];
  const next = new Date(at.getTime() + 24 * 60 * 60 * 1000);
  return [utcDatePrefix(at), utcDatePrefix(next)];
}

/**
 * Every name the launched VM's stream can have. The date is the VM's start, which is close to
 * `launchedAt` but may be on the other side of midnight UTC, hence an hour either way.
 */
function exactStreamNames(microvmId: string, launch: VmLaunch | undefined): string[] {
  const at = launch ? Date.parse(launch.launchedAt) : NaN;
  if (!launch || Number.isNaN(at)) return [];
  const hour = 60 * 60 * 1000;
  const dates = new Set([at - hour, at + hour].map((ms) => utcDatePrefix(new Date(ms))));
  return [...dates].map((date) => `${date}[${launch.imageVersion}]${microvmId}`);
}

/** Whether a stream with exactly this name exists. Names sort, so it is first under its prefix. */
async function streamExists(logGroupName: string, name: string): Promise<boolean> {
  const res = await client().send(
    new DescribeLogStreamsCommand({ logGroupName, logStreamNamePrefix: name, limit: 1 }),
  );
  return res.logStreams?.[0]?.logStreamName === name;
}

/** Outcome of one scan tier: what it found, and whether it ran out of budget doing so. */
interface ScanResult {
  found?: string;
  /** True when the scan reached the end of its listing — a miss here is authoritative. */
  exhausted: boolean;
  /**
   * Whether the scan saw ANY stream at all.
   *
   * An exhausted date-prefix scan only proves the stream does not exist if that date
   * namespace is real. A prefix that lists nothing is equally consistent with "no VM wrote
   * on this date" and "the service no longer stamps the date the way we assume", and the
   * second is the case the recency fallback exists to survive.
   */
  sawStreams: boolean;
  /** Describe calls spent, so the caller can debit one shared budget across tiers. */
  spent: number;
}

/**
 * Walk one scan until it matches, runs out of streams, or runs out of `budget` calls.
 *
 * `exhausted` is the load-bearing part: a scan that listed every stream under its prefix and
 * found nothing proves the stream does not exist, which lets the caller skip the fallback
 * tier entirely. That is what keeps the ordinary "VM has not written yet" poll at two
 * describes instead of a whole-group scan.
 */
async function scanForStream(
  input: { logGroupName: string; logStreamNamePrefix?: string; orderByLastEventTime?: boolean },
  microvmId: string,
  budget: number,
): Promise<ScanResult> {
  let nextToken: string | undefined;
  let spent = 0;
  let sawStreams = false;
  while (spent < budget) {
    const res = await client().send(
      new DescribeLogStreamsCommand({
        logGroupName: input.logGroupName,
        limit: STREAM_PAGE_SIZE,
        ...(input.logStreamNamePrefix ? { logStreamNamePrefix: input.logStreamNamePrefix } : {}),
        // CloudWatch forbids combining `orderBy: LastEventTime` with a name prefix, so the
        // recency ordering is only available on the unbounded fallback scan — where it is
        // what makes the scan useful: a live run's stream is the most recently written.
        ...(input.orderByLastEventTime ? { orderBy: 'LastEventTime' as const, descending: true } : {}),
        ...(nextToken ? { nextToken } : {}),
      }),
    );
    spent++;
    const streams = res.logStreams ?? [];
    if (streams.length > 0) sawStreams = true;
    const hit = streams.find(
      (s: LogStream) => s.logStreamName && streamBelongsTo(s.logStreamName, microvmId),
    );
    if (hit?.logStreamName)
      return { found: hit.logStreamName, exhausted: false, sawStreams, spent };
    nextToken = res.nextToken;
    if (!nextToken) return { exhausted: true, sawStreams, spent };
  }
  // Budget spent with pages still unread: the miss is inconclusive, not authoritative.
  return { exhausted: false, sawStreams, spent };
}

/**
 * Resolve a microVM's exact log stream name, or `undefined` when it has none yet.
 *
 * A row with launch facts gives the full name, so that is looked up first: one call, or two near
 * midnight UTC, however many streams the group holds.
 *
 * Otherwise two tiers, sharing one describe budget: date-bounded prefix scans (cheap, exact for any
 * run whose queue date is known), then a recency-ordered scan of the group as a self-healing
 * fallback for rows with no/garbled `createdAt` or a stream stamped with an unexpected date.
 *
 * The fallback runs only when the date tiers could not rule the stream out: no usable date, a
 * scan truncated by the budget, or a date namespace that listed no streams at all (which is
 * what a changed name format looks like from here). Once EVERY date prefix has been listed to
 * its end and at least one of them was a real, populated namespace, the miss is final —
 * scanning the whole group would only re-answer the same question at cost.
 */
export async function resolveLogStreamName(
  logGroupName: string,
  microvmId: string,
  runCreatedAt?: string,
  launch?: VmLaunch,
): Promise<string | undefined> {
  const key = `${logGroupName}\u0000${microvmId}`;
  const hit = streamNameCache.get(key);
  if (hit) return hit;
  const missUntil = streamMissCache.get(key);
  if (missUntil !== undefined && Date.now() < missUntil) return undefined;
  streamMissCache.delete(key);

  let found: string | undefined;
  const names = exactStreamNames(microvmId, launch);
  for (const name of names) {
    if (await streamExists(logGroupName, name)) {
      found = name;
      break;
    }
  }
  let budget = names.length ? STREAM_BACKSTOP_BUDGET : STREAM_SCAN_BUDGET;
  const prefixes = found ? [] : datePrefixes(runCreatedAt);
  // A miss is authoritative only if EVERY date tier listed itself out (`exhausted`) and at
  // least one of them was a populated namespace. Conjunction, not last-wins: a truncated
  // early prefix is not un-truncated by a later empty one.
  let allExhausted = prefixes.length > 0;
  let sawStreams = false;
  // Hold the fallback's pages back from the date tiers, or a busy queue date spends the whole
  // budget and the fallback is skipped for lack of calls in precisely the case it is for.
  const dateBudget = prefixes.length > 0 ? budget - STREAM_FALLBACK_RESERVE : 0;
  let dateSpent = 0;
  for (const [i, prefix] of prefixes.entries()) {
    // Reserve one call for each prefix still to come, so a busy queue date cannot starve the
    // next-day scan — that is the only tier that can find a VM launched across midnight UTC.
    const reserve = prefixes.length - 1 - i;
    const scan = await scanForStream(
      { logGroupName, logStreamNamePrefix: prefix },
      microvmId,
      Math.max(1, dateBudget - dateSpent - reserve),
    );
    budget -= scan.spent;
    dateSpent += scan.spent;
    allExhausted &&= scan.exhausted;
    sawStreams ||= scan.sawStreams;
    if (scan.found) {
      found = scan.found;
      break;
    }
  }
  const ruledOut = allExhausted && sawStreams;
  if (!found && !ruledOut && budget > 0) {
    const scan = await scanForStream(
      { logGroupName, orderByLastEventTime: true },
      microvmId,
      budget,
    );
    found = scan.found;
  }

  if (!found) {
    evictOldest(streamMissCache);
    streamMissCache.set(key, Date.now() + STREAM_MISS_TTL_MS);
    return undefined;
  }

  evictOldest(streamNameCache);
  streamNameCache.set(key, found);
  return found;
}

/**
 * Fetch one page of a run's logs.
 *
 * A missing log group (nothing has ever logged in this env), a run with no VM yet, and a VM
 * that has not written yet are all **normal** states, not errors — they return an empty
 * `pending` page so the UI renders "waiting for logs" instead of an error toast.
 */
export async function fetchRunLogs(input: FetchLogsInput): Promise<LogPage> {
  if (!input.microvmId) return { events: [], pending: true };

  try {
    const stream = await resolveLogStreamName(
      input.logGroupName,
      input.microvmId,
      input.runCreatedAt,
      input.launch,
    );
    // No stream for this VM: it has not booted far enough to write, or the stream aged out.
    // Either way there is nothing to read and nothing to page — say so instead of handing
    // the UI an empty page it would render as "caught up".
    if (!stream) return { events: [], pending: true };

    const res = await client().send(
      new FilterLogEventsCommand({
        logGroupName: input.logGroupName,
        // Exact name, NOT a prefix: the id is a suffix of the stream name (ADR-048).
        logStreamNames: [stream],
        limit: input.limit ?? DEFAULT_LIMIT,
        // A token already encodes the window it was issued for — mixing in startTime would
        // contradict it, so the two are mutually exclusive.
        ...(input.nextToken
          ? { nextToken: input.nextToken }
          : input.startTime !== undefined
            ? { startTime: input.startTime }
            : {}),
      }),
    );
    const events = (res.events ?? []).map((e) => ({
      timestamp: e.timestamp ?? 0,
      message: e.message ?? '',
      stream: e.logStreamName ?? stream,
    }));
    return { events, nextToken: res.nextToken, pending: false, logStream: stream };
  } catch (err) {
    if ((err as { name?: string }).name === 'ResourceNotFoundException') {
      return { events: [], pending: true };
    }
    throw err;
  }
}
