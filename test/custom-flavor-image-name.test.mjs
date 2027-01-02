// A custom flavor uses an image named for its own installation (ADR-069): at registration, preview
// and repoint through the real handler, and again in the static gate, catalog and launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

process.env.LCA_ENV = 'test';
process.env.PUBLIC_ORIGIN = 'https://console.example.test';
process.env.AWS_REGION = 'us-west-2';
process.env.TABLE_NAME = 'test-table';
delete process.env.FLAVORVAL_FUNCTION_NAME;

const SECRET = 'test-signing-value';
const params = { '/lca/test/mgmt/session-secret': SECRET, '/lca/test/config/console-user-ids': '7' };
SSMClient.prototype.send = async (command) => {
  const Value = params[command.input.Name];
  if (Value === undefined) throw new Error('ParameterNotFound');
  return { Parameter: { Value } };
};

const ID = 42;
const arn = (name, account = '123456789012') =>
  `arn:aws:lambda:us-west-2:${account}:microvm-image:${name}`;
const OWN = arn('lca-42-gpu');
const OTHERS = [
  arn('lca-43-gpu'), // another installation
  arn('lca-4-gpu'), // an id that is the start of ours
  arn('lca-420-gpu'), // an id that starts with ours
  arn('lca-dev-base'), // a built-in image
  arn('gpu'),
  arn('x-lca-42-gpu'), // the prefix is not at the start
  arn('lca-42-'), // nothing after the prefix
  arn('lca-43-gpu').replace('us-west-2', 'lca-42-west'), // the prefix is elsewhere in the ARN
];

const row = (over = {}) => ({
  pk: `INSTALL#${ID}`,
  sk: 'FLAVOR#custom-gpu',
  entity: 'FLAVOR',
  installationId: ID,
  name: 'custom-gpu',
  base: 'gpu',
  label: 'lambda-ci-custom-gpu',
  arch: 'arm64',
  vcpu: 2,
  memoryMb: 4096,
  capabilities: ['docker'],
  description: 'operator image',
  imageArn: OWN,
  smokeRepoFullName: 'acme/ci',
  state: 'valid',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

// What this person may do is read from their grant row (ADR-068). This one owns the account.
const grants = {
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  installations: [{ installationId: ID, accountLogin: 'acme', ownAccount: true, read: [], admin: [] }],
};

let stored;
let writes = [];
DynamoDBDocumentClient.prototype.send = async (command) => {
  const kind = command.constructor.name;
  if (kind === 'GetCommand') return { Item: command.input.Key.pk === 'GRANT#7' ? grants : stored };
  if (kind === 'QueryCommand') return { Items: stored ? [stored] : [] };
  if (command.input.Item?.entity === 'FLAVOR' || command.input.Key?.sk?.startsWith('FLAVOR#')) {
    writes.push(command.input);
  }
  return {};
};

const { handler } = await import('../dist/src/mgmt/handler.js');
const { encodeSession, serializeCookie } = await import('../dist/src/mgmt/session.js');
const { staticGate, staticFailureVerdict } = await import('../dist/src/flavorval/validate-core.js');
const { routableCustomFlavors } = await import('../dist/src/shared/flavor-store.js');
const { buildFlavorViews } = await import('../dist/src/mgmt/views.js');
const { launchableCustomImageArn } = await import('../dist/src/provision/handler.js');

const cookie = serializeCookie(
  'lca_session',
  encodeSession(
    { userId: 7, login: 'owner', installations: [{ installationId: ID, accountLogin: 'acme' }] },
    SECRET,
  ),
).split(';')[0];

const post = async (path, body) => {
  writes = [];
  const res = await handler({
    rawPath: path,
    requestContext: { http: { path, method: 'POST' } },
    headers: { 'content-type': 'application/json', origin: process.env.PUBLIC_ORIGIN },
    cookies: [cookie],
    queryStringParameters: { installation: String(ID) },
    body: JSON.stringify(body),
  });
  return { status: res.statusCode, body: JSON.parse(res.body) };
};
const registration = (imageArn) => ({
  name: 'gpu',
  vcpu: 2,
  memoryMb: 4096,
  capabilities: ['docker'],
  description: 'operator image',
  imageArn,
});

test('registration and preview accept an image named for the installation', async () => {
  stored = undefined;
  for (const image of [OWN, arn('lca-42-gpu', '999999999999'), OWN.replace('image:', 'image/')]) {
    assert.equal((await post('/api/flavors/preview', registration(image))).status, 200, image);
    assert.equal((await post('/api/flavors', registration(image))).status, 201, image);
    assert.equal(writes[0].Item.imageArn, image);
  }
});

test('registration and preview refuse every other image name, and store nothing', async () => {
  stored = undefined;
  for (const image of OTHERS) {
    for (const path of ['/api/flavors/preview', '/api/flavors']) {
      const res = await post(path, registration(image));
      assert.equal(res.status, 400, `${path} ${image}`);
      assert.match(JSON.stringify(res.body), /must start with 'lca-42-'/);
      assert.equal(writes.length, 0);
    }
  }
});

test('a repoint follows the same rule', async () => {
  stored = row();
  const ok = await post('/api/flavors/custom-gpu/revalidate', { imageArn: arn('lca-42-gpu-v2') });
  assert.equal(ok.status, 202);
  assert.equal(writes[0].ExpressionAttributeValues[':arn'], arn('lca-42-gpu-v2'));
  for (const image of OTHERS) {
    const res = await post('/api/flavors/custom-gpu/revalidate', { imageArn: image });
    assert.equal(res.status, 400, image);
    assert.match(JSON.stringify(res.body), /must start with 'lca-42-'/);
    assert.equal(writes.length, 0);
  }
});

test('a stored flavor with another image name can be repointed to its own image', async () => {
  stored = row({ imageArn: arn('gpu') });
  const res = await post('/api/flavors/custom-gpu/revalidate', { imageArn: OWN });
  assert.equal(res.status, 202);
  assert.equal(writes[0].ExpressionAttributeValues[':arn'], OWN);
});

test('the static gate settles on invalid for another image name, whatever the probe said', () => {
  const image = { usable: true, state: 'CREATED' };
  assert.equal(staticGate({ flavor: row(), image, requireSmokeRepo: true }).ok, true);
  for (const probe of [undefined, image, { usable: false, state: 'UNKNOWN' }]) {
    for (const imageArn of OTHERS) {
      const res = staticGate({ flavor: row({ imageArn }), image: probe });
      assert.equal(res.ok, false, imageArn);
      assert.deepEqual(res.failures.map((f) => f.code), ['image-not-for-installation']);
      assert.equal(staticFailureVerdict(res.failures).state, 'invalid');
    }
  }
});

test('a stored valid flavor is routable and launchable only with its own image', () => {
  assert.equal(routableCustomFlavors([row()]).length, 1);
  assert.equal(launchableCustomImageArn('custom-gpu', row(), ID), OWN);
  for (const imageArn of OTHERS) {
    assert.deepEqual(routableCustomFlavors([row({ imageArn })]), [], imageArn);
    assert.throws(
      () => launchableCustomImageArn('custom-gpu', row({ imageArn }), ID),
      /refused: .*must start with 'lca-42-'/,
      imageArn,
    );
  }
});

test('the console shows such a flavor as not routable, with the reason', () => {
  const view = (r) => buildFlavorViews({}, [r]).find((v) => v.custom);
  assert.equal(view(row()).routable, true);
  assert.equal(view(row()).validationReason, undefined);
  const other = view(row({ imageArn: arn('gpu') }));
  assert.equal(other.routable, false);
  assert.match(other.validationReason, /must start with 'lca-42-'/);
});
