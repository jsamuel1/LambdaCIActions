// What the console tells people to do when access is read at sign-in (ADR-068) and when a rewrite
// branch holds other changes (ADR-031). The real screens, rendered in jsdom.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as esbuild from 'esbuild';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { window } = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url: 'https://console.test/' });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
window.setInterval = () => 0;
after(() => window.close());

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-web-texts-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const screen = (name) => `export { ${name} } from ${JSON.stringify(path.join(root, `web/src/screens/${name}.tsx`))};`;
const outfile = path.join(tmp, 'bundle.mjs');
esbuild.buildSync({
  stdin: {
    contents: [screen('Setup'), screen('RepoDetail'), `export { createElement } from 'react';`,
      `export { createRoot } from 'react-dom/client';`].join('\n'),
    resolveDir: root,
    loader: 'tsx',
  },
  bundle: true, outfile, format: 'esm', platform: 'browser', target: 'es2022', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
});
const { Setup, RepoDetail, createElement, createRoot } = await import(`file://${outfile}`);

const sent = [];
const answers = {
  '/api/installations': { installations: [] },
  '/api/flavors': { flavors: [] },
  '/api/repos/1/workflows': {
    repo: {
      installationId: 11, repoId: 1, repoFullName: 'acme/r', canConfigure: true, enabled: true, mode: 'label',
      flavorMap: {}, rewriteEnabled: true,
    },
    workflows: [],
  },
  '/api/repos/1/rewrite-pr': {
    deploymentEnabled: true, repoOptedIn: true, canApply: true, changes: 1, skipped: 0, jobs: [], files: [],
  },
};
globalThis.fetch = window.fetch = async (url, init = {}) => {
  const p = String(url).split('?')[0];
  if (init.method === 'POST') sent.push(p);
  const body = answers[p];
  return { ok: Boolean(body), status: body ? 200 : 500, text: async () => JSON.stringify(body ?? { error: 'x' }) };
};
const text = () => document.body.textContent.replace(/\s+/g, ' ');
/** Wait until the screen shows this; after 10 s, fail with what it does show. */
async function shows(pattern) {
  for (let i = 0; i < 1000 && !pattern.test(text()); i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(text(), pattern);
}

test('Setup without installations says to sign in again', async () => {
  const r = createRoot(document.getElementById('root'));
  r.render(createElement(Setup));
  await shows(/no LambdaCIActions App installations/);
  await shows(/sign out and in again/);
  assert.doesNotMatch(text(), /reload this page/);
  r.unmount();
});

test('Repo detail says what to do when the rewrite branch has other changes', async () => {
  const r = createRoot(document.getElementById('root'));
  r.render(createElement(RepoDetail, { installationId: 11, repoId: 1, navigate: () => {} }));
  await shows(/merge or close its pull request, delete the branch, then request the rewrite again/);
  await shows(/Open rewrite PR/);
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open rewrite PR');
  button.click();
  await shows(/Rewrite PR queued.*unless the rewrite branch has other changes/);
  assert.deepEqual(sent, ['/api/repos/1/rewrite-pr']);
  r.unmount();
});
