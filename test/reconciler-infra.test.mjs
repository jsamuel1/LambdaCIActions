// Queue-reconciler infrastructure (ADR-063) — the deploy-touching half of the stranded-job fix.
//
// Asserts the SYNTHESIZED template, for the same reason test/flavorval-infra.test.mjs does: the
// reconciler's unit tests run entirely through injected seams, so a missing grant or env var is
// invisible until a deployed sweep hits `AccessDeniedException` (or silently skips, because the
// handler treats absent env as "not wired"). The checks below are exactly the ones whose absence
// would not fail any other test:
//
//   - the Reaper can read the App credentials (to ask GitHub whether a job is still queued);
//   - it can send onto the PROVISIONING queue (to re-enqueue the replacement), and that env var
//     points at the FIFO provision queue, not some other queue;
//   - the new authority stays narrow: the SSM grant names the two credential paths only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DataStack } from '../dist/lib/data-stack.js';
import { ControlStack } from '../dist/lib/control-stack.js';
import { envConfig } from '../dist/lib/env-config.js';

const ENV = { account: '123456789012', region: 'us-west-2' };

function controlTemplate(envName = 'test') {
  const app = new App();
  const data = new DataStack(app, 'Data', { env: ENV, envName, ssmPrefix: `/lca/${envName}` });
  const control = new ControlStack(app, 'Control', {
    env: ENV,
    envName,
    ssmPrefix: `/lca/${envName}`,
    tagPrefix: 'lca',
    table: data.table,
    config: envConfig(envName),
  });
  return Template.fromStack(control);
}

const template = controlTemplate();

function reaperFn() {
  const fns = Object.values(template.findResources('AWS::Lambda::Function')).filter(
    (f) => f.Properties.FunctionName === 'lca-test-reaper',
  );
  assert.equal(fns.length, 1, 'exactly one reaper function');
  return fns[0].Properties;
}

/** Statements of the Reaper role's default policy. */
function reaperStatements() {
  const out = [];
  for (const [id, policy] of Object.entries(template.findResources('AWS::IAM::Policy'))) {
    if (!id.startsWith('ReaperFn')) continue;
    out.push(...policy.Properties.PolicyDocument.Statement);
  }
  assert.ok(out.length > 0, 'reaper default policy found');
  return out;
}

test('the Reaper carries the reconciler env: App credential paths, provision queue, env name', () => {
  const env = reaperFn().Environment.Variables;
  assert.equal(env.APP_ID_PARAM, '/lca/test/github/app-id');
  assert.equal(env.APP_PEM_PARAM, '/lca/test/github/app-pem');
  assert.equal(env.LCA_ENV, 'test');
  // PROVISION_QUEUE_URL must reference the FIFO provisioning queue (the one Ingest feeds), so a
  // reconciled job re-enters the one provisioning path there is.
  const ref = env.PROVISION_QUEUE_URL?.Ref;
  assert.ok(ref, 'PROVISION_QUEUE_URL is a queue reference');
  const queue = template.findResources('AWS::SQS::Queue')[ref];
  assert.equal(queue.Properties.QueueName, 'lca-test-provision.fifo');
});

test('the Reaper may send onto the provisioning queue', () => {
  const stmts = reaperStatements().filter((s) => {
    const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
    return actions.includes('sqs:SendMessage');
  });
  assert.equal(stmts.length, 1, 'exactly one SendMessage grant');
  // Scoped to one queue ARN (the provision queue), never '*'.
  assert.notEqual(stmts[0].Resource, '*');
});

test('the Reaper reads the App credentials and ONLY those two parameters', () => {
  const stmts = reaperStatements().filter((s) => {
    const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
    return actions.includes('ssm:GetParameter');
  });
  assert.equal(stmts.length, 1, 'exactly one SSM read statement');
  const resources = Array.isArray(stmts[0].Resource) ? stmts[0].Resource : [stmts[0].Resource];
  const suffixes = resources.map((r) =>
    typeof r === 'string' ? r : JSON.stringify(r),
  );
  assert.equal(resources.length, 2, 'app-id + app-pem, nothing else');
  assert.ok(suffixes.some((s) => s.includes('/lca/test/github/app-id')));
  assert.ok(suffixes.some((s) => s.includes('/lca/test/github/app-pem')));
  // Never the webhook secret, OAuth client secret, or a prefix wildcard.
  for (const s of suffixes) {
    assert.ok(!s.includes('webhook-secret'), s);
    assert.ok(!s.includes('client-secret'), s);
    assert.ok(!s.includes('github/*'), s);
  }
});
