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
import { ACCEPTED_PINS, REFUSED_PINS, withPinCatalog } from './runner-pin-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'acme/ci';
/** Context values that are not a string. `String()` turns the first into a valid-looking target. */
const NON_STRINGS = [[REPO], { repo: REPO }, null, true, false, 0];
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

test('the missed-run alarm counts results per hour and breaches on 15 empty hours', () => {
  const topic = only(on, 'AWS::SNS::Topic', (p) => p.TopicName === 'lca-test-alarms');
  const { AlarmDescription, Metrics, ...alarm } = alarmsOf(on)['lca-test-runner-cutoff-missed'];
  assert.match(AlarmDescription, /RUNBOOK/);
  assert.deepEqual(alarm, {
    AlarmName: 'lca-test-runner-cutoff-missed',
    EvaluationPeriods: 15,
    Threshold: 1,
    ComparisonOperator: 'LessThanThreshold',
    TreatMissingData: 'breaching',
    AlarmActions: [{ Ref: topic.id }],
  });
  const [math, source] = [Metrics.find((m) => m.Expression), Metrics.find((m) => m.MetricStat)];
  assert.equal(Metrics.length, 2);
  assert.equal(math.Expression, 'FILL(results, 0)');
  assert.equal(source.Id, 'results');
  assert.equal(source.ReturnData, false);
  assert.deepEqual(source.MetricStat, {
    Metric: {
      Namespace: 'LambdaCIActions',
      MetricName: 'RunnerCutoffAtRisk',
      Dimensions: [{ Name: 'env', Value: 'test' }],
    },
    Period: 3600,
    Stat: 'SampleCount',
  });
});

// ---- What the two synthesized alarms do over time ----
// A model of CloudWatch's documented sliding evaluation, driven by the template's own numbers: each
// minute it reads the last N periods plus some older ones, and only when fewer than N of those hold
// data does TreatMissingData apply. Minutes throughout. A sample is { at, value, seen }, where
// `seen` is when CloudWatch has it.
const HOUR = 60;
const OLDER_PERIODS = 2; // AWS does not publish the number; the results below hold for any.

function inAlarm(alarm, samples, t) {
  const stat = alarm.Metrics?.find((m) => m.MetricStat).MetricStat ?? {
    Period: alarm.Period,
    Stat: alarm.Statistic,
  };
  const fill = alarm.Metrics?.find((m) => m.Expression).Expression === 'FILL(results, 0)';
  const n = alarm.EvaluationPeriods;
  const period = stat.Period / 60;
  let points = Array.from({ length: n + OLDER_PERIODS }, (_, i) => {
    const values = samples
      .filter((s) => (s.seen ?? s.at) <= t && s.at > t - (i + 1) * period && s.at <= t - i * period)
      .map((s) => s.value);
    if (!values.length) return undefined;
    return stat.Stat === 'SampleCount' ? values.length : Math.max(...values);
  });
  if (fill && points.some((p) => p !== undefined)) points = points.map((p) => p ?? 0);
  const real = points.filter((p) => p !== undefined).slice(0, n);
  const breaching = real.filter((p) =>
    alarm.ComparisonOperator === 'LessThanThreshold' ? p < alarm.Threshold : p > alarm.Threshold,
  ).length;
  const missing = alarm.TreatMissingData === 'breaching' ? n - real.length : 0;
  return breaching + missing >= (alarm.DatapointsToAlarm ?? n);
}

const verdictAlarm = alarmsOf(on)['lca-test-runner-cutoff'];
const missedAlarm = alarmsOf(on)['lca-test-runner-cutoff-missed'];
/** Minutes in [from, to) at which the alarm is in ALARM. */
const alarming = (alarm, samples, from, to) =>
  Array.from({ length: to - from }, (_, i) => from + i).filter((t) => inAlarm(alarm, samples, t));
const healthy = (...ats) => ats.map((at) => ({ at, value: 0 }));

/** Latest a run can be recorded after its slot: both delivery limits, then the λ timeout. */
const LATEST = (() => {
  const rule = only(on, 'AWS::Events::Rule', (p) => p.Name === 'lca-test-runner-cutoff-schedule');
  const invoke = only(on, 'AWS::Lambda::EventInvokeConfig', (p) => p.FunctionName.Ref === fn.id);
  const seconds =
    rule.props.Targets[0].RetryPolicy.MaximumEventAgeInSeconds +
    invoke.props.MaximumEventAgeInSeconds +
    fn.props.Timeout;
  return seconds / 60;
})();

test('a run is delivered within about an hour of its slot or dropped', () => {
  assert.equal(LATEST, 61);
});

test('healthy runs, however late, never trip either alarm', () => {
  // Every other run as late as it can be, with metrics a further 90 minutes behind.
  const samples = Array.from({ length: 10 }, (_, k) => {
    const at = k * 12 * HOUR + (k % 2 ? LATEST : 0);
    return { at, value: 0, seen: at + 90 };
  });
  for (const a of [verdictAlarm, missedAlarm]) {
    assert.deepEqual(alarming(a, samples, 24 * HOUR, 108 * HOUR), [], a.AlarmName);
  }
});

test('one missed run between two healthy ones alarms before the next is due, then recovers', () => {
  const samples = healthy(0, 24 * HOUR, 36 * HOUR);
  const hits = alarming(missedAlarm, samples, 1, 40 * HOUR);
  assert.equal(hits[0], 15 * HOUR); // 3 h after the missed slot
  assert.equal(hits.at(-1), 24 * HOUR - 1); // clears on the next result
  assert.equal(hits.length, 9 * HOUR);
  // Why it exists: the 24-hour alarm sees nothing wrong.
  assert.deepEqual(alarming(verdictAlarm, samples, 1, 40 * HOUR), []);
});

test('late and duplicate healthy samples from the previous run do not hide the missed one', () => {
  const samples = healthy(0, 0, 5, LATEST, 24 * HOUR);
  const hits = alarming(missedAlarm, samples, 1, 24 * HOUR);
  assert.equal(hits[0], LATEST + 15 * HOUR);
  assert.ok(hits[0] < 24 * HOUR);
});

test('a result whose metric arrives hours late clears the missed-run alarm when it lands', () => {
  const samples = [{ at: 0, value: 0 }, { at: 12 * HOUR, value: 0, seen: 17 * HOUR }];
  const hits = alarming(missedAlarm, samples, 1, 24 * HOUR);
  assert.deepEqual([hits[0], hits.at(-1)], [15 * HOUR, 17 * HOUR - 1]);
});

test('sustained silence keeps the missed-run alarm on, and so does never having run', () => {
  assert.equal(alarming(missedAlarm, healthy(0), 15 * HOUR, 96 * HOUR).length, 81 * HOUR);
  assert.equal(alarming(missedAlarm, [], 0, 24 * HOUR).length, 24 * HOUR);
  assert.ok(inAlarm(verdictAlarm, [], 0));
});

test('a bad answer trips the verdict alarm for 24 hours despite a healthy duplicate', () => {
  const samples = [{ at: 0, value: 1 }, ...healthy(1, 12 * HOUR, 24 * HOUR)];
  const hits = alarming(verdictAlarm, samples, 0, 30 * HOUR);
  assert.deepEqual([hits[0], hits.at(-1), hits.length], [0, 24 * HOUR - 1, 24 * HOUR]);
  // It is an answer, so nothing was missed.
  assert.deepEqual(alarming(missedAlarm, samples, 0, 30 * HOUR), []);
});

test('existing alarms are unchanged by the monitor, missing-data policy included', () => {
  const { 'lca-test-runner-cutoff': _, 'lca-test-runner-cutoff-missed': __, ...rest } = alarmsOf(on);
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

test('a pin that is not one plain build-stage ARG stops the synth', () => {
  withPinCatalog((dir, write) => {
    for (const [name, text, label] of REFUSED_PINS) {
      write(text);
      assert.throws(() => synth(REPO, { microvmDir: dir }), label, name);
    }
  });
});

test('the supported pin layout is baked into the λ, whatever the line endings', () => {
  withPinCatalog((dir, write) => {
    for (const [name, text] of ACCEPTED_PINS) {
      write(text);
      const { props } = only(synth(REPO, { microvmDir: dir }), 'AWS::Lambda::Function', (p) =>
        p.FunctionName === 'lca-test-runner-cutoff');
      assert.equal(props.Environment.Variables.RUNNER_PIN_VERSION, '2.339.1', name);
    }
  });
});

test('target precedence: context, then .env.local, each only for the environment it names', () => {
  const file = { LCA_DEPLOY_ENV: 'dev', LCA_RUNNER_CUTOFF_REPO: 'file/repo' };
  const resolve = (context, envLocal, envName = 'dev') =>
    resolveRunnerCutoffRepo(envName, (key) => context[key], envLocal);
  const dev = (value) => ({ 'runnerCutoffRepo:dev': value });
  assert.equal(resolve(dev('ctx/repo'), file), 'ctx/repo');
  assert.equal(resolve({}, file), 'file/repo');
  assert.equal(resolve({}, { LCA_DEPLOY_ENV: 'dev' }), undefined);
  assert.equal(resolve({}, null), undefined);
  assert.equal(resolve(dev('ctx/repo'), null, 'prod'), undefined);
  // An empty value is passed on, so ControlStack rejects it instead of dropping the monitor.
  assert.equal(resolve(dev(''), file), '');
  // A value of another JSON type is refused, neither converted nor skipped in favour of the file.
  for (const bad of NON_STRINGS) {
    assert.throws(() => resolve(dev(bad), file), /"owner\/repo"/, JSON.stringify(bad));
  }
  // A key that names no environment is refused, whatever else is set.
  for (const value of [REPO, '', ...NON_STRINGS]) {
    const context = { runnerCutoffRepo: value, ...dev('ctx/repo') };
    assert.throws(() => resolve(context, file), /must name its environment/, JSON.stringify(value));
  }
  assert.throws(() => resolve({}, { LCA_RUNNER_CUTOFF_REPO: 'file/repo' }), /LCA_DEPLOY_ENV/);
  assert.throws(() => resolve({}, file, 'prod'), /LCA_DEPLOY_ENV=dev/);
});

/** Runs the real app, credential-less and unpinned, with `context` as a saved cdk.json supplies it. */
function runApp(context, check) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-synth-'));
  try {
    const env = {
      ...process.env,
      CDK_OUTDIR: out,
      CDK_CONTEXT_JSON: JSON.stringify({ ...NO_BUNDLING, ...context }),
    };
    delete env.CDK_DEFAULT_ACCOUNT;
    const r = spawnSync(process.execPath, [path.join(ROOT, 'dist/bin/lca.js')], { encoding: 'utf8', env });
    check(r, (envName) =>
      JSON.parse(fs.readFileSync(path.join(out, `LCA-Control-${envName}.template.json`), 'utf8')));
  } finally {
    fs.rmSync(out, { recursive: true });
  }
}

test('the real CDK app: a saved dev target reaches dev and no other environment', () => {
  const saved = { 'runnerCutoffRepo:dev': REPO };
  runApp(saved, (r, control) => {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(control('dev').Outputs.RunnerCutoffMonitor.Value, REPO);
  });
  for (const envName of ['prod', 'jsam-dev']) {
    runApp({ ...saved, env: envName }, (r, control) => {
      assert.equal(r.status, 0, r.stderr);
      const template = control(envName);
      assert.equal(template.Outputs.RunnerCutoffMonitor.Value, 'disabled');
      assert.ok(!JSON.stringify(template.Resources).includes('runner-cutoff'), envName);
      assert.ok(!JSON.stringify(template).includes(REPO), envName);
    });
  }
  runApp({ ...saved, 'runnerCutoffRepo:prod': 'acme/prod-ci', env: 'prod' }, (r, control) => {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(control('prod').Outputs.RunnerCutoffMonitor.Value, 'acme/prod-ci');
  });
});

test('the real CDK app refuses a target with no environment, and a malformed one', () => {
  for (const env of ['dev', 'prod']) {
    runApp({ runnerCutoffRepo: REPO, env }, (r) => {
      assert.notEqual(r.status, 0, env);
      assert.match(r.stderr, new RegExp(`runnerCutoffRepo:${env}=owner/repo`));
    });
  }
  for (const bad of ['acme', ...NON_STRINGS]) {
    runApp({ 'runnerCutoffRepo:dev': bad }, (r) => {
      assert.notEqual(r.status, 0, JSON.stringify(bad));
      assert.match(r.stderr, /"owner\/repo"/, JSON.stringify(bad));
    });
  }
});
