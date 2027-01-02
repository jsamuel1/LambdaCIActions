import type { SQSEvent, SQSBatchResponse, SQSRecord } from 'aws-lambda';
import { getParam } from '../shared/ssm.js';
import {
  getFileContent,
  getRepoById,
  getRepoInstallationId,
  githubErrorStatus,
  listWorkflowFiles,
} from '../shared/github-app.js';
import { MAX_WORKFLOW_BYTES, parseWorkflow } from '../ingest/workflow-parser.js';
import { analyzeWorkflowCompat } from '../ingest/compat.js';
import { resolveFlavor, needsCustomFlavors } from '../provision/flavor.js';
import { loadRoutableCustomFlavors } from '../shared/flavor-store.js';
import type { CatalogFlavor } from '../shared/flavor-catalog.js';
import { putWorkflowAnalysis } from '../shared/workflow-store.js';
import { getRepo, setRepoFullName } from '../shared/install-store.js';
import {
  WorkflowParseError,
  type DiscoveryRequest,
  type ParsedJob,
  type WorkflowAnalysisRecord,
} from '../shared/types.js';

/**
 * Discovery λ — SQS consumer (spec 03 § Discovery, M3-S4).
 *
 * Per message (one repo to scan):
 *   1. Look up the repo's current name by its id, then list `.github/workflows/*.yml|yaml`
 *      via the installation token (contents:read).
 *   2. Fetch + parse each file (parseWorkflow — pure).
 *   3. Analyze compat per job (analyzeWorkflowCompat + resolveFlavor — pure), honoring
 *      the repo's FlavorMap override so the stored routing preview matches what
 *      Provision will actually resolve.
 *   4. Upsert one WorkflowAnalysisRecord per file (parse failures stored as parseError
 *      rows so the UI can surface them; they never break the scan).
 *
 * Failures throw per-record → SQS retry → DLQ (partial batch responses).
 *
 * Env: APP_ID_PARAM, APP_PEM_PARAM, TABLE_NAME.
 */

const APP_ID_PARAM = process.env.APP_ID_PARAM!;
const APP_PEM_PARAM = process.env.APP_PEM_PARAM!;

/** Kept under DynamoDB's 400 KB item limit, with room for its own encoding. */
const MAX_ANALYSIS_BYTES = 320 * 1024;

/** Most workflow files read in one scan. */
const MAX_FILES = 300;

/** When one scan stops reading more files. Well inside the λ's 300 s timeout (control-stack.ts). */
const SCAN_BUDGET_MS = 180_000;

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const failures: { itemIdentifier: string }[] = [];
  for (const record of event.Records) {
    try {
      await discoverOne(record);
    } catch (err) {
      console.error(
        JSON.stringify({
          msg: 'discovery failed',
          messageId: record.messageId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
}

async function discoverOne(record: SQSRecord): Promise<void> {
  const deadline = Date.now() + SCAN_BUDGET_MS;
  let req = JSON.parse(record.body) as DiscoveryRequest;
  const appId = await getParam(APP_ID_PARAM);
  const pem = await getParam(APP_PEM_PARAM);
  const creds = { appId, pem, installationId: req.installationId };
  // The results are stored under the repo id, so the name to read comes from that id.
  const undefinedIf404 = (err: unknown): undefined => {
    if (githubErrorStatus(err) === 404) return undefined;
    throw err;
  };
  const current = await getRepoById({ ...creds, repoId: req.repoId }).catch(undefinedIf404);
  if (!current) {
    console.log(JSON.stringify({ msg: 'discovery skipped, repo not found', repoId: req.repoId }));
    return;
  }
  const { owner, repo, repoFullName } = current;
  // A repo has one set of analyses, and it belongs to the installation the repo is in now.
  const installedIn = await getRepoInstallationId({ appId, pem, owner, repo }).catch(undefinedIf404);
  if (installedIn !== req.installationId) {
    console.log(
      JSON.stringify({ msg: 'discovery skipped, repo is in another installation', repoId: req.repoId }),
    );
    return;
  }
  req = { ...req, owner, repo, repoFullName };
  const auth = { ...creds, owner, repo };

  // Per-repo FlavorMap override + onboarding mode (may not exist yet — e.g.
  // installation.created races the repo row write; fall back to no overrides / label mode).
  const repoRecord = await getRepo(req.installationId, req.repoId).catch(() => undefined);
  if (repoRecord && repoRecord.repoFullName !== repoFullName) {
    await setRepoFullName(req.installationId, req.repoId, repoFullName);
  }
  const flavorMap = repoRecord?.flavorMap;
  // `mode` is load-bearing for the stored routing preview (M5, ADR-030): without it an
  // adopt-mode repo's `ubuntu-latest` jobs resolve through the FALLBACK, so every stored
  // route reads `fallback to base (no matching label)` — a reason the console renders
  // verbatim, contradicting the adopt-mode routing Provision will actually apply. The stored
  // `routes[jobId].flavor` is also what the auto-rewrite planner reads to choose the label it
  // inserts (ADR-031), so a fallback-derived flavor would leak into the customer's PR.
  const mode = repoRecord?.mode;

  // Custom flavors (ADR-040), loaded AT MOST ONCE per scan and only if some job in this repo
  // could actually resolve to one. Discovery writes the stored routing preview the console
  // renders and the auto-rewrite planner reads (ADR-031), so it has to compose the same catalog
  // Provision will: without this, a job labelled `lambda-ci-custom-gpu` would be previewed as
  // `fallback to base` while Provision routed it to the custom flavor — the preview contradicting
  // the behavior, which is the specific failure the `mode` note above documents.
  //
  // Memoized rather than eager so an installation with no custom flavors performs no I/O, and
  // rather than per-job so a 40-job repo does not issue 40 identical queries.
  let customFlavors: readonly CatalogFlavor[] | undefined;
  let customLoaded = false;
  const loadCustom = async (): Promise<readonly CatalogFlavor[] | undefined> => {
    if (!customLoaded) {
      customLoaded = true;
      customFlavors = await loadRoutableCustomFlavors(req.installationId);
    }
    return customFlavors;
  };

  const files = await listWorkflowFiles(auth);
  console.log(
    JSON.stringify({ msg: 'discovery scan', repo: req.repoFullName, reason: req.reason, files: files.length }),
  );

  for (const [i, file] of files.entries()) {
    // The contents API does not return files over 1 MB, so an oversized one is not fetched at all.
    const notRead =
      i >= MAX_FILES
        ? `not scanned: a scan reads at most ${MAX_FILES} workflow files`
        : Date.now() > deadline
          ? 'not scanned: the scan reached its time limit'
          : (file.size ?? 0) > MAX_WORKFLOW_BYTES
            ? `larger than ${MAX_WORKFLOW_BYTES} bytes`
            : undefined;
    const { content, sha } = notRead
      ? { content: '', sha: file.sha }
      : await getFileContent({ ...auth, path: file.path });
    const iso = new Date().toISOString();
    const base: Pick<
      WorkflowAnalysisRecord,
      'repoId' | 'installationId' | 'repoFullName' | 'path' | 'lastParsedSha' | 'createdAt' | 'updatedAt'
    > = {
      repoId: req.repoId,
      installationId: req.installationId,
      repoFullName: req.repoFullName,
      path: file.path,
      lastParsedSha: sha,
      createdAt: iso,
      updatedAt: iso,
    };

    let analysis: WorkflowAnalysisRecord;
    try {
      if (notRead) throw new WorkflowParseError(file.path, notRead);
      const parsed = parseWorkflow(file.path, content);
      // Resolve the read BEFORE building `resolveFn`, because resolution is pure/synchronous.
      //
      // Detection is deliberately limited to labels + FlavorMap, matching what this preview
      // already consumes. Discovery does not pass `defaultFlavor` to the resolver (it never has),
      // so a repo whose `defaultFlavor` is a custom flavor is no more and no less visible here
      // than one whose default is a built-in. Threading `defaultFlavor` in would change stored
      // previews for repos with NO custom flavors, which this card must not do; the pre-existing
      // preview/Provision divergence for `defaultFlavor` is noted for its own card.
      const custom = parsed.jobs.some((job) => needsCustomFlavors(job.runs_on, { flavorMap }))
        ? await loadCustom()
        : undefined;
      const resolveFn = (job: ParsedJob) =>
        resolveFlavor(job.runs_on, {
          flavorMap,
          signals: job.step_signals,
          mode,
          customFlavors: custom,
        });
      const compat = analyzeWorkflowCompat(parsed, resolveFn, custom);
      const routes: WorkflowAnalysisRecord['routes'] = {};
      for (const job of parsed.jobs) routes[job.id] = resolveFn(job);
      analysis = {
        ...base,
        name: parsed.name,
        parsed,
        compat: { level: compat.level, jobs: compat.jobs },
        routes,
      };
      if (Buffer.byteLength(JSON.stringify(analysis), 'utf8') > MAX_ANALYSIS_BYTES) {
        throw new WorkflowParseError(file.path, 'has too many jobs or values to store its analysis');
      }
    } catch (err) {
      if (!(err instanceof WorkflowParseError)) throw err;
      // Malformed or oversized YAML is a repo-content problem, not an infra failure — persist the
      // error for the UI and move on (no retry).
      analysis = { ...base, name: file.path.split('/').pop() ?? file.path, parseError: err.message };
    }
    await putWorkflowAnalysis(analysis);
  }
}
