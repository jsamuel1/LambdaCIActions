// Synthesized shape of the scheduled runner-cutoff check (ADR-065): what is deployed when a
// repository is configured, what is not when it is unset, and how little the λ may do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ControlStack } from '../dist/lib/control-stack.js';
import { DataStack } from '../dist/lib/data-stack.js';
import { envConfig, resolveRunnerCutoffRepo } from '../dist/lib/env-config.js';
import { pinnedRunnerVersion } from '../scripts/runner-freshness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'acme/ci';
const NO_BUNDLING = { 'aws:cdk:bundling-stacks': [] };

function synth(runnerCutoffRepo, { envName = 'test', microvmDir } = {}) {
  const app = new App({ context: NO_BUNDLING });
  const common = {
    env: { account: '111122223333', region: 'us-west-2' },
    envName,
    ssmPrefix: `/lca/${envName}`,
  };
  const data = new DataStack(app, 'Data', common);
  const control = new ControlStack(app, 'Control', {
    ...common,
    tagPrefix: 'lca',
    table: data.table,
    config: envConfig(envName, { runnerCutoffRepo }),
    microvmDir,
  });
  return Template.fromStack(control);
}

const on = synth(REPO);
const off = synth(undefined);
const only = (t, type, pred) => {
  const hits = Object.entries(t.findResources(type)).filter(([, r]) => pred(r.Properties));
  assert.equal(hits.length, 1, `expected one ${type}, got ${hits.length}`);
  return { id: hits[0][0], props: hits[0][1].Properties };
};
const alarmsOf = (t) =>
  Object.fromEntries(
    Object.values(t.findResources('AWS::CloudWatch::Alarm')).map((a) => [
      a.Properties.AlarmName,
      a.Properties,
    ]),
  );
const fn = only(on, 'AWS::Lambda::Function', (p) => p.FunctionName === 'lca-test-runner-cutoff');

test('the λ carries the configured repo and the same pin the CLI reads', () => {
  assert.deepEqual(fn.props.Environment.Variables, {
    LCA_ENV: 'test',
    RUNNER_CUTOFF_REPO: REPO,
    RUNNER_PIN_VERSION: pinnedRunnerVersion(),
    APP_ID_PARAM: '/lca/test/github/app-id',
    APP_PEM_PARAM: '/lca/test/github/app-pem',
  });
  const group = only(on, 'AWS::Logs::LogGroup', (p) =>
    p.LogGroupName === '/aws/lambda/lca-test-runner-cutoff');
  assert.deepEqual(fn.props.LoggingConfig, { LogGroup: { Ref: group.id } });
});

test('it runs every 12 hours, triggered by nothing else', () => {
  const rule = only(on, 'AWS::Events::Rule', (p) => p.Name === 'lca-test-runner-cutoff-schedule');
  assert.equal(rule.props.ScheduleExpression, 'rate(12 hours)');
  assert.equal(rule.props.State, 'ENABLED');
  assert.equal(rule.props.Targets.length, 1);
  assert.deepEqual(rule.props.Targets[0].Arn, { 'Fn::GetAtt': [fn.id, 'Arn'] });
  assert.equal('Input' in rule.props.Targets[0], false);
  const grant = only(on, 'AWS::Lambda::Permission', (p) =>
    JSON.stringify(p.FunctionName).includes(fn.id));
  assert.equal(grant.props.Principal, 'events.amazonaws.com');
});

test('the alarm reads the exact metric, breaches on 1 and on silence, and notifies the topic', () => {
  const topic = only(on, 'AWS::SNS::Topic', (p) => p.TopicName === 'lca-test-alarms');
  const { AlarmDescription, ...alarm } = alarmsOf(on)['lca-test-runner-cutoff'];
  assert.match(AlarmDescription, /RUNBOOK/);
  assert.deepEqual(alarm, {
    AlarmName: 'lca-test-runner-cutoff',
    Namespace: 'LambdaCIActions',
    MetricName: 'RunnerCutoffAtRisk',
    Dimensions: [{ Name: 'env', Value: 'test' }],
    Statistic: 'Maximum',
    Period: 86400, // two scheduled runs per window
    EvaluationPeriods: 1,
    Threshold: 0,
    ComparisonOperator: 'GreaterThanThreshold', // sample 0 is fine, sample 1 breaches
    TreatMissingData: 'breaching',
    AlarmActions: [{ Ref: topic.id }],
  });
});

test('existing alarms are unchanged by the monitor, missing-data policy included', () => {
  const { 'lca-test-runner-cutoff': _, ...rest } = alarmsOf(on);
  assert.deepEqual(rest, alarmsOf(off));
  assert.ok(Object.keys(rest).length >= 10);
  for (const [name, a] of Object.entries(rest)) assert.equal(a.TreatMissingData, 'notBreaching', name);
});

test('the λ has its own role: two exact parameter reads, traces and its own logs, nothing else', () => {
  const roleId = fn.props.Role['Fn::GetAtt'][0];
  const users = Object.values(on.findResources('AWS::Lambda::Function')).filter(
    (f) => f.Properties.Role?.['Fn::GetAtt']?.[0] === roleId,
  );
  assert.equal(users.length, 1, 'role is shared');
  const role = on.findResources('AWS::IAM::Role')[roleId].Properties;
  assert.equal(role.Policies, undefined);
  assert.equal(role.ManagedPolicyArns.length, 1);
  assert.match(JSON.stringify(role.ManagedPolicyArns), /AWSLambdaBasicExecutionRole/);

  const policy = only(on, 'AWS::IAM::Policy', (p) => JSON.stringify(p.Roles).includes(roleId));
  const arn = (name) => ({
    'Fn::Join': [
      '',
      ['arn:', { Ref: 'AWS::Partition' }, `:ssm:us-west-2:111122223333:parameter/lca/test/github/${name}`],
    ],
  });
  // The whole list, so any image, VM, deploy, SSM-write, table or queue grant fails this.
  assert.deepEqual(
    policy.props.PolicyDocument.Statement.map(({ Sid, ...s }) => s),
    [
      { Action: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'], Effect: 'Allow', Resource: '*' },
      { Action: 'ssm:GetParameter', Effect: 'Allow', Resource: [arn('app-id'), arn('app-pem')] },
    ],
  );
});

test('unset: nothing is deployed in any env, and the stack output says so', () => {
  for (const [envName, t] of [['test', off], ...['dev', 'prod'].map((e) => [e, synth(undefined, { envName: e })])]) {
    assert.ok(!JSON.stringify(t.toJSON().Resources).includes('runner-cutoff'), envName);
    assert.equal(t.toJSON().Outputs.RunnerCutoffMonitor.Value, 'disabled');
  }
  assert.equal(on.toJSON().Outputs.RunnerCutoffMonitor.Value, REPO);
});

test('a malformed target stops the synth', () => {
  for (const bad of ['', 'acme', 'acme/', '/ci', 'acme/ci/x', 'acme/*', 'acme/..', ' acme/ci', 'acme/ci\n',
    'https://github.com/acme/ci', 'true']) {
    assert.throws(() => synth(bad), /exactly "owner\/repo"/, JSON.stringify(bad));
  }
});

test('a missing or divergent pin stops the synth', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-pins-'));
  try {
    const flavors = ['a', 'b'].map((name) => ({ name, dockerfile: `Dockerfile.${name}` }));
    fs.writeFileSync(path.join(dir, 'flavors.json'), JSON.stringify({ flavors }));
    fs.writeFileSync(path.join(dir, 'Dockerfile.a'), 'ARG RUNNER_VERSION=2.339.1\n');
    fs.writeFileSync(path.join(dir, 'Dockerfile.b'), 'ARG RUNNER_VERSION=2.335.1\n');
    assert.throws(() => synth(REPO, { microvmDir: dir }), /a=2\.339\.1 b=2\.335\.1/);
    fs.writeFileSync(path.join(dir, 'Dockerfile.b'), 'FROM scratch\n');
    assert.throws(() => synth(REPO, { microvmDir: dir }), /b=missing/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('target precedence: context, then an env-bound .env.local, else none', () => {
  const file = { LCA_DEPLOY_ENV: 'dev', LCA_RUNNER_CUTOFF_REPO: 'file/repo' };
  assert.equal(resolveRunnerCutoffRepo('ctx/repo', file), 'ctx/repo');
  assert.equal(resolveRunnerCutoffRepo(undefined, file), 'file/repo');
  assert.equal(resolveRunnerCutoffRepo(undefined, { LCA_DEPLOY_ENV: 'dev' }), undefined);
  assert.equal(resolveRunnerCutoffRepo(undefined, null), undefined);
  // An empty value is passed on, so ControlStack rejects it instead of dropping the monitor.
  assert.equal(resolveRunnerCutoffRepo('', file), '');
  assert.throws(
    () => resolveRunnerCutoffRepo(undefined, { LCA_RUNNER_CUTOFF_REPO: 'file/repo' }),
    /LCA_DEPLOY_ENV/,
  );
});

test('the real CDK app wires -c runnerCutoffRepo through to LCA-Control', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-synth-'));
  try {
    const run = (context) => {
      const env = {
        ...process.env,
        CDK_OUTDIR: out,
        CDK_CONTEXT_JSON: JSON.stringify({ ...NO_BUNDLING, ...context }),
      };
      delete env.CDK_DEFAULT_ACCOUNT; // credential-less
      return spawnSync(process.execPath, [path.join(ROOT, 'dist/bin/lca.js')], { encoding: 'utf8', env });
    };
    const ok = run({ runnerCutoffRepo: REPO });
    assert.equal(ok.status, 0, ok.stderr);
    const template = JSON.parse(fs.readFileSync(path.join(out, 'LCA-Control-dev.template.json'), 'utf8'));
    assert.equal(template.Outputs.RunnerCutoffMonitor.Value, REPO);
    const bad = run({ runnerCutoffRepo: 'acme' });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /exactly "owner\/repo"/);
  } finally {
    fs.rmSync(out, { recursive: true });
  }
});
