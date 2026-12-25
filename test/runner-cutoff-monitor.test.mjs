// Scheduled runner-cutoff check (ADR-065), driven through the real handler: only SSM and `fetch`
// are stubbed, so the policy, the GitHub App auth chain and the emitted sample are all production
// code. Offline.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { SSMClient } from '@aws-sdk/client-ssm';

const { createHandler } = await import('../dist/src/runner-freshness/handler.js');
const gh = await import('../dist/src/shared/github-app.js');
const ssm = await import('../dist/src/shared/ssm.js');

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();
const V = '2.339.1';
const NOW = Date.parse('2026-12-24T00:00:00Z');
const TOKEN = 'ghs_scopedMonitorToken0123456789';
/** Planted in every upstream failure; must never come back out. */
const LEAK = 'upstream-text-that-must-not-leak';
const API = 'https://api.github.com';
const URLS = {
  installation: `${API}/repos/acme/ci/installation`,
  mint: `${API}/app/installations/77/access_tokens`,
  schedule: `${API}/repos/acme/ci/actions/runners/deprecations/${V}`,
};
const ENV = {
  LCA_ENV: 'test',
  RUNNER_CUTOFF_REPO: 'acme/ci',
  RUNNER_PIN_VERSION: V,
  APP_ID_PARAM: '/lca/test/github/app-id',
  APP_PEM_PARAM: '/lca/test/github/app-pem',
  // A stray token in the environment must be ignored, not used as a fallback.
  GITHUB_TOKEN: 'ghp_ambientTokenMustNotBeUsed0000',
  GH_TOKEN: 'ghp_ambientTokenMustNotBeUsed1111',
};

const answer = (registration, runtime) => ({
  runner_version: V,
  registration_deprecates_at: registration,
  runtime_deprecates_at: runtime,
});
const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status });

const saved = { env: {}, fetch: globalThis.fetch, send: SSMClient.prototype.send, log: console.log };
let requests;
let lines;
let params;

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved.env[k] = process.env[k];
    process.env[k] = v;
  }
  ssm._clearCache();
  gh._clearTokenCache();
  requests = [];
  lines = [];
  params = { '/lca/test/github/app-id': '4242', '/lca/test/github/app-pem': PEM };
  SSMClient.prototype.send = async (cmd) => {
    const value = params[cmd.input.Name];
    if (value instanceof Error) throw value;
    return { Parameter: { Value: value } };
  };
  console.log = (line) => lines.push(line);
});

afterEach(() => {
  for (const k of Object.keys(ENV)) {
    if (saved.env[k] === undefined) delete process.env[k];
    else process.env[k] = saved.env[k];
  }
  globalThis.fetch = saved.fetch;
  SSMClient.prototype.send = saved.send;
  console.log = saved.log;
});

/** Run one attempt. `routes` overrides a step's response; any unlisted URL fails the test. */
async function run(routes = {}, opts = {}) {
  const table = {
    [URLS.installation]: routes.installation ?? json({ id: 77 }),
    [URLS.mint]: routes.mint ?? json({ token: TOKEN, expires_at: '2026-12-24T01:00:00Z' }, 201),
    [URLS.schedule]: routes.schedule ?? json(answer(null, null)),
  };
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    assert.ok(table[url], `unexpected request to ${url}`);
    return table[url](init);
  };
  // A hostile event: nothing in it may select the target.
  const event = { repo: 'evil/repo', version: '9.9.9', RUNNER_CUTOFF_REPO: 'evil/repo' };
  const result = await createHandler({ now: () => NOW, ...opts })(event);
  assert.equal(lines.length, 1, 'exactly one record per attempt');
  const sample = JSON.parse(lines[0]);

  assert.deepEqual(sample._aws.CloudWatchMetrics, [
    {
      Namespace: 'LambdaCIActions',
      Dimensions: [['env']],
      Metrics: [{ Name: 'RunnerCutoffAtRisk', Unit: 'Count' }],
    },
  ]);
  assert.equal(sample.env, 'test');
  assert.equal(sample.runnerVersion, V);
  assert.equal(sample.status, result.status);
  assert.equal(sample.reason, result.reason);
  const out = lines[0] + JSON.stringify(result);
  for (const secret of [TOKEN, LEAK, 'PRIVATE KEY', ENV.GITHUB_TOKEN, 'eyJ']) {
    assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
  }
  return { status: result.status, reason: result.reason, value: sample.RunnerCutoffAtRisk };
}

const verdicts = [
  ['explicit null/null', answer(null, null), 'supported', 0],
  ['cutoff beyond the window', answer(null, '2027-02-20T00:00:00Z'), 'supported', 0],
  ['exactly 21 days', answer(null, '2027-01-14T00:00:00Z'), 'near', 1],
  ['one millisecond past 21 days', answer(null, '2027-01-14T00:00:00.001Z'), 'supported', 0],
  ['earlier of two dates decides', answer('2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'), 'expired', 1],
  ['cutoff is now', answer('2026-12-24T00:00:00Z', null), 'expired', 1],
  ['missing field', { runner_version: V, runtime_deprecates_at: null }, 'unknown', 1],
  ['malformed date', answer(LEAK, null), 'unknown', 1],
  ['impossible date', answer(null, '2099-02-30T00:00:00Z'), 'unknown', 1],
  ['another version', { ...answer(null, null), runner_version: LEAK }, 'unknown', 1],
  ['null body', null, 'unknown', 1],
];
for (const [name, body, status, value] of verdicts) {
  test(`runner cutoff monitor: ${name} → ${status}, sample ${value}`, async () => {
    const r = await run({ schedule: json(body) });
    assert.deepEqual({ status: r.status, value: r.value }, { status, value }, r.reason);
  });
}

const failures = [
  ['installation 404', { installation: json({ message: LEAK }, 404) }, 'installation lookup: HTTP 404'],
  ['installation without an id', { installation: json({ message: LEAK }) }, 'installation lookup: unusable response'],
  ['mint 422', { mint: json({ message: LEAK }, 422) }, 'token mint: HTTP 422'],
  ['mint without a token', { mint: json({ note: LEAK }, 201) }, 'token mint: unusable response'],
  ['schedule 403', { schedule: json({ message: LEAK }, 403) }, 'schedule read: HTTP 403'],
  ['schedule 500', { schedule: json({ message: LEAK }, 500) }, 'schedule read: HTTP 500'],
  ['invalid JSON', { schedule: () => new Response(`<html>${LEAK}`) }, 'schedule read: invalid JSON (HTTP 200)'],
  [
    'network error',
    { schedule: () => { throw new TypeError(`fetch failed ${LEAK} ${TOKEN}`); } },
    'schedule read: request failed',
  ],
];
for (const [name, routes, reason] of failures) {
  test(`runner cutoff monitor: ${name} → unknown, sample 1`, async () => {
    assert.deepEqual(await run(routes), { status: 'unknown', reason, value: 1 });
  });
}

// The bodies here are exactly what success would carry, so only the status can refuse them.
const good = {
  installation: [{ id: 77 }, 200, 'installation lookup'],
  mint: [{ token: TOKEN }, 201, 'token mint'],
  schedule: [answer(null, null), 200, 'schedule read'],
};
for (const [step, [body, success, name]] of Object.entries(good)) {
  test(`runner cutoff monitor: ${name} accepts only HTTP ${success}`, async () => {
    for (const status of [200, 201, 202, 203, 206, 301, 302, 307, 308].filter((s) => s !== success)) {
      lines = [];
      requests = [];
      assert.deepEqual(
        await run({ [step]: json(body, status) }),
        { status: 'unknown', reason: `${name}: HTTP ${status}`, value: 1 },
      );
      assert.equal(requests.at(-1).url, URLS[step], 'nothing is requested after the refusal');
    }
  });
}

test('runner cutoff monitor: a real redirect is not followed; other callers still follow', async () => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/moved') return res.end(JSON.stringify({ id: 77, default_branch: 'main', login: 'x' }));
    res.writeHead(301, { location: '/moved' });
    res.end(JSON.stringify({ id: 77 }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    // Real fetch, so this exercises its redirect handling and not a stub's.
    globalThis.fetch = (url, init) =>
      saved.fetch(String(url).replace(API, `http://127.0.0.1:${server.address().port}`), init);
    const r = await createHandler({ now: () => NOW })();
    assert.deepEqual([r.status, r.reason], ['unknown', 'installation lookup: HTTP 301']);
    assert.deepEqual(hits, ['/repos/acme/ci/installation']);

    assert.equal((await gh.getOauthUser('user-token')).login, 'x');
    assert.deepEqual(hits.slice(1), ['/user', '/moved']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('runner cutoff monitor: unreadable or unusable credentials → unknown, no GitHub call', async () => {
  params['/lca/test/github/app-pem'] = new Error(LEAK);
  assert.deepEqual(await run(), {
    status: 'unknown', reason: 'app credentials: not readable from SSM', value: 1,
  });
  ssm._clearCache();
  lines = [];
  params['/lca/test/github/app-pem'] = `not a key ${LEAK}`;
  assert.deepEqual(await run(), {
    status: 'unknown', reason: 'app credentials: private key is not usable', value: 1,
  });
  assert.equal(requests.length, 0);
});

test('runner cutoff monitor: a hung request is aborted and reported as unknown', async () => {
  let aborted = false;
  const hang = (init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error(LEAK));
      });
    });
  assert.deepEqual(await run({ schedule: hang }, { budgetMs: 20 }), {
    status: 'unknown', reason: 'check: timed out', value: 1,
  });
  assert.equal(aborted, true);
});

test('runner cutoff monitor: a hung SSM read is reported as unknown', async () => {
  SSMClient.prototype.send = () => new Promise(() => {});
  assert.deepEqual(await run({}, { budgetMs: 20 }), {
    status: 'unknown', reason: 'check: timed out', value: 1,
  });
});

test('runner cutoff monitor: a malformed deployed target is unknown, with no GitHub call', async () => {
  process.env.RUNNER_CUTOFF_REPO = 'acme';
  const r = await run();
  assert.deepEqual([r.status, r.value, requests.length], ['unknown', 1, 0]);
});

test('runner cutoff monitor: without an env name it fails rather than report for another env', async () => {
  delete process.env.LCA_ENV;
  await assert.rejects(createHandler()(), /LCA_ENV/);
  assert.equal(lines.length, 0);
});

test('runner cutoff auth: only the configured repo, only administration:read, only the App', async () => {
  await run();
  assert.deepEqual(
    requests.map((r) => [r.init.method, r.url]),
    [['GET', URLS.installation], ['POST', URLS.mint], ['GET', URLS.schedule]],
  );
  assert.deepEqual(JSON.parse(requests[1].init.body), {
    repositories: ['ci'],
    permissions: { administration: 'read' },
  });
  const [lookup, mint, read] = requests.map((r) => r.init.headers.Authorization);
  assert.match(lookup, /^Bearer eyJ/); // App JWT
  assert.equal(mint, lookup);
  const claims = JSON.parse(Buffer.from(lookup.split('.')[1], 'base64url').toString());
  assert.equal(claims.iss, '4242');
  assert.equal(read, `token ${TOKEN}`);
  for (const r of requests) assert.ok(r.init.signal, `${r.url} is unbounded`);
});

test('runner cutoff auth: a failed step stops the chain, with no wider retry', async () => {
  await run({ mint: json({ message: 'no' }, 422) });
  assert.deepEqual(requests.map((r) => r.url), [URLS.installation, URLS.mint]);
});

test('runner cutoff auth: the scoped token and the shared installation token never mix', async () => {
  const mints = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/access_tokens')) {
      mints.push(init.body);
      return json({ token: init.body ? TOKEN : 'ghs_full', expires_at: new Date(Date.now() + 3.6e6) }, 201)();
    }
    return json(String(url).endsWith('/installation') ? { id: 77 } : answer(null, null))();
  };
  const read = () =>
    gh.getRunnerVersionSchedule({ appId: '4242', pem: PEM, owner: 'acme', repo: 'ci', version: V });
  await read();
  // Not served the narrow token the monitor just minted for the same installation…
  assert.equal(await gh.getInstallationToken('4242', PEM, 77), 'ghs_full');
  // …and the monitor does not pick up the unrestricted one now in the cache.
  await read();
  assert.equal(await gh.getInstallationToken('4242', PEM, 77), 'ghs_full');
  assert.deepEqual(mints.map(Boolean), [true, false, true]);
});
