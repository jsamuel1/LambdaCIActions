// Runner agent cutoff check (ADR-065). Offline: GitHub's answer is always injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkFreshness, pinnedRunnerVersion } from '../scripts/runner-freshness.mjs';
import { ACCEPTED_PINS, crlf, REFUSED_PINS, withPinCatalog } from './runner-pin-fixtures.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/runner-freshness.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const V = '2.339.1';
const NOW = Date.parse('2026-12-24T00:00:00Z');
const answer = (registration, runtime) => ({
  runner_version: V,
  registration_deprecates_at: registration,
  runtime_deprecates_at: runtime,
});

const cases = [
  ['no cutoff scheduled', answer(null, null), 'supported'],
  ['cutoff beyond the warning window', answer(null, '2027-02-20T00:00:00Z'), 'supported'],
  ['cutoff exactly at the warning window', answer(null, '2027-01-14T00:00:00Z'), 'near'],
  ['registration cutoff is the earlier one', answer('2026-12-30T00:00:00Z', '2027-06-01T00:00:00Z'), 'near'],
  ['runtime cutoff passed', answer(null, '2026-09-24T15:30:55Z'), 'expired'],
  ['cutoff is now', answer('2026-12-24T00:00:00Z', null), 'expired'],
  ['one usable date does not excuse a bad one', answer('soon', '2027-06-01T00:00:00Z'), 'unknown'],
  ['UTC offset and fraction are valid', answer(null, '2027-01-14T09:59:59.500+10:00'), 'near'],
  ['missing field is not null', { runner_version: V, runtime_deprecates_at: null }, 'unknown'],
  ['answer for another version', { ...answer(null, null), runner_version: '2.338.2' }, 'unknown'],
  ['error document', { message: 'Not Found', status: '404' }, 'unknown'],
  ['null body', null, 'unknown'],
];

for (const [name, body, status] of cases) {
  test(`runner freshness: ${name} → ${status}`, () => {
    const r = checkFreshness({ version: V, now: NOW, fetch: () => body });
    assert.equal(r.status, status, r.reason);
  });
}

// Date.parse accepts all but the last two of these, so each would otherwise become a cutoff.
const invalidTimestamps = [
  '2099-02-30T00:00:00Z', // impossible day
  '2099-02-29T00:00:00Z', // not a leap year
  '2099-01-01T24:00:00Z', // impossible hour
  '2099', // year only
  '2099-01', // no day
  '2099-01-01', // no time
  '2099-01-01T00:00:00', // no zone
  'Jan 1 2099', // not RFC 3339
  '2099-13-01T00:00:00Z', // impossible month
  4070908800000, // not a string
];

test('runner freshness: an invalid timestamp in either field → unknown', () => {
  for (const bad of invalidTimestamps) {
    for (const body of [answer(bad, null), answer(null, bad)]) {
      const r = checkFreshness({ version: V, now: NOW, fetch: () => body });
      assert.equal(r.status, 'unknown', `${JSON.stringify(bad)}: ${r.reason}`);
    }
  }
});

test('runner freshness: a failed read is unknown, not supported', () => {
  const fetch = () => {
    throw new Error('HTTP 403');
  };
  const r = checkFreshness({ version: V, now: NOW, fetch });
  assert.equal(r.status, 'unknown');
  assert.match(r.reason, /HTTP 403/);
});

test('runner freshness: a pin that is not one plain build-stage ARG is refused', () => {
  withPinCatalog((dir, write) => {
    for (const [name, text, label] of REFUSED_PINS) {
      write(text);
      assert.throws(() => pinnedRunnerVersion(dir), label, name);
    }
  });
});

test('runner freshness: the supported pin layout is read, whatever the line endings', () => {
  withPinCatalog((dir, write) => {
    for (const [name, text] of ACCEPTED_PINS) {
      write(text);
      assert.equal(pinnedRunnerVersion(dir), '2.339.1', name);
    }
  });
  assert.match(pinnedRunnerVersion(), /^\d+\.\d+\.\d+$/);
});

test('runner freshness: the CLI finds its default pin in a CRLF checkout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-crlf-'));
  try {
    const copy = (rel, edit = (t) => t) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), edit(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
    };
    copy('scripts/runner-freshness.mjs');
    copy('src/shared/runner-cutoff.ts');
    copy('microvm/flavors.json', crlf);
    const { flavors } = JSON.parse(fs.readFileSync(path.join(ROOT, 'microvm/flavors.json'), 'utf8'));
    for (const f of flavors) copy(`microvm/${f.dockerfile}`, crlf);
    const body = { ...answer(null, null), runner_version: pinnedRunnerVersion() };
    fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\necho '${JSON.stringify(body)}'\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts/runner-freshness.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /SUPPORTED/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

// The exit code is what a scheduler alerts on, so run the real CLI against a stub `gh`.
test('runner freshness: exit code is 0 supported, 1 stale, 2 unknown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-gh-'));
  try {
    const run = (ghScript) => {
      fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\n${ghScript}\n`, { mode: 0o755 });
      return spawnSync(process.execPath, [SCRIPT, '--version', V], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
      });
    };
    const echo = (body) => `echo '${JSON.stringify(body)}'`;
    assert.equal(run(echo(answer(null, null))).status, 0);
    const stale = run(echo(answer(null, '2026-09-24T15:30:55Z')));
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /EXPIRED/);
    const denied = run('echo "gh: Must have admin rights (HTTP 403)" >&2; exit 1');
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /UNKNOWN.*HTTP 403/);
    assert.equal(run('echo not-json').status, 2);
    for (const bad of ['2099-02-30T00:00:00Z', '2099']) {
      for (const body of [answer(bad, null), answer(null, bad)]) {
        const invalid = run(echo(body));
        assert.equal(invalid.status, 2, `${bad}: ${invalid.stdout}`);
        assert.match(invalid.stderr, /UNKNOWN/);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
