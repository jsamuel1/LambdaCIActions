// Dockerfiles the runner pin reader must refuse or accept (ADR-065). Both callers run both tables: the
// CLI (runner-freshness.test.mjs) and the Control synth (runner-cutoff-infra.test.mjs).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const FROM = 'FROM ubuntu:26.04\n';
const PIN = 'ARG RUNNER_VERSION=2.339.1\n';

const REFUSED = [
  ['no pin', FROM, /b=missing/],
  ['pin only in a comment', `${FROM}# ${PIN}`, /b=missing/],
  ['another version', `${FROM}ARG RUNNER_VERSION=2.335.1\n`, /a=2\.339\.1 b=2\.335\.1/],

  // Pin-shaped text that is not an ARG instruction.
  ['RUN continuation', `${FROM}RUN echo \\\n${PIN}`, /b=unsupported/],
  ['RUN continuation past a comment and a blank', `${FROM}RUN echo \\\n# note\n\n${PIN}`, /b=unsupported/],
  ['continued ARG', `${FROM}ARG NODE_MAJOR=24 \\\n${PIN}`, /b=unsupported/],
  ['continued FROM', `FROM ubuntu:26.04 \\\n${PIN}`, /b=unsupported/],
  ['RUN heredoc', `${FROM}RUN <<EOF\n${PIN}EOF\n`, /b=unsupported/],
  ['COPY heredoc', `${FROM}COPY <<-"EOF" /pin\n${PIN}EOF\n`, /b=unsupported/],
  ['backtick continuation', `# escape=\`\n${FROM}RUN echo \`\n${PIN}`, /b=unsupported/],
  ['escape directive', `# escape=\`\n${FROM}${PIN}`, /b=unsupported/],
  ['another frontend', `# syntax=example.com/other:1\n${FROM}${PIN}`, /b=unsupported/],

  // A real ARG the stage that installs the agent would not see, or not in the supported place.
  ['global ARG before FROM', `${PIN}${FROM}`, /b=unsupported/],
  ['no FROM', PIN, /b=unsupported/],
  ['second stage', `${FROM}${PIN}FROM ubuntu:26.04\n`, /b=unsupported/],
  ['second stage, split FROM', `${FROM}${PIN}FR\\\nOM ubuntu:26.04\n`, /b=unsupported/],
  ['second stage after a doubled backslash', `${FROM}${PIN}RUN echo \\\\\nFROM scratch\n`, /b=unsupported/],
  ['pin after another instruction', `${FROM}ARG NODE_MAJOR=24\n${PIN}`, /b=unsupported/],
  ['quoted value', `${FROM}ARG RUNNER_VERSION="2.339.1"\n`, /b=unsupported/],

  // A second declaration after a good one, even an equal one.
  ...[
    'ARG RUNNER_VERSION=2.335.1',
    'ARG RUNNER_VERSION=2.339.1',
    '  arg RUNNER_VERSION="2.335.1"',
    'ARG NODE_MAJOR=24 RUNNER_VERSION=2.335.1',
    'ENV RUNNER_VERSION=2.335.1',
    'ENV A=1 \\\n    RUNNER_VERSION=2.335.1',
    'ENV RUNNER_\\\nVERSION=2.335.1',
  ].map((second) => [`then ${second}`, `${FROM}${PIN}${second}\n`, /b=ambiguous\(2 declarations\)/]),
];

/** One pin, plus the comments, expansions, continuations and heredocs that must not affect it. */
const ACCEPTED =
  '# syntax=docker/dockerfile:1\n# ARG RUNNER_VERSION=2.335.1\nFROM --platform=linux/arm64 ubuntu:26.04\n\n' +
  `# the agent\n${PIN}ARG NODE_MAJOR=24\n` +
  'RUN echo ${RUNNER_VERSION} \\\n  # note\n\n  $RUNNER_VERSION\nRUN <<EOF\necho hi\nEOF\n';

export const crlf = (text) => text.replaceAll('\n', '\r\n');

/** [what it is, Dockerfile text]. Both callers must read 2.339.1 from each. */
export const ACCEPTED_PINS = [
  ['LF', ACCEPTED],
  ['CRLF', crlf(ACCEPTED)],
  ['CRLF with a byte-order mark', `\uFEFF${crlf(ACCEPTED)}`],
  ['CRLF, pin on an unterminated last line', `${crlf(FROM)}${PIN.trimEnd()}\r`],
];

/**
 * [what it is, Dockerfile text, expected label]. Flavor `a` always carries a good 2.339.1 pin.
 * Each case runs with both line endings, so reading CRLF cannot reopen one.
 */
export const REFUSED_PINS = REFUSED.flatMap(([name, text, label]) => [
  [name, text, label],
  [`${name} (CRLF)`, crlf(text), label],
]);

/** Calls `fn(dir, write)`, where `write(text)` sets flavor `b`'s Dockerfile in a two-flavor catalog. */
export function withPinCatalog(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-pins-'));
  try {
    const flavors = ['a', 'b'].map((name) => ({ name, dockerfile: `Dockerfile.${name}` }));
    fs.writeFileSync(path.join(dir, 'flavors.json'), JSON.stringify({ flavors }));
    fs.writeFileSync(path.join(dir, 'Dockerfile.a'), `${FROM}${PIN}`);
    fn(dir, (text) => fs.writeFileSync(path.join(dir, 'Dockerfile.b'), text));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}
