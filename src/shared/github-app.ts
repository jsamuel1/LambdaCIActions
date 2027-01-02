import crypto from 'node:crypto';
import { redactLiterals } from './redact.js';
import { mintRunnerName, RUNNER_NAME_NONCE_BYTES } from './runner-name.js';

/**
 * GitHub App authentication chain (spec 01):
 *
 *   App PEM (SSM) → sign App JWT (RS256, <=10 min)
 *     → POST /app/installations/{id}/access_tokens → installation token (~60 min)
 *       → POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig → single-use JIT
 *
 * Zero external deps — node:crypto for RS256, global fetch for the API. Installation
 * tokens are cached per-installation until near expiry to respect rate limits.
 */

const GITHUB_API = 'https://api.github.com';
const UA = 'LambdaCIActions';

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Build a signed App JWT (RS256). `iat` is backdated 60s to tolerate clock skew; `exp` is
 * capped at GitHub's 10-minute maximum.
 */
export function createAppJwt(appId: string, pem: string, now: number = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60;
  const exp = iat + 9 * 60; // 9 min — safely under the 10-min ceiling
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = { iat, exp, iss: appId };

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64url(signer.sign(pem));
  return `${signingInput}.${signature}`;
}

interface CachedToken {
  token: string;
  expiresAt: number; // epoch ms
}
const tokenCache = new Map<number, CachedToken>();

/**
 * A non-2xx response from the GitHub REST API, carrying the status as DATA.
 *
 * The message shape is stable (`GitHub <path> failed HTTP <status>: <detail>`) because several
 * callers still match on that text (`isNotFound`, `classifyMintFailure`, the `ensureBranch`
 * existence probe). What `<detail>` CONTAINS narrowed in ADR-034: it is GitHub's own `message`
 * field, literal-redacted and capped, plus the request id — never the raw response body, which
 * a 4xx can quote a submitted credential back into. The phrases those callers match on live in
 * `message`, so the narrowing is behaviour-preserving for them.
 *
 * The typed `status` exists so the auto-rewrite λ can tell a benign "no commits between base
 * and head" 422 apart from a 403 (missing `pull_requests:write`), a 429 (rate limited) or a
 * 5xx — those must fail loudly and retry rather than be reported to the operator as "nothing
 * to do" (ADR-031).
 */
export class GithubApiError extends Error {
  readonly status: number;
  readonly responseText: string;
  /**
   * Parsed response body. Left UNSET by `githubJson` (ADR-034): the body is the leak vector
   * this class's redaction exists to close, so nothing populates it today. The field remains
   * for callers that construct the error themselves with a body they know to be safe.
   */
  readonly responseBody: unknown;
  constructor(path: string, status: number, responseText: string, responseBody?: unknown) {
    super(`GitHub ${path} failed HTTP ${status}: ${responseText}`);
    this.name = 'GithubApiError';
    this.status = status;
    this.responseText = responseText;
    this.responseBody = responseBody;
  }
}

/** A GitHub response whose body was not JSON. Carries the status, never the body. */
export class GithubNonJsonError extends Error {
  readonly status: number;
  constructor(path: string, status: number, bytes: number, requestId: string) {
    super(`GitHub ${path} returned non-JSON (HTTP ${status}, ${bytes} bytes)${requestId}`);
    this.name = 'GithubNonJsonError';
    this.status = status;
  }
}

/** The HTTP status of a GitHub API failure, or undefined when it was not an API response. */
export function githubErrorStatus(err: unknown): number | undefined {
  if (err instanceof GithubApiError) return err.status;
  // Errors that crossed a module/bundle boundary lose `instanceof`; fall back to the marker.
  const m = err instanceof Error ? /failed HTTP (\d{3})\b/.exec(err.message) : null;
  return m ? Number(m[1]) : undefined;
}

/**
 * Whether a 422 is GitHub's "No commits between <base> and <head>" — the ONE PR-open failure
 * that genuinely means there is no pull request to open (the head branch is already merged
 * into, or identical to, the base).
 */
export function isNoCommitsBetween(err: unknown): boolean {
  if (githubErrorStatus(err) !== 422) return false;
  const text = err instanceof Error ? err.message : String(err);
  return /no commits between/i.test(text);
}

async function githubJson<T>(
  path: string,
  init: {
    method?: string;
    token: string;
    tokenType: 'Bearer' | 'token';
    body?: unknown;
    /**
     * Plaintext secrets present in THIS request, redacted by literal value from any error
     * text. GitHub (or a proxy in front of it) can quote a rejected request value back, and an
     * opaque secret like a webhook secret has no shape the pattern guard can recognize.
     */
    redactValues?: readonly (string | undefined)[];
    /**
     * Abort the request (and its body read). A bare `fetch` has no deadline of its own, so a
     * caller on a budget — the ADR-041 smoke λ — passes one rather than hanging on a stalled
     * socket until the Lambda timeout.
     */
    signal?: AbortSignal;
    /**
     * The one status that counts as an answer. Anything else throws, and redirects are not
     * followed: a moved repository must not be read in place of the one that was asked for.
     * Without it, redirects are followed and only a status >= 400 throws.
     */
    expectStatus?: number;
  },
): Promise<{ status: number; body: T; link?: string }> {
  const clean = (text: string): string => redactLiterals(text, init.redactValues ?? []);
  const res = await fetch(`${GITHUB_API}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `${init.tokenType} ${init.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': UA,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    ...(init.signal ? { signal: init.signal } : {}),
    ...(init.expectStatus === undefined ? {} : { redirect: 'manual' as const }),
  });
  const text = await res.text();
  if (init.expectStatus !== undefined && res.status !== init.expectStatus) {
    throw new GithubApiError(path, res.status, `expected ${init.expectStatus}${requestIdOf(res)}`);
  }
  let body: T;
  let parsed = true;
  try {
    body = text ? (JSON.parse(text) as T) : ({} as T);
  } catch {
    parsed = false;
    body = {} as T;
  }
  if (!parsed) {
    // Do NOT echo the raw body: a non-JSON response comes from an intermediary (proxy, WAF,
    // error page) which may reflect the request — including a submitted credential.
    throw new GithubNonJsonError(path, res.status, text.length, requestIdOf(res));
  }
  if (res.status >= 400) {
    // Only GitHub's own `message` field, never the raw body, and literal-redacted on top:
    // 422 validation errors quote the offending request value back.
    //
    // Thrown as trunk's `GithubApiError` so `githubErrorStatus` / `isNoCommitsBetween` keep
    // working off `status`, but `responseText` carries ONLY the redacted message and
    // `responseBody` is deliberately omitted — passing `text`/`body` through would restore
    // exactly the raw-body leak this redaction exists to close.
    const message = (body as { message?: unknown }).message;
    const detail = typeof message === 'string' ? clean(message).slice(0, 200) : '';
    throw new GithubApiError(path, res.status, `${detail}${requestIdOf(res)}`);
  }
  return { status: res.status, body, link: res.headers?.get?.('link') ?? undefined };
}

/**
 * A paginated GitHub listing that could not be read to its end within the caller's page cap.
 *
 * Thrown rather than returning what was read: every smoke-run caller of a listing is looking for ONE
 * specific item (our nonce runner, our dispatched run, the job that carries our nonce), and on a
 * partial read "not found" would be indistinguishable from "not there". Treating that as absence
 * would score an image "the runner never registered" or leave registration residue behind. As an
 * error it is an orchestration fault, which the smoke λ maps to `pending` — never to a verdict.
 */
export class GithubListingIncompleteError extends Error {
  constructor(
    readonly path: string,
    readonly pagesRead: number,
  ) {
    super(`GitHub ${path} has more than ${pagesRead} page(s); the listing was not read to its end`);
    this.name = 'GithubListingIncompleteError';
  }
}

/** The `rel="next"` target of a GitHub `Link` header, as a path under {@link GITHUB_API}. */
export function nextPagePath(link: string | undefined): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (!m) continue;
    const url = m[1];
    // Only ever follow GitHub's own API host: the header is response data, not something to trust
    // as an arbitrary URL to send an installation token to.
    if (!url.startsWith(`${GITHUB_API}/`)) return undefined;
    return url.slice(GITHUB_API.length);
  }
  return undefined;
}

/**
 * Read every page of a GitHub list endpoint by following `Link: rel="next"`.
 *
 * `stop` lets a caller end early once a page proves nothing further can match (a newest-first run
 * list that has gone past the dispatch floor). Reaching `maxPages` with a next page still
 * advertised throws {@link GithubListingIncompleteError}; it is never reported as a complete read.
 */
async function githubPaged<TItem>(
  firstPath: string,
  pick: (body: unknown) => TItem[],
  init: { token: string; tokenType: 'Bearer' | 'token'; signal?: AbortSignal },
  opts: { maxPages: number; stop?: (page: TItem[]) => boolean },
): Promise<TItem[]> {
  const out: TItem[] = [];
  let path: string | undefined = firstPath;
  for (let page = 0; path; page++) {
    if (page >= opts.maxPages) throw new GithubListingIncompleteError(firstPath, page);
    const res: { body: unknown; link?: string } = await githubJson<unknown>(path, init);
    const items = pick(res.body);
    out.push(...items);
    if (opts.stop?.(items)) break;
    path = nextPagePath(res.link);
  }
  return out;
}

/** GitHub's request id, so an operator-facing error is still traceable in a support ticket. */
function requestIdOf(res: { headers: { get(name: string): string | null } }): string {
  const id = res.headers?.get?.('x-github-request-id');
  return id ? ` (request ${id.replace(/[^\x20-\x7e]/g, '').slice(0, 64)})` : '';
}

/**
 * Mint (or reuse a cached) installation token. Cached until 5 minutes before expiry to
 * cut API calls; a leaked token is short-lived anyway.
 */
export async function getInstallationToken(
  appId: string,
  pem: string,
  installationId: number,
  signal?: AbortSignal,
): Promise<string> {
  const cached = tokenCache.get(installationId);
  if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) return cached.token;

  const jwt = createAppJwt(appId, pem);
  const { body } = await githubJson<{ token: string; expires_at: string }>(
    `/app/installations/${installationId}/access_tokens`,
    { method: 'POST', token: jwt, tokenType: 'Bearer', signal },
  );
  tokenCache.set(installationId, {
    token: body.token,
    expiresAt: new Date(body.expires_at).getTime(),
  });
  return body.token;
}

/**
 * A failed step of the runner-cutoff read (ADR-065). The message is only our own step name plus a
 * failure category, so it is safe to log and show: no credential, response body or upstream text.
 */
export class RunnerScheduleError extends Error {
  constructor(step: string, category: string) {
    super(`${step}: ${category}`);
    this.name = 'RunnerScheduleError';
  }
}

/**
 * GitHub's end-of-life schedule for one runner version, as seen by one configured repository.
 *
 * Mints its own token, scoped to that repository with `administration: read`. It neither reads nor
 * fills `tokenCache`: that cache is keyed by installation alone, so sharing it would hand this
 * caller an unrestricted token, or hand another caller this one. Every step accepts only its
 * documented success status. The body is returned unvalidated; `evaluateCutoffs` decides what it
 * means.
 */
export async function getRunnerVersionSchedule(params: {
  appId: string;
  pem: string;
  owner: string;
  repo: string;
  version: string;
  /** Abort the requests, see `githubJson`. */
  signal?: AbortSignal;
}): Promise<unknown> {
  const { owner, repo, signal } = params;
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      const category =
        err instanceof GithubApiError
          ? `HTTP ${err.status}`
          : err instanceof GithubNonJsonError
            ? `invalid JSON (HTTP ${err.status})`
            : 'request failed';
      throw new RunnerScheduleError(name, category);
    }
  };

  let jwt: string;
  try {
    jwt = createAppJwt(params.appId, params.pem);
  } catch {
    throw new RunnerScheduleError('app credentials', 'private key is not usable');
  }

  const installation = await step('installation lookup', () =>
    githubJson<{ id?: unknown } | null>(`/repos/${owner}/${repo}/installation`, {
      token: jwt,
      tokenType: 'Bearer',
      signal,
      expectStatus: 200,
    }),
  );
  const installationId = installation.body?.id;
  if (!Number.isSafeInteger(installationId)) {
    throw new RunnerScheduleError('installation lookup', 'unusable response');
  }

  const minted = await step('token mint', () =>
    githubJson<{ token?: unknown } | null>(`/app/installations/${installationId}/access_tokens`, {
      method: 'POST',
      token: jwt,
      tokenType: 'Bearer',
      body: { repositories: [repo], permissions: { administration: 'read' } },
      signal,
      expectStatus: 201,
    }),
  );
  const token = minted.body?.token;
  if (typeof token !== 'string' || !token) {
    throw new RunnerScheduleError('token mint', 'unusable response');
  }

  const schedule = await step('schedule read', () =>
    githubJson<unknown>(
      `/repos/${owner}/${repo}/actions/runners/deprecations/${encodeURIComponent(params.version)}`,
      { token, tokenType: 'token', signal, expectStatus: 200 },
    ),
  );
  return schedule.body;
}

/**
 * Generate a single-use JIT runner config for one repo (ADR-003). Returns both encoded payload
 * consumed by the microVM and exact registered runner name used to authenticate later assignment
 * evidence. Labels and work dir are fixed at mint time so the runner cannot self-relabel.
 */
export interface GeneratedJitConfig {
  encodedJitConfig: string;
  runnerName: string;
}

export async function generateJitConfig(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
  runId: number;
  jobId: number;
  labels: string[];
}): Promise<GeneratedJitConfig> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  // Runner name must be unique per registration; scope it to the job. The (runId, jobId) it
  // embeds is LOAD-BEARING, not a debugging nicety: GitHub matches a JIT runner by label and
  // may hand it a different queued job entirely, and this name — echoed back on every later
  // `workflow_job` delivery as `runner_name` — is the only thing that makes that reshuffle
  // recoverable. Format owned by `shared/runner-name` so mint and parse cannot drift (ADR-061).
  const name = mintRunnerName(
    params.runId,
    params.jobId,
    crypto.randomBytes(RUNNER_NAME_NONCE_BYTES).toString('hex'),
  );
  const { body } = await githubJson<{ encoded_jit_config: string }>(
    `/repos/${params.owner}/${params.repo}/actions/runners/generate-jitconfig`,
    {
      method: 'POST',
      token,
      tokenType: 'token',
      body: {
        name,
        runner_group_id: 1, // repo-level default group (spec 01 OQ-1: repo-level v1)
        labels: params.labels,
        work_folder: '_work',
      },
    },
  );
  return { encodedJitConfig: body.encoded_jit_config, runnerName: name };
}

/** Test hook. */
export function _clearTokenCache(): void {
  tokenCache.clear();
}

// ---- operator OAuth (spec 04 § Auth, M4) ------------------------------------

/** GitHub's OAuth authorize endpoint (web flow). */
export const OAUTH_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';

/**
 * Exchange an OAuth `code` for a **user** access token (spec 04 § Auth). The token is used
 * once — to identify the operator and read which repos they may use (ADR-068) — and is then
 * discarded; it is never persisted or put in the session cookie (ADR-022).
 */
export async function exchangeOauthCode(params: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  /** Abort the request — see `githubJson`. */
  signal?: AbortSignal;
}): Promise<string> {
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    signal: params.signal,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': UA,
    },
    body: JSON.stringify({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
    }),
  });
  const text = await res.text();
  let body: { access_token?: string; error?: string; error_description?: string };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error(`GitHub OAuth token exchange returned non-JSON (HTTP ${res.status})`);
  }
  if (!body.access_token) {
    throw new Error(
      `GitHub OAuth token exchange failed: ${body.error ?? `HTTP ${res.status}`}` +
        (body.error_description ? ` — ${body.error_description}` : ''),
    );
  }
  return body.access_token;
}

/** The authenticated operator's GitHub login. */
export async function getOauthUser(
  userToken: string,
  signal?: AbortSignal,
): Promise<{ login: string; id: number }> {
  const { body } = await githubJson<{ login: string; id: number }>('/user', {
    token: userToken,
    tokenType: 'Bearer',
    signal,
  });
  return { login: body.login, id: body.id };
}

/** An installation of this App that a user has some access to. */
export interface UserInstallation {
  installationId: number;
  accountLogin: string;
  accountId?: number;
  accountType?: string;
  suspended: boolean;
}

/**
 * Installations of THIS App that the user can see (`GET /user/installations`).
 *
 * GitHub lists an installation when the user has read, write or admin access to something in
 * it. What they may do with each repo comes from {@link listUserInstallationRepos}.
 */
export async function listUserInstallations(
  userToken: string,
  signal?: AbortSignal,
): Promise<UserInstallation[]> {
  interface Raw {
    id: number;
    account?: { login?: string; id?: number; type?: string };
    suspended_at?: string | null;
  }
  const raw = await githubPaged<Raw>(
    '/user/installations?per_page=100',
    (body) => (body as { installations?: Raw[] }).installations ?? [],
    { token: userToken, tokenType: 'Bearer', signal },
    { maxPages: 10 },
  );
  return raw.map((i) => ({
    installationId: i.id,
    accountLogin: i.account?.login ?? '',
    accountId: i.account?.id,
    accountType: i.account?.type,
    suspended: Boolean(i.suspended_at),
  }));
}

/**
 * The repos of one installation the user has access to, with GitHub's own answer on whether they
 * may read and administer each. A missing or non-boolean permission counts as no.
 */
export async function listUserInstallationRepos(
  userToken: string,
  installationId: number,
  signal?: AbortSignal,
): Promise<{ repoId: number; read: boolean; admin: boolean }[]> {
  interface Raw {
    id: number;
    permissions?: { pull?: unknown; admin?: unknown };
  }
  const raw = await githubPaged<Raw>(
    `/user/installations/${installationId}/repositories?per_page=100`,
    (body) => (body as { repositories?: Raw[] }).repositories ?? [],
    { token: userToken, tokenType: 'Bearer', signal },
    { maxPages: 50 },
  );
  return raw.map((r) => ({
    repoId: r.id,
    read: r.permissions?.pull === true,
    admin: r.permissions?.admin === true,
  }));
}

// ---- App identity + webhook introspection (spec 04 Settings, ADR-034) --------

/** Identity of the App the environment's stored credentials actually authenticate as. */
export interface AppIdentity {
  appId: number;
  name: string;
  slug: string;
  htmlUrl: string;
  ownerLogin: string;
  events: string[];
  permissions: Record<string, string>;
}

/**
 * `GET /app` with an App JWT — the live proof that the stored `app-id` + `app-pem` pair is
 * valid and which App it belongs to. The Settings screen shows THIS rather than parroting
 * SSM back, so "App linked" can never be green while the credentials are broken.
 */
export async function getAppIdentity(appId: string, pem: string): Promise<AppIdentity> {
  const jwt = createAppJwt(appId, pem);
  const { body } = await githubJson<{
    id: number;
    name: string;
    slug: string;
    html_url: string;
    owner?: { login?: string };
    events?: string[];
    permissions?: Record<string, string>;
  }>('/app', { token: jwt, tokenType: 'Bearer' });
  return {
    appId: body.id,
    name: body.name,
    slug: body.slug,
    htmlUrl: body.html_url,
    ownerLogin: body.owner?.login ?? '',
    events: body.events ?? [],
    permissions: body.permissions ?? {},
  };
}

/** Every installation of the App, from GitHub (not our store) — App JWT scoped. */
export async function listAppInstallations(
  appId: string,
  pem: string,
): Promise<{ installationId: number; accountLogin: string; suspended: boolean }[]> {
  const jwt = createAppJwt(appId, pem);
  const { body } = await githubJson<
    { id: number; account?: { login?: string }; suspended_at?: string | null }[]
  >('/app/installations?per_page=100', { token: jwt, tokenType: 'Bearer' });
  if (!Array.isArray(body)) return [];
  return body.map((i) => ({
    installationId: i.id,
    accountLogin: i.account?.login ?? '',
    suspended: Boolean(i.suspended_at),
  }));
}

/**
 * The App's webhook configuration (`GET /app/hook/config`, App JWT).
 *
 * GitHub returns the webhook `secret` field as a masked placeholder, never the real value —
 * we drop the field entirely anyway and report only whether one is configured, so no code
 * path can carry it toward the UI (AGENTS.md hard rule).
 */
export interface AppHookConfig {
  url: string;
  contentType: string;
  insecureSsl: boolean;
  secretConfigured: boolean;
}

export async function getAppHookConfig(appId: string, pem: string): Promise<AppHookConfig> {
  const jwt = createAppJwt(appId, pem);
  const { body } = await githubJson<{
    url?: string;
    content_type?: string;
    insecure_ssl?: string | number;
    secret?: string;
  }>('/app/hook/config', { token: jwt, tokenType: 'Bearer' });
  return {
    url: body.url ?? '',
    contentType: body.content_type ?? '',
    insecureSsl: String(body.insecure_ssl ?? '0') !== '0',
    secretConfigured: typeof body.secret === 'string' && body.secret.length > 0,
  };
}

/**
 * Point the App's webhook at this deployment and set the signing secret
 * (`PATCH /app/hook/config`, App JWT).
 *
 * This is REQUIRED for a relink to be coherent, not a convenience. Storing a new
 * `webhook-secret` in SSM without telling GitHub means GitHub keeps signing with the old one
 * and Ingest's HMAC check rejects every subsequent delivery (401) — a rotation would silently
 * take the environment offline. Same for the URL: a freshly created App points wherever its
 * manifest said, which is not necessarily this deployment.
 *
 * The secret travels OUT to GitHub only; nothing is read back (GitHub masks it anyway) and
 * this function returns no value.
 */
export async function updateAppHookConfig(
  appId: string,
  pem: string,
  config: { url?: string; secret?: string },
): Promise<void> {
  const body: Record<string, string> = { content_type: 'json', insecure_ssl: '0' };
  if (config.url) body.url = config.url;
  if (config.secret) body.secret = config.secret;
  const jwt = createAppJwt(appId, pem);
  await githubJson<unknown>('/app/hook/config', {
    method: 'PATCH',
    token: jwt,
    tokenType: 'Bearer',
    body,
    // The webhook secret is the one plaintext we send to GitHub on this path; if GitHub
    // rejects the request and quotes it back, it must not survive into `hookError`.
    redactValues: [config.secret],
  });
}

/** One row of GitHub's own delivery log for the App's webhook. */
export interface AppHookDelivery {
  id: number;
  guid: string;
  event: string;
  action: string | null;
  status: string;
  statusCode: number;
  deliveredAt: string;
  durationMs: number;
  redelivery: boolean;
}

/**
 * `GET /app/hook/deliveries` — GitHub's view of whether it can actually reach us. This is
 * the only *external* evidence of webhook health: our own heartbeat row proves deliveries
 * that arrived, this proves the ones that did not (wrong URL after a redeploy, 5xx, TLS).
 */
export async function listAppHookDeliveries(
  appId: string,
  pem: string,
  perPage = 20,
): Promise<AppHookDelivery[]> {
  const jwt = createAppJwt(appId, pem);
  const { body } = await githubJson<
    {
      id: number;
      guid: string;
      event: string;
      action: string | null;
      status: string;
      status_code: number;
      delivered_at: string;
      duration: number;
      redelivery: boolean;
    }[]
  >(`/app/hook/deliveries?per_page=${Math.min(Math.max(perPage, 1), 100)}`, {
    token: jwt,
    tokenType: 'Bearer',
  });
  if (!Array.isArray(body)) return [];
  return body.map((d) => ({
    id: d.id,
    guid: d.guid,
    event: d.event,
    action: d.action ?? null,
    status: d.status,
    statusCode: d.status_code,
    deliveredAt: d.delivered_at,
    // GitHub reports duration in seconds (float).
    durationMs: Math.round((d.duration ?? 0) * 1000),
    redelivery: Boolean(d.redelivery),
  }));
}

/**
 * Ask GitHub to re-deliver a past delivery (`POST /app/hook/deliveries/{id}/attempts`).
 * This is the "Test webhook delivery" round-trip: GitHub re-sends a real, signature-signed
 * payload, so a success proves URL + TLS + our webhook secret all still agree.
 */
export async function redeliverAppHook(
  appId: string,
  pem: string,
  deliveryId: number,
): Promise<void> {
  const jwt = createAppJwt(appId, pem);
  await githubJson<unknown>(`/app/hook/deliveries/${deliveryId}/attempts`, {
    method: 'POST',
    token: jwt,
    tokenType: 'Bearer',
  });
}

// ---- workflow discovery (spec 03 § Discovery) -------------------------------

/** A workflow file listed under `.github/workflows` (subset of the contents API shape). */
export interface WorkflowFileRef {
  path: string;
  sha: string;
  /** File size in bytes, when GitHub lists it. */
  size?: number;
}

/**
 * List `*.yml|*.yaml` files under `.github/workflows` for a repo (contents:read).
 * A repo without the directory (404) yields `[]` — not an error.
 */
export async function listWorkflowFiles(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
}): Promise<WorkflowFileRef[]> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  let body: { type: string; path: string; sha: string; name: string; size?: number }[];
  try {
    ({ body } = await githubJson<typeof body>(
      `/repos/${params.owner}/${params.repo}/contents/.github/workflows`,
      { token, tokenType: 'token' },
    ));
  } catch (err) {
    // No workflows directory → nothing to ingest.
    if (err instanceof Error && err.message.includes('HTTP 404')) return [];
    throw err;
  }
  if (!Array.isArray(body)) return [];
  return body
    .filter((f) => f.type === 'file' && /\.ya?ml$/i.test(f.name))
    .map((f) => ({ path: f.path, sha: f.sha, ...(typeof f.size === 'number' ? { size: f.size } : {}) }));
}

/**
 * Fetch one file's raw contents (contents:read). The contents API returns base64 for
 * files ≤ 1 MB — plenty for workflow YAML.
 *
 * `ref` (branch, tag or commit sha) selects which version to read. It matters for the
 * rewrite flow: the blob sha returned here is what guards the subsequent write, so reading
 * the default branch while writing to an existing rewrite branch would always 409.
 */
export async function getFileContent(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
  path: string;
  ref?: string;
}): Promise<{ content: string; sha: string }> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  const query = params.ref ? `?ref=${encodeURIComponent(params.ref)}` : '';
  const { body } = await githubJson<{ content?: string; encoding?: string; sha: string }>(
    `/repos/${params.owner}/${params.repo}/contents/${encodeContentPath(params.path)}${query}`,
    { token, tokenType: 'token' },
  );
  if (body.encoding !== 'base64' || typeof body.content !== 'string') {
    throw new Error(`GitHub contents for '${params.path}' not base64 (encoding=${body.encoding})`);
  }
  return { content: Buffer.from(body.content, 'base64').toString('utf8'), sha: body.sha };
}

// ---- auto-rewrite PR (spec 03 § Auto-rewrite, ADR-031, M5) -------------------
//
// These are the ONLY functions in the codebase that write to a customer repository, and they
// need the App's elevated `contents:write` + `pull_requests:write` permissions. They are
// therefore:
//   - reachable only from the dedicated rewrite λ (never the management API),
//   - gated by a deployment flag AND a per-repo opt-in (ADR-031),
//   - branch + PR only: no direct commit to the default branch, never a force-push.

/**
 * A repository's current name and default branch, looked up by its id, which stays the same when the
 * repository is renamed. Throws a 404 {@link GithubApiError} when there is none.
 */
export async function getRepoById(params: {
  appId: string;
  pem: string;
  installationId: number;
  repoId: number;
}): Promise<{ owner: string; repo: string; repoFullName: string; defaultBranch: string }> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  const { body } = await githubJson<{ id?: number; full_name?: string; default_branch?: string }>(
    `/repositories/${params.repoId}`,
    { token, tokenType: 'token' },
  );
  const [owner, repo] = (body.full_name ?? '').split('/');
  if (body.id !== params.repoId || !owner || !repo || !body.default_branch) {
    throw new Error(`GitHub's answer for repository ${params.repoId} is incomplete`);
  }
  return { owner, repo, repoFullName: `${owner}/${repo}`, defaultBranch: body.default_branch };
}

/** The installation a repo belongs to now. Throws a 404 {@link GithubApiError} when there is none. */
export async function getRepoInstallationId(params: {
  appId: string;
  pem: string;
  owner: string;
  repo: string;
}): Promise<number> {
  const { body } = await githubJson<{ id?: number }>(
    `/repos/${params.owner}/${params.repo}/installation`,
    { token: createAppJwt(params.appId, params.pem), tokenType: 'Bearer' },
  );
  if (typeof body.id !== 'number') {
    throw new Error(`GitHub's answer for the installation of ${params.owner}/${params.repo} is incomplete`);
  }
  return body.id;
}

/** Repo metadata we need to branch from (`default_branch`). */
export async function getRepoDefaultBranch(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
}): Promise<string> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  const { body } = await githubJson<{ default_branch?: string }>(
    `/repos/${params.owner}/${params.repo}`,
    { token, tokenType: 'token', signal: params.signal },
  );
  if (!body.default_branch) throw new Error('GitHub repo response has no default_branch');
  return body.default_branch;
}

/**
 * Encode a ref for use in a URL PATH, keeping `/` as a literal separator.
 *
 * `encodeURIComponent` on the whole ref is wrong here: `GET /repos/{o}/{r}/git/ref/{ref}`
 * matches the ref as literal path segments and does NOT decode `%2F` back into a separator,
 * so `heads/lambda-ci-actions%2Fadopt-labels-dev` 404s even though the branch exists. Our
 * rewrite branch always contains a slash (`rewriteBranchName`), so this was the normal case,
 * not an edge one:
 *   - the existence probe 404s, which `ensureBranch` reads as "branch absent",
 *   - the create then fails `422 Reference already exists` (its BODY is unencoded, so the
 *     first run really did create the branch),
 *   - the whole rewrite request errors, SQS redelivers, and it DLQs — i.e. the second
 *     "Open rewrite PR" click could never succeed, and `planRef` would have read the wrong
 *     ref even if it had.
 * Per-segment encoding keeps a `#`/`?`/space in a branch name escaped while leaving the
 * hierarchy intact.
 */
function encodeRefPath(ref: string): string {
  return ref.split('/').map(encodeURIComponent).join('/');
}

/**
 * Percent-encode a repository file path for the contents API, per SEGMENT.
 *
 * `encodeURI` is wrong here: it deliberately leaves `#` and `?` unescaped, so a workflow
 * legitimately named `release#arm.yml` would be sent as a URL fragment (silently dropped
 * from the request path) and `release?arm.yml` would start a query string — the read 404s
 * and is misreported as a deleted workflow, and the write targets the wrong resource.
 * Encode each segment and rejoin on `/`, which must stay a separator.
 */
function encodeContentPath(filePath: string): string {
  return filePath.split('/').map(encodeURIComponent).join('/');
}

/**
 * The tip sha of a branch, or undefined when it does not exist.
 *
 * Separate from `ensureBranch` because the rewrite λ must know whether the branch exists
 * WITHOUT creating it: creating a branch is a visible, permanent change to the customer's
 * repository, and it must not happen for a request that turns out to have nothing to rewrite.
 */
export async function getBranchSha(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
  branch: string;
}): Promise<string | undefined> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  try {
    const { body } = await githubJson<{ object?: { sha?: string } }>(
      `/repos/${params.owner}/${params.repo}/git/ref/heads/${encodeRefPath(params.branch)}`,
      { token, tokenType: 'token' },
    );
    return body.object?.sha;
  } catch (err) {
    if (err instanceof Error && err.message.includes('HTTP 404')) return undefined;
    throw err;
  }
}

/** GitHub lists at most this many files in one comparison. */
const COMPARE_FILES_MAX = 300;

/**
 * What a commit changes relative to the point where it left `base` (what a PR would show).
 * `complete` is false when GitHub may have cut the file list short.
 */
export async function compareToBase(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
  base: string;
  headSha: string;
}): Promise<{ mergeBaseSha: string; files: { path: string; status: string }[]; complete: boolean }> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  const { body } = await githubJson<{
    merge_base_commit?: { sha?: string };
    files?: { filename: string; status: string }[];
  }>(
    `/repos/${params.owner}/${params.repo}/compare/${encodeRefPath(params.base)}...${params.headSha}`,
    { token, tokenType: 'token' },
  );
  const mergeBaseSha = body.merge_base_commit?.sha;
  if (!mergeBaseSha || !Array.isArray(body.files)) {
    throw new Error('GitHub comparison has no merge base or file list');
  }
  return {
    mergeBaseSha,
    files: body.files.map((f) => ({ path: f.filename, status: f.status })),
    complete: body.files.length < COMPARE_FILES_MAX,
  };
}

/**
 * Ensure a branch exists at the tip of `fromBranch`.
 *
 * If the branch already exists it is left ALONE (not reset): the operator may have pushed
 * review fixes onto our PR branch, and resetting it would be a force-push — explicitly out
 * of bounds (spec 03: "never force-pushed").
 */
export async function ensureBranch(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
  branch: string;
  fromBranch: string;
}): Promise<{ created: boolean; sha: string }> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  const base = `/repos/${params.owner}/${params.repo}`;

  try {
    const { body } = await githubJson<{ object?: { sha?: string } }>(
      `${base}/git/ref/heads/${encodeRefPath(params.branch)}`,
      { token, tokenType: 'token' },
    );
    if (body.object?.sha) return { created: false, sha: body.object.sha };
  } catch (err) {
    if (!(err instanceof Error && err.message.includes('HTTP 404'))) throw err;
  }

  const { body: from } = await githubJson<{ object?: { sha?: string } }>(
    `${base}/git/ref/heads/${encodeRefPath(params.fromBranch)}`,
    { token, tokenType: 'token' },
  );
  const sha = from.object?.sha;
  if (!sha) throw new Error(`cannot resolve '${params.fromBranch}' tip`);

  await githubJson(`${base}/git/refs`, {
    method: 'POST',
    token,
    tokenType: 'token',
    body: { ref: `refs/heads/${params.branch}`, sha },
  });
  return { created: true, sha };
}

/** Commit one file's new content onto a branch (contents:write). */
export async function putFileOnBranch(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
  branch: string;
  path: string;
  content: string;
  /** Blob sha of the version we rewrote — GitHub rejects the write if the file moved on. */
  sha: string;
  message: string;
}): Promise<void> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  await githubJson(`/repos/${params.owner}/${params.repo}/contents/${encodeContentPath(params.path)}`, {
    method: 'PUT',
    token,
    tokenType: 'token',
    body: {
      message: params.message,
      content: Buffer.from(params.content, 'utf8').toString('base64'),
      branch: params.branch,
      // Optimistic concurrency: the sha is the blob we planned against. If someone edited the
      // workflow between plan and apply, GitHub 409s instead of us clobbering their change.
      sha: params.sha,
    },
  });
}

/**
 * The open PR from `branch`, if any. Extracted so both `ensurePullRequest` and the rewrite
 * λ's no-change path can use it: a second apply legitimately produces no edits (the first one
 * already rewrote every job), and the operator still needs the link to the PR that is waiting
 * for them.
 */
export async function findOpenPullRequest(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
  branch: string;
}): Promise<{ url: string; number: number } | undefined> {
  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  const { body } = await githubJson<{ number: number; html_url: string }[]>(
    `/repos/${params.owner}/${params.repo}/pulls?state=open&head=${encodeURIComponent(`${params.owner}:${params.branch}`)}`,
    { token, tokenType: 'token' },
  );
  if (!Array.isArray(body) || body.length === 0) return undefined;
  return { url: body[0].html_url, number: body[0].number };
}

/**
 * Open a PR from `branch` into `base`, or return the existing open one. Idempotent: a second
 * apply for the same repo updates the branch and reuses the PR rather than opening a dupe.
 */
export async function ensurePullRequest(params: {
  appId: string;
  pem: string;
  installationId: number;
  owner: string;
  repo: string;
  branch: string;
  base: string;
  title: string;
  body: string;
}): Promise<{ url: string; number: number; created: boolean }> {
  const existing = await findOpenPullRequest(params);
  if (existing) return { ...existing, created: false };

  const token = await getInstallationToken(params.appId, params.pem, params.installationId);
  const repoPath = `/repos/${params.owner}/${params.repo}`;
  const { body: pr } = await githubJson<{ number: number; html_url: string }>(`${repoPath}/pulls`, {
    method: 'POST',
    token,
    tokenType: 'token',
    body: { title: params.title, body: params.body, head: params.branch, base: params.base },
  });
  return { url: pr.html_url, number: pr.number, created: true };
}

// ---- custom-flavor smoke validation (ADR-041) -------------------------------

/**
 * Mint the single-use JIT runner config for a smoke run.
 *
 * Separate from {@link generateJitConfig} rather than a flag on it, because the two differ in the
 * one field that matters for safety. A real job's runner is minted with the job's OWN `runs-on`
 * labels, verbatim, so GitHub can assign it that job; a smoke runner is minted with ONLY the
 * one-shot nonce label, so the sole job it can ever be assigned is the validation workflow this
 * run dispatches. Sharing a code path would make that the caller's discipline instead of the
 * function's contract — and a smoke runner that accidentally advertised `lambda-ci-*` would run a
 * customer's production job on an image nothing has validated.
 *
 * `runnerId` is returned alongside the config because the smoke run has to be able to DELETE the
 * registration in its cleanup: a runner that registered and then never took its job (the
 * ADR-019/020 failure mode) stays in the repo's runner list as offline residue, in someone else's
 * repository, after we condemned the image.
 */
export async function generateSmokeJitConfig(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
  /** The one-shot nonce label. MUST be the only non-default label (see `smokeLabel`). */
  label: string;
  /** Runner name, so a leftover registration is identifiable in the repo's runner list. */
  name: string;
}): Promise<{ jitConfig: string; runnerId?: number }> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  const { body } = await githubJson<{
    encoded_jit_config: string;
    runner?: { id?: number };
  }>(`/repos/${params.owner}/${params.repo}/actions/runners/generate-jitconfig`, {
    method: 'POST',
    token,
    tokenType: 'token', signal: params.signal,
    body: {
      name: params.name,
      runner_group_id: 1,
      // Exactly one label. Not the job's labels, not `lambda-ci*` — see the note above.
      labels: [params.label],
      work_folder: '_work',
    },
  });
  return { jitConfig: body.encoded_jit_config, runnerId: body.runner?.id };
}

/**
 * Dispatch a `workflow_dispatch` workflow on a ref, with inputs.
 *
 * GitHub answers 204 with NO body — it does not tell you which run it created, which is why
 * {@link listWorkflowDispatchRuns} exists and why the caller must record the dispatch time
 * before calling this.
 */
export async function dispatchWorkflow(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
  /** Workflow file path (`.github/workflows/x.yml`) or its numeric id. */
  workflow: string;
  ref: string;
  inputs?: Record<string, string>;
}): Promise<void> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  await githubJson<Record<string, never>>(
    `/repos/${params.owner}/${params.repo}/actions/workflows/${encodeURIComponent(params.workflow)}/dispatches`,
    {
      method: 'POST',
      token,
      tokenType: 'token', signal: params.signal,
      body: { ref: params.ref, ...(params.inputs ? { inputs: params.inputs } : {}) },
    },
  );
}

/** One `workflow_dispatch`-triggered run of a workflow. */
export interface WorkflowDispatchRun {
  id: number;
  status?: string;
  conclusion?: string | null;
  /** Epoch ms of `created_at`, for "created at/after my dispatch" matching. */
  createdAt: number;
  htmlUrl?: string;
}

/**
 * List a workflow's `workflow_dispatch` runs, newest first.
 *
 * Scoped by `event=workflow_dispatch` and, when `createdAtOrAfterMs` is given, by GitHub's own
 * `created>=` filter, and read to completion: a busy repository can have pushed the run we are
 * looking for off the first page between our dispatch and a poll, and a partial read must not look
 * like "our run does not exist". Pages are followed via `Link: rel="next"` up to `maxPages`; a
 * listing still advertising a next page there throws {@link GithubListingIncompleteError} rather
 * than returning a truncated set. Paging also stops early once a (newest-first) page reaches a run
 * created before the floor, because nothing after it can match.
 *
 * The caller uses "created at or after the moment I dispatched" only to NARROW the candidates — the
 * dispatch API returns no run id, so there is nothing to match on directly. The window is not
 * sufficient on its own and must not be treated as identification: a concurrent or manual dispatch
 * of the same workflow in the same second would satisfy it. {@link listRunJobs} supplies the
 * nonce-bearing evidence that confirms a candidate.
 */
export async function listWorkflowDispatchRuns(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
  workflow: string;
  /** Only runs created at/after this epoch-ms instant (second granularity, floored). */
  createdAtOrAfterMs?: number;
  perPage?: number;
  maxPages?: number;
}): Promise<WorkflowDispatchRun[]> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  const per = Math.min(Math.max(params.perPage ?? 100, 1), 100);
  const floor =
    params.createdAtOrAfterMs !== undefined
      ? Math.floor(params.createdAtOrAfterMs / 1000) * 1000
      : undefined;
  const created =
    floor !== undefined
      ? `&created=${encodeURIComponent(`>=${new Date(floor).toISOString().replace(/\.\d{3}Z$/, 'Z')}`)}`
      : '';
  type Raw = {
    id?: number;
    status?: string;
    conclusion?: string | null;
    created_at?: string;
    html_url?: string;
  };
  const toRun = (r: Raw): WorkflowDispatchRun | undefined =>
    typeof r.id === 'number'
      ? {
          id: r.id,
          status: r.status,
          conclusion: r.conclusion ?? null,
          createdAt: r.created_at ? new Date(r.created_at).getTime() : 0,
          htmlUrl: r.html_url,
        }
      : undefined;
  const runs = await githubPaged<WorkflowDispatchRun>(
    `/repos/${params.owner}/${params.repo}/actions/workflows/${encodeURIComponent(params.workflow)}/runs` +
      `?event=workflow_dispatch&per_page=${per}${created}`,
    (body) =>
      ((body as { workflow_runs?: Raw[] }).workflow_runs ?? [])
        .map(toRun)
        .filter((r): r is WorkflowDispatchRun => r !== undefined),
    { token, tokenType: 'token', signal: params.signal },
    {
      maxPages: params.maxPages ?? 10,
      // Newest first: once a page holds a run older than the floor, every later page is older too.
      stop: (page) => floor !== undefined && page.some((r) => r.createdAt < floor),
    },
  );
  return runs
    .filter((r) => floor === undefined || r.createdAt >= floor)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** One job of a workflow run, with the fields that identify which runner served it. */
export interface WorkflowRunJob {
  id: number;
  name: string;
  status?: string;
  conclusion?: string | null;
  /** The runner that took the job. Empty while queued. */
  runnerName?: string;
  /** The job's resolved `runs-on` labels — where a validation nonce becomes observable. */
  labels: string[];
}

/**
 * List a workflow run's jobs.
 *
 * This is what makes smoke-run attribution sound rather than presumed. A GitHub JIT runner is
 * matched by LABEL, not bound to the job that caused it to be minted, and the dispatch API returns
 * no run id — so "the newest run created after I dispatched" is a candidate, not an identification.
 * A job's `labels` carry its resolved `runs-on`, which for the validation workflow contains the
 * one-shot nonce, and `runner_name` is the agent that actually served it. Either is positive
 * evidence that a given run is OURS; without one, a concurrent or manual dispatch of the same
 * workflow could lend its green conclusion to an image that never ran anything.
 */
export async function listRunJobs(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
  runId: number;
  maxPages?: number;
}): Promise<WorkflowRunJob[]> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  type RawJob = {
    id?: number;
    name?: string;
    status?: string;
    conclusion?: string | null;
    runner_name?: string | null;
    labels?: string[];
  };
  // Every page: the job carrying our nonce is the attribution evidence, and "not on page 1" is not
  // "not there". A run that exceeds the cap throws rather than reading as "not ours".
  const jobs = await githubPaged<RawJob>(
    `/repos/${params.owner}/${params.repo}/actions/runs/${params.runId}/jobs?per_page=100`,
    (body) => (body as { jobs?: RawJob[] }).jobs ?? [],
    { token, tokenType: 'token', signal: params.signal },
    { maxPages: params.maxPages ?? 5 },
  );
  return jobs
    .filter((j): j is { id: number } & typeof j => typeof j.id === 'number')
    .map((j) => ({
      id: j.id,
      name: typeof j.name === 'string' ? j.name : '',
      status: j.status,
      conclusion: j.conclusion ?? null,
      ...(typeof j.runner_name === 'string' && j.runner_name
        ? { runnerName: j.runner_name }
        : {}),
      labels: (j.labels ?? []).filter((l): l is string => typeof l === 'string'),
    }));
}

/** The live state of ONE workflow job, as GitHub reports it (`GET /actions/jobs/{job_id}`). */
export interface WorkflowJobStatus {
  id: number;
  runId?: number;
  /** `queued` | `waiting` | `in_progress` | `completed`. */
  status: string;
  conclusion?: string | null;
  /** Epoch ms of `created_at` — when THIS job (this attempt) entered the queue. */
  createdAt: number;
  /** The runner serving it, when assigned. */
  runnerName?: string;
  labels: string[];
}

/**
 * Read one workflow job's current status (`actions:read`).
 *
 * This is the Reaper's queue-reconciler ground truth (ADR-063): before re-provisioning a job our
 * run store believes is stranded, the sweep confirms with GitHub that the job is in fact still
 * `queued` — a row can be stale in either direction (the job may have been taken by a later
 * runner, cancelled, or re-run under a new job id). A per-job read rather than a repo-wide
 * `runs?status=queued` listing because the candidate set is already known from the run store, and
 * a queued job inside a partially-started run is invisible to the run-status filter (the run is
 * `in_progress`) while this read sees it.
 *
 * 404 → `undefined`: the run was deleted or aged out, which is an answer ("nothing to recover"),
 * not an error.
 */
export async function getWorkflowJob(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
  jobId: number;
}): Promise<WorkflowJobStatus | undefined> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  let body: {
    id?: number;
    run_id?: number;
    status?: string;
    conclusion?: string | null;
    created_at?: string;
    runner_name?: string | null;
    labels?: string[];
  };
  try {
    ({ body } = await githubJson<typeof body>(
      `/repos/${params.owner}/${params.repo}/actions/jobs/${params.jobId}`,
      { token, tokenType: 'token', signal: params.signal },
    ));
  } catch (err) {
    if (githubErrorStatus(err) === 404) return undefined;
    throw err;
  }
  if (typeof body.id !== 'number' || typeof body.status !== 'string') return undefined;
  return {
    id: body.id,
    runId: typeof body.run_id === 'number' ? body.run_id : undefined,
    status: body.status,
    conclusion: body.conclusion ?? null,
    createdAt: body.created_at ? new Date(body.created_at).getTime() : 0,
    ...(typeof body.runner_name === 'string' && body.runner_name
      ? { runnerName: body.runner_name }
      : {}),
    labels: (body.labels ?? []).filter((l): l is string => typeof l === 'string'),
  };
}

/** A self-hosted runner registered against a repository. */
export interface RepoRunner {
  id: number;
  name: string;
  status?: string;
  busy?: boolean;
  labels: string[];
}

/**
 * List a repository's self-hosted runners, optionally only the one with an exact `name`.
 *
 * The smoke run uses this to observe that its runner REGISTERED — the single fact that
 * distinguishes "the image booted but the agent never started" (ADR-019/020) from "the agent came
 * up and something later went wrong", and the two have completely different operator remedies —
 * and to find a registration whose mint response was lost, so it can be deleted. Both look for ONE
 * runner whose name we chose, so they pass `name`: GitHub filters server-side, and a repository
 * with hundreds of runners cannot push ours off the first page. Every page is still followed, and
 * a listing that exceeds `maxPages` throws {@link GithubListingIncompleteError} instead of reading
 * as "not registered".
 */
export async function listRepoRunners(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
  /** Exact runner name to filter on (GitHub's `name` query parameter). */
  name?: string;
  maxPages?: number;
}): Promise<RepoRunner[]> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  type RawRunner = {
    id?: number;
    name?: string;
    status?: string;
    busy?: boolean;
    labels?: { name?: string }[];
  };
  const runners = await githubPaged<RawRunner>(
    `/repos/${params.owner}/${params.repo}/actions/runners?per_page=100` +
      (params.name ? `&name=${encodeURIComponent(params.name)}` : ''),
    (body) => (body as { runners?: RawRunner[] }).runners ?? [],
    { token, tokenType: 'token', signal: params.signal },
    { maxPages: params.maxPages ?? 10 },
  );
  return runners
    .filter((r): r is { id: number; name: string } & typeof r =>
      typeof r.id === 'number' && typeof r.name === 'string',
    )
    // The server-side filter is the scalability fix; the exact client-side match is the guarantee,
    // so a filter GitHub ever widens to a prefix match can never hand back a bystander's runner.
    .filter((r) => !params.name || r.name.toLowerCase() === params.name.toLowerCase())
    .map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      busy: r.busy,
      labels: (r.labels ?? [])
        .map((l) => l.name)
        .filter((n): n is string => typeof n === 'string'),
    }));
}

/**
 * Cancel a workflow run.
 *
 * Cleanup for a smoke run whose job was never served. A dispatched run with nothing to take it sits
 * `queued` in the operator's Actions tab until GitHub expires it 24 hours later (observed live), so
 * a validation that condemns an image would otherwise leave a pending run behind as residue in
 * someone else's repository — the same reason `deleteRepoRunner` exists.
 *
 * Tolerates 404 (the run is already gone) and 409, which is what GitHub answers when the run has
 * already reached a terminal state and there is therefore nothing to cancel.
 */
export async function cancelWorkflowRun(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
  runId: number;
}): Promise<void> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  try {
    await githubJson<Record<string, never>>(
      `/repos/${params.owner}/${params.repo}/actions/runs/${params.runId}/cancel`,
      { method: 'POST', token, tokenType: 'token', signal: params.signal },
    );
  } catch (err) {
    const status = githubErrorStatus(err);
    if (status === 404 || status === 409) return;
    throw err;
  }
}

/**
 * Delete a runner registration.
 *
 * Cleanup, and the reason it must not throw on 404: the normal path is that the runner ALREADY
 * removed itself when its single-use JIT registration was consumed, so "not found" is the success
 * case. Any other error is surfaced, because a registration we failed to remove is residue we left
 * in an operator's repository.
 */
export async function deleteRepoRunner(params: {
  appId: string;
  pem: string;
  installationId: number;
  /** Abort the request(s) — see `githubJson`. */
  signal?: AbortSignal;
  owner: string;
  repo: string;
  runnerId: number;
}): Promise<void> {
  const token = await getInstallationToken(
    params.appId,
    params.pem,
    params.installationId,
    params.signal,
  );
  try {
    await githubJson<Record<string, never>>(
      `/repos/${params.owner}/${params.repo}/actions/runners/${params.runnerId}`,
      { method: 'DELETE', token, tokenType: 'token', signal: params.signal },
    );
  } catch (err) {
    if (githubErrorStatus(err) === 404) return;
    throw err;
  }
}
