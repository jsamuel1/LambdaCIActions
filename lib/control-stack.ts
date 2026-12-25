import { Stack, StackProps, Duration, CfnOutput } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwactions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { RemovalPolicy } from 'aws-cdk-lib';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALARM_PERIOD, type EnvConfig } from './env-config.js';
import { METRIC_NAMESPACE, RUNNER_CUTOFF_METRIC } from '../src/shared/metrics.js';
import { parseCutoffRepo, readPinnedRunnerVersion } from '../src/shared/runner-cutoff.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Stack runs from dist/lib/ at synth time; NodejsFunction needs the real .ts SOURCE tree
// (esbuild bundles from source), which lives at <repoRoot>/src.
const SRC = path.join(__dirname, '..', '..', 'src');
const MICROVM = path.join(__dirname, '..', '..', 'microvm');

export interface ControlStackProps extends StackProps {
  envName: string;
  ssmPrefix: string; // /lca/<env>
  tagPrefix: string; // lca
  table: ddb.ITable; // shared DynamoDB table (DataStack)
  /** Per-env sizing / retention / alarm config (ADR-033). */
  config: EnvConfig;
  /** Flavor catalog + Dockerfiles the runner pin is read from. Tests override it. */
  microvmDir?: string;
}

/**
 * ControlStack — the M1 hot path (spec 01 + 02 + 05, phase 3).
 *
 *   API GW (HTTP) POST /webhook → Ingest λ → SQS (FIFO + DLQ) → Provision λ → run-microvm
 *
 * Least-privilege IAM (spec 05):
 *   - Ingest reads ONLY the webhook secret + runner-labels params; may SendMessage to the
 *     queue. No GitHub App key, no microVM launch.
 *   - Provision reads the App PEM + image-arn params; mints tokens (egress); launches +
 *     terminates ONLY microVMs tagged `lca:managed=true`.
 *
 * Secrets are referenced by SSM path (ADR-008); this stack never creates them.
 */
export class ControlStack extends Stack {
  /** Discovery queue coordinates, consumed by MgmtStack's manual re-scan endpoint (M4). */
  public readonly discoveryQueueUrl: string;
  public readonly discoveryQueueArn: string;
  /**
   * App-config broker coordinates (ADR-034). The Mgmt λ invokes this to verify/relink the
   * GitHub App and write platform config — the console λ itself holds neither the App PEM nor
   * any `ssm:PutParameter` grant.
   */
  public readonly appcfgBrokerName: string;
  public readonly appcfgBrokerArn: string;
  /**
   * Flavor-validation λ coordinates (ADR-041), consumed by MgmtStack so registration /
   * re-validate can trigger a smoke run. Until Mgmt has this name, `FLAVORVAL_FUNCTION_NAME` is
   * unset and registration honestly reports that validation could not be started.
   */
  public readonly flavorvalFunctionName: string;
  public readonly flavorvalFunctionArn: string;
  /** The deployed webhook receiver URL, so Settings can flag a configured-vs-deployed mismatch. */
  public readonly webhookUrl: string;
  /** Rewrite queue coordinates, consumed by MgmtStack's rewrite-PR endpoint (M5). */
  public readonly rewriteQueueUrl: string;
  public readonly rewriteQueueArn: string;
  /** SNS topic every alarm publishes to (subscribed via `-c alarmEmail=…`). */
  public readonly alarmTopicArn: string;

  constructor(scope: Construct, id: string, props: ControlStackProps) {
    super(scope, id, props);

    const { envName, ssmPrefix, table, config } = props;
    // Shared log-group settings so every function follows the env's retention policy
    // (ADR-033) instead of a hardcoded two weeks.
    const logDefaults = {
      retention: config.lambdaLogRetention,
      removalPolicy: config.logRemovalPolicy,
    };
    // X-Ray across API GW → Lambda → SQS on the hot path (spec 05 § Observability).
    const tracing = config.tracing ? lambda.Tracing.ACTIVE : lambda.Tracing.DISABLED;
    // NOTE: props.tagPrefix is retained for future taggable resources (e.g. image tags via
    // lambda-microvms TagResource) but is NOT used for microVM launch/terminate isolation —
    // the GA API can't tag VMs (ADR-015). void it to satisfy noUnusedLocals.
    void props.tagPrefix;
    const paramArn = (name: string) =>
      `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${name}`;

    // ---- SQS: provisioning requests + DLQ (FIFO for (repo,run,job) dedupe) ----
    const dlq = new sqs.Queue(this, 'ProvisionDLQ', {
      queueName: `lca-${envName}-provision-dlq.fifo`,
      fifo: true,
      contentBasedDeduplication: false,
      retentionPeriod: Duration.days(14),
    });
    const queue = new sqs.Queue(this, 'ProvisionQueue', {
      queueName: `lca-${envName}-provision.fifo`,
      fifo: true,
      contentBasedDeduplication: false, // Ingest sets an explicit dedup id
      // Give Provision headroom over the Lambda timeout to avoid premature redelivery.
      visibilityTimeout: Duration.seconds(180),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 3 },
    });

    // ---- SQS: workflow-discovery scans (M3-S4) ----
    // Standard queue: scans are idempotent upserts, so duplicate delivery is harmless and
    // FIFO ordering buys nothing.
    const discoveryDlq = new sqs.Queue(this, 'DiscoveryDLQ', {
      queueName: `lca-${envName}-discovery-dlq`,
      retentionPeriod: Duration.days(14),
    });
    const discoveryQueue = new sqs.Queue(this, 'DiscoveryQueue', {
      queueName: `lca-${envName}-discovery`,
      visibilityTimeout: Duration.seconds(360), // headroom over the Discovery λ timeout
      deadLetterQueue: { queue: discoveryDlq, maxReceiveCount: 3 },
    });
    this.discoveryQueueUrl = discoveryQueue.queueUrl;
    this.discoveryQueueArn = discoveryQueue.queueArn;

    // ---- Ingest λ ----
    const bundling = {
      minify: true,
      sourceMap: false,
      target: 'node26',
      // NodejsFunction externalizes `@aws-sdk/*` by default (present in the Lambda runtime).
      // But `@aws-sdk/client-lambda-microvms` is a NEW package NOT in the runtime — it must be
      // BUNDLED or the Provision/Reaper dynamic import fails at runtime ("Cannot find package").
      // Setting externalModules to only the base SDK bundles everything else (incl. microvms).
      externalModules: ['@aws-sdk/client-lambda'],
    };
    const ingestLogGroup = new logs.LogGroup(this, 'IngestLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-ingest`,
      ...logDefaults,
    });
    const ingest = new NodejsFunction(this, 'IngestFn', {
      functionName: `lca-${envName}-ingest`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64, // arm64 everywhere (ADR-010)
      entry: path.join(SRC, 'ingest', 'handler.ts'),
      handler: 'handler',
      timeout: Duration.seconds(10),
      memorySize: 256,
      logGroup: ingestLogGroup,
      tracing,
      bundling,
      environment: {
        WEBHOOK_SECRET_PARAM: `${ssmPrefix}/github/webhook-secret`,
        RUNNER_LABELS_PARAM: `${ssmPrefix}/config/runner-labels`,
        QUEUE_URL: queue.queueUrl,
        DISCOVERY_QUEUE_URL: discoveryQueue.queueUrl,
        TABLE_NAME: table.tableName,
        // Ingest emits `RunsMisattributed` (ADR-061), and `env` is the one dimension every
        // custom metric carries + the only one alarms bind to (ADR-032). Unset, the datapoint
        // would land under `env=dev` from the code default even in prod.
        LCA_ENV: envName,
        // Terminal-run TTL, per env (ADR-033). Every writer of run rows must agree, or the
        // row's retention would depend on which λ happened to write it last.
        RUN_RETENTION_DAYS: String(config.runRetentionDays),
      },
    });
    queue.grantSendMessages(ingest);
    discoveryQueue.grantSendMessages(ingest);
    // Ingest writes run rows (queued + status transitions) and installation/repo config,
    // and reads stored workflow analyses for the claim-time compat gate (M3-S4).
    table.grantReadWriteData(ingest);
    ingest.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadWebhookConfig',
        actions: ['ssm:GetParameter'],
        resources: [
          paramArn(`${ssmPrefix}/github/webhook-secret`),
          paramArn(`${ssmPrefix}/config/runner-labels`),
        ],
      }),
    );

    // ---- Provision λ ----
    // microVM execution role (ADR-015): stamped on each VM via run-microvm --execution-role-arn.
    // microVMs run UNTRUSTED workflow code, so this role is deliberately the thinnest thing
    // that still works (ADR-021): runtime logs + `lambda:InvokeFunction` on the hook broker.
    // It holds NO DynamoDB access and NO `lambda:TerminateMicrovm` — both of those used to be
    // unscopable here (a shared role can't express a per-VM `dynamodb:LeadingKeys`, and the GA
    // microVM API has no VM-level ARNs/tags — ADR-015), which made a VM able to read other
    // runs' rows, harvest their `microvmId`, and terminate them (the ADR-019 amplifier).
    // Also still the per-env isolation boundary. Trusts the Lambda service principal
    // (microVMs are part of the Lambda service).
    const microvmExecRole = new iam.Role(this, 'MicrovmExecRole', {
      roleName: `lca-${envName}-microvm-exec`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description:
        'Execution role stamped on LambdaCIActions microVMs (invokes the hook broker only)',
    });
    // Runtime logs: the VM writes run-hook + runner output to the per-run log group
    // Provision passes at launch (ADR-016).
    microvmExecRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'MicrovmRuntimeLogs',
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/microvms/*`],
      }),
    );
    // AWS Continuum supply-chain firewall (SSC pilot, ADR-064): the `cscf` CLI baked into
    // the runner images requests an allow/deny decision per downloaded package with these
    // credentials. Deliberate, narrow exception to the thinnest-role rule above:
    // CreatePackageDecision is a write-only decision request (no read of prior decisions,
    // policies, or other tenant data) and the data-plane API has no resource-level scoping.
    microvmExecRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ContinuumPackageDecisions',
        actions: ['continuum:CreatePackageDecision'],
        resources: ['*'],
      }),
    );

    // ---- Hook broker λ (ADR-021) ----
    // The control-plane mediator for everything a microVM needs from AWS: fetch its own JIT
    // config (ADR-016 by-reference payload) and terminate itself at job end (ADR-019). The VM
    // authenticates with a per-run capability token minted by Provision; the broker derives
    // the DynamoDB key from the token-bound ref, so a VM can only ever touch its own run
    // partition and never learns any microvmId (not even its own).
    const hookBrokerLogGroup = new logs.LogGroup(this, 'HookBrokerLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-hook-broker`,
      ...logDefaults,
    });
    const hookBroker = new NodejsFunction(this, 'HookBrokerFn', {
      functionName: `lca-${envName}-hook-broker`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(SRC, 'hook', 'handler.ts'),
      handler: 'handler',
      timeout: Duration.seconds(30),
      memorySize: 256,
      // Its only callers are microVMs running untrusted code, one call each at boot and at
      // job end. Cap the concurrency so a pathological/malicious VM fleet can't drain the
      // account's unreserved pool out from under the control plane.
      reservedConcurrentExecutions: config.hookBrokerConcurrency,
      logGroup: hookBrokerLogGroup,
      tracing,
      bundling,
      environment: {
        TABLE_NAME: table.tableName,
      },
    });
    // Reads exactly two items by primary key — the JIT config item (token hash + config) and
    // the run row (token hash + microvmId). NOT `grantReadData`: that hands out Query/Scan/
    // BatchGetItem/stream reads plus `/index/*`, i.e. table-wide enumeration on the one role
    // an untrusted VM can reach (indirectly) — the exact shape ADR-021 exists to remove. The
    // broker never queries and never touches an index, so grant GetItem on the table only.
    hookBroker.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadOwnRunItems',
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
      }),
    );
    // Terminates the caller's own VM on its behalf. Still region-scoped only — the GA API
    // has no VM-level ARNs (ADR-015) — but this authority now lives in the control plane,
    // where the target id is chosen by us, not by untrusted in-VM code.
    hookBroker.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'BrokeredTerminate',
        actions: ['lambda:TerminateMicrovm'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:RequestedRegion': this.region },
        },
      }),
    );
    // The VM's ONLY AWS privilege besides logs: invoke this one function.
    microvmExecRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvokeHookBroker',
        actions: ['lambda:InvokeFunction'],
        resources: [hookBroker.functionArn],
      }),
    );

    const provisionLogGroup = new logs.LogGroup(this, 'ProvisionLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-provision`,
      ...logDefaults,
    });
    const provision = new NodejsFunction(this, 'ProvisionFn', {
      functionName: `lca-${envName}-provision`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(SRC, 'provision', 'handler.ts'),
      handler: 'handler',
      timeout: Duration.seconds(60),
      memorySize: 512,
      // Bound launch rate → protects the microVM quota (spec 05).
      reservedConcurrentExecutions: config.provisionConcurrency,
      logGroup: provisionLogGroup,
      tracing,
      bundling,
      environment: {
        APP_ID_PARAM: `${ssmPrefix}/github/app-id`,
        APP_PEM_PARAM: `${ssmPrefix}/github/app-pem`,
        IMAGE_ARN_PARAM_PREFIX: `${ssmPrefix}/config/image-arn-`,
        TABLE_NAME: table.tableName,
        RUNNER_ROLE_ARN: microvmExecRole.roleArn,
        HOOK_BROKER_NAME: hookBroker.functionName,
        LCA_ENV: envName,
        RUN_RETENTION_DAYS: String(config.runRetentionDays),
      },
    });
    // Provision must write the JIT config item (side-store) + stamp run rows.
    table.grantReadWriteData(provision);
    // Provision passes the exec role to run-microvm — needs iam:PassRole for it.
    provision.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PassMicrovmExecRole',
        actions: ['iam:PassRole'],
        resources: [microvmExecRole.roleArn],
      }),
    );
    provision.addEventSource(
      new SqsEventSource(queue, { batchSize: 5, reportBatchItemFailures: true }),
    );
    // Provision reads App PEM + image ARNs (path-scoped).
    provision.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadProvisionConfig',
        actions: ['ssm:GetParameter'],
        resources: [
          paramArn(`${ssmPrefix}/github/app-id`),
          paramArn(`${ssmPrefix}/github/app-pem`),
          paramArn(`${ssmPrefix}/config/image-arn-*`),
        ],
      }),
    );
    // Launch/terminate microVMs (spec 05, corrected in ADR-015). The GA lambda-microvms
    // API does NOT support tagging a VM at launch, so the pre-GA aws:RequestTag /
    // aws:ResourceTag least-privilege gate is impossible. Isolation instead comes from:
    //   (a) the dedicated per-env execution role stamped on each VM (executionRoleArn),
    //   (b) the run store being the authoritative run↔VM mapping, and
    //   (c) scoping actions to this account/region.
    // Actions use the `lambda:` prefix (lambda-microvms signs as `lambda`) with GA operation
    // casing (`Microvm`, not `MicroVM`).
    provision.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'LaunchMicroVMs',
        actions: ['lambda:RunMicrovm'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:RequestedRegion': this.region },
        },
      }),
    );
    // RunMicrovm attaches network connectors (INTERNET_EGRESS so the runner reaches GitHub,
    // HTTP_INGRESS for the per-VM endpoint that receives the /run hook); launching requires
    // lambda:PassNetworkConnector on each. Scope to the aws-managed connectors.
    provision.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PassNetworkConnectors',
        actions: ['lambda:PassNetworkConnector'],
        resources: ['arn:aws:lambda:*:aws:network-connector:aws-network-connector:*'],
      }),
    );
    provision.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'TerminateMicroVMs',
        actions: ['lambda:TerminateMicrovm', 'lambda:GetMicrovm'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:RequestedRegion': this.region },
        },
      }),
    );

    // ---- Discovery λ (M3-S4, spec 03 § Discovery) ----
    // Fetches .github/workflows/** via the GitHub App installation token, parses +
    // analyzes compat, persists WorkflowAnalysisRecords for Ingest/Provision/UI.
    const discoveryLogGroup = new logs.LogGroup(this, 'DiscoveryLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-discovery`,
      ...logDefaults,
    });
    const discovery = new NodejsFunction(this, 'DiscoveryFn', {
      functionName: `lca-${envName}-discovery`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(SRC, 'discover', 'handler.ts'),
      handler: 'handler',
      // A full-repo scan is N sequential GitHub fetches; give it room.
      timeout: Duration.seconds(300),
      memorySize: 256,
      // GitHub API rate-limit friendliness: one scan at a time is plenty.
      reservedConcurrentExecutions: 2,
      logGroup: discoveryLogGroup,
      tracing,
      bundling,
      environment: {
        APP_ID_PARAM: `${ssmPrefix}/github/app-id`,
        APP_PEM_PARAM: `${ssmPrefix}/github/app-pem`,
        TABLE_NAME: table.tableName,
      },
    });
    discovery.addEventSource(
      new SqsEventSource(discoveryQueue, { batchSize: 1, reportBatchItemFailures: true }),
    );
    // Writes workflow-analysis rows; reads the repo row (FlavorMap).
    table.grantReadWriteData(discovery);
    // Reads the App credentials to mint installation tokens (contents:read fetches).
    discovery.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadDiscoveryConfig',
        actions: ['ssm:GetParameter'],
        resources: [
          paramArn(`${ssmPrefix}/github/app-id`),
          paramArn(`${ssmPrefix}/github/app-pem`),
        ],
      }),
    );

    // ---- Reaper λ + EventBridge schedule (spec 02 reaping, M2) ----
    const reaperLogGroup = new logs.LogGroup(this, 'ReaperLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-reaper`,
      ...logDefaults,
    });
    const reaper = new NodejsFunction(this, 'ReaperFn', {
      functionName: `lca-${envName}-reaper`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(SRC, 'reaper', 'handler.ts'),
      handler: 'handler',
      timeout: Duration.seconds(120),
      memorySize: 256,
      reservedConcurrentExecutions: 1, // one sweep at a time
      logGroup: reaperLogGroup,
      tracing,
      bundling,
      environment: {
        TABLE_NAME: table.tableName,
        RUN_RETENTION_DAYS: String(config.runRetentionDays),
        // Queue reconciler (ADR-063): confirm a candidate job is still queued at GitHub (App
        // installation token) and re-enqueue it onto the ordinary provisioning queue. The
        // reconciler emits `RequeuedJobs` under the env dimension (ADR-032).
        APP_ID_PARAM: `${ssmPrefix}/github/app-id`,
        APP_PEM_PARAM: `${ssmPrefix}/github/app-pem`,
        PROVISION_QUEUE_URL: queue.queueUrl,
        LCA_ENV: envName,
      },
    });
    // Reaper reads/updates run rows (incl. the status GSI) and lists/terminates VMs.
    // Correlation is by the run store's persisted microvmId, not tags (ADR-015).
    table.grantReadWriteData(reaper);
    // Queue reconciler (ADR-063): re-enqueue a stranded job's provisioning message…
    queue.grantSendMessages(reaper);
    // …and read the App credentials to ask GitHub whether the job is genuinely still queued.
    reaper.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadAppCredentialsForReconciler',
        actions: ['ssm:GetParameter'],
        resources: [
          paramArn(`${ssmPrefix}/github/app-id`),
          paramArn(`${ssmPrefix}/github/app-pem`),
        ],
      }),
    );
    reaper.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ListMicroVMs',
        actions: ['lambda:ListMicrovms'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:RequestedRegion': this.region },
        },
      }),
    );
    reaper.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'TerminateMicroVMs',
        actions: ['lambda:TerminateMicrovm', 'lambda:GetMicrovm'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:RequestedRegion': this.region },
        },
      }),
    );
    new events.Rule(this, 'ReaperSchedule', {
      ruleName: `lca-${envName}-reaper-schedule`,
      description: 'Periodic microVM lifetime-cap + orphan reconciliation sweep',
      schedule: events.Schedule.rate(Duration.minutes(5)),
      targets: [new targets.LambdaFunction(reaper)],
    });

    // ---- Per-run microVM log group (ADR-016 runtime logs, retention per ADR-033) ----
    // Provision passes this group name at launch and the VM's exec role may CreateLogGroup, so
    // without setting a policy here the group is auto-created with NEVER_EXPIRE retention — job
    // logs would accumulate forever and the documented per-env retention would be fiction.
    //
    // `LogRetention` (a custom resource that PUTs the retention policy), NOT `logs.LogGroup`:
    // every environment deployed before M5 ALREADY has this group, created by the launch path
    // itself. A `logs.LogGroup` would try to CREATE it and fail with
    // `ResourceAlreadyExistsException`, rolling the whole ControlStack update back — i.e. M5
    // would be undeployable to dev without a manual out-of-band delete of live job logs.
    // LogRetention creates the group when absent and adopts it when present, which is exactly
    // the semantics we need. `logGroupName` matches what Provision passes and what the
    // management API reads.
    new logs.LogRetention(this, 'RunLogRetention', {
      logGroupName: `/aws/lambda/microvms/runs/lca-${envName}`,
      retention: config.runLogRetention,
      // Never DESTROY: this group is not ours to delete — it holds customers' job logs and is
      // written by the launch path, not by this stack.
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---- Rewrite λ + queue (opt-in auto-rewrite PR; spec 03 § Auto-rewrite, ADR-031, M5) ----
    // The ONLY function that writes to a customer repository. It is deployed in every env but
    // refuses every request unless `config.rewriteEnabled` (CDK `-c rewrite=true`) is set AND
    // the repo opted in — `contents:write` stays off by default (AGENTS.md hard rule).
    const rewriteDlq = new sqs.Queue(this, 'RewriteDLQ', {
      queueName: `lca-${envName}-rewrite-dlq`,
      retentionPeriod: Duration.days(14),
    });
    const rewriteQueue = new sqs.Queue(this, 'RewriteQueue', {
      queueName: `lca-${envName}-rewrite`,
      visibilityTimeout: Duration.seconds(360),
      deadLetterQueue: { queue: rewriteDlq, maxReceiveCount: 3 },
    });
    this.rewriteQueueUrl = rewriteQueue.queueUrl;
    this.rewriteQueueArn = rewriteQueue.queueArn;

    const rewriteLogGroup = new logs.LogGroup(this, 'RewriteLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-rewrite`,
      ...logDefaults,
    });
    const rewrite = new NodejsFunction(this, 'RewriteFn', {
      functionName: `lca-${envName}-rewrite`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(SRC, 'rewrite', 'handler.ts'),
      handler: 'handler',
      // Re-plans every workflow against live file contents, then commits + opens a PR.
      timeout: Duration.seconds(300),
      memorySize: 256,
      // One repo at a time: these are operator-initiated, rare, and GitHub-rate-limited.
      reservedConcurrentExecutions: 1,
      logGroup: rewriteLogGroup,
      tracing,
      bundling,
      environment: {
        APP_ID_PARAM: `${ssmPrefix}/github/app-id`,
        APP_PEM_PARAM: `${ssmPrefix}/github/app-pem`,
        TABLE_NAME: table.tableName,
        LCA_ENV: envName,
        REWRITE_ENABLED: config.rewriteEnabled ? 'true' : 'false',
      },
    });
    rewrite.addEventSource(
      new SqsEventSource(rewriteQueue, { batchSize: 1, reportBatchItemFailures: true }),
    );
    // Reads the repo row (opt-in flag) + stored analyses. Read-only on the table: the rewrite
    // flow changes nothing in our data model, only in the customer's repo.
    table.grantReadData(rewrite);
    rewrite.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadRewriteConfig',
        actions: ['ssm:GetParameter'],
        resources: [
          paramArn(`${ssmPrefix}/github/app-id`),
          paramArn(`${ssmPrefix}/github/app-pem`),
        ],
      }),
    );

    // ---- Alarming (spec 05 § Observability, ADR-032) ----
    const alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      topicName: `lca-${envName}-alarms`,
      displayName: `LambdaCIActions ${envName} alarms`,
    });
    // Subscription is opt-in via `-c alarmEmail=…`: an alarm topic with no subscriber is a
    // silent alarm, but a hardcoded address would be wrong for every other deployment.
    if (config.alarmEmail) {
      alarmTopic.addSubscription(new subs.EmailSubscription(config.alarmEmail));
    }
    this.alarmTopicArn = alarmTopic.topicArn;

    const alarm = (
      id: string,
      props: {
        name: string;
        description: string;
        metric: cloudwatch.IMetric;
        threshold: number;
        evaluationPeriods?: number;
        comparison?: cloudwatch.ComparisonOperator;
        treatMissingData?: cloudwatch.TreatMissingData;
      },
    ): cloudwatch.Alarm => {
      const a = new cloudwatch.Alarm(this, id, {
        alarmName: props.name,
        alarmDescription: props.description,
        metric: props.metric,
        threshold: props.threshold,
        comparisonOperator:
          props.comparison ?? cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: props.evaluationPeriods ?? 1,
        // Absence of data means "no jobs ran", not "broken" — an idle platform must not page.
        // The runner-cutoff check is the exception: it runs on a clock, so silence is a fault.
        treatMissingData: props.treatMissingData ?? cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      a.addAlarmAction(new cwactions.SnsAction(alarmTopic));
      return a;
    };

    /**
     * A custom EMF metric emitted by the Lambdas (src/shared/metrics.ts).
     *
     * Bound to the `env`-only dimension set, which the emitter publishes alongside the
     * per-flavor set precisely so alarms have an aggregate to read (CloudWatch does not sum
     * across dimensions on its own).
     */
    const customMetric = (
      metricName: string,
      statistic = 'Sum',
      period = ALARM_PERIOD,
    ): cloudwatch.Metric =>
      new cloudwatch.Metric({
        namespace: METRIC_NAMESPACE,
        metricName,
        dimensionsMap: { env: envName },
        statistic,
        period,
      });

    // Any message landing in a DLQ means repeated failure — page.
    alarm('DLQDepthAlarm', {
      name: `lca-${envName}-provision-dlq-depth`,
      description: 'Provisioning DLQ has messages — jobs failed to provision after retries',
      metric: dlq.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 0,
    });
    alarm('DiscoveryDLQDepthAlarm', {
      name: `lca-${envName}-discovery-dlq-depth`,
      description: 'Discovery DLQ has messages — workflow scans are failing (stale routing/compat)',
      metric: discoveryDlq.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 0,
    });
    // A rewrite request that DLQs means an operator clicked "Open rewrite PR" and nothing
    // appeared in their repo. Without this alarm that failure is invisible: the λ writes to
    // GitHub, not to our data model, so no run row or queue age reflects it.
    alarm('RewriteDLQDepthAlarm', {
      name: `lca-${envName}-rewrite-dlq-depth`,
      description: 'Rewrite DLQ has messages — a requested auto-rewrite PR never opened',
      metric: rewriteDlq.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 0,
    });

    // Quota throttles: spec 05 names the microVM quota the primary concurrency ceiling, and a
    // throttled launch is an invisible failure to the developer waiting on their PR.
    alarm('QuotaThrottleAlarm', {
      name: `lca-${envName}-quota-throttles`,
      description:
        'microVM launches were throttled — request a service-quota increase (docs/QUOTAS.md)',
      metric: customMetric('QuotaThrottles'),
      threshold: 0,
    });

    // Provision failures beyond the env's tolerance.
    alarm('ProvisionFailureAlarm', {
      name: `lca-${envName}-provision-failures`,
      description: 'Provision λ is failing to launch runners (see the run rows for reasons)',
      metric: customMetric('ProvisionFailures'),
      threshold: config.provisionFailureThreshold,
    });

    // Lambda-level errors on the hot path: a handler crash never reaches our own metrics.
    //
    // The alarm name is built from the LITERAL suffix, not `fn.functionName`: that attribute
    // is a CloudFormation token (`Ref`), so interpolating it produced
    // `lca-<env>-lca-<env>-ingest-errors` at deploy time — a name that matches nothing the
    // runbook documents and that a `describe-alarms --alarm-names` lookup can't find.
    for (const [id, fn, suffix] of [
      ['IngestErrorAlarm', ingest, 'ingest'],
      ['ProvisionErrorAlarm', provision, 'provision'],
      ['HookBrokerErrorAlarm', hookBroker, 'hook-broker'],
      ['ReaperErrorAlarm', reaper, 'reaper'],
    ] as const) {
      alarm(id, {
        name: `lca-${envName}-${suffix}-errors`,
        description: `lca-${envName}-${suffix} is throwing — control-plane fault`,
        metric: fn.metricErrors({ period: ALARM_PERIOD, statistic: 'Sum' }),
        threshold: config.isProd ? 0 : 2,
      });
    }

    // Stuck provisioning: the oldest un-consumed provisioning message. If Provision stops
    // consuming, no error metric fires anywhere — the queue just grows silently.
    alarm('ProvisionBacklogAlarm', {
      name: `lca-${envName}-provision-backlog-age`,
      description:
        'Provisioning messages are sitting unconsumed — jobs are queued but no runner is starting',
      metric: queue.metricApproximateAgeOfOldestMessage({
        period: ALARM_PERIOD,
        statistic: 'Maximum',
      }),
      threshold: config.stuckRunMinutes * 60,
      evaluationPeriods: 2,
    });

    // ---- Runner-cutoff λ + schedule + alarm (ADR-065) ----
    // Only where the operator named a repository to read through. The pin comes from the same
    // reader the CLI uses, and it throws on a missing or divergent pin, which stops the synth.
    if (config.runnerCutoffRepo !== undefined) {
      const { owner, repo } = parseCutoffRepo(config.runnerCutoffRepo);
      const cutoffLogGroup = new logs.LogGroup(this, 'RunnerCutoffLogGroup', {
        logGroupName: `/aws/lambda/lca-${envName}-runner-cutoff`,
        ...logDefaults,
      });
      const cutoff = new NodejsFunction(this, 'RunnerCutoffFn', {
        functionName: `lca-${envName}-runner-cutoff`,
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        entry: path.join(SRC, 'runner-freshness', 'handler.ts'),
        handler: 'handler',
        // Twice the handler's own 30 s budget, so a hang is reported before the λ is killed.
        timeout: Duration.seconds(60),
        // With the rule's own limit below, a run is recorded within about 1 h of its slot or not
        // at all. AWS defaults to 6 h here and 24 h there, late enough to stand in for the next run.
        maxEventAge: Duration.minutes(30),
        memorySize: 256,
        logGroup: cutoffLogGroup,
        tracing,
        bundling,
        environment: {
          LCA_ENV: envName,
          RUNNER_CUTOFF_REPO: `${owner}/${repo}`,
          RUNNER_PIN_VERSION: readPinnedRunnerVersion(props.microvmDir ?? MICROVM),
          APP_ID_PARAM: `${ssmPrefix}/github/app-id`,
          APP_PEM_PARAM: `${ssmPrefix}/github/app-pem`,
        },
      });
      // Its whole authority beyond logs and tracing.
      cutoff.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'ReadAppCredentialsForRunnerCutoff',
          actions: ['ssm:GetParameter'],
          resources: [
            paramArn(`${ssmPrefix}/github/app-id`),
            paramArn(`${ssmPrefix}/github/app-pem`),
          ],
        }),
      );
      new events.Rule(this, 'RunnerCutoffSchedule', {
        ruleName: `lca-${envName}-runner-cutoff-schedule`,
        description: 'Checks the pinned runner agent against the GitHub cutoff dates (ADR-065)',
        schedule: events.Schedule.rate(Duration.hours(12)),
        targets: [new targets.LambdaFunction(cutoff, { maxEventAge: Duration.minutes(30) })],
      });
      alarm('RunnerCutoffAlarm', {
        name: `lca-${envName}-runner-cutoff`,
        description:
          'The pinned runner agent is near or past its GitHub cutoff, or the check gave no usable ' +
          'answer - see docs/RUNBOOK.md, "Runner agent cutoff"',
        // Maximum: a healthy sample in the same window must not hide a bad one.
        metric: customMetric(RUNNER_CUTOFF_METRIC, 'Maximum', Duration.days(1)),
        threshold: 0,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      });
      // The alarm above cannot see one lost run: the healthy runs either side share its window, and
      // CloudWatch re-uses older datapoints before it counts any as missing. This one is a deadline:
      // 15 hours in a row without a result. That is one 12 h interval, 1 h of late delivery (see
      // `maxEventAge`) and 2 h for metric ingestion, and it still fires before the next run is due.
      // FILL makes each empty hour a real 0, so no older datapoint is re-used. It counts results of
      // either value: a bad answer is the other alarm's business.
      const deadlinePeriod = Duration.hours(1);
      alarm('RunnerCutoffMissedAlarm', {
        name: `lca-${envName}-runner-cutoff-missed`,
        description:
          'The scheduled runner agent check has recorded no result for 15 hours, so a run was ' +
          'missed or crashed - see docs/RUNBOOK.md, "Runner agent cutoff"',
        metric: new cloudwatch.MathExpression({
          expression: 'FILL(results, 0)',
          usingMetrics: {
            results: customMetric(RUNNER_CUTOFF_METRIC, 'SampleCount', deadlinePeriod),
          },
          period: deadlinePeriod,
        }),
        threshold: 1,
        comparison: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        evaluationPeriods: 15,
        // FILL has nothing to fill when the metric has no data at all.
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      });
    }

    // ---- API Gateway: POST /webhook ----
    const httpApi = new apigw.HttpApi(this, 'WebhookApi', {
      apiName: `lca-${envName}-webhook`,
      description: 'LambdaCIActions GitHub webhook receiver',
    });
    httpApi.addRoutes({
      path: '/webhook',
      methods: [apigw.HttpMethod.POST],
      integration: new HttpLambdaIntegration('IngestIntegration', ingest),
    });
    this.webhookUrl = `${httpApi.apiEndpoint}/webhook`;

    // ---- App-config broker λ (ADR-034) ----
    // The management plane needs to prove the GitHub App linkage (App JWT → GET /app,
    // /app/hook/deliveries) and to re-link the environment to a rotated App. Both need the
    // App PEM, and the relink needs PutParameter on SecureString credential paths — authority
    // the console λ deliberately does NOT have (ADR-025). It lives here instead, invoked by
    // the Mgmt λ and nothing else, so secret-read + secret-write stay in the control plane.
    const appcfgLogGroup = new logs.LogGroup(this, 'AppConfigLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-appcfg`,
      // Deliberately NOT `logDefaults.retention`: this group is the audit trail for credential
      // changes, so it outlives the env's ordinary Lambda retention (dev's two weeks would
      // discard a relink history the operator may need to reconstruct). It floors at three
      // months and follows the env when the env keeps logs longer.
      retention: logs.RetentionDays.THREE_MONTHS,
      // Removal DOES follow the env (ADR-033). Hardcoding DESTROY here would delete the
      // credential-change history in `prod` on stack removal — exactly what the long
      // retention above exists to prevent.
      removalPolicy: config.logRemovalPolicy,
    });
    const appcfg = new NodejsFunction(this, 'AppConfigFn', {
      functionName: `lca-${envName}-appcfg`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(SRC, 'appcfg', 'handler.ts'),
      handler: 'handler',
      // Several sequential GitHub calls plus up to 6 SSM writes; the console waits on it, and
      // the console's own integration is capped at API Gateway's 29 s. A broker that outlived
      // that would finish a relink whose `replacedVersions` rollback handle the operator never
      // received — so it must fail FIRST, leaving its own verify→rollback path to clean up.
      timeout: Duration.seconds(25),
      memorySize: 256,
      // One credential change at a time is enforced by a conditional DynamoDB lock around the
      // MUTATING actions (`acquireConfigLock`), not by a concurrency cap: capping the function
      // would also serialize `status`, which the Settings screen polls every 15 s — two
      // operators with the screen open would throttle each other into a blank view. `status`
      // instead caches its GitHub answers per container (STATUS_CACHE_MS) so polling cannot
      // drain the App's shared 5,000/h JWT budget that Provision needs for job tokens.
      logGroup: appcfgLogGroup,
      tracing,
      bundling,
      environment: {
        LCA_ENV: envName,
        SSM_PREFIX: ssmPrefix,
        TABLE_NAME: table.tableName,
        WEBHOOK_URL: this.webhookUrl,
      },
    });
    this.appcfgBrokerName = appcfg.functionName;
    this.appcfgBrokerArn = appcfg.functionArn;

    // Reads the App credentials (incl. historical versions, for rollback) + config.
    appcfg.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadAppCredentials',
        actions: ['ssm:GetParameter'],
        resources: [
          paramArn(`${ssmPrefix}/github/app-id`),
          paramArn(`${ssmPrefix}/github/app-pem`),
          paramArn(`${ssmPrefix}/github/webhook-secret`),
          paramArn(`${ssmPrefix}/github/client-id`),
          paramArn(`${ssmPrefix}/github/client-secret`),
          paramArn(`${ssmPrefix}/github/app-slug`),
          paramArn(`${ssmPrefix}/config/runner-labels`),
        ],
      }),
    );
    // The ONLY PutParameter grant in the platform, scoped to the exact credential + config
    // paths a relink/label change replaces (ADR-034 blast radius). Note what is absent:
    // `/mgmt/session-secret` (forging it would forge operator sessions), the image ARNs, and
    // any wildcard over the prefix.
    //
    // DeleteParameter is scoped to the SAME set and exists only for the undo path: a relink
    // that creates a parameter and then fails has no prior version to restore, so the created
    // parameter must be removed rather than left as a partial credential set.
    const credentialParams = [
      paramArn(`${ssmPrefix}/github/app-id`),
      paramArn(`${ssmPrefix}/github/app-pem`),
      paramArn(`${ssmPrefix}/github/webhook-secret`),
      paramArn(`${ssmPrefix}/github/client-id`),
      paramArn(`${ssmPrefix}/github/client-secret`),
      paramArn(`${ssmPrefix}/github/app-slug`),
      paramArn(`${ssmPrefix}/config/runner-labels`),
    ];
    appcfg.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'WriteAppCredentials',
        actions: ['ssm:PutParameter', 'ssm:DeleteParameter'],
        resources: credentialParams,
      }),
    );
    // Audit rows + the config lock + the shared status-cache row (`CONFIG#AUDIT`,
    // `CONFIG#LOCK`, `CONFIG#STATUS`) only — scoped by leading key so the broker cannot touch
    // run rows or installation config. UpdateItem (not Put/Delete): it cannot destroy history
    // either. GetItem is needed to READ the shared status cache, which is what keeps a polled
    // Settings screen from draining the App's shared GitHub JWT budget.
    appcfg.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'WriteConfigAudit',
        actions: ['dynamodb:UpdateItem', 'dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['CONFIG#*'] },
        },
      }),
    );

    // ---- Flavor-validation λ (ADR-041, M5) ----
    // The gate that makes "a custom flavor is not routable until a smoke run proves it" true:
    // it launches ONE microVM from an operator-supplied image, dispatches a nonce-bound job and
    // requires a runner to register, the job to succeed and the VM to self-terminate. It is the
    // ONLY thing that can move a flavor to `valid`, so without this function no custom flavor is
    // routable at all — which is the safe direction and the state ADR-041 mandates without
    // evidence.
    //
    // It lives in the CONTROL plane, not with the Mgmt API, because it needs exactly the
    // authority the management plane is deliberately denied: the App PEM, RunMicrovm, and
    // TerminateMicrovm. Mgmt reaches it the same way it reaches the appcfg broker (ADR-034) —
    // `lambda:InvokeFunction` on one ARN and nothing else.
    const flavorvalLogGroup = new logs.LogGroup(this, 'FlavorValLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-flavorval`,
      ...logDefaults,
    });
    const flavorval = new NodejsFunction(this, 'FlavorValFn', {
      functionName: `lca-${envName}-flavorval`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      entry: path.join(SRC, 'flavorval', 'handler.ts'),
      handler: 'handler',
      // A smoke run is a real microVM boot + a real GitHub job + observing self-termination:
      // minutes, not seconds. This is why the trigger is a fire-and-forget async invoke rather
      // than something the console waits on. The λ's own deadline is set BELOW this (see
      // FLAVORVAL_DEADLINE_MS) so it always has time to write a verdict: a λ killed by its
      // timeout writes nothing and leaves the row in `validating` until its lease expires and the
      // Reaper's reconciliation sweep (src/flavorval/sweep.ts) releases and restarts it — a
      // whole lease plus a sweep interval of delay.
      timeout: Duration.minutes(12),
      memorySize: 256,
      // One smoke run at a time per environment. A smoke run consumes the SAME microVM memory
      // quota real jobs do (spec 05), so an operator bulk-registering flavors must not be able
      // to launch a dozen validation VMs and starve customer jobs of capacity.
      reservedConcurrentExecutions: 1,
      logGroup: flavorvalLogGroup,
      tracing,
      bundling,
      environment: {
        LCA_ENV: envName,
        TABLE_NAME: table.tableName,
        APP_ID_PARAM: `${ssmPrefix}/github/app-id`,
        APP_PEM_PARAM: `${ssmPrefix}/github/app-pem`,
        HOOK_BROKER_NAME: hookBroker.functionName,
        RUNNER_ROLE_ARN: microvmExecRole.roleArn,
        // Deliberately inside the 12-minute function timeout: the orchestrator stops polling
        // with its reserve remaining so the verdict write always fits.
        FLAVORVAL_DEADLINE_MS: String(10 * 60_000),
        SMOKE_LOG_GROUP: `/aws/lambda/microvms/validate/lca-${envName}`,
      },
    });
    this.flavorvalFunctionName = flavorval.functionName;
    this.flavorvalFunctionArn = flavorval.functionArn;

    // The Reaper's 5-minute sweep releases validation claims whose lease expired — a run that could
    // not reach DynamoDB or was killed outright writes no verdict — and (re)sends validation runs
    // that are owed but never started: a restart marker sits in the same index until a run's claim
    // consumes it, so a refused or dropped invoke is resent on a later tick (ADR-041,
    // src/flavorval/sweep.ts). Without a producer of that later run, an expired lease would only
    // PERMIT recovery. The sweep needs exactly one more authority: an async invoke of this λ. The
    // table grant it already holds covers the GSI1 query and the conditional writes.
    reaper.addEnvironment('FLAVORVAL_FUNCTION_NAME', flavorval.functionName);
    reaper.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'RetriggerStrandedFlavorValidation',
        actions: ['lambda:InvokeFunction'],
        resources: [flavorval.functionArn],
      }),
    );

    // Reads the flavor row + writes its verdict, and writes/deletes the `SMOKE#` JIT+RUN rows the
    // broker serves the validation VM.
    table.grantReadWriteData(flavorval);
    // Mints the throwaway JIT runner registration against the operator's smoke repo.
    flavorval.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadAppCredentialsForValidation',
        actions: ['ssm:GetParameter'],
        resources: [
          paramArn(`${ssmPrefix}/github/app-id`),
          paramArn(`${ssmPrefix}/github/app-pem`),
        ],
      }),
    );
    // Same launch authority Provision holds, and for the same reason it cannot be narrower: the
    // GA microVM API has no VM-level ARNs and cannot tag at launch (ADR-015).
    flavorval.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'LaunchValidationMicroVMs',
        actions: ['lambda:RunMicrovm'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:RequestedRegion': this.region },
        },
      }),
    );
    flavorval.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PassMicrovmExecRoleForValidation',
        actions: ['iam:PassRole'],
        resources: [microvmExecRole.roleArn],
      }),
    );
    flavorval.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PassNetworkConnectorsForValidation',
        actions: ['lambda:PassNetworkConnector'],
        resources: ['arn:aws:lambda:*:aws:network-connector:aws-network-connector:*'],
      }),
    );
    // `ListMicrovms` is how self-termination is OBSERVED (the VM disappearing from the fleet),
    // and `TerminateMicrovm` is the `finally` that guarantees no validation VM outlives its run.
    // `GetMicrovmImage` is the static gate's image probe — the check that distinguishes an ARN
    // resolving to nothing from one the provisioner cannot read.
    flavorval.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ObserveAndTerminateValidationMicroVMs',
        actions: [
          'lambda:ListMicrovms',
          'lambda:TerminateMicrovm',
          'lambda:GetMicrovm',
          'lambda:GetMicrovmImage',
        ],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:RequestedRegion': this.region },
        },
      }),
    );
    // The smoke VM's guest log group. Its OWN group, not the per-run group real jobs write to: a
    // validation attempt is not a customer job, and the console's log pane reads the run group by
    // run id. `LogRetention` rather than `logs.LogGroup` for the same reason as the run group —
    // the launch path itself creates the group on first use, so a construct that CREATES it would
    // fail the second deploy with `ResourceAlreadyExistsException`.
    new logs.LogRetention(this, 'ValidateLogRetention', {
      logGroupName: `/aws/lambda/microvms/validate/lca-${envName}`,
      retention: config.runLogRetention,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new CfnOutput(this, 'WebhookUrl', {
      value: this.webhookUrl,
      description: 'Set this as the GitHub App hook_attributes.url (scripts/create-github-app.mjs --webhook-url)',
    });
    new CfnOutput(this, 'ProvisionQueueUrl', { value: queue.queueUrl });
    new CfnOutput(this, 'ProvisionDLQUrl', { value: dlq.queueUrl });
    new CfnOutput(this, 'DiscoveryQueueUrl', { value: discoveryQueue.queueUrl });
    new CfnOutput(this, 'RewriteQueueUrl', { value: rewriteQueue.queueUrl });
    new CfnOutput(this, 'RewriteEnabled', {
      value: String(config.rewriteEnabled),
      description: 'Auto-rewrite PR capability (contents:write). Enable with -c rewrite=true.',
    });
    new CfnOutput(this, 'RunnerCutoffMonitor', {
      value: config.runnerCutoffRepo ?? 'disabled',
      description:
        'Repository the scheduled runner-cutoff check reads through; "disabled" means nothing is ' +
        `checking. Enable with -c runnerCutoffRepo:${envName}=owner/repo (ADR-065).`,
    });
    new CfnOutput(this, 'ReaperFunctionName', { value: reaper.functionName });
    new CfnOutput(this, 'HookBrokerFunctionName', { value: hookBroker.functionName });
    new CfnOutput(this, 'AppConfigBrokerName', { value: appcfg.functionName });
    new CfnOutput(this, 'FlavorValFunctionName', { value: flavorval.functionName });
    new CfnOutput(this, 'AlarmTopicArn', { value: alarmTopic.topicArn });
  }
}
