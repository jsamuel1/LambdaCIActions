import { LambdaClient } from '@aws-sdk/client-lambda';
import type { RunHookPayload } from './types.js';

/**
 * microVM launch wrapper (ADR-012, corrected for the GA `lambda-microvms` API 2025-09-09).
 *
 * The Lambda microVM control plane is a DISTINCT service — `@aws-sdk/client-lambda-microvms`
 * (CLI: `aws lambda-microvms ...`), NOT the base `lambda` service. Commands: RunMicrovm,
 * ListMicrovms, TerminateMicrovm, GetMicrovm. We call them through the client's generic
 * command pipeline and keep the request/response shapes local, so a single file owns the
 * dependency on the microVM API surface.
 *
 * IMPORTANT (correction vs the pre-GA design): the real API does NOT support tagging a
 * microVM at launch — `RunMicrovm` has no `tags`, `ListMicrovms` items carry no tags, and
 * microVMs are not a taggable resource. So we CANNOT tag `lca:run=<runId>` on the VM and
 * cannot filter/reconcile by tag. The run↔microVM mapping is instead persisted in the run
 * store (the provision handler stamps `microvmId` on the run record); the Reaper correlates
 * live VM ids against that stored mapping. IAM isolation likewise cannot use
 * aws:RequestTag/ResourceTag on the VM (see ADR-015).
 *
 * Launch is fire-and-forget: we hand the JIT config to the `/run` hook via runHookPayload
 * and rely on the `workflow_job` status webhook + the Reaper for lifecycle, rather than
 * health-checking the per-VM endpoint (which would need a CreateMicrovmAuthToken JWE).
 */

const RUN_HOOK_PAYLOAD_MAX = 4096; // GA lambda-microvms hard cap (service model), NOT 16KB

export interface LaunchParams {
  imageArn: string;
  runId: number;
  jobId: number;
  payload: RunHookPayload;
  executionRoleArn?: string;
  /** CloudWatch log group for the VM's runtime output (run-hook + runner). Without this
   *  a failed boot/job is a black box — always set in production (ADR-016). */
  logGroup?: string;
  /** Optional auto-suspend policy; single-use runners generally omit this (run once, terminate). */
  idlePolicy?: {
    maxIdleDurationSeconds: number;
    suspendedDurationSeconds: number;
    autoResumeEnabled: boolean;
  };
  /** Optional hard cap on total VM lifetime, seconds. */
  maximumDurationInSeconds?: number;
  /**
   * RunMicrovm idempotency token. A retry with the same token + input returns the VM the first call
   * created instead of creating a second one — which is how a caller whose launch response was lost
   * learns the id of the VM it must terminate.
   */
  clientToken?: string;
}

export interface LaunchResult {
  microvmId: string;
  state: string;
  endpoint: string;
  /** Image version the VM runs; part of its log stream name (ADR-048). */
  imageVersion?: string;
}

/** A live microVM as returned by ListMicrovms — id + state + start time ONLY (no tags/runId). */
export interface LiveMicroVM {
  microvmId: string;
  state: string;
  imageArn?: string;
  /** Epoch ms the VM started, from `startedAt`. */
  startedAt?: number;
}

/**
 * States in which a listed microVM is GONE — no longer (and never again) serving anything.
 *
 * `ListMicrovms` keeps terminated VMs visible for a while, so the raw listing is NOT "the live
 * fleet". Treating those entries as live had two consequences (ADR-063): the Reaper re-"terminated"
 * every TERMINATED-but-still-listed over-cap VM on every sweep (noise, and a wasted API call per VM
 * per 5 minutes), and — worse — orphan detection and the queue reconciler both read "this run's VM
 * id is in the live set" as "its VM is alive", postponing recovery until the entry aged out of the
 * listing.
 *
 * `TERMINATING` counts as gone for the same reason on both read sides: it cannot take or continue a
 * job, and terminating it again buys nothing. Unknown states stay LIVE (fail safe: never declare a
 * VM dead on a state we do not recognize).
 */
const GONE_MICROVM_STATES: ReadonlySet<string> = new Set(['TERMINATED', 'TERMINATING']);

/** Whether a listed microVM should be treated as part of the live fleet. */
export function isLiveMicroVM(vm: Pick<LiveMicroVM, 'state'>): boolean {
  return !GONE_MICROVM_STATES.has(vm.state);
}

/**
 * Minimal structural type for the SDK command constructor so we don't hard-depend on an
 * export that may not exist at compile time. At runtime we resolve the real command from
 * the installed SDK; the cast is contained here.
 */
type CommandCtor = new (input: Record<string, unknown>) => object;

async function loadCommand(name: string): Promise<CommandCtor> {
  // The microVM commands live in a SEPARATE SDK package. Dynamic import keeps a missing
  // package/export from breaking module load; we fail loudly only when the operation is
  // actually attempted against an SDK that lacks microVM support.
  const mod = (await import('@aws-sdk/client-lambda-microvms')) as Record<string, unknown>;
  const ctor = mod[name] as CommandCtor | undefined;
  if (!ctor) {
    throw new Error(
      `@aws-sdk/client-lambda-microvms is missing ${name}; install/upgrade the microVM SDK (API 2025-09-09, ADR-012/015)`,
    );
  }
  return ctor;
}

export async function launchMicroVM(
  client: LambdaClient,
  params: LaunchParams,
  signal?: AbortSignal,
): Promise<LaunchResult> {
  const payloadJson = JSON.stringify(params.payload);
  const payloadBytes = Buffer.byteLength(payloadJson, 'utf8');
  // The payload is now just a small reference (the JIT config lives in DynamoDB, ADR-016),
  // so it fits the 4 KB cap trivially. Keep the guard + a size log as a safety net against
  // an accidentally-oversized ref payload.
  console.log(
    JSON.stringify({
      msg: 'run-hook payload size',
      totalBytes: payloadBytes,
      cap: RUN_HOOK_PAYLOAD_MAX,
      runId: params.runId,
    }),
  );
  if (payloadBytes > RUN_HOOK_PAYLOAD_MAX) {
    throw new Error(
      `run-hook payload ${payloadBytes} bytes exceeds ${RUN_HOOK_PAYLOAD_MAX}-byte cap (ADR-016)`,
    );
  }

  const RunMicrovmCommand = await loadCommand('RunMicrovmCommand');
  const input: Record<string, unknown> = {
    imageIdentifier: params.imageArn,
    runHookPayload: payloadJson,
  };
  if (params.executionRoleArn) input.executionRoleArn = params.executionRoleArn;
  if (params.logGroup) input.logging = { cloudWatch: { logGroup: params.logGroup } };
  if (params.idlePolicy) input.idlePolicy = params.idlePolicy;
  if (params.maximumDurationInSeconds !== undefined) {
    input.maximumDurationInSeconds = params.maximumDurationInSeconds;
  }
  if (params.clientToken) input.clientToken = params.clientToken;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = (await client.send(new RunMicrovmCommand(input) as any, {
    abortSignal: signal,
  })) as {
    microvmId?: string;
    state?: string;
    endpoint?: string;
    imageVersion?: string;
  };
  if (!res.microvmId) throw new Error('RunMicrovm returned no microvmId');
  return {
    microvmId: res.microvmId,
    state: res.state ?? 'PENDING',
    endpoint: res.endpoint ?? '',
    ...(res.imageVersion ? { imageVersion: res.imageVersion } : {}),
  };
}

/**
 * List live microVMs for the Reaper (spec 02 § Reaping). The GA API cannot filter by tag,
 * so this lists ALL microVMs in the account/region (optionally scoped by image ARN) and
 * returns a normalized id/state/startedAt shape. The Reaper correlates these ids against
 * the run store's persisted `microvmId` — the run store, not a VM tag, is the source of
 * truth for which run a VM belongs to.
 */
export async function listMicroVMs(
  client: LambdaClient,
  opts: { imageIdentifier?: string; signal?: AbortSignal } = {},
): Promise<LiveMicroVM[]> {
  const ListMicrovmsCommand = await loadCommand('ListMicrovmsCommand');
  const out: LiveMicroVM[] = [];
  let nextToken: string | undefined;

  do {
    const input: Record<string, unknown> = {};
    if (opts.imageIdentifier) input.imageIdentifier = opts.imageIdentifier;
    if (nextToken) input.nextToken = nextToken;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await client.send(new ListMicrovmsCommand(input) as any, {
      abortSignal: opts.signal,
    })) as {
      items?: RawMicroVM[];
      nextToken?: string;
    };
    for (const vm of res.items ?? []) out.push(normalizeMicroVM(vm));
    nextToken = res.nextToken;
  } while (nextToken);

  return out;
}

/**
 * Terminate a microVM by id (spec 02 teardown). Best-effort: a VM that already
 * self-terminated may error — the caller treats that as success.
 */
export async function terminateMicroVM(
  client: LambdaClient,
  microvmId: string,
  signal?: AbortSignal,
): Promise<void> {
  const TerminateMicrovmCommand = await loadCommand('TerminateMicrovmCommand');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await client.send(new TerminateMicrovmCommand({ microvmIdentifier: microvmId } as any) as any, {
    abortSignal: signal,
  });
}

interface RawMicroVM {
  microvmId?: string;
  state?: string;
  imageArn?: string;
  startedAt?: string | number | Date;
}

/**
 * States in which a microVM image can actually serve `RunMicrovm` (service model 2025-09-09:
 * `CREATING | CREATED | CREATE_FAILED | UPDATING | UPDATED | UPDATE_FAILED | DELETING |
 * DELETE_FAILED | DELETED`).
 *
 * `UPDATED` is the state a rebuilt image lands in, so it is as usable as `CREATED` — omitting it
 * would report every rebuilt flavor as broken.
 */
const USABLE_IMAGE_STATES: ReadonlySet<string> = new Set(['CREATED', 'UPDATED']);

/** What a probe learned about one image. */
export interface MicroVMImageState {
  /** True when the image exists AND is in a state that can serve a launch. */
  usable: boolean;
  /** Service-reported state, or `ABSENT` when the ARN resolves to nothing. */
  state: string;
  /** The image's own ARN as the service reports it (echoing back what we asked for). */
  imageArn?: string;
  /** Newest version that successfully built, when the service reports one. */
  latestActiveImageVersion?: string;
  /** Newest failed version — the actionable half of a `CREATE_FAILED`/`UPDATE_FAILED`. */
  latestFailedImageVersion?: string;
  /** Populated when the probe itself failed (not a verdict about the image). */
  error?: string;
}

/**
 * Probe one microVM image: does this ARN resolve to a real image, and is it launchable?
 *
 * **No production caller yet** (ADR-041). This is scaffolding for the deferred smoke-validator λ,
 * and is stated here so nobody reads its existence as deployed image verification: `staticGate`
 * ACCEPTS a `MicroVMImageState` but never produces one, and its only current caller is the no-write
 * preview endpoint, which deliberately passes no image. The flavor reconcile/drift report derives
 * image state separately. It is tested directly against all three of its outcomes so the contract
 * holds when the λ lands.
 *
 * It lives here, rather than in either intended consumer, because both need exactly this and ONE
 * derivation is the point: a CLI and a console health item that each decided separately what
 * "usable" means would eventually disagree about the same image. The intended consumers are:
 *   - the ADR-041 static gate, which must refuse to smoke-test an ARN that resolves to nothing
 *     (`imageAvailability()` in the Mgmt API only proves an SSM PARAMETER exists — a parameter
 *     holding a stale ARN reports the flavor as available while every launch fails);
 *   - the operator-facing flavor reconcile/drift report, which needs "real image state" as a
 *     column distinct from "ARN param present".
 *
 * Never throws. A missing image is a VERDICT (`usable: false`, `state: 'ABSENT'`); a probe that
 * could not run (throttle, permissions, SDK gap) is reported with `error` set and `usable: false`,
 * so a caller can tell "this image is broken" from "I could not find out" — collapsing those two
 * would let a transient throttle mark an operator's working image permanently invalid.
 */
export async function getMicroVMImageState(
  client: LambdaClient,
  imageArn: string,
  signal?: AbortSignal,
): Promise<MicroVMImageState> {
  let GetMicrovmImageCommand: CommandCtor;
  try {
    GetMicrovmImageCommand = await loadCommand('GetMicrovmImageCommand');
  } catch (err) {
    return { usable: false, state: 'UNKNOWN', error: errText(err) };
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await client.send(
      new GetMicrovmImageCommand({ imageIdentifier: imageArn }) as any,
      { abortSignal: signal },
    )) as {
      imageArn?: string;
      state?: string;
      latestActiveImageVersion?: string;
      latestFailedImageVersion?: string;
    };
    const state = res.state ?? 'UNKNOWN';
    return {
      usable: USABLE_IMAGE_STATES.has(state),
      state,
      imageArn: res.imageArn,
      latestActiveImageVersion: res.latestActiveImageVersion,
      latestFailedImageVersion: res.latestFailedImageVersion,
    };
  } catch (err) {
    const name = (err as { name?: string }).name;
    // A definitive "no such image" is an ANSWER, not a probe failure: the ARN is wrong or the
    // image was deleted, and the static gate should fail the flavor loudly on it.
    if (name === 'ResourceNotFoundException') return { usable: false, state: 'ABSENT' };
    // AccessDenied is also a real answer to the question the ADR-041 gate actually asks — "is
    // this image readable by our role?" — but it is reported with `error` so the operator sees
    // that the problem is a grant rather than a broken build.
    return { usable: false, state: name === 'AccessDeniedException' ? 'FORBIDDEN' : 'UNKNOWN', error: errText(err) };
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether a failed RunMicrovm DEFINITIVELY created nothing: the service answered with a client
 * error (4xx — validation, quota, throttle, access). Anything else (a timeout, an abort, a dropped
 * connection, a 5xx) is ambiguous: the VM may exist and its response may simply never have arrived.
 */
export function isDefinitiveLaunchRejection(err: unknown): boolean {
  const e = err as { $fault?: string; $metadata?: { httpStatusCode?: number }; name?: string };
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return false;
  const status = e?.$metadata?.httpStatusCode;
  if (typeof status === 'number') return status >= 400 && status < 500;
  return e?.$fault === 'client';
}

function normalizeMicroVM(vm: RawMicroVM): LiveMicroVM {
  let startedAt: number | undefined;
  const s = vm.startedAt;
  if (s instanceof Date) startedAt = s.getTime();
  else if (typeof s === 'number') startedAt = s;
  else if (typeof s === 'string') {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) startedAt = t;
  }
  return {
    microvmId: vm.microvmId as string,
    state: vm.state ?? 'UNKNOWN',
    imageArn: vm.imageArn,
    startedAt,
  };
}
