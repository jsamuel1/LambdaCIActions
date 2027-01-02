import crypto from 'node:crypto';
import type { InstallationGrant } from '../shared/grant-store.js';

/**
 * Operator session (spec 04 § Auth, ADR-022).
 *
 * v1 is **GitHub-OAuth-only with a server-signed stateless session** — no Cognito, no
 * session table. The session is a compact JSON payload, HMAC-SHA256 signed with a secret
 * from SSM (`/lca/<env>/mgmt/session-secret`) and delivered as a `HttpOnly; Secure;
 * SameSite=Lax` cookie. It says who the operator is. What they may see and change is read from
 * their grant row on each request (ADR-068) and put in `installations`; the cookie is minted
 * with that list empty.
 *
 * The GitHub **user token is never put in the cookie** — it is used once at login to
 * read the operator's repo permissions, then discarded. That keeps a stolen cookie from
 * being replayed against the GitHub API, at the cost of re-login when access changes
 * (bounded by the session TTL).
 *
 * Everything here is pure (node:crypto only) so it is unit-testable without AWS.
 */

/** Session lifetime: 8 h — one working day, then the operator re-authenticates. */
export const SESSION_TTL_SECONDS = 8 * 60 * 60;

export const SESSION_COOKIE = 'lca_session';
export const OAUTH_STATE_COOKIE = 'lca_oauth_state';

/** An installation the session holder has access to, and what in it. Absent means no access. */
export type SessionInstallation = Pick<InstallationGrant, 'installationId' | 'accountLogin'> &
  Partial<InstallationGrant>;

export interface SessionPayload {
  /** Numeric GitHub user id. It is permanent, so decisions use it. */
  userId: number;
  /** GitHub login of the operator, for display. */
  login: string;
  /** Filled from the grant row by the handler; empty in the cookie. */
  installations: SessionInstallation[];
  /** Issued-at (epoch seconds). */
  iat: number;
  /** Expiry (epoch seconds). */
  exp: number;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function sign(body: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('base64url');
}

/** Encode + sign a session. Format: `<base64url(json)>.<base64url(hmac)>`. */
export function encodeSession(
  payload: Omit<SessionPayload, 'iat' | 'exp'>,
  secret: string,
  now: Date = new Date(),
): string {
  const iat = Math.floor(now.getTime() / 1000);
  const full: SessionPayload = { ...payload, iat, exp: iat + SESSION_TTL_SECONDS };
  const body = b64url(JSON.stringify(full));
  return `${body}.${sign(body, secret)}`;
}

/**
 * Verify + decode a session token. Returns undefined for anything untrustworthy:
 * malformed, bad signature (constant-time compared), or expired.
 */
export function decodeSession(
  token: string | undefined,
  secret: string,
  now: Date = new Date(),
): SessionPayload | undefined {
  if (!token) return undefined;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return undefined;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = sign(body, secret);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return undefined;
  let parsed: SessionPayload;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionPayload;
  } catch {
    return undefined;
  }
  if (!Number.isSafeInteger(parsed?.userId) || parsed.userId <= 0) return undefined;
  if (typeof parsed?.login !== 'string' || !Array.isArray(parsed?.installations)) return undefined;
  if (typeof parsed.exp !== 'number' || parsed.exp <= Math.floor(now.getTime() / 1000)) {
    return undefined;
  }
  return parsed;
}

/**
 * Parse a `Cookie:` header into a map. Tolerates spaces + empty segments.
 *
 * Decoding is per-segment and fault-tolerant: a client can send an arbitrary cookie value,
 * and `decodeURIComponent` throws `URIError` on a malformed escape (e.g. `lca_session=%`).
 * Since this runs on the entry path for every request, a throw here would surface as an
 * unhandled 500 rather than the intended 401 — so an undecodable value is kept raw (it will
 * simply fail signature verification).
 */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const seg = part.trim();
    if (!seg) continue;
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const raw = seg.slice(eq + 1).trim();
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      value = raw;
    }
    out[seg.slice(0, eq).trim()] = value;
  }
  return out;
}

export interface CookieOptions {
  maxAgeSeconds?: number;
  /** Cleared cookies set Max-Age=0. */
  clear?: boolean;
}

/**
 * Build a `Set-Cookie` value. Always `HttpOnly; Secure; SameSite=Lax; Path=/` — the SPA
 * and the API are same-origin behind one CloudFront distribution (ADR-024), and Lax lets the
 * OAuth redirect carry the cookie. Requests that change something also have their `Origin` checked
 * by the handler.
 */
export function serializeCookie(name: string, value: string, opts: CookieOptions = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax'];
  if (opts.clear) parts.push('Max-Age=0');
  else if (opts.maxAgeSeconds !== undefined) parts.push(`Max-Age=${opts.maxAgeSeconds}`);
  return parts.join('; ');
}

/** Sign an OAuth `state` nonce so the callback can prove it issued the redirect. */
export function signState(nonce: string, secret: string): string {
  return `${nonce}.${sign(nonce, secret)}`;
}

/** Verify a signed OAuth state value against the nonce echoed back by GitHub. */
export function verifyState(state: string | undefined, secret: string): string | undefined {
  if (!state) return undefined;
  const dot = state.indexOf('.');
  if (dot <= 0) return undefined;
  const nonce = state.slice(0, dot);
  const mac = state.slice(dot + 1);
  const expected = sign(nonce, secret);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return undefined;
  return nonce;
}

/**
 * Parse a comma-separated list of numeric GitHub user ids: who may use the console at all
 * (`/lca/<env>/config/console-user-ids`) and who may change platform settings
 * (`/lca/<env>/config/platform-admins`). One entry that is not an id empties the list, so a typo
 * or a login locks people out instead of letting someone unintended in.
 */
export function parseUserIds(raw: string | undefined): number[] {
  const parts = (raw ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  const ids = parts.map((p) => (/^[1-9]\d{0,15}$/.test(p) ? Number(p) : NaN));
  return ids.every(Number.isSafeInteger) ? ids : [];
}

/** Whether this GitHub user may use the console. **Fails CLOSED** on an unset/empty list. */
export function canUseConsole(userId: number, allowed: readonly number[]): boolean {
  return allowed.includes(userId);
}

/**
 * Whether the session has access to something in this installation. It says nothing about any one
 * repo: use {@link canReadRepo} or {@link canAdminRepo} for those.
 */
export function canSeeInstallation(session: SessionPayload, installationId: number): boolean {
  return session.installations.some((i) => i.installationId === installationId);
}

/** The two levels of repo access (ADR-068): see it, or change its settings. */
export type RepoAccess = 'read' | 'admin';

/**
 * Whether GitHub lets this person read the repo. Always asked about the pair, because a repo keeps
 * its id when it moves to another installation.
 */
export function canReadRepo(
  session: SessionPayload,
  installationId: number,
  repoId: number,
): boolean {
  return session.installations.some(
    (i) => i.installationId === installationId && i.read?.includes(repoId) === true,
  );
}

/** Whether this person can read any repo at all. An installation can be listed with none. */
export function hasReadableRepo(session: SessionPayload): boolean {
  return session.installations.some((i) => (i.read?.length ?? 0) > 0);
}

/** Whether this person administers the repo on GitHub. Needed for every repo change. */
export function canAdminRepo(
  session: SessionPayload,
  installationId: number,
  repoId: number,
): boolean {
  return (
    canReadRepo(session, installationId, repoId) &&
    session.installations.some(
      (i) => i.installationId === installationId && i.admin?.includes(repoId) === true,
    )
  );
}

/**
 * Whether this person may manage the installation's custom flavors, which every repo in it can
 * use. That is the owner of a personal account, or a platform admin with access to the
 * installation.
 */
export function canManageFlavors(
  session: SessionPayload,
  installationId: number,
  platformAdmins: readonly number[],
): boolean {
  const grant = session.installations.find((i) => i.installationId === installationId);
  if (!grant) return false;
  return grant.ownAccount === true || canAdminPlatform(session, platformAdmins);
}

/**
 * Whether the session may perform **platform-wide** mutations (re-link the GitHub App,
 * change the environment's runner labels, trigger a webhook redelivery) — spec 04 § Settings,
 * ADR-034.
 *
 * Repo admin rights are NOT sufficient. GitHub's access model answers "may this person
 * administer this repo", which is the right question for repo config but the wrong one here: an
 * environment can host several installations, and any one of their admins could otherwise
 * re-point the whole platform's credentials or stop every other tenant's jobs from being
 * claimed. GitHub has no notion of "admin of this deployment", so the platform keeps its own
 * explicit allow-list (`/lca/<env>/config/platform-admins`, numeric GitHub user ids; see
 * {@link parseUserIds}).
 *
 * **Fails CLOSED**: an unset/empty allow-list authorizes nobody. Settings remains readable,
 * so a fresh environment shows its state and tells the operator to set the parameter, rather
 * than silently granting platform authority to the first person who logs in.
 */
export function canAdminPlatform(session: SessionPayload, admins: readonly number[]): boolean {
  return admins.includes(session.userId);
}

/**
 * The installation ids this session holds a grant for (ADR-022). Named so the reconcile
 * candidate set `listInstallations` takes has ONE canonical source: an inline
 * `session.installations.map(...)` at the call site is indistinguishable from `[]` to a
 * reader, and `listInstallations([])` restores the pre-ADR-037 index-only blindness with no
 * type error. `test/install-store-gsi1.test.mjs` pins the route to this helper.
 */
export function grantedInstallationIds(session: SessionPayload): number[] {
  return session.installations.map((i) => i.installationId);
}
