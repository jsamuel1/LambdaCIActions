// Unit tests for the operator session cookie + OAuth state signing (src/mgmt/session.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeSession,
  decodeSession,
  parseCookies,
  serializeCookie,
  signState,
  verifyState,
  canSeeInstallation,
  canUseConsole,
  parseUserIds,
  SESSION_TTL_SECONDS,
} from '../dist/src/mgmt/session.js';

const SECRET = 'test-session-secret-abc123';
const payload = {
  userId: 42,
  login: 'octocat',
  installations: [
    { installationId: 111, accountLogin: 'acme' },
    { installationId: 222, accountLogin: 'globex' },
  ],
};

test('an empty-grant session round-trips and authorizes nothing', () => {
  // Minted by the OAuth callback when GitHub returns zero installations, so a first-run
  // operator can reach the Setup screen instead of looping on the login prompt. It must
  // stay a valid session that grants NO installation.
  const token = encodeSession({ userId: 7, login: 'newbie', installations: [] }, SECRET);
  const decoded = decodeSession(token, SECRET);
  assert.equal(decoded.login, 'newbie');
  assert.deepEqual(decoded.installations, []);
  assert.equal(canSeeInstallation(decoded, 111), false);
});

test('round-trips a session', () => {
  const token = encodeSession(payload, SECRET);
  const decoded = decodeSession(token, SECRET);
  assert.equal(decoded.login, 'octocat');
  assert.equal(decoded.installations.length, 2);
  assert.equal(decoded.exp - decoded.iat, SESSION_TTL_SECONDS);
});

test('rejects a session signed with a different secret', () => {
  const token = encodeSession(payload, SECRET);
  assert.equal(decodeSession(token, 'other-secret'), undefined);
});

test('rejects a tampered payload (privilege escalation attempt)', () => {
  const token = encodeSession(payload, SECRET);
  const [body, mac] = token.split('.');
  const evil = Buffer.from(
    JSON.stringify({
      login: 'octocat',
      installations: [{ installationId: 999, accountLogin: 'victim' }],
      iat: 0,
      exp: 9999999999,
    }),
  ).toString('base64url');
  assert.equal(decodeSession(`${evil}.${mac}`, SECRET), undefined);
  assert.ok(body.length > 0);
});

test('rejects an expired session', () => {
  const past = new Date(Date.now() - (SESSION_TTL_SECONDS + 60) * 1000);
  const token = encodeSession(payload, SECRET, past);
  assert.equal(decodeSession(token, SECRET), undefined);
});

test('rejects malformed tokens without throwing', () => {
  for (const bad of [undefined, '', 'nodot', '.only-mac', 'body.', 'a.b.c']) {
    assert.equal(decodeSession(bad, SECRET), undefined);
  }
});

test('session never carries a GitHub token (ADR-022)', () => {
  const token = encodeSession(payload, SECRET);
  const json = Buffer.from(token.split('.')[0], 'base64url').toString('utf8');
  const obj = JSON.parse(json);
  assert.deepEqual(Object.keys(obj).sort(), ['exp', 'iat', 'installations', 'login', 'userId']);
});

test('authorization is scoped to the session installations', () => {
  const s = decodeSession(encodeSession(payload, SECRET), SECRET);
  assert.equal(canSeeInstallation(s, 111), true);
  assert.equal(canSeeInstallation(s, 222), true);
  assert.equal(canSeeInstallation(s, 333), false);
});

test('OAuth state signing round-trips and rejects forgery', () => {
  const state = signState('nonce123', SECRET);
  assert.equal(verifyState(state, SECRET), 'nonce123');
  assert.equal(verifyState('nonce123.deadbeef', SECRET), undefined);
  assert.equal(verifyState(signState('nonce123', 'other'), SECRET), undefined);
  assert.equal(verifyState(undefined, SECRET), undefined);
});

test('cookies are HttpOnly + Secure + SameSite=Lax', () => {
  const c = serializeCookie('lca_session', 'v', { maxAgeSeconds: 60 });
  assert.match(c, /^lca_session=v;/);
  assert.ok(c.includes('HttpOnly'));
  assert.ok(c.includes('Secure'));
  assert.ok(c.includes('SameSite=Lax'));
  assert.ok(c.includes('Max-Age=60'));
});

test('cleared cookies set Max-Age=0', () => {
  assert.ok(serializeCookie('lca_session', '', { clear: true }).includes('Max-Age=0'));
});

test('parseCookies handles spacing, encoding, and junk segments', () => {
  const map = parseCookies('a=1; lca_session=ab%2Fc;; broken ; b=2');
  assert.equal(map.a, '1');
  assert.equal(map.lca_session, 'ab/c');
  assert.equal(map.b, '2');
  assert.equal(parseCookies(undefined).x, undefined);
});

// --- Malformed cookie robustness (M4 review fix) ------------------------------
// parseCookies runs on the entry path BEFORE the handler's try/catch, so a URIError from a
// bad percent-escape would surface as 500 instead of the intended 401.
test('a malformed percent-escape does not throw', () => {
  const c = parseCookies('lca_session=%; other=ok');
  assert.equal(c.lca_session, '%', 'undecodable value kept raw (fails signature check)');
  assert.equal(c.other, 'ok', 'sibling cookies still parse');
});

test('well-formed escapes are still decoded', () => {
  assert.equal(parseCookies('a=b%20c').a, 'b c');
});

// --- Who may use the console ----------------------------------------------------
test('only listed GitHub user ids may use the console, and an unset list lets nobody in', () => {
  assert.equal(canUseConsole(42, parseUserIds('42')), true);
  assert.equal(canUseConsole(42, parseUserIds(' 7 , 42 ')), true);
  for (const raw of [undefined, '', ' , ', '7', '420', '4', '42x', '42,someone', '-42', '4.2e1', '042']) {
    assert.equal(canUseConsole(42, parseUserIds(raw)), false, String(raw));
  }
});

test('a session without a user id is refused', () => {
  const { userId, ...old } = payload;
  assert.equal(userId, 42);
  for (const bad of [old, { ...old, userId: '42' }, { ...old, userId: 0 }, { ...old, userId: null }]) {
    assert.equal(decodeSession(encodeSession(bad, SECRET), SECRET), undefined);
  }
});
