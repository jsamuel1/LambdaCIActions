#!/usr/bin/env node
// @ts-nocheck
/**
 * runner-freshness.mjs — `npm run runner:freshness` (ADR-065).
 *
 * Read-only: asks GitHub when the runner agent version pinned in every catalog Dockerfile stops
 * being able to register or receive jobs. Builds nothing, deploys nothing, touches no AWS API.
 *
 * It checks the SOURCE pin. A published image can lag it (bumped, not rebuilt), so after a bump
 * pass the version the images still carry: `--version 2.335.1`.
 *
 * Needs `gh` logged in as a repository admin (the endpoint requires admin access). Run it from a
 * host that is NOT one of our runners: when the pin expires, those runners stop taking jobs, and
 * a check scheduled on them stops with them.
 *
 * Exit codes (same 1-vs-2 split as flavors-reconcile):
 *   0 — supported: GitHub answered for this version, and no cutoff falls within --warn-days
 *   1 — stale: a registration or runtime cutoff has passed, or falls within --warn-days
 *   2 — unknown: bad usage, divergent pins, or no usable answer from GitHub. Never "healthy".
 *
 * Usage:
 *   npm run runner:freshness
 *   npm run runner:freshness -- --version 2.335.1 --warn-days 30 --repo owner/name
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY_MS = 24 * 60 * 60 * 1000;
/** Enough for several missed checks plus an operator image-rebuild window. */
export const DEFAULT_WARN_DAYS = 21;
const CUTOFF_FIELDS = ['registration_deprecates_at', 'runtime_deprecates_at'];
const EXIT = { supported: 0, near: 1, expired: 1, unknown: 2 };

/** The one version every catalog Dockerfile pins; throws if any is missing or they disagree. */
export function pinnedRunnerVersion(microvmDir = path.join(REPO_ROOT, 'microvm')) {
  const { flavors } = JSON.parse(fs.readFileSync(path.join(microvmDir, 'flavors.json'), 'utf8'));
  const pins = flavors.map((f) => {
    const text = fs.readFileSync(path.join(microvmDir, f.dockerfile), 'utf8');
    return /^ARG RUNNER_VERSION=(\d+\.\d+\.\d+)\s*$/m.exec(text)?.[1] ?? 'missing';
  });
  const distinct = [...new Set(pins)];
  if (distinct.length !== 1 || distinct[0] === 'missing') {
    const detail = flavors.map((f, i) => `${f.name}=${pins[i]}`).join(' ');
    throw new Error(`catalog Dockerfiles do not share one RUNNER_VERSION pin: ${detail}`);
  }
  return distinct[0];
}

/**
 * Epoch ms of a complete RFC 3339 timestamp (the API's `date-time`), else NaN. `Date.parse` alone
 * is too lenient: it accepts a bare year and rolls Feb 30 into March, so the date must round-trip.
 */
function parseTimestamp(value) {
  const m =
    typeof value === 'string' &&
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!m) return NaN;
  const wall = Date.parse(`${m[1]}Z`);
  if (Number.isNaN(wall) || new Date(wall).toISOString().slice(0, 19) !== m[1]) return NaN;
  return Date.parse(value);
}

/**
 * GitHub's answer → verdict. A `null` date is a real answer ("no date is currently scheduled").
 * A missing field, another version's schedule, or an invalid timestamp is no answer: `unknown`.
 */
export function evaluateCutoffs({ version, body, now, warnDays = DEFAULT_WARN_DAYS }) {
  const unknown = (reason) => ({ status: 'unknown', version, reason });
  if (body === null || typeof body !== 'object') return unknown('response is not an object');
  if (body.runner_version !== version) {
    return unknown(`response is for runner_version ${JSON.stringify(body.runner_version)}`);
  }
  const cutoffs = [];
  for (const field of CUTOFF_FIELDS) {
    const value = body[field];
    if (value === null) continue;
    const at = parseTimestamp(value);
    if (Number.isNaN(at)) return unknown(`${field} is ${JSON.stringify(value) ?? 'missing'}`);
    cutoffs.push({ field, value, at });
  }
  if (cutoffs.length === 0) {
    return { status: 'supported', version, reason: 'no registration or runtime cutoff scheduled' };
  }
  const first = cutoffs.sort((a, b) => a.at - b.at)[0];
  const status =
    first.at <= now ? 'expired' : first.at - now <= warnDays * DAY_MS ? 'near' : 'supported';
  const days = Math.floor(Math.abs(first.at - now) / DAY_MS);
  const when = first.at <= now ? `${days} day(s) ago` : `in ${days} day(s)`;
  return { status, version, reason: `${first.field} ${first.value} (${when})` };
}

/** `{owner}/{repo}` is gh's own placeholder for the repository of the working directory. */
function fetchSchedule(version, repo = '{owner}/{repo}') {
  const r = spawnSync('gh', ['api', `repos/${repo}/actions/runners/deprecations/${version}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(r.stderr.trim() || `gh exited ${r.status}`);
  return JSON.parse(r.stdout);
}

export function checkFreshness({ version, warnDays, now = Date.now(), fetch = fetchSchedule }) {
  let body;
  try {
    body = fetch(version);
  } catch (e) {
    return { status: 'unknown', version, reason: `could not read GitHub's schedule: ${e.message}` };
  }
  return evaluateCutoffs({ version, body, now, warnDays });
}

function parseArgs(argv) {
  const out = { warnDays: DEFAULT_WARN_DAYS };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--version' && /^\d+\.\d+\.\d+$/.test(value ?? '')) out.version = value;
    else if (flag === '--repo' && /^[\w.-]+\/[\w.-]+$/.test(value ?? '')) out.repo = value;
    else if (flag === '--warn-days' && /^\d+$/.test(value ?? '')) out.warnDays = Number(value);
    else throw new Error(`bad argument: ${flag} ${value ?? ''}`.trim());
  }
  return out;
}

function main() {
  let result;
  try {
    const args = parseArgs(process.argv.slice(2));
    result = checkFreshness({
      version: args.version ?? pinnedRunnerVersion(),
      warnDays: args.warnDays,
      fetch: (v) => fetchSchedule(v, args.repo),
    });
  } catch (e) {
    result = { status: 'unknown', version: '?', reason: e.message };
  }
  const line = `runner ${result.version}: ${result.status.toUpperCase()} — ${result.reason}`;
  if (EXIT[result.status] === 0) {
    console.log(line);
  } else {
    console.error(line);
    if (EXIT[result.status] === 1) {
      console.error(
        'Bump RUNNER_VERSION in every microvm/Dockerfile.*, then rebuild and smoke every flavor ' +
          '(docs/RUNBOOK.md, "Runner agent cutoff").',
      );
    }
  }
  process.exitCode = EXIT[result.status];
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
