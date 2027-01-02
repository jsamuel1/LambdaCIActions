import type { RunRecord, RunStatus, WorkflowAnalysisRecord, RepoRecord } from '../shared/types.js';
import { builtinFlavors, installationImageError, type CatalogFlavor } from '../shared/flavor-catalog.js';
import { isAdoptLabel, incompatibleRunnerLabel, unreachableRunnerGroup } from '../ingest/adopt.js';

/**
 * Read-model helpers for the Management API (spec 04). Pure functions only — shaping,
 * folding and redaction. All AWS I/O lives in the shared stores + `logs.ts`, so the shapes
 * the UI depends on are unit-testable without AWS.
 */

// ---- run views -------------------------------------------------------------

export interface RunView {
  repoId: number;
  repoFullName: string;
  installationId: number;
  runId: number;
  jobId: number;
  status: RunStatus;
  flavor?: string;
  microvmId?: string;
  labels: string[];
  reason?: string;
  createdAt: string;
  updatedAt: string;
  /** Wall-clock seconds from queue to last transition (terminal ⇒ total job time). */
  durationSeconds: number;
  /**
   * Estimated microVM cost in USD.
   *
   * Undefined when there is no evidence a microVM ran — an unknown flavor, or a row that
   * neither carries a `microvmId` nor ever reached a post-launch status. Provision stamps
   * `flavor` on a mint/launch FAILURE too (it records the intended flavor for support), so
   * flavor alone is not evidence of compute: pricing such a row showed spend for a job whose
   * own detail page says "microVM: (not launched)". See `isCostEligible` — it gates both this
   * and the dashboard rollup (`summarizeCost`) so the two can never disagree.
   */
  costUsd?: number;
  /**
   * Which clock the cost came from: `measured` (the `runningAt` watermark, ADR-042) or
   * `wallClock` (a pre-watermark row, which overstates). Exposed so the UI states the bias
   * instead of presenting both kinds of estimate as equally tight.
   *
   * **Absent** when no microVM ran (`hasRunMicrovm`): a basis names which clock produced a
   * billable window, and such a row has none. Reporting `wallClock` there claimed the row was
   * priced on an overstating clock when it was not priced at all — see `toRunView`.
   */
  costBasis?: CostBasis;
  /** Seconds counted as billable for the cost figure. `0` when no microVM ran. */
  billableSeconds: number;
  /**
   * Mis-attribution provenance (ADR-061), surfaced so a run whose numbers look odd can be
   * EXPLAINED rather than just doubted. A JIT runner is matched by label, not by job, so under a
   * backlog of identically-labelled jobs GitHub can hand our runner a different one:
   *
   *   - `attributedFrom` — this job ran on a microVM provisioned for that job, which is why its
   *     `microvmId`/`flavor`/cost came from a provision the run row itself never performed.
   *   - `reassignedTo` — this run's microVM went to that job, so this row is back to `queued`
   *     with no compute of its own and no cost, however long it has existed.
   *
   * `provisionedMicrovmId` is deliberately NOT projected: normally it equals `microvmId`, and when
   * it does NOT it is another job's VM — showing it here is exactly the "whose compute is this?"
   * confusion the split exists to remove.
   */
  attributedFrom?: { runId: number; jobId: number };
  reassignedTo?: { runId: number; jobId: number };
}

/**
 * Per-minute microVM price by flavor (spec 04 OQ-3). Sourced from the flavor catalog's
 * vCPU/memory footprint × the published Graviton microVM rate rather than a hand-maintained
 * table, so adding a flavor can't silently produce a missing rate.
 *
 * Reference point (README): 2 vCPU / 4 GB ≈ $0.0044/min. Splitting that across the two
 * dimensions with AWS's usual ~2:1 vCPU:GB weighting gives the per-unit rates below.
 *
 * CAVEAT (ADR-038): only `memoryMb` is actually requested from the API; `vcpu` is
 * descriptive. This therefore remains an **estimate** — every surface that shows it must
 * label it as one, as `estimateCostUsd` does.
 */
export const VCPU_USD_PER_MINUTE = 0.0011;
export const GB_USD_PER_MINUTE = 0.00055;

/** The BUILT-IN catalog (ADR-040: the single seam that reads `microvm/flavors.json`). */
const FLAVORS: readonly CatalogFlavor[] = builtinFlavors();

/** Our routing labels, lowercased — a job carrying one already opted in explicitly. */
const LCA_LABELS = new Set(FLAVORS.map((f) => f.label.toLowerCase()));

/**
 * Per-minute price of an arbitrary requested SHAPE, independent of any catalog entry.
 *
 * Exists so the console can show an operator the rate of a custom flavor they are about to
 * register, BEFORE the row is written (ADR-040 bounds requirement) — at that moment there is no
 * flavor record to look up by name, so a name-based rate cannot answer the question at all.
 * Same arithmetic as `flavorRatePerMinute`, so the preview and a built-in's rate cannot drift.
 *
 * NOTE the scope limit this implies: a shape-derived rate is a REGISTRATION-TIME estimate. It
 * does not reach run pricing — see `flavorRatePerMinute` for why that is deferred.
 */
export function shapeRatePerMinute(vcpu: number, memoryMb: number): number {
  return vcpu * VCPU_USD_PER_MINUTE + (memoryMb / 1024) * GB_USD_PER_MINUTE;
}

/**
 * Per-minute price of a flavor, or undefined for an unknown flavor name.
 *
 * **Built-in catalog only — a `custom-*` run is NOT priced, and that is a DEFERRAL, not a design
 * position.**
 *
 * What the deferral costs, stated plainly so it is not later discovered as a bug: a custom flavor
 * shows a per-minute rate on the Flavors screen (`buildFlavorViews`, derived from the shape the
 * operator registered) while a RUN on that flavor reports no `costUsd` in Run detail, the
 * dashboard rollup or Reports. `billableMinutes` still counts those runs — consumption is
 * measured from timestamps and needs no price list (see `hasRunMicrovm`) — so the gap is confined
 * to money. `test/mgmt-views.test.mjs` pins the divergence deliberately, so closing one half
 * without the other fails a test instead of shipping.
 *
 * Why the fix is NOT "thread the installation's catalog through here": that would price a
 * COMPLETED run from a MUTABLE per-installation record. A custom flavor's shape can be repointed
 * by its operator, so a later `memoryMb` edit would retroactively reprice history, and deleting
 * the flavor would silently un-price it. The correct fix is to denormalize — stamp the shape (or
 * the resolved rate) onto the run row at provision time, making pricing a pure function of the
 * row with no catalog lookup at all. That is strictly better than threading a catalog, and it
 * also closes the PRE-EXISTING hole documented on `hasRunMicrovm` (renaming or removing a
 * built-in orphans every historical row that stored the old name). It changes `RunRecord`, the
 * provision write path and every pricing consumer, and needs a story for rows written before it
 * — so it is its own card, not a rider on this one.
 */
export function flavorRatePerMinute(flavor: string | undefined): number | undefined {
  const def = FLAVORS.find((f) => f.name === flavor);
  if (!def) return undefined;
  return shapeRatePerMinute(def.vcpu, def.memoryMb);
}

export function durationSeconds(run: Pick<RunRecord, 'createdAt' | 'updatedAt'>): number {
  const start = Date.parse(run.createdAt);
  const end = Date.parse(run.updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.round((end - start) / 1000);
}

/** Which clock a cost estimate was derived from — surfaced so the UI can state the bias. */
export type CostBasis = 'measured' | 'wallClock';

/** Statuses after which a run row no longer changes. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'timed_out']);

/**
 * Billable seconds for a job, and which clock produced them.
 *
 * Two independent axes, because they answer different questions:
 *
 * - **Which clock starts the window** (the `basis`). The microVM service bills only while the
 *   VM RUNS, so queue + provisioning time is not chargeable. Prefers the `runningAt` watermark
 *   (ADR-042); falls back to `createdAt` for rows written before it existed, which OVERSTATES
 *   cost. The basis is returned rather than hidden so Run detail and Reports label the estimate
 *   the same way — this is the one definition of billable time in the codebase, so the two
 *   screens cannot disagree about what the same run cost.
 * - **Which clock ends it.** A TERMINAL row ends at its last transition. A row still in flight
 *   runs to `now` instead: `updatedAt` is only written on a status TRANSITION, so an hour-old
 *   `running` job kept reporting the seconds it took to REACH `running` — Run detail polls,
 *   reprojects the same row, and showed a frozen estimate that materially understated live
 *   spend. `now` is injected so it is deterministic in tests and one instant per API response.
 */
export function billableSeconds(
  run: Pick<RunRecord, 'createdAt' | 'updatedAt' | 'runningAt' | 'status'>,
  now: Date = new Date(),
): { seconds: number; basis: CostBasis } {
  const watermark = run.runningAt ? Date.parse(run.runningAt) : Number.NaN;
  const measured = Number.isFinite(watermark);
  const start = measured ? watermark : Date.parse(run.createdAt);
  const end = TERMINAL_STATUSES.has(run.status) ? Date.parse(run.updatedAt) : now.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    // Clock skew / an unparseable timestamp must not invent negative spend, and must not
    // claim a `measured` basis it could not actually measure. `durationSeconds` clamps at 0.
    return { seconds: durationSeconds(run), basis: 'wallClock' };
  }
  return { seconds: Math.round((end - start) / 1000), basis: measured ? 'measured' : 'wallClock' };
}

/**
 * Whether a run row is evidence that a microVM actually **ran**.
 *
 * This is the physical question — did compute happen — and it is deliberately separate from
 * `isCostEligible`, which is the *pricing* question and additionally needs a known flavor rate.
 * A consumption metric (`billableMinutes`, spec 04 § Reports) must use THIS predicate: minutes
 * are measured from timestamps and need no price list, so folding the rate requirement into a
 * consumption figure would silently drop real compute out of the total and out of its own
 * coverage denominator, reporting `100%` coverage over a number missing whole rows.
 *
 * That is reachable without any new feature: `flavorRatePerMinute` resolves against the static
 * `microvm/flavors.json` catalog, so renaming or removing a flavor entry orphans every historical
 * run row still inside the retention window (30d dev / 90d prod) that stored the old name. Custom
 * flavors (ADR-040/041) would make it routine.
 *
 * Two independent signals, because neither alone is sufficient:
 *   - `microvmId` — the run↔VM mapping. Normally present, but Provision stamps it
 *     **best-effort**: a failed stamp is logged and the launch continues (the VM is already
 *     up, ADR-019), so requiring it alone would silently drop a real, billable run out of both
 *     the per-run estimate and the dashboard total.
 *   - a status only reachable AFTER a successful launch — `running` is written by Provision in
 *     the step after the launch returns, and `completed` requires the runner to have picked up
 *     the job inside the VM.
 *
 * `failed` and `timed_out` are deliberately NOT in that set: a mint/launch failure stamps
 * `flavor` on the row for support without any VM existing, and the Reaper times out a row that
 * never left `provisioning`. Pricing those billed wall-clock for compute that never ran and
 * inflated the estimate exactly when provisioning was broken — such a row is priced only if it
 * does carry a `microvmId`, which is real evidence.
 */
export function hasRunMicrovm(run: Pick<RunRecord, 'microvmId' | 'status'>): boolean {
  return Boolean(run.microvmId) || LAUNCHED_STATUSES.has(run.status);
}

/**
 * Whether a run row can be **priced**: a microVM ran (`hasRunMicrovm`) *and* its flavor has a
 * rate. The rate half belongs only to money — see `hasRunMicrovm` for why a consumption metric
 * must not inherit it.
 */
export function isCostEligible(
  run: Pick<RunRecord, 'microvmId' | 'flavor' | 'status'>,
): boolean {
  if (flavorRatePerMinute(run.flavor) === undefined) return false;
  return hasRunMicrovm(run);
}

/** Statuses a run can only reach once a microVM has actually launched. */
const LAUNCHED_STATUSES: ReadonlySet<string> = new Set(['running', 'completed']);

/**
 * Estimated cost of a run: billable minutes × flavor rate. An ESTIMATE in two ways — the rate
 * is derived from the flavor's vCPU/GB footprint rather than a bill (spec 04 OQ-3), and rows
 * with no `runningAt` watermark are priced on wall clock, which overstates.
 *
 * `undefined` when the row is not evidence of a microVM having run (see `isCostEligible` — a
 * mint/launch failure carries a flavor but no VM). The gate lives HERE, not in a caller, so the
 * per-run figure and the dashboard total cannot diverge again.
 */
export function estimateCostUsd(
  run: Pick<RunRecord, 'createdAt' | 'updatedAt' | 'runningAt' | 'flavor' | 'status' | 'microvmId'>,
  now: Date = new Date(),
): number | undefined {
  if (!isCostEligible(run)) return undefined;
  const rate = flavorRatePerMinute(run.flavor)!;
  const minutes = billableSeconds(run, now).seconds / 60;
  return Math.round(rate * minutes * 1e6) / 1e6;
}

/**
 * Project a stored run row onto the API shape (adds derived duration + cost).
 *
 * The billable pair is gated on `hasRunMicrovm`, the SAME predicate the `billableMinutes`
 * aggregate folds over and its export column is gated on (`toExportRows`) — Run detail, the
 * report and the download must agree about one row, which is the whole point of ADR-042 having
 * one definition of billable time. Ungated, a launch-failure row reported its entire
 * queue-to-finish wall clock as billable seconds on a `wallClock` basis while both aggregates
 * and the export said 0, and the Run detail prose then explained the row as "priced on total
 * wall clock, an overstatement" — a row that was never priced at all. Numbers right, explanation
 * false, which is exactly the failure `costBasis` exists to prevent.
 *
 * `costUsd` was already gated (`estimateCostUsd`), so only these two were divergent.
 */
export function toRunView(run: RunRecord, now: Date = new Date()): RunView {
  const ran = hasRunMicrovm(run);
  const billable = billableSeconds(run, now);
  return {
    repoId: run.repoId,
    repoFullName: run.repoFullName,
    installationId: run.installationId,
    runId: run.runId,
    jobId: run.jobId,
    status: run.status,
    flavor: run.flavor,
    microvmId: run.microvmId,
    labels: run.labels ?? [],
    reason: run.reason,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    durationSeconds: durationSeconds(run),
    costUsd: estimateCostUsd(run, now),
    costBasis: ran ? billable.basis : undefined,
    billableSeconds: ran ? billable.seconds : 0,
    attributedFrom: run.attributedFrom,
    reassignedTo: run.reassignedTo,
  };
}

/** Newest-first ordering used when merging per-status query results (Runs screen). */
export function sortRunsNewestFirst(runs: RunRecord[]): RunRecord[] {
  return [...runs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

// ---- dashboard aggregates --------------------------------------------------

export const ALL_STATUSES: readonly RunStatus[] = [
  'queued',
  'provisioning',
  'running',
  'completed',
  'failed',
  'timed_out',
];

export const ACTIVE_STATUSES: readonly RunStatus[] = ['queued', 'provisioning', 'running'];

export interface HealthView {
  counts: Record<RunStatus, number>;
  active: number;
  /** failed+timed_out ÷ terminal over the sampled window; 0 when no terminal runs. */
  errorRate: number;
  /** Runs stuck in a non-terminal status longer than the stuck threshold. */
  stuck: RunView[];
  /**
   * Estimated spend over the sampled terminal run rows (M5 — dashboard shows health + cost).
   * Unlike `counts` (platform-wide by design), this is scoped to the caller's installations.
   * Counted per JOB (`CostSummary.jobs`), matching the run store's granularity.
   */
  cost: CostSummary;
  generatedAt: string;
}

/**
 * Rolling cost estimate for the dashboard (M5 exit criterion: "dashboard shows health +
 * cost"). Derived from the sampled run rows the health route already reads — no Cost Explorer
 * call, so it is free, instant, and consistent with the per-run estimate shown in Run detail.
 * Labelled an estimate in the UI for the same reason `estimateCostUsd` is.
 */
export interface CostSummary {
  /**
   * Number of **jobs** the estimate is based on (the sampled window, not all history).
   *
   * Jobs, not workflow runs: a run row is per-`(runId, jobId)` (spec 04 / ADR-029), so a
   * matrix workflow contributes one row per variant. Naming it `runs` made the Dashboard
   * print "3 finished runs" for one 3-job workflow and divide by 3 for a "mean per run" that
   * was really a mean per job. The total spend was right either way — the denominator was not.
   */
  jobs: number;
  /** Sum of per-job estimates, USD. */
  totalUsd: number;
  /** Mean per-JOB estimate, USD; 0 when no priced jobs were sampled. */
  avgUsd: number;
  /** Per-flavor breakdown so an operator can see which flavor dominates spend. */
  byFlavor: Record<string, { jobs: number; usd: number }>;
}

/**
 * Fold sampled run rows into a cost summary.
 *
 * Skipped: rows that are not evidence a microVM ran (`isCostEligible` — no flavor, and neither
 * a `microvmId` nor a post-launch status). A mint/launch failure stamps `flavor` on the row
 * (Provision records it for support) but no VM ever ran, so pricing it would bill wall-clock for
 * compute that never existed — inflating the dashboard estimate with the failures an operator is
 * already looking at. The same predicate gates `toRunView`, so per-run and rollup estimates
 * cannot diverge.
 *
 * The unit is a JOB, not a workflow run — see `CostSummary.jobs`.
 */
export function summarizeCost(runs: RunRecord[], now: Date = new Date()): CostSummary {
  const byFlavor: Record<string, { jobs: number; usd: number }> = {};
  let totalUsd = 0;
  let priced = 0;
  for (const run of runs) {
    const usd = estimateCostUsd(run, now);
    if (usd === undefined || !run.flavor) continue;
    priced += 1;
    totalUsd += usd;
    const bucket = (byFlavor[run.flavor] ??= { jobs: 0, usd: 0 });
    bucket.jobs += 1;
    bucket.usd = round6(bucket.usd + usd);
  }
  return {
    jobs: priced,
    totalUsd: round6(totalUsd),
    avgUsd: priced ? round6(totalUsd / priced) : 0,
    byFlavor,
  };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** A non-terminal run older than this is "stuck" — the Reaper should have caught it. */
export const STUCK_AFTER_SECONDS = 15 * 60;

export function buildHealth(
  counts: Record<RunStatus, number>,
  activeRuns: RunRecord[],
  now: Date = new Date(),
  costRuns: RunRecord[] = [],
): HealthView {
  const terminal = counts.completed + counts.failed + counts.timed_out;
  const bad = counts.failed + counts.timed_out;
  const stuck = activeRuns
    .filter((r) => (now.getTime() - Date.parse(r.createdAt)) / 1000 > STUCK_AFTER_SECONDS)
    .map((r) => toRunView(r, now));
  return {
    counts,
    active: counts.queued + counts.provisioning + counts.running,
    errorRate: terminal === 0 ? 0 : Math.round((bad / terminal) * 1000) / 1000,
    stuck,
    cost: summarizeCost(costRuns, now),
    generatedAt: now.toISOString(),
  };
}

// ---- repo / workflow views -------------------------------------------------

export interface RepoView {
  installationId: number;
  repoId: number;
  repoFullName: string;
  enabled: boolean;
  mode: 'label' | 'adopt' | 'off';
  defaultFlavor?: string;
  flavorMap: Record<string, string>;
  /** Per-repo auto-rewrite opt-in (ADR-031); false when unset. */
  rewriteEnabled: boolean;
  /** Whether the session may change these settings (ADR-068). Set by the handler. */
  canConfigure?: boolean;
  updatedBy?: string;
  updatedAt: string;
}

export function toRepoView(repo: RepoRecord): RepoView {
  return {
    installationId: repo.installationId,
    repoId: repo.repoId,
    repoFullName: repo.repoFullName,
    enabled: repo.enabled,
    mode: repo.mode ?? 'label',
    defaultFlavor: repo.defaultFlavor,
    flavorMap: repo.flavorMap ?? {},
    rewriteEnabled: repo.rewriteEnabled === true,
    updatedBy: repo.updatedBy,
    updatedAt: repo.updatedAt,
  };
}

export interface CompatRollup {
  ok: number;
  warn: number;
  risk: number;
  block: number;
}

/** Count workflows by their folded compat level (Repos + Repo detail headline). */
export function rollupCompat(analyses: WorkflowAnalysisRecord[]): CompatRollup {
  const roll: CompatRollup = { ok: 0, warn: 0, risk: 0, block: 0 };
  for (const a of analyses) {
    const level = a.compat?.level ?? 'ok';
    roll[level] += 1;
  }
  return roll;
}

export interface WorkflowJobView {
  id: string;
  name: string | null;
  runsOn: string[];
  flavor?: string;
  flavorReason?: string;
  /**
   * True when the job targets a standard GitHub-hosted label and carries no LCA label — i.e.
   * it runs on GitHub-hosted runners today and would move to a microVM if the repo switched
   * to `adopt` mode (M5). Deliberately NOT a compat message: candidacy is the normal state of
   * an un-onboarded repo, and folding it into `compatLevel` would make every such workflow
   * look degraded (see src/ingest/compat.ts).
   *
   * A job that ALSO carries a non-Linux hosted label (`[ubuntu-latest, windows-latest]`) or an
   * x86 arch label, or that names a non-default runner GROUP, is NOT a candidate:
   * `decideClaim` / the Ingest group gate refuse it in every mode (arm64 Linux only, default
   * runner group only) and `rewriteTargets` excludes it. The predicate has to agree with those,
   * or the console counts jobs adopt mode will never claim and the RepoDetail copy ("N job(s) …
   * run on arm64 microVMs") states something false about a live repo.
   */
  adoptCandidate: boolean;
  compat: {
    level: 'ok' | 'warn' | 'risk' | 'block';
    messages: { level: string; code: string; text: string; fix?: string }[];
  };
}

export interface WorkflowView {
  path: string;
  name: string;
  compatLevel: 'ok' | 'warn' | 'risk' | 'block';
  parseError?: string;
  lastParsedSha?: string;
  updatedAt: string;
  /** Number of jobs in this workflow that adopt mode would claim (M5). */
  adoptCandidates: number;
  jobs: WorkflowJobView[];
}

/** Flatten a stored analysis into the per-job table the Workflow detail screen renders. */
export function toWorkflowView(a: WorkflowAnalysisRecord): WorkflowView {
  const jobs: WorkflowJobView[] = (a.parsed?.jobs ?? []).map((job) => {
    const compat = a.compat?.jobs?.[job.id];
    const route = a.routes?.[job.id];
    const lower = job.runs_on.map((l) => l.trim().toLowerCase());
    return {
      id: job.id,
      name: job.name,
      runsOn: job.runs_on,
      flavor: route?.flavor,
      flavorReason: route?.reason,
      adoptCandidate:
        lower.some((l) => isAdoptLabel(l)) &&
        !lower.some((l) => LCA_LABELS.has(l)) &&
        !incompatibleRunnerLabel(lower) &&
        !unreachableRunnerGroup(job.runner_group),
      compat: { level: compat?.level ?? 'ok', messages: compat?.messages ?? [] },
    };
  });
  return {
    path: a.path,
    name: a.name,
    compatLevel: a.compat?.level ?? 'ok',
    parseError: a.parseError,
    lastParsedSha: a.lastParsedSha,
    updatedAt: a.updatedAt,
    adoptCandidates: jobs.filter((j) => j.adoptCandidate).length,
    jobs,
  };
}

// ---- flavors + settings ----------------------------------------------------

export interface FlavorView {
  name: string;
  label: string;
  arch: string;
  vcpu: number;
  memoryMb: number;
  capabilities: string[];
  description: string;
  /** Per-minute estimate so the UI can show relative cost. */
  usdPerMinute: number;
  /**
   * Whether an `image-arn-<name>` parameter is published — or `null` when the presence check
   * was not performed (ADR-051). `false` is a positive claim that the image is absent; a failed
   * SSM read must not be able to make it, because "not built" against a healthy catalog is the
   * same false certainty as the misleading green, only inverted.
   *
   * A CUSTOM flavor's value is derived from its own stored `imageArn`, not from the SSM presence
   * map, so it is never `null`: the operator supplied the ARN and the row either carries one or
   * does not.
   */
  imageAvailable: boolean | null;
  /** True for an operator-registered custom flavor (ADR-040). Absent for a built-in. */
  custom?: boolean;
  /** Validation state (ADR-041). Absent for a built-in — built-ins are not validated. */
  validationState?: string;
  /** Operator-facing reason for `invalid`, or progress detail while `validating`. */
  validationReason?: string;
  /**
   * Whether this flavor may currently be routed to / selected in config.
   *
   * Always true for a built-in; for a custom flavor it is `state === 'valid'` (ADR-041) with an
   * image named for the installation (ADR-069). Exposed
   * as its own field rather than left for the client to re-derive from `validationState`, so the
   * console cannot disagree with the resolver about what is routable.
   */
  routable: boolean;
  /** The operator's image ARN, for a custom flavor. Not a secret (an ARN is an identifier). */
  imageArn?: string;
}

/** A custom flavor as `buildFlavorViews` needs to see it (a projection of the stored row). */
export interface CustomFlavorInput {
  name: string;
  label: string;
  arch: string;
  vcpu: number;
  memoryMb: number;
  capabilities: string[];
  description: string;
  imageArn?: string;
  installationId?: number;
  state?: string;
  reason?: string;
}

/**
 * Build the Flavors-screen rows: built-ins, then this installation's custom flavors (ADR-040).
 *
 * `custom` is OPTIONAL and trailing, so every existing caller — and the environment-scoped
 * Settings view, which has no single installation — keeps compiling and behaving identically:
 * omitting it yields built-in rows only, and never reads the store.
 *
 * Note it is not the byte-identical pre-ADR-040 payload: every row now carries `routable`, which
 * is additive (no consumer reads it yet — the Flavors screen is deferred) and is what lets the
 * console list a non-routable custom flavor instead of hiding it.
 *
 * Unlike the resolver, this deliberately lists custom flavors in EVERY state: the console's whole
 * job here is to show an operator that a flavor is `pending`/`validating`/`invalid` and why. The
 * routability rule is carried per-row (`routable`) instead of by omission.
 *
 * `available === undefined` means the image-presence check was NOT performed and every BUILT-IN
 * `imageAvailable` is `null` (unknown). That is distinct from `{}`, which means the check ran and
 * found nothing published. Callers enumerating the catalog for names pass `{}` freely; only a
 * caller that actually attempted the read and failed passes `undefined`.
 */
export function buildFlavorViews(
  available: Record<string, boolean> | undefined,
  custom?: readonly CustomFlavorInput[],
): FlavorView[] {
  const builtin = FLAVORS.map((f) => ({
    name: f.name,
    label: f.label,
    arch: f.arch,
    vcpu: f.vcpu,
    memoryMb: f.memoryMb,
    capabilities: f.capabilities,
    description: f.description,
    usdPerMinute: flavorRatePerMinute(f.name) ?? 0,
    imageAvailable: available === undefined ? null : available[f.name] === true,
    // A built-in ships with the platform and is not subject to ADR-041 validation: its image is
    // built by our own build script from a Dockerfile in this repo, and `imageAvailable` already
    // reports whether that happened.
    routable: true,
  }));
  if (!custom || custom.length === 0) return builtin;
  return [
    ...builtin,
    ...custom.map((c) => {
      const imageError = installationImageError(c.imageArn, c.installationId);
      const reason = c.reason ?? (c.state === 'valid' ? imageError : undefined);
      return {
        name: c.name,
        label: c.label,
        arch: c.arch,
        vcpu: c.vcpu,
        memoryMb: c.memoryMb,
        capabilities: c.capabilities,
        description: c.description,
        // A custom flavor's shape is known here, so its rate is computable directly — unlike
        // `flavorRatePerMinute`, which is name-based and built-in-scoped. This is a
        // REGISTRATION-TIME estimate for the requested shape; it deliberately does NOT flow into
        // run pricing yet (see `flavorRatePerMinute`), so the console must label it as an estimate
        // rather than imply the operator will see this figure in Reports.
        usdPerMinute: shapeRatePerMinute(c.vcpu, c.memoryMb),
        // The operator supplied the image, so "is there an ARN" is the only availability claim we
        // can make without probing the microVM service. Whether that ARN resolves to a real,
        // readable image is what the ADR-041 static gate checks, and its verdict is in `state`.
        imageAvailable: Boolean(c.imageArn),
        custom: true,
        ...(c.state ? { validationState: c.state } : {}),
        ...(reason ? { validationReason: reason } : {}),
        routable: c.state === 'valid' && !imageError,
        ...(c.imageArn ? { imageArn: c.imageArn } : {}),
      };
    }),
  ];
}

/**
 * Names of every flavor an operator may reference in config — used to validate FlavorMap /
 * `defaultFlavor` writes.
 *
 * `custom` is optional + trailing for the same compatibility reason as `buildFlavorViews`.
 * **Only ROUTABLE custom flavors belong here**: accepting a `pending`/`invalid` name would let
 * the console save config naming a flavor the resolver then ignores, so the job would silently
 * land on `base` while the UI showed the operator's choice (ADR-041). The caller passes the
 * already-filtered set.
 */
export function flavorNames(custom?: readonly { name: string }[]): string[] {
  const names = FLAVORS.map((f) => f.name);
  if (!custom || custom.length === 0) return names;
  return [...names, ...custom.map((c) => c.name)];
}

export interface SecretStatus {
  /** SSM parameter path (a path is not a secret; the VALUE is never returned). */
  param: string;
  /** Operator-facing label. */
  label: string;
  present: boolean;
}

// ---- settings: GitHub App linkage, runner labels, webhook health ------------

/** Live-verified App identity (from `GET /app` with the stored credentials). */
export interface AppLinkageAppView {
  appId: number;
  name: string;
  slug: string;
  htmlUrl: string;
  ownerLogin: string;
  events: string[];
  permissions: Record<string, string>;
}

export interface AppInstallationView {
  installationId: number;
  accountLogin: string;
  /** GitHub's own view (from the App JWT listing). */
  suspended: boolean;
  /** True when our install store also has a row for it. */
  known: boolean;
}

export interface WebhookDeliveryView {
  id: number;
  event: string;
  action: string | null;
  status: string;
  statusCode: number;
  deliveredAt: string;
  durationMs: number;
  redelivery: boolean;
}

/**
 * Webhook health. Deliberately evidence-based (spec 04 § webhook health): a green state
 * requires either a delivery we actually accepted (`lastReceivedAt`, from the Ingest
 * heartbeat) or a successful delivery in GitHub's own log — never merely "the webhook-secret
 * parameter exists".
 */
export interface WebhookHealthView {
  /** URL GitHub is configured to POST to, as reported by GitHub. */
  configuredUrl?: string;
  /** The receiver URL this deployment actually exposes. */
  deployedUrl?: string;
  /** True when both are known and differ — the post-redeploy failure mode. */
  urlMismatch: boolean;
  secretConfigured?: boolean;
  insecureSsl?: boolean;
  /** Heartbeat: when we last accepted a signature-verified delivery. */
  lastReceivedAt?: string;
  lastReceivedEvent?: string;
  lastDeliveryId?: string;
  deliveries?: number;
  /** Heartbeat: last delivery that FAILED signature verification (secret mismatch). */
  lastRejectedAt?: string;
  rejections?: number;
  /** GitHub's delivery log (most recent first). */
  recentDeliveries: WebhookDeliveryView[];
  /** Deliveries in that window GitHub could not deliver successfully. */
  recentFailures: number;
  /** Why webhook data is missing/partial (e.g. the App JWT lacks hook scope). */
  error?: string;
  /** Folded state for the badge. */
  state: 'healthy' | 'degraded' | 'unknown';
}

export interface RunnerLabelsView {
  /** The effective claim list, as Ingest reads it. */
  labels: string[];
  /** True when the parameter is missing entirely (nothing is claimed). */
  unset: boolean;
  /** Labels in the list that name GitHub-hosted images (adopt-mode takeover). */
  hostedLabels: string[];
  /**
   * Whether the parameter was actually read (ADR-051). Optional for wire compatibility; absent
   * is treated as read.
   *
   * `unset` cannot express this on its own: a failed read degrades to an empty list, which is
   * indistinguishable from a genuinely absent parameter. The two mean opposite things to an
   * operator — "this environment claims nothing" versus "we could not ask" — and only the first
   * is a state to act on.
   */
  live?: boolean;
}

export interface AuditEntryView {
  at: string;
  actor: string;
  action: string;
  detail?: string;
}

export interface SettingsView {
  envName: string;
  region: string;
  /** Live GitHub App linkage — verified, not parroted from SSM. */
  app: AppLinkageAppView | null;
  /** Present when live verification failed; the UI shows it instead of a green badge. */
  appVerifyError?: string;
  /** App id recorded in config, so a mismatch with `app.appId` is visible. */
  configuredAppId?: string;
  installations: AppInstallationView[];
  /**
   * How many installations were withheld from `installations` because this session does not
   * administer them (ADR-035 scoping).
   *
   * Without it the client cannot tell "the App is installed nowhere" from "the App is installed,
   * but not on an account you administer" — and a zero-grant session (minted on purpose so Setup
   * is reachable) would be shown the first claim while the second is true.
   */
  installationsHidden: number;
  /**
   * Whether `installations` is GitHub's COMPLETE answer for this environment.
   *
   * False means the enumeration failed (`appVerifyError` says how) and the list below is a
   * fallback from our own store, so its emptiness proves nothing. The client needs this as a
   * separate fact because the failure is invisible in the rest of the payload: an App whose
   * identity verified while `/app/installations` failed still renders `app` — a green "verified"
   * badge — and `appVerifyError` is only shown where `app` is null. Without this flag an empty
   * fallback list is reported as "the App is not installed anywhere yet", which is a claim the
   * platform has no evidence for and sends the operator to install an App that may already be
   * installed everywhere it needs to be.
   */
  installationsEnumerated: boolean;
  runnerLabels: RunnerLabelsView;
  webhook: WebhookHealthView;
  flavors: FlavorView[];
  recentChanges: AuditEntryView[];
  /**
   * Diagnostics: SSM parameter presence/health ONLY — spec 04 hard rule, never values. Kept
   * out of the primary view (collapsed "advanced" section) because SSM paths are an
   * implementation detail an operator should not have to reason about.
   */
  diagnostics: { secrets: SecretStatus[] };
}

/**
 * Redaction guard (spec 04 hard rule). Any settings payload leaving the API is built here;
 * the shape has no field that could carry a secret value, and this helper strips anything
 * a future caller mistakenly attaches to a secret status entry.
 */
export function toSecretStatus(param: string, label: string, present: boolean): SecretStatus {
  return { param, label, present };
}

/**
 * Fold webhook evidence into a state for the badge.
 *
 * `healthy` needs POSITIVE evidence and NO contradiction: no URL mismatch, no `insecure_ssl`,
 * no signature rejection newer than the last accepted delivery, no failed delivery in GitHub's
 * log newer than the last accepted delivery, and either an accepted delivery or a 2xx in
 * GitHub's log. Everything ambiguous is `unknown` rather than green — the whole point of this
 * screen is that a checkmark must mean something.
 */
export function foldWebhookState(
  h: Omit<WebhookHealthView, 'state' | 'urlMismatch' | 'recentFailures'> & {
    urlMismatch: boolean;
    recentFailures: number;
  },
): WebhookHealthView['state'] {
  if (h.urlMismatch) return 'degraded';
  if (h.insecureSsl) return 'degraded';
  const accepted = h.lastReceivedAt ? Date.parse(h.lastReceivedAt) : 0;
  const acceptedAt = Number.isFinite(accepted) ? accepted : 0;
  // A rejection newer than the newest accepted delivery ⇒ the secret no longer matches.
  if (h.lastRejectedAt) {
    const rejected = Date.parse(h.lastRejectedAt);
    if (Number.isFinite(rejected) && rejected >= acceptedAt) return 'degraded';
  }
  // A FAILED delivery in GitHub's log that is at least as recent as our newest accepted one is
  // current external evidence against health — a stale success must not mask it. (Older
  // failures are history: they were superseded by a delivery we accepted.)
  const failedRecently = h.recentDeliveries.some((d) => {
    if (d.statusCode >= 200 && d.statusCode < 300) return false;
    const at = Date.parse(d.deliveredAt);
    // An unparseable timestamp is treated as current: fail toward `degraded`, not green.
    return !Number.isFinite(at) || at >= acceptedAt;
  });
  if (failedRecently) return 'degraded';
  if (h.recentFailures > 0 && !h.lastReceivedAt) return 'degraded';
  const deliveredOk = h.recentDeliveries.some((d) => d.statusCode >= 200 && d.statusCode < 300);
  if (h.lastReceivedAt || deliveredOk) return 'healthy';
  return 'unknown';
}

/** Build the webhook health block from the heartbeat row + GitHub's delivery log. */
export function buildWebhookHealth(input: {
  configuredUrl?: string;
  deployedUrl?: string;
  secretConfigured?: boolean;
  insecureSsl?: boolean;
  heartbeat?: {
    lastEvent?: string;
    lastAt?: string;
    lastDeliveryId?: string;
    deliveries?: number;
    lastRejectedAt?: string;
    rejections?: number;
  };
  recentDeliveries?: WebhookDeliveryView[];
  error?: string;
}): WebhookHealthView {
  const recentDeliveries = input.recentDeliveries ?? [];
  const recentFailures = recentDeliveries.filter(
    (d) => !(d.statusCode >= 200 && d.statusCode < 300),
  ).length;
  const urlMismatch = Boolean(
    input.configuredUrl && input.deployedUrl && normalizeUrl(input.configuredUrl) !== normalizeUrl(input.deployedUrl),
  );
  const base = {
    configuredUrl: input.configuredUrl,
    deployedUrl: input.deployedUrl,
    urlMismatch,
    secretConfigured: input.secretConfigured,
    insecureSsl: input.insecureSsl,
    lastReceivedAt: input.heartbeat?.lastAt || undefined,
    lastReceivedEvent: input.heartbeat?.lastEvent || undefined,
    lastDeliveryId: input.heartbeat?.lastDeliveryId || undefined,
    deliveries: input.heartbeat?.deliveries,
    lastRejectedAt: input.heartbeat?.lastRejectedAt || undefined,
    rejections: input.heartbeat?.rejections,
    recentDeliveries,
    recentFailures,
    error: input.error,
  };
  return { ...base, state: foldWebhookState(base) };
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Which repos/workflows reference labels that are about to stop (or start) being claimed.
 *
 * Shown BEFORE a label change is committed (spec 04 § Settings): changing the claim list
 * takes effect on the very next `workflow_job` webhook, so an operator needs to see whose
 * jobs move before they press the button, not after.
 */
export interface LabelImpactView {
  current: string[];
  proposed: string[];
  added: string[];
  removed: string[];
  /** Jobs that are claimed today but would NOT be after the change. */
  losing: LabelImpactJob[];
  /** Jobs that are not claimed today but WOULD be after the change. */
  gaining: LabelImpactJob[];
  /** True when the analysis is based on fewer workflows than exist (bounded scan). */
  truncated: boolean;
  /**
   * WHY the analysis is partial — the two causes are not interchangeable and the operator has to
   * be told them apart, because this preview is their only warning before a change that takes
   * effect for every tenant on the next webhook:
   *
   *  - `repoCap`: the scan stopped at the repo bound, so jobs in the repos past it are unlisted.
   *  - `unverifiedInstallations`: the App linkage could not be verified, so the installation
   *    enumeration fell back to the index plus this session's grants. Whole INSTALLATIONS may be
   *    missing, not merely repos past a cap — a materially larger blind spot.
   *
   * `truncated` stays as the single "do not read this as complete" flag; this says which caveat
   * to show.
   */
  partial: { repoCap: boolean; unverifiedInstallations: boolean };
}

export interface LabelImpactJob {
  repoId: number;
  repoFullName: string;
  workflowPath: string;
  jobId: string;
  runsOn: string[];
}

/**
 * Compute the claim-set delta over stored workflow analyses. Matching mirrors
 * `shouldClaim` exactly (case-insensitive membership of any `runs-on` label) — if these two
 * ever disagree, the preview lies, so the comparison logic is deliberately identical. Jobs the
 * control plane would refuse regardless of labels are excluded for the same reason: the caller
 * drops opted-out repos (`isRepoOptedOut`) and this drops compat-blocked jobs, matching Ingest's
 * two gates downstream of `shouldClaim`.
 */
export function buildLabelImpact(
  current: string[],
  proposed: string[],
  analyses: { repoId: number; repoFullName: string; analyses: WorkflowAnalysisRecord[] }[],
  partial: { repoCap: boolean; unverifiedInstallations: boolean } = {
    repoCap: false,
    unverifiedInstallations: false,
  },
): LabelImpactView {
  const cur = new Set(current.map((l) => l.toLowerCase()));
  const next = new Set(proposed.map((l) => l.toLowerCase()));
  const losing: LabelImpactJob[] = [];
  const gaining: LabelImpactJob[] = [];

  for (const repo of analyses) {
    for (const a of repo.analyses) {
      for (const job of a.parsed?.jobs ?? []) {
        // Ingest's compat gate refuses a job whose stored analysis says `block`, whatever its
        // labels (`matchJobAnalysis` → `compat.eligible`). Counting such a job as "newly
        // claimed" would promise a takeover that never happens; counting it as "no longer
        // claimed" would blame this change for a job that was already running on
        // GitHub-hosted. A job with NO stored compat result is claimable (Ingest fails open).
        const compat = a.compat?.jobs[job.id];
        if (compat && compat.eligible === false) continue;
        const labels = (job.runs_on ?? []).map((l) => l.toLowerCase());
        const claimedNow = labels.some((l) => cur.has(l));
        const claimedNext = labels.some((l) => next.has(l));
        if (claimedNow === claimedNext) continue;
        const entry: LabelImpactJob = {
          repoId: repo.repoId,
          repoFullName: repo.repoFullName,
          workflowPath: a.path,
          jobId: job.id,
          runsOn: job.runs_on ?? [],
        };
        (claimedNow ? losing : gaining).push(entry);
      }
    }
  }

  const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
  return {
    current,
    proposed,
    added: lower(proposed).filter((l) => !cur.has(l)),
    removed: lower(current).filter((l) => !next.has(l)),
    losing,
    gaining,
    truncated: partial.repoCap || partial.unverifiedInstallations,
    partial,
  };
}

/** Labels in an effective claim list that name GitHub-hosted runner images. */
export function hostedLabelsIn(labels: string[], hosted: readonly string[]): string[] {
  const set = new Set(hosted.map((l) => l.toLowerCase()));
  return labels.filter((l) => set.has(l.toLowerCase()));
}

/**
 * Narrow a settings view to what THIS session may see (ADR-035).
 *
 * Everything else on the screen is environment-level (which App this deployment authenticates
 * as, what it claims, whether GitHub reaches it) and stays readable — spec 04 requires a fresh
 * environment to be able to show its own state. Two blocks are NOT environment-level and are
 * scoped here instead:
 *
 *  - **installations** name other tenants (account login + installation id). Any GitHub user
 *    can complete the OAuth dance — a zero-grant session is minted on purpose so Setup is
 *    reachable — so returning the full list would let any authenticated stranger enumerate
 *    every org/user that installed the App. Filtered to the session's own grants, exactly like
 *    `GET /api/installations`; platform admins see all of them (they already hold
 *    platform-wide authority, and reviewing a relink needs the full picture).
 *  - **recentChanges** is the operator audit trail (who changed what). Platform admins only.
 *
 * Pure so the decision is unit-testable without AWS.
 */
export function scopeSettingsView<T extends SettingsView>(
  view: T,
  opts: { isPlatformAdmin: boolean; canSeeInstallation: (installationId: number) => boolean },
): T {
  if (opts.isPlatformAdmin) return { ...view, installationsHidden: 0 };
  const visible = view.installations.filter((i) => opts.canSeeInstallation(i.installationId));
  return {
    ...view,
    installations: visible,
    // The COUNT is not itself cross-tenant data (it names no account and no id), and withholding
    // it is what makes the screen lie: an operator whose grants cover none of this environment's
    // installations would otherwise be told the App is installed nowhere.
    installationsHidden: view.installations.length - visible.length,
    recentChanges: [],
  };
}
