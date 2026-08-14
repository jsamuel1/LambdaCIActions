import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { getParam } from '../shared/ssm.js';
import { verifySignature } from '../shared/hmac.js';
import { toProvisionRequest, dedupeKey, isRepoOptedOut } from './filter.js';
import { decideClaim, unreachableRunnerGroup } from './adopt.js';
import { planInstallation } from './install-filter.js';
import { matchJobAnalysis } from './job-match.js';
import {
  pushTouchesWorkflows,
  pushToDiscoveryRequest,
  installationToDiscoveryRequests,
} from '../discover/filter.js';
import { putQueuedRun, transitionRun, getRun, attributeMicrovmToRun, releaseReassignedRun } from '../shared/run-store.js';
import { classifyAssignment } from '../shared/runner-name.js';
import { planAttributionRepair } from './attribution.js';
import { emitMetrics } from '../shared/metrics.js';
import { recordRefusal } from '../shared/refusal-store.js';
import {
  classifyRefusal,
  sampleRefusalLog,
  REFUSAL_LOG_SAMPLE_RATE,
  type RefusalInput,
} from './refusal.js';
import { listWorkflowAnalyses } from '../shared/workflow-store.js';
import { listCustomFlavors, routableCustomFlavors, type CustomFlavorRecord } from '../shared/flavor-store.js';
import { isCustomFlavorLabel } from '../shared/flavor-catalog.js';
import {
  upsertInstallation,
  setInstallationFlags,
  enableRepo,
  disableRepo,
  getRepo,
} from '../shared/install-store.js';
import { recordWebhookDelivery, recordWebhookRejection } from '../shared/config-store.js';
import type {
  WorkflowJobEvent,
  InstallationEvent,
  PushEvent,
  DiscoveryRequest,
  RepoMode,
  RunStatus,
} from '../shared/types.js';

/**
 * Ingest λ — API Gateway `POST /webhook` handler (spec 01 webhook handling).
 *
 * 1. Verify `X-Hub-Signature-256` HMAC over the RAW body (constant-time).
 * 2. Branch on `X-GitHub-Event`. For `workflow_job` + `queued`, the claim decision combines
 *    the repo's onboarding mode with the job's labels (`label` → explicit LCA label only;
 *    `adopt` → standard `ubuntu-*` labels too, M5/ADR-030), then compat-gates against the
 *    stored workflow analysis (block ⇒ don't claim, spec 03) → enqueues a provisioning
 *    request onto SQS. `push` touching `.github/workflows/**` and installation repo grants
 *    → enqueue discovery scans (M3-S4). Everything else acks fast.
 * 3. Always return 2xx quickly so GitHub's delivery never times out; real work is async.
 *
 * Env: WEBHOOK_SECRET_PARAM, RUNNER_LABELS_PARAM, QUEUE_URL, DISCOVERY_QUEUE_URL,
 *      TABLE_NAME.
 */

const sqs = new SQSClient({});

const WEBHOOK_SECRET_PARAM = process.env.WEBHOOK_SECRET_PARAM!;
const RUNNER_LABELS_PARAM = process.env.RUNNER_LABELS_PARAM!;

/**
 * Cache TTL for the claimed-label config, deliberately much shorter than `getParam`'s 5-minute
 * default (ADR-034).
 *
 * A label change from the Settings screen is presented as taking effect on the very NEXT
 * `workflow_job` delivery — that is what the mandatory impact preview describes, and the whole
 * point of previewing which jobs move. With the default TTL a warm container would keep claiming
 * against the PREVIOUS label set for up to 5 minutes: jobs the operator just stopped claiming
 * would still be provisioned here, and jobs they just adopted would still go to GitHub-hosted,
 * with nothing on the screen saying so. There is no recovery signal to trigger a re-read from (an
 * unclaimed job simply runs elsewhere), so the bound has to be the TTL itself. Labels are a
 * non-secret String, so the cost is one extra `GetParameter` per container per 30 s on the
 * webhook path.
 */
export const RUNNER_LABELS_TTL_MS = 30_000;

/**
 * Cache TTL for the webhook secret, likewise far below `getParam`'s 5-minute default (ADR-034).
 *
 * `verifyWithRotation` below recovers from a rotation faster than any TTL by re-reading when a
 * signature fails to verify — but that trigger must NOT be the only bound, because the thing
 * that trips it is a request on a PUBLIC endpoint. The re-read is rate-limited per container
 * (`SECRET_RECHECK_MS`) so an anonymous flood cannot drive an SSM call per delivery, and that
 * rate limit is exactly what an attacker can consume: posting junk with a well-formed
 * `sha256=` prefix every 30 s keeps the window spent, so GitHub's real delivery arrives, fails
 * against the stale cached secret, finds the re-read throttled, and is rejected 401. GitHub does
 * not retry a delivery that failed verification, so those `workflow_job` events are lost, not
 * delayed — for as long as the cache holds.
 *
 * Making the TTL itself the bound removes that dependency: worst-case staleness is 30 s whether
 * or not the recovery signal ever fires. Same cost as the label read it sits beside — one
 * `GetParameter` per container per 30 s — since both are read on the same path.
 */
export const WEBHOOK_SECRET_TTL_MS = 30_000;
const QUEUE_URL = process.env.QUEUE_URL!;
const DISCOVERY_QUEUE_URL = process.env.DISCOVERY_QUEUE_URL;
/** Deployment environment, the one always-present metric dimension (ADR-032). */
const LCA_ENV = process.env.LCA_ENV ?? 'dev';

function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  // API GW may base64-encode the body; verify HMAC over the exact bytes GitHub sent.
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
    : event.body ?? '';

  const headers = event.headers ?? {};
  const signature = headers['x-hub-signature-256'] ?? headers['X-Hub-Signature-256'];
  const ghEvent = headers['x-github-event'] ?? headers['X-GitHub-Event'];

  const secret = await getParam(WEBHOOK_SECRET_PARAM, WEBHOOK_SECRET_TTL_MS);
  const verified = await verifyWithRotation(rawBody, signature, secret, () =>
    getParam(WEBHOOK_SECRET_PARAM, 0),
  );
  if (!verified) {
    // Record the rejection (best-effort): GitHub reaching us with a signature we can't
    // verify is the signature of a half-finished secret rotation, and the Settings screen
    // must be able to distinguish it from silence (spec 04 § webhook health).
    //
    // ONLY for a request that plausibly IS a GitHub delivery. `/webhook` is public and
    // unauthenticated, so recording every rejection would let any stranger (or an ordinary
    // internet scanner) drive the Settings badge to `degraded` and publish "the webhook secret
    // at GitHub does not match the stored one" — a specific, actionable, and false diagnosis on
    // the one screen whose whole purpose is that a badge means something. Unsigned junk is
    // still refused 401; it just isn't evidence about our credentials.
    if (looksLikeGithubDelivery(signature, ghEvent)) {
      await recordWebhookRejection().catch((err) =>
        console.error(JSON.stringify({ msg: 'webhook rejection heartbeat failed', error: errMsg(err) })),
      );
    }
    return json(401, { error: 'invalid signature' });
  }

  // Delivery heartbeat (spec 04 § webhook health): real evidence that GitHub is delivering
  // to THIS environment, recorded for every verified delivery regardless of event type.
  // One fixed-key UpdateItem, and best-effort — a failed heartbeat must never drop a webhook.
  //
  // NOT awaited before the claim decision: Ingest must ack GitHub fast (a slow ack means
  // redelivery), and this write is diagnostics. It is awaited at the END of the request via
  // `heartbeat`, so the Lambda is not frozen mid-write, but it never sits in front of the
  // enqueue latency.
  const heartbeat = recordWebhookDelivery({
    event: ghEvent ?? 'unknown',
    deliveryId: headers['x-github-delivery'] ?? headers['X-GitHub-Delivery'],
  }).catch((err) =>
    console.error(JSON.stringify({ msg: 'webhook heartbeat failed', error: errMsg(err) })),
  );

  try {
    return await dispatch(rawBody, ghEvent);
  } finally {
    await heartbeat;
  }
}

/**
 * At most one uncached secret re-read per container per window. `/webhook` is public and the
 * signature check is what rejects an anonymous caller, so an unthrottled re-read would let
 * anyone drive an SSM `GetParameter` per request.
 *
 * Because it is rate-limited, it is a FAST PATH and not the staleness bound: an anonymous
 * caller can spend the window on junk (see `WEBHOOK_SECRET_TTL_MS`, which is the real bound).
 */
const SECRET_RECHECK_MS = 30_000;
let lastSecretRecheck = 0;

/**
 * Verify a delivery, tolerating an in-flight webhook-secret rotation (ADR-034).
 *
 * `getParam` caches the secret for `WEBHOOK_SECRET_TTL_MS`, so a WARM container can keep verifying
 * against the PREVIOUS secret for up to that long after a relink rotated it — while GitHub already
 * signs with the new one. GitHub does NOT retry a delivery that failed verification, so every
 * `workflow_job` in that window would be silently lost. One bounded uncached re-read collapses the
 * window to the FIRST failing delivery instead of waiting out the TTL.
 *
 * Note what the re-read does NOT do: it goes through `getParam(name, 0)`, which stores its result
 * with `expires: now + 0` — an already-expired entry — so it leaves no warm cache behind. The next
 * delivery therefore pays one fresh `GetParameter` and verifies against the rotated secret on its
 * first attempt; it is that fresh read, not a warmed cache, that makes the recovery stick. Cost is
 * one extra uncached read per rotation recovery, on a path where read cost is the reason the
 * re-read is throttled at all. Pinned by `test/ingest-secret-rotation.test.mjs`.
 *
 * This is an optimization on top of the TTL, not the guarantee: the re-read is rate-bounded, and
 * an anonymous caller posting junk with a well-formed `sha256=` prefix can hold that window spent.
 * The TTL is what makes recovery unconditional.
 *
 * Guards, in order: an absent/malformed signature never triggers a re-read (nothing to rotate
 * toward), the re-read is rate-bounded per container, a read fault degrades to rejection rather
 * than a 5xx, and an unchanged value short-circuits. Exported for tests — `readFresh` is the
 * uncached-read seam.
 */
export async function verifyWithRotation(
  rawBody: string,
  signature: string | undefined,
  cachedSecret: string,
  readFresh: () => Promise<string>,
  now = Date.now(),
): Promise<boolean> {
  if (verifySignature(rawBody, signature, cachedSecret)) return true;
  // Only a well-formed signature is worth a re-read; `verifySignature` requires the `sha256=`
  // prefix, so mirror that check rather than spending a read on arbitrary junk.
  if (!signature || !signature.startsWith('sha256=')) return false;
  if (now - lastSecretRecheck < SECRET_RECHECK_MS) return false;
  lastSecretRecheck = now;
  let fresh: string;
  try {
    fresh = await readFresh();
  } catch (err) {
    console.error(JSON.stringify({ msg: 'webhook secret re-read failed', error: errMsg(err) }));
    return false;
  }
  if (fresh === cachedSecret) return false;
  return verifySignature(rawBody, signature, fresh);
}

/** Test hook: reset the re-read throttle. */
export function _resetSecretRecheck(): void {
  lastSecretRecheck = 0;
}

/**
 * Whether a refused request is plausibly a real GitHub delivery, and therefore evidence worth
 * recording on the Settings screen (spec 04 § webhook health).
 *
 * The rejection heartbeat exists to make ONE symptom visible: GitHub is reaching us but its
 * signature no longer verifies — a half-finished webhook-secret rotation. That symptom requires
 * a delivery that carries both of GitHub's markers: a well-formed `sha256=` signature and an
 * event name. Anything else (an empty probe, a scanner, a hand-rolled POST) proves nothing about
 * our credentials, and counting it would let an anonymous caller publish a false credential
 * diagnosis — the same public-endpoint reasoning that rate-bounds the write itself
 * (`recordWebhookRejection`) and the secret re-read (`SECRET_RECHECK_MS`).
 *
 * Deliberately NOT a stronger check: nothing available here can prove the sender is GitHub (that
 * is what the HMAC does, and it just failed). This only filters out traffic that never even
 * claimed to be a delivery.
 */
export function looksLikeGithubDelivery(
  signature: string | undefined,
  ghEvent: string | undefined,
): boolean {
  if (!signature || !signature.startsWith('sha256=')) return false;
  return Boolean(ghEvent && ghEvent.trim().length > 0);
}

/**
 * Augment the environment-scoped claim allowlist with this INSTALLATION's routable custom labels
 * (ADR-040/041).
 *
 * Extracted and exported because this is a safety boundary with three independent properties that
 * are worth pinning by test rather than by reading: the read is skipped entirely when the job names
 * no custom label, only `valid` flavors contribute a label, and a store fault fails CLOSED.
 *
 * Custom labels are resolved here rather than added to `/lca/<env>/config/runner-labels` because
 * that parameter is environment-scoped: putting `lambda-ci-custom-gpu` in it would make
 * installation A's label claimable for installation B's jobs too. B's resolution would find no such
 * flavor and fall through to `base`, so B's job would be CLAIMED and silently run on the wrong
 * image — and a claimed job can no longer fall back to GitHub-hosted. Keeping the check
 * installation-scoped means a custom label is claimable exactly where it is resolvable.
 *
 * Cost is gated on the job actually carrying a custom label, a pure string test, so an installation
 * using only built-ins performs no extra I/O here (ADR-040) — `read: 'skipped'` reports that.
 *
 * Fails CLOSED, unlike the repo-config gate: on a store fault the allowlist is returned UNCHANGED,
 * so the job is not claimed and stays runnable on GitHub-hosted. The alternative — claiming a job
 * whose flavor we could not confirm — strands it, because participation removes the hosted fallback.
 */
export async function claimLabelsWithCustom(
  jobLabels: readonly string[],
  claimedLabels: string[],
  installationId: number,
  load: (id: number) => Promise<CustomFlavorRecord[]> = listCustomFlavors,
): Promise<{ labels: string[]; read: 'skipped' | 'ok' | 'degraded' }> {
  if (!jobLabels.some((l) => isCustomFlavorLabel(l))) {
    return { labels: claimedLabels, read: 'skipped' };
  }
  try {
    const custom = routableCustomFlavors(await load(installationId));
    console.log(
      JSON.stringify({
        msg: 'custom flavor labels resolved for claim',
        installationId,
        routable: custom.length,
      }),
    );
    return {
      labels: custom.length > 0 ? [...claimedLabels, ...custom.map((f) => f.label)] : claimedLabels,
      read: 'ok',
    };
  } catch (err) {
    console.error(
      JSON.stringify({
        msg: 'custom flavor lookup failed — custom label not claimable for this delivery',
        installationId,
        error: errMsg(err),
      }),
    );
    return { labels: claimedLabels, read: 'degraded' };
  }
}

/** Route a signature-verified delivery to its handler. */
async function dispatch(
  rawBody: string,
  ghEvent: string | undefined,
): Promise<APIGatewayProxyResultV2> {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json(400, { error: 'invalid JSON' });
  }

  if (ghEvent === 'workflow_job') {
    return handleWorkflowJob(payload as WorkflowJobEvent);
  }

  if (ghEvent === 'installation' || ghEvent === 'installation_repositories') {
    return handleInstallation(payload as InstallationEvent);
  }

  if (ghEvent === 'push') {
    return handlePush(payload as PushEvent);
  }

  // other events: acked fast.
  return json(202, { ok: true, ignored: ghEvent });
}

/** Enqueue one discovery scan (best-effort — a lost scan is recovered by the next push). */
async function enqueueDiscovery(req: DiscoveryRequest): Promise<void> {
  if (!DISCOVERY_QUEUE_URL) return; // discovery not wired in this env
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: DISCOVERY_QUEUE_URL,
      MessageBody: JSON.stringify(req),
    }),
  );
}

/** `push` touching `.github/workflows/**` → re-scan the repo (spec 03 § Discovery). */
async function handlePush(evt: PushEvent): Promise<APIGatewayProxyResultV2> {
  if (!pushTouchesWorkflows(evt)) {
    return json(202, { ok: true, ignored: 'push (no workflow changes)' });
  }
  const req = pushToDiscoveryRequest(evt);
  if (!req) return json(202, { ok: true, ignored: 'push (no installation)' });
  try {
    await enqueueDiscovery(req);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'discovery enqueue failed', error: errMsg(err) }));
  }
  return json(202, { ok: true, discovery: req.repoFullName });
}

async function handleWorkflowJob(
  wf: WorkflowJobEvent,
): Promise<APIGatewayProxyResultV2> {
  // Status webhooks (in_progress / completed) advance the run record; best-effort so a
  // failed DB write never fails the webhook (the Reaper backstops lost transitions).
  if (wf.action === 'in_progress' || wf.action === 'completed') {
    await handleStatusUpdate(wf);
    return json(202, { ok: true, status: wf.action });
  }

  // Only `queued` is a claim trigger. `waiting` (deployment-gate) jobs are not runnable yet;
  // GitHub re-delivers them as `queued` once approved.
  if (wf.action !== 'queued') {
    return json(202, { ok: true, claimed: false, ignored: wf.action });
  }

  const claimedLabels = (await getParam(RUNNER_LABELS_PARAM, RUNNER_LABELS_TTL_MS))
    .split(',')
    .map((l) => l.trim())
    .filter(Boolean);

  /**
   * Repo onboarding mode, read below. Declared here because the refusal emitter reports it: a
   * refusal that cannot say which mode was in force is not diagnosable (`no LCA label` means
   * something different in `label` and `adopt` mode).
   *
   * Fails OPEN on a lookup error, but "open" here means `label` mode (the safe default): a DDB
   * fault must never silently start intercepting a repo's `ubuntu-latest` jobs.
   */
  let repoMode: RepoMode | undefined;

  /**
   * Emit one refusal (ADR-050): a structured log line always, plus a durable row when the
   * refusal is actionable.
   *
   * Every `claimed: false` path funnels through here. Before this existed, `decideClaim`'s
   * rejection — the ONE refusal an operator actually hits, an `lambda-ci-*` label missing from
   * the live allowlist — returned its reason in a 202 body that GitHub discards and logged
   * nothing, while its three sibling branches all logged. Eight PRs queued for ~7 h with no
   * error in the console, the run list, or CloudWatch.
   *
   * Best-effort by construction: a store failure is logged and swallowed, because a webhook
   * that 5xx's makes GitHub retry a delivery whose CLAIM decision is already final.
   */
  async function refuse(
    gate: RefusalInput['gate'],
    reason: string,
    extra: { group?: string | null } = {},
  ): Promise<void> {
    const jobLabels = wf.workflow_job?.labels ?? [];
    const cls = classifyRefusal({
      gate,
      jobLabels,
      claimedLabels,
      mode: repoMode,
      reason,
      group: extra.group,
    });
    const line = {
      msg: `job not claimed — ${cls.code}`,
      level: cls.level,
      code: cls.code,
      actionable: cls.actionable,
      repo: wf.repository.full_name,
      repoId: wf.repository.id,
      runId: wf.workflow_job?.run_id,
      jobId: wf.workflow_job?.id,
      job: wf.workflow_job?.name,
      workflow: wf.workflow_job?.workflow_name ?? undefined,
      jobLabels,
      // The live allowlist snapshot: the other half of the diagnosis, and it changes over time,
      // so a log line without it cannot be re-read later to explain the decision.
      claimedLabels,
      lcaLabels: cls.lcaLabels,
      mode: repoMode ?? 'label',
      reason,
      ...(cls.fix ? { fix: cls.fix } : {}),
      ...(extra.group ? { group: extra.group } : {}),
    };
    if (cls.actionable) {
      console.log(JSON.stringify(line));
    } else {
      // The noise lane is SAMPLED, not merely tagged `level: 'debug'`.
      //
      // This function is reached by every `workflow_job.queued` delivery for every repo the App
      // can see, and an un-onboarded repo's `ubuntu-latest` jobs are its normal steady state. The
      // level field alone changes nothing: these Lambdas emit with `console.log`, so a `debug`
      // tag still lands in CloudWatch at the same volume and cost as the real misconfiguration it
      // is supposed to be distinguishable from — and burying the one actionable line under
      // thousands of expected ones is the failure ADR-050 exists to end.
      //
      // Kept rather than dropped because a sampled line still answers "is the webhook arriving at
      // all?", which is the first question when a repo appears inert. Sampled DETERMINISTICALLY on
      // the job id so a given job either logs or does not — a random draw would make the same job
      // appear and disappear across GitHub's webhook re-deliveries, which reads as a platform
      // fault while diagnosing one.
      if (sampleRefusalLog(wf.workflow_job?.id)) {
        console.log(JSON.stringify({ ...line, sampled: REFUSAL_LOG_SAMPLE_RATE }));
      }
    }
    if (!cls.actionable) return; // expected steady state — sampled, never stored
    try {
      await recordRefusal({
        repoId: wf.repository.id,
        repoFullName: wf.repository.full_name,
        installationId: wf.installation.id,
        runId: wf.workflow_job.run_id,
        jobId: wf.workflow_job.id,
        code: cls.code,
        reason,
        fix: cls.fix,
        labels: jobLabels,
        claimedLabels,
        mode: repoMode ?? 'label',
        workflowName: wf.workflow_job.workflow_name ?? undefined,
        jobName: wf.workflow_job.name ?? undefined,
        runnerGroup: extra.group ?? undefined,
      });
    } catch (err) {
      console.error(
        JSON.stringify({ msg: 'recordRefusal failed', code: cls.code, error: errMsg(err) }),
      );
    }
  }

  // Repo config gate FIRST (was: after the label check). Adopt mode (M5, ADR-030) makes the
  // repo's `mode` an INPUT to the claim decision, not just an opt-out — a job with no LCA
  // label is claimed iff the repo opted into adopt. So the row is read before deciding.
  //
  // The try covers the LOOKUP only. The refusal emit + `return` deliberately sit outside it: an
  // emitter throw inside the try would be caught as a "lookup failed" fail-open and fall through
  // to `decideClaim`, which would then CLAIM a labelled job in a repo the operator switched off —
  // the observability fix silently inverting the opt-out gate.
  let optedOut: { reason: string } | undefined;
  try {
    const repo = await getRepo(wf.installation.id, wf.repository.id);
    // Read the mode BEFORE the opt-out check so a refusal on this branch reports the mode that
    // caused it (`off`) rather than the `label` default.
    repoMode = repo?.mode;
    if (isRepoOptedOut(repo)) {
      optedOut = {
        reason:
          repo?.enabled === false
            ? 'the repo is disabled in LambdaCIActions'
            : "the repo's onboarding mode is 'off'",
      };
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        msg: 'repo config lookup failed (defaulting to label mode)',
        error: errMsg(err),
      }),
    );
  }
  if (optedOut) {
    await refuse('repo-disabled', optedOut.reason);
    return json(202, { ok: true, claimed: false, disabled: true });
  }

  const jobLabels = wf.workflow_job?.labels ?? [];
  const { labels: effectiveClaimedLabels } = await claimLabelsWithCustom(
    jobLabels,
    claimedLabels,
    wf.installation.id,
  );

  const decision = decideClaim({
    jobLabels,
    claimedLabels: effectiveClaimedLabels,
    mode: repoMode,
  });
  if (!decision.claim) {
    await refuse('claim', decision.reason);
    return json(202, { ok: true, claimed: false, reason: decision.reason });
  }

  // Compat gate (spec 03 § routing): a job whose stored analysis says `block` is not
  // eligible — don't claim it (GitHub-hosted still runs it). Fail OPEN: no stored
  // analysis / no unambiguous match / a DB fault must never stop a labeled job.
  //
  // As with the opt-out gate above, the try covers the ANALYSIS LOOKUP only; the refusal emit and
  // its `return` happen after it, so an emitter throw cannot be swallowed as a fail-open and let
  // a job through the very gate that just refused it.
  let postClaim: { gate: 'runner-group' | 'compat-block'; reason: string; group?: string } | undefined;
  try {
    const analyses = await listWorkflowAnalyses(wf.repository.id);
    const match = matchJobAnalysis(analyses, {
      workflowName: wf.workflow_job.workflow_name,
      jobName: wf.workflow_job.name,
    });
    // Runner-GROUP gate (ADR-030). `runs-on: { group: X, labels: [...] }` requires a runner
    // that is in group X *and* carries the labels; we mint into the repo-level default group
    // only (`runner_group_id: 1`, spec 01 OQ-1). The `workflow_job` webhook carries just the
    // labels, so the group is invisible at claim time unless the stored analysis holds it —
    // and claiming such a job strands it forever (GitHub assigns it to nobody we control,
    // while our added participation stops it going anywhere else).
    //
    // Evidence-based, like the compat gate: refuse only when the matched analysis NAMES a
    // non-default group. With no analysis we cannot see the group at all, so the pre-existing
    // fail-open posture stands (recorded as the residual gap in ADR-030).
    const group = match?.job?.runner_group;
    if (unreachableRunnerGroup(group)) {
      postClaim = {
        gate: 'runner-group',
        reason:
          `runs-on requests runner group '${group}'; LambdaCIActions registers runners in the ` +
          'repository default group only, so this job would never be assigned to one',
        group: group ?? undefined,
      };
    } else if (match?.compat && !match.compat.eligible) {
      postClaim = {
        gate: 'compat-block',
        reason:
          'compatibility analysis blocked this job: ' +
          match.compat.messages.map((m) => m.code).join(', '),
      };
    }
  } catch (err) {
    console.error(JSON.stringify({ msg: 'compat gate lookup failed (failing open)', error: errMsg(err) }));
  }
  if (postClaim?.gate === 'runner-group') {
    await refuse('runner-group', postClaim.reason, { group: postClaim.group });
    return json(202, { ok: true, claimed: false, reason: postClaim.reason });
  }
  if (postClaim?.gate === 'compat-block') {
    await refuse('compat-block', postClaim.reason);
    return json(202, { ok: true, claimed: false, blocked: true });
  }

  const msg = toProvisionRequest(wf, decision.via);
  const key = dedupeKey(msg.repoId, msg.runId, msg.jobId);
  console.log(
    JSON.stringify({
      msg: 'job claimed',
      key,
      repo: msg.repoFullName,
      via: decision.via,
      reason: decision.reason,
    }),
  );

  // Persist a `queued` run row BEFORE enqueue so the UI + Reaper see the run even if the
  // enqueue or Provision fails. Idempotent: a duplicate delivery is a no-op.
  try {
    await putQueuedRun({
      repoId: msg.repoId,
      repoFullName: msg.repoFullName,
      installationId: msg.installationId,
      runId: msg.runId,
      jobId: msg.jobId,
      labels: msg.labels,
      // Stored for reporting (group spend / failure rate by workflow) so the Reports
      // screen never has to call GitHub to name a run. Tenant-controlled strings; GitHub
      // sends `name: null` for an unnamed job, which must become absent, not null.
      workflowName: wf.workflow_job.workflow_name ?? undefined,
      jobName: wf.workflow_job.name ?? undefined,
    });
  } catch (err) {
    console.error(
      JSON.stringify({ msg: 'putQueuedRun failed (continuing to enqueue)', key, error: errMsg(err) }),
    );
  }

  await sqs.send(
    new SendMessageCommand({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify(msg),
      // FIFO dedupe by (repo,run,job) — a duplicate delivery within the dedup window is a
      // no-op (spec 05 idempotency). MessageGroupId keeps per-repo ordering loose.
      MessageDeduplicationId: key,
      MessageGroupId: String(msg.repoId),
    }),
  );

  return json(202, { ok: true, claimed: true, key });
}

/** Map a `workflow_job` status webhook to a run transition. */
async function handleStatusUpdate(wf: WorkflowJobEvent): Promise<void> {
  let to: RunStatus | undefined;
  if (wf.action === 'in_progress') to = 'running';
  else if (wf.action === 'completed') {
    // conclusion is success | failure | cancelled | skipped | timed_out | …
    to = wf.workflow_job.conclusion === 'success' ? 'completed' : 'failed';
  }
  if (!to) return;

  // Attribution repair FIRST (ADR-061), before the status write. GitHub matches a JIT runner by
  // LABEL, not by job, so the runner we minted for job A can be handed job B — and this delivery
  // is the only place both facts are visible at once (`runner_name` names A, the body names B).
  //
  // Order matters: `repairAttribution` may CREATE B's row (a job we never claimed can still land
  // on our VM) and it credits B with the VM/flavor/launch instant. Running it before the
  // transition means the row B's status lands on already carries its compute, so a `completed`
  // delivery cannot produce a terminal row that is missing the cost of the VM it ran on.
  await repairAttribution(wf).catch((err) =>
    console.error(JSON.stringify({ msg: 'attribution repair failed', error: errMsg(err) })),
  );

  try {
    await transitionRun({
      repoId: wf.repository.id,
      runId: wf.workflow_job.run_id,
      jobId: wf.workflow_job.id,
      to,
      reason: to === 'failed' ? `job ${wf.workflow_job.conclusion ?? 'failed'}` : undefined,
    });
  } catch (err) {
    console.error(JSON.stringify({ msg: 'status transition failed', error: errMsg(err) }));
  }
}

/**
 * Repair run→microVM attribution when GitHub gave one of our runners a different job (ADR-061).
 *
 * Runs on every `in_progress`/`completed` delivery, and does nothing at all unless the delivery
 * carries a `runner_name` that parses as OURS and names a job other than the one it is about.
 * `in_progress` is what makes the repair timely — it fires seconds after the job starts, not at
 * job end — while `completed` is the backstop for a lost `in_progress` delivery.
 *
 * The decision is `planAttributionRepair` (pure); this is its AWS shell. Writes, in order:
 *   1. ensure a row exists for the job that actually ran (it may never have been claimed here);
 *   2. credit it with the intended row's `microvmId`/`flavor`/`runningAt`;
 *   3. release the intended row back to `queued` — it is still queued at GitHub with no runner,
 *      so `running` is the false state (and the one that strands it until the Reaper).
 *
 * Best-effort by construction: every write is independently guarded and idempotent, so a partial
 * repair is safe to redeliver. Bookkeeping must never fail a webhook — GitHub does not retry a
 * `workflow_job` forever, and losing the STATUS write to save an attribution write would be a
 * strictly worse trade.
 */
async function repairAttribution(wf: WorkflowJobEvent): Promise<void> {
  // Cheap pre-check on the delivery alone, so a matched run (the overwhelming majority) costs one
  // string parse and no DB read.
  const actual = { runId: wf.workflow_job.run_id, jobId: wf.workflow_job.id };
  const cls = classifyAssignment(actual, wf.workflow_job.runner_name);
  if (cls.kind !== 'misattributed' || !cls.intended) return;

  // Read the intended row for the facts to move. STRONGLY consistent: this row is about to decide
  // two writes against itself, and Provision may still be mid-flight on it (`provisioning` → launch
  // → stamp → `running`). A stale read would both lose the credit for the job that ran and slip the
  // release past its `microvmId` guard (see `buildReleaseUpdate`).
  //
  // It may be gone (TTL'd, or a runner minted by a previous deployment) — the plan still releases,
  // and the metric still fires, because that is how an operator learns the platform is being
  // reshuffled at all.
  const source = await getRun(
    wf.repository.id,
    cls.intended.runId,
    cls.intended.jobId,
    true,
  ).catch(() => undefined);
  const plan = planAttributionRepair(wf, source);
  if (!plan.repair) return;

  emitMetrics(
    [{ name: 'RunsMisattributed', value: 1, unit: 'Count' }],
    { env: LCA_ENV, ...(source?.flavor ? { flavor: source.flavor } : {}) },
    {
      repo: wf.repository.full_name,
      runId: actual.runId,
      jobId: actual.jobId,
      intendedRunId: cls.intended.runId,
      intendedJobId: cls.intended.jobId,
      ...(plan.credit ? { microvmId: plan.credit.microvmId } : {}),
    },
  );
  console.log(
    JSON.stringify({
      msg: 'microVM mis-attributed by GitHub — repairing run attribution',
      repo: wf.repository.full_name,
      runnerName: wf.workflow_job.runner_name,
      ran: actual,
      provisionedFor: cls.intended,
      microvmId: plan.credit?.microvmId,
      sourceStatus: source?.status,
    }),
  );

  if (plan.ensureRow) {
    // The job GitHub gave our VM to may never have been claimed here (its own `queued` delivery
    // refused or lost). Create its row first: the compute DID happen on our VM, so a missing row
    // is a missing run, not an out-of-scope one. Idempotent — an existing row is untouched.
    //
    // If this fails, the credit below finds no row and reports `false`, and the status write in
    // `handleStatusUpdate` (guarded on `attribute_exists(pk)`) also no-ops — the run stays
    // invisible. That is the PRE-EXISTING behaviour for a job we never claimed, not a regression
    // introduced here: before this repair such a run had no row unconditionally. The ordering is
    // still deliberate — ensure first, so the common case gains both a row and its status — and a
    // failure is logged loudly below rather than swallowed, because on a `completed` delivery
    // there is no later delivery to replay the plan.
    const ensured = await putQueuedRun(plan.ensureRow).catch((err) => {
      console.error(
        JSON.stringify({ msg: 'ensure-row for mis-attributed job failed', error: errMsg(err) }),
      );
      return false;
    });
    if (ensured) {
      console.log(
        JSON.stringify({
          msg: 'created run row for an unclaimed job that ran on our microVM',
          runId: plan.ensureRow.runId,
          jobId: plan.ensureRow.jobId,
        }),
      );
    }
  }
  if (plan.credit) {
    const credited = await attributeMicrovmToRun(plan.credit).catch((err) => {
      console.error(JSON.stringify({ msg: 'attribute microVM failed', error: errMsg(err) }));
      return false;
    });
    if (!credited) {
      // No row to credit — the ensure above failed. The VM/cost stays unattributed until the next
      // delivery for this job (`completed`) replays the plan.
      console.error(
        JSON.stringify({
          msg: 'microVM not credited (no run row for the job that ran)',
          ran: actual,
          microvmId: plan.credit.microvmId,
        }),
      );
    }
  }
  if (plan.release) {
    const released = await releaseReassignedRun(plan.release).catch((err) => {
      console.error(JSON.stringify({ msg: 'release reassigned run failed', error: errMsg(err) }));
      return false;
    });
    if (!released) {
      console.log(
        JSON.stringify({
          msg: 'intended run not released (already released, holds a different microVM, or its launch stamp landed after our read — the completed delivery replays this)',
          provisionedFor: cls.intended,
        }),
      );
    }
  }
}

/** Apply an installation / installation_repositories lifecycle event (spec 01). */
async function handleInstallation(
  evt: InstallationEvent,
): Promise<APIGatewayProxyResultV2> {
  const intent = planInstallation(evt);
  try {
    if (intent.upsertInstallation) await upsertInstallation(intent.upsertInstallation);
    if (intent.setFlags) await setInstallationFlags(intent.setFlags.installationId, intent.setFlags);
    if (intent.enableRepos?.repos) {
      for (const r of intent.enableRepos.repos) {
        await enableRepo(intent.enableRepos.installationId, r);
      }
    }
    if (intent.disableRepoIds) {
      for (const rid of intent.disableRepoIds.repoIds) {
        await disableRepo(intent.disableRepoIds.installationId, rid);
      }
    }
  } catch (err) {
    console.error(JSON.stringify({ msg: 'installation lifecycle failed', action: evt.action, error: errMsg(err) }));
    // Still 202 — GitHub retries on 5xx would just replay; our writes are idempotent, but
    // a persistent DB fault shouldn't wedge GitHub's delivery queue.
  }

  // Newly-granted repos get an initial workflow scan (spec 03 § Discovery). Best-effort.
  for (const req of installationToDiscoveryRequests(evt)) {
    try {
      await enqueueDiscovery(req);
    } catch (err) {
      console.error(
        JSON.stringify({ msg: 'install discovery enqueue failed', repo: req.repoFullName, error: errMsg(err) }),
      );
    }
  }
  return json(202, { ok: true, action: evt.action });
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
