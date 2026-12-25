import { getRunnerVersionSchedule, RunnerScheduleError } from '../shared/github-app.js';
import { emitMetrics, RUNNER_CUTOFF_METRIC } from '../shared/metrics.js';
import { evaluateCutoffs, parseCutoffRepo, type CutoffVerdict } from '../shared/runner-cutoff.js';
import { getParam } from '../shared/ssm.js';

/**
 * Runner-cutoff λ — scheduled check of GitHub's end-of-life dates for the runner agent we pin
 * (ADR-065). It runs in the control plane, not on a runner, so it still works when the cutoff has
 * stopped every runner.
 *
 * One attempt emits one `RunnerCutoffAtRisk` sample: 0 for supported, 1 for near, expired or
 * unknown. A failed read is a verdict, so it emits 1 instead of throwing. If the attempt never
 * gets that far (crash, timeout, disabled schedule), the alarm treats the missing sample as bad.
 *
 * The event is ignored: the repository and version come only from the deployed configuration.
 *
 * Env: LCA_ENV, RUNNER_CUTOFF_REPO, RUNNER_PIN_VERSION, APP_ID_PARAM, APP_PEM_PARAM.
 */

/** Whole-attempt budget, kept under the λ timeout so a hang is reported as `unknown`. */
const ATTEMPT_BUDGET_MS = 30_000;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function readCredentials(): Promise<{ appId: string; pem: string }> {
  try {
    const [appId, pem] = await Promise.all([
      getParam(requiredEnv('APP_ID_PARAM')),
      getParam(requiredEnv('APP_PEM_PARAM')),
    ]);
    return { appId, pem };
  } catch {
    throw new RunnerScheduleError('app credentials', 'not readable from SSM');
  }
}

async function check(version: string, now: () => number, signal: AbortSignal): Promise<CutoffVerdict> {
  const target = parseCutoffRepo(process.env.RUNNER_CUTOFF_REPO);
  const credentials = await readCredentials();
  const body = await getRunnerVersionSchedule({ ...credentials, ...target, version, signal });
  return evaluateCutoffs({ version, body, now: now() });
}

export function createHandler({ now = Date.now, budgetMs = ATTEMPT_BUDGET_MS } = {}) {
  return async (): Promise<Omit<CutoffVerdict, 'detail'>> => {
    // Without the env name the sample would land on another environment's metric. Fail instead:
    // this environment's alarm then sees no data.
    const env = requiredEnv('LCA_ENV');
    const version = process.env.RUNNER_PIN_VERSION ?? '';
    const ctl = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new RunnerScheduleError('check', 'timed out'));
        ctl.abort();
      }, budgetMs);
    });

    let verdict: CutoffVerdict;
    try {
      verdict = await Promise.race([check(version, now, ctl.signal), deadline]);
    } catch (err) {
      // Only RunnerScheduleError is known to be free of upstream text.
      const reason = err instanceof RunnerScheduleError ? err.message : 'check: failed';
      verdict = { status: 'unknown', version, reason };
    } finally {
      clearTimeout(timer);
    }

    // `detail` holds a raw response value, so it stops here.
    const { status, reason } = verdict;
    emitMetrics(
      [{ name: RUNNER_CUTOFF_METRIC, value: status === 'supported' ? 0 : 1, unit: 'Count' }],
      { env },
      { msg: 'runner cutoff check', status, runnerVersion: version, reason },
    );
    return { status, version, reason };
  };
}

export const handler = createHandler();
