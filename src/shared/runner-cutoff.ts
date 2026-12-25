/**
 * Runner agent cutoff policy (ADR-065): which version we pin, and what GitHub's answer means.
 *
 * One copy, three readers: the workstation CLI (`scripts/runner-freshness.mjs`), the scheduled λ
 * (`src/runner-freshness/handler.ts`) and ControlStack, which bakes the pin into that λ.
 *
 * The CLI imports this file as TypeScript SOURCE so it runs without a build. Keep it to Node
 * built-ins and erasable type syntax: no relative imports, enums or parameter properties.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Enough for several missed checks plus an operator image-rebuild window. */
export const DEFAULT_WARN_DAYS = 21;
const CUTOFF_FIELDS = ['registration_deprecates_at', 'runtime_deprecates_at'] as const;

export type CutoffStatus = 'supported' | 'near' | 'expired' | 'unknown';

export interface CutoffVerdict {
  status: CutoffStatus;
  version: string;
  /** Safe to log anywhere: our own words, plus at most a timestamp that passed validation. */
  reason: string;
  /** The offending response value, for a person at a terminal. Never log it from the λ. */
  detail?: string;
}

/**
 * A Dockerfile's pin, read only from the one layout where a line of text has to be the build-stage
 * ARG: `ARG RUNNER_VERSION=x.y.z` is the first instruction after the file's only FROM. No RUN, COPY
 * or heredoc can have started by then, so the line cannot be part of one.
 *
 * Anything else is refused, not interpreted. The rest of the file is searched as text, so a line
 * that only looks like another FROM or another declaration (in a heredoc, say) is refused too.
 */
function dockerfilePin(source: string): string {
  // As Docker does before parsing: drop a byte-order mark, and every CR that ends a line.
  const text = source.replace(/^\uFEFF/, '').replace(/\r+(?=\n|$)/g, '');
  // Docker drops comment and blank lines, including those between continued lines.
  const lines = text.split('\n').filter((line) => !/^[ \t]*(?:#|$)/.test(line));
  const joined = lines.join('\n').replace(/\\[ \t]*\n/g, '');
  // Every mention that is not a `$RUNNER_VERSION` expansion: a second ARG, an ENV, a shell assignment.
  const declared = joined.match(/(?<![\w$]|\$\{)RUNNER_VERSION\b/g)?.length ?? 0;
  if (declared === 0) return 'missing';
  if (declared > 1) return `ambiguous(${declared} declarations)`;

  // `escape` changes what continues a line; another `syntax` can change the whole language.
  const directives = text.match(/^[ \t]*#[ \t]*(?:escape|syntax)[ \t]*=.*$/gim) ?? [];
  if (directives.some((d) => d.trim() !== '# syntax=docker/dockerfile:1')) {
    return 'unsupported(parser directive)';
  }
  const [from = '', arg = '', ...rest] = lines;
  const pin = /^ARG RUNNER_VERSION=(\d+\.\d+\.\d+)[ \t]*$/.exec(arg)?.[1];
  if (!pin || !/^FROM [^\\]+$/.test(from)) return 'unsupported(not first after FROM)';
  // An ARG ends with its stage. Search both forms: a FROM can be split over a continuation, and
  // joining can hide one (a doubled backslash does not continue the line).
  if ([rest.join('\n'), joined.slice(from.length)].some((t) => /^\s*FROM\s/im.test(t))) {
    return 'unsupported(second FROM)';
  }
  return pin;
}

/** The one version every catalog Dockerfile pins in the supported layout; throws on anything else. */
export function readPinnedRunnerVersion(microvmDir: string): string {
  const { flavors } = JSON.parse(
    fs.readFileSync(path.join(microvmDir, 'flavors.json'), 'utf8'),
  ) as { flavors: { name: string; dockerfile: string }[] };
  const pins = flavors.map((f) =>
    dockerfilePin(fs.readFileSync(path.join(microvmDir, f.dockerfile), 'utf8')),
  );
  const distinct = [...new Set(pins)];
  if (distinct.length !== 1 || !/^\d/.test(distinct[0])) {
    const detail = flavors.map((f, i) => `${f.name}=${pins[i]}`).join(' ');
    throw new Error(
      `catalog Dockerfiles do not share one RUNNER_VERSION pin: ${detail}. Each needs ` +
        '"ARG RUNNER_VERSION=x.y.z" once, as the first instruction after its only FROM',
    );
  }
  return distinct[0];
}

/** The monitor's single `owner/repo`; throws on anything else rather than guessing a target. */
export function parseCutoffRepo(value: unknown): { owner: string; repo: string } {
  const m =
    typeof value === 'string'
      ? /^([A-Za-z0-9][A-Za-z0-9_-]{0,38})\/([A-Za-z0-9._-]{1,100})$/.exec(value)
      : null;
  if (!m || m[2] === '.' || m[2] === '..') {
    throw new Error(
      `runner cutoff repository must be exactly "owner/repo" (got ${JSON.stringify(value)})`,
    );
  }
  return { owner: m[1], repo: m[2] };
}

/**
 * Epoch ms of a complete RFC 3339 timestamp (the API's `date-time`), else NaN. `Date.parse` alone
 * is too lenient: it accepts a bare year and rolls Feb 30 into March, so the date must round-trip.
 */
function parseTimestamp(value: unknown): number {
  const m =
    typeof value === 'string'
      ? /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
      : null;
  if (!m) return NaN;
  const wall = Date.parse(`${m[1]}Z`);
  if (Number.isNaN(wall) || new Date(wall).toISOString().slice(0, 19) !== m[1]) return NaN;
  return Date.parse(value as string);
}

/**
 * GitHub's answer → verdict. A `null` date is a real answer ("no date is currently scheduled").
 * A missing field, another version's schedule, or an invalid timestamp is no answer: `unknown`.
 */
export function evaluateCutoffs(params: {
  version: string;
  body: unknown;
  now: number;
  warnDays?: number;
}): CutoffVerdict {
  const { version, now, warnDays = DEFAULT_WARN_DAYS } = params;
  const unknown = (reason: string, value?: unknown): CutoffVerdict => ({
    status: 'unknown',
    version,
    reason,
    ...(value === undefined ? {} : { detail: JSON.stringify(value) }),
  });
  if (params.body === null || typeof params.body !== 'object') {
    return unknown('response is not an object');
  }
  const body = params.body as Record<string, unknown>;
  if (body.runner_version !== version) {
    return unknown('response is not for the requested runner_version', body.runner_version);
  }
  const cutoffs: { field: string; value: string; at: number }[] = [];
  for (const field of CUTOFF_FIELDS) {
    const value = body[field];
    if (value === null) continue;
    if (value === undefined) return unknown(`${field} is missing`);
    const at = parseTimestamp(value);
    if (Number.isNaN(at)) return unknown(`${field} is not a valid timestamp`, value);
    cutoffs.push({ field, value: value as string, at });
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
