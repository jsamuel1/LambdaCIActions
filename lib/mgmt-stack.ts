import { Stack, StackProps, Duration, CfnOutput, Fn } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnvConfig } from './env-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', '..', 'src');

export interface MgmtStackProps extends StackProps {
  envName: string;
  ssmPrefix: string; // /lca/<env>
  table: ddb.ITable;
  /**
   * Discovery queue URL (ControlStack) so the console can trigger a manual re-scan.
   * Passed as a URL + ARN pair rather than an IQueue to keep MgmtStack deployable
   * without a hard CFN dependency on the control plane.
   */
  discoveryQueueUrl?: string;
  discoveryQueueArn?: string;
  /**
   * Public origin of the console, used to build the OAuth redirect URI and post-login
   * redirects. With a vanity domain configured (ADR-036) this is known at synth time from
   * config. Without one it is CloudFront's generated domain, which only exists after
   * WebStack's first deploy — see the two-pass path in docs/DEPLOY-M4.md. Until it is set,
   * login returns 500 by design rather than guessing an origin (an attacker-controlled
   * redirect target would be worse).
   */
  publicOrigin?: string;
  /**
   * App-config broker (ControlStack, ADR-034). The console λ invokes it to verify the GitHub
   * App linkage, read webhook delivery evidence, and apply relink / runner-label changes — it
   * holds NO App PEM read and NO `ssm:PutParameter` grant of its own.
   */
  appcfgBrokerName?: string;
  appcfgBrokerArn?: string;
  /**
   * Flavor-validation λ (ControlStack, ADR-041). Registration + manual re-validate invoke it
   * fire-and-forget to run the smoke gates. It holds the App PEM and `RunMicrovm` the management
   * plane deliberately lacks, so — exactly like the appcfg broker — the console's whole
   * involvement is `lambda:InvokeFunction` on this one ARN.
   *
   * Absent is a supported state, not a misconfiguration: without it registration still succeeds,
   * the flavor stays `pending`, and the API says validation could not be started. Nothing can
   * reach `valid`, so nothing custom is routable. With it, a trigger that is refused or dropped is
   * resent by the Reaper's reconciliation sweep from the marker the registration wrote.
   */
  flavorvalFunctionName?: string;
  flavorvalFunctionArn?: string;
  /** Deployed webhook receiver URL, so Settings can flag a configured-vs-deployed mismatch. */
  webhookUrl?: string;
  /**
   * Rewrite queue coordinates (ControlStack, M5). The console enqueues an auto-rewrite
   * request here; the rewrite λ (which holds the App credential the management plane
   * deliberately lacks — ADR-025) does the writing.
   */
  rewriteQueueUrl?: string;
  rewriteQueueArn?: string;
  /** Per-env sizing / retention config (ADR-033). */
  config: EnvConfig;
}

/**
 * Default Reports assistant model. Re-exported from `env-config` (where it is the default for
 * the `reportsModelId` knob) so importers of this stack keep a single name for it, and mirrored
 * by `DEFAULT_MODEL_ID` in src/mgmt/nl-report.ts — the λ cannot import a CDK module, so
 * `test/mgmt-stack.test.mjs` asserts the two agree instead. A drift is a runtime 403: IAM would
 * authorize one model while the handler invoked another.
 */
export { DEFAULT_REPORTS_MODEL_ID } from './env-config.js';

/**
 * MgmtStack — the management plane (spec 04, M4).
 *
 *   CloudFront → HTTP API (`/api/*`, `/auth/*`) → Mgmt API λ → DynamoDB / CloudWatch Logs
 *
 * Plane boundary (docs/ARCHITECTURE.md, ADR-025): this stack deliberately grants the Mgmt λ
 * a **narrow, mostly-read** posture:
 *   - DynamoDB: table-wide read; writes limited to `UpdateItem` (config patches, plus the
 *     ADR-037 installation index repair — both `SET`s of specific attributes on an existing
 *     row — and the ADR-068 grant row of a person signing in). `PutItem`/`DeleteItem` only on
 *     installation partitions, so it cannot delete run history.
 *   - SSM: reads ONLY its own OAuth client id/secret + session key, plus the plain-String
 *     runner-label allowlist the console reconciles against the catalog (ADR-051). Every other
 *     parameter is checked for presence via `DescribeParameters` (a metadata action that returns
 *     no values) — so no code path can leak a SecureString (spec 04 hard rule).
 *   - CloudWatch Logs: read-only on the per-env run log group.
 *   - Bedrock: `InvokeModel` on exactly ONE model id (the Reports assistant, ADR-044) — no
 *     wildcard, no streaming, no other Bedrock action.
 *   - NO `lambda:RunMicrovm` / `TerminateMicrovm`, NO GitHub App PEM. It cannot launch
 *     compute or mint installation tokens; the only GitHub calls it makes are OAuth
 *     (its own client creds) and `/user/*` with the operator's token.
 *   - NO `ssm:PutParameter` — not even for non-secret config. Platform config writes and
 *     every App-PEM-requiring GitHub call go through the App-config broker in the control
 *     plane, reachable only via `lambda:InvokeFunction` on that one ARN (ADR-034).
 */
export class MgmtStack extends Stack {
  public readonly httpApi: apigw.HttpApi;
  public readonly apiEndpointHost: string;

  constructor(scope: Construct, id: string, props: MgmtStackProps) {
    super(scope, id, props);

    const { envName, ssmPrefix, table, config } = props;
    const paramArn = (name: string) =>
      `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${name}`;

    const logGroup = new logs.LogGroup(this, 'MgmtLogGroup', {
      logGroupName: `/aws/lambda/lca-${envName}-mgmt`,
      retention: config.lambdaLogRetention,
      removalPolicy: config.logRemovalPolicy,
    });

    const runLogGroupName = `/aws/lambda/microvms/runs/lca-${envName}`;

    const fn = new NodejsFunction(this, 'MgmtFn', {
      functionName: `lca-${envName}-mgmt`,
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64, // arm64 everywhere (ADR-010)
      entry: path.join(SRC, 'mgmt', 'handler.ts'),
      handler: 'handler',
      timeout: Duration.seconds(29), // HTTP API integration cap
      memorySize: 512,
      logGroup,
      tracing: config.tracing ? lambda.Tracing.ACTIVE : lambda.Tracing.DISABLED,
      bundling: {
        minify: true,
        sourceMap: false,
        target: 'node26',
        externalModules: ['@aws-sdk/client-lambda'],
      },
      environment: {
        LCA_ENV: envName,
        SSM_PREFIX: ssmPrefix,
        SESSION_SECRET_PARAM: `${ssmPrefix}/mgmt/session-secret`,
        OAUTH_CLIENT_ID_PARAM: `${ssmPrefix}/github/client-id`,
        OAUTH_CLIENT_SECRET_PARAM: `${ssmPrefix}/github/client-secret`,
        RUN_LOG_GROUP: runLogGroupName,
        TABLE_NAME: table.tableName,
        // Terminal-row retention (ADR-033). The control plane's writers already get this to
        // set the TTL; Reports needs the SAME number to cap a report window, or the console
        // offers a 90-day report in an environment that ages rows out at 30 and the result
        // reads a partly aged-out window while reporting itself complete (ADR-043).
        RUN_RETENTION_DAYS: String(config.runRetentionDays),
        DISCOVERY_QUEUE_URL: props.discoveryQueueUrl ?? '',
        REWRITE_QUEUE_URL: props.rewriteQueueUrl ?? '',
        REWRITE_ENABLED: config.rewriteEnabled ? 'true' : 'false',
        PUBLIC_ORIGIN: props.publicOrigin ?? '',
        RUNNER_LABELS_PARAM: `${ssmPrefix}/config/runner-labels`,
        PLATFORM_ADMINS_PARAM: `${ssmPrefix}/config/platform-admins`,
        CONSOLE_USERS_PARAM: `${ssmPrefix}/config/console-user-ids`,
        APPCFG_BROKER_NAME: props.appcfgBrokerName ?? '',
        FLAVORVAL_FUNCTION_NAME: props.flavorvalFunctionName ?? '',
        WEBHOOK_URL: props.webhookUrl ?? '',
        // Reports assistant (ADR-044). Enabled by default; `-c reportsNl=false` turns the NL
        // path off (and drops the Bedrock grant below), and the console degrades to the manual
        // report picker rather than erroring. Both values come from EnvConfig so the knob is
        // reachable without a code edit — ADR-033's wiring note.
        REPORTS_NL_ENABLED: String(config.reportsNlEnabled),
        REPORTS_MODEL_ID: config.reportsModelId,
      },
    });

    // Reads across all entities (runs, installs, repos, workflow analyses).
    table.grantReadData(fn);
    // UpdateItem on the table. No Put/Delete here → cannot destroy run history. The handler restricts what it patches: repo
    // config (enabled/mode/defaultFlavor/flavorMap), the ADR-037 installation GSI1 index
    // repair (gsi1pk/gsi1sk on an installation the session is already authorized for), and the
    // ADR-068 grant row (`GRANT#<userId>`), which `UpdateItem` creates at sign-in.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PatchRepoConfig',
        actions: ['dynamodb:UpdateItem'],
        resources: [table.tableArn],
      }),
    );

    // Custom-flavor rows (ADR-040) are the ONE thing the Mgmt API creates and destroys, so they
    // need Put/Delete that the statement above deliberately withholds. Registration is a
    // conditional `PutItem` (`attribute_not_exists`) and removal is a `DeleteItem`; the validation
    // state machine and the image repoint are `UpdateItem`, already covered above.
    //
    // Scoped with `LeadingKeys` to the installation partitions, following the appcfg broker's
    // `CONFIG#*` precedent, because that is the only partition-level scoping DynamoDB IAM offers —
    // there is no sort-key condition, so `FLAVOR#` cannot be expressed in the policy. What the
    // condition still buys is the property the forbidden-actions test exists to protect: run rows
    // live in `RUN#<repoId>#<runId>#<jobId>` partitions, so this grant cannot forge or delete a
    // single run, and Reports/cost/failure-rate history stays immutable from the Mgmt role.
    // Confining the writes to `FLAVOR#` sort keys within those partitions is enforced in the
    // handler (only the flavor-store functions Put/Delete), not in IAM.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'WriteCustomFlavorRows',
        actions: ['dynamodb:PutItem', 'dynamodb:DeleteItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['INSTALL#*'] },
        },
      }),
    );

    // Its OWN secrets only (OAuth client creds + session signing key), plus the two
    // NON-secret config parameters the Settings screen reports as effective values.
    // `runner-labels` and `platform-admins` are String (not SecureString) by design: labels
    // appear in every workflow file and the admin list is a set of GitHub user ids — neither is
    // a secret, and showing the effective value is the point (spec 04 § Settings).
    //
    // `runner-labels` has a SECOND reader since ADR-051: the live control-plane reconciliation
    // behind the Flavors `Runnable` column compares its VALUE against the flavor catalog. Same
    // grant, no widening — spec 04's hard rule is that no SECRET value is readable here, and
    // every SecureString path is still presence-checked via `DescribeParameters` only.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadOwnAuthSecrets',
        actions: ['ssm:GetParameter'],
        resources: [
          paramArn(`${ssmPrefix}/github/client-id`),
          paramArn(`${ssmPrefix}/github/client-secret`),
          paramArn(`${ssmPrefix}/mgmt/session-secret`),
          paramArn(`${ssmPrefix}/config/runner-labels`),
          paramArn(`${ssmPrefix}/config/platform-admins`),
          paramArn(`${ssmPrefix}/config/console-user-ids`),
        ],
      }),
    );
    // Presence checks for the Settings screen. DescribeParameters returns metadata only —
    // never a value — so this cannot leak a SecureString even for paths above.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'DescribeParamPresence',
        actions: ['ssm:DescribeParameters'],
        resources: ['*'], // DescribeParameters does not support resource-level scoping
      }),
    );

    // Log viewer: read-only, and only the per-env run log group.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadRunLogs',
        actions: ['logs:FilterLogEvents', 'logs:DescribeLogStreams', 'logs:GetLogEvents'],
        resources: [
          `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${runLogGroupName}`,
          `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${runLogGroupName}:*`,
        ],
      }),
    );

    // Manual re-scan: enqueue a discovery request (send only, no receive/delete).
    if (props.discoveryQueueArn) {
      const queue = sqs.Queue.fromQueueArn(this, 'DiscoveryQueueRef', props.discoveryQueueArn);
      queue.grantSendMessages(fn);
    }
    // Auto-rewrite request: enqueue only. The management plane never gets `contents:write`
    // or the App PEM — SendMessage is the entire extent of its involvement (ADR-031).
    if (props.rewriteQueueArn) {
      const queue = sqs.Queue.fromQueueArn(this, 'RewriteQueueRef', props.rewriteQueueArn);
      queue.grantSendMessages(fn);
    }

    // App-config broker (ADR-034): the console's ONLY route to App-PEM-requiring GitHub calls
    // and to platform config writes. One action, one ARN — the console cannot read the PEM, and
    // cannot write any parameter directly.
    if (props.appcfgBrokerArn) {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'InvokeAppConfigBroker',
          actions: ['lambda:InvokeFunction'],
          resources: [props.appcfgBrokerArn],
        }),
      );
    }

    // Flavor validation (ADR-041): the console can ASK for a smoke run and nothing more. The
    // authority a smoke run needs — the App PEM, RunMicrovm, TerminateMicrovm — stays in the
    // control plane, so the management role gains one action on one ARN, mirroring ADR-034.
    if (props.flavorvalFunctionArn) {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'InvokeFlavorValidation',
          actions: ['lambda:InvokeFunction'],
          resources: [props.flavorvalFunctionArn],
        }),
      );
    }

    // Reports assistant (ADR-044): InvokeModel on EXACTLY the configured model, in this
    // region only. `InvokeModelWithResponseStream` is deliberately NOT granted — the NL path
    // wants one small JSON spec, not a stream. Foundation-model ARNs are account-less.
    // Same `config` value the λ receives as env, so the policy and the runtime cannot disagree.
    if (config.reportsNlEnabled) {
      const reportsModel = config.reportsModelId;
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'InvokeReportsModel',
          actions: ['bedrock:InvokeModel'],
          resources: [
            `arn:${this.partition}:bedrock:${this.region}::foundation-model/${reportsModel}`,
            // Cross-region inference profiles resolve to a regional profile ARN in the
            // caller's account; needed if the model id is switched to an `xx.` profile.
            `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/${reportsModel}`,
          ],
        }),
      );
    }

    this.httpApi = new apigw.HttpApi(this, 'MgmtApi', {
      apiName: `lca-${envName}-mgmt`,
      description: 'LambdaCIActions management API (spec 04)',
    });
    const integration = new HttpLambdaIntegration('MgmtIntegration', fn);
    // One catch-all per prefix: routing lives in the pure router (src/mgmt/router.ts) so
    // the route table is unit-testable and adding an endpoint isn't a CFN change.
    this.httpApi.addRoutes({
      path: '/api/{proxy+}',
      methods: [
        apigw.HttpMethod.GET,
        apigw.HttpMethod.POST,
        apigw.HttpMethod.PATCH,
        apigw.HttpMethod.PUT,
        // The router declares `DELETE /api/flavors/{name}` (custom-flavor removal, ADR-040);
        // without DELETE here API Gateway rejects the method before the λ ever sees it, so
        // the declared route was unreachable in a deployed environment.
        apigw.HttpMethod.DELETE,
      ],
      integration,
    });
    this.httpApi.addRoutes({
      path: '/auth/{proxy+}',
      methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST],
      integration,
    });

    // `apiEndpoint` is https://<id>.execute-api.<region>.amazonaws.com and is a CFN token
    // at synth time — CloudFront needs the bare host, so split with an intrinsic rather
    // than JS string ops (which would operate on the token placeholder).
    this.apiEndpointHost = Fn.select(2, Fn.split('/', this.httpApi.apiEndpoint));

    new CfnOutput(this, 'MgmtApiEndpoint', { value: this.httpApi.apiEndpoint });
    new CfnOutput(this, 'MgmtFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'RunLogGroup', { value: runLogGroupName });
  }
}
