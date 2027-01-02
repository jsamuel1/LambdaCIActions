import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

/**
 * What each console user may see and change (ADR-068), in the shared single table (ADR-009):
 *
 *   PK=`GRANT#<userId>`  SK=`GRANT`
 *
 * One row per person, replaced as a whole at every sign-in, so all of a person's sessions follow
 * their latest sign-in. It holds ids only, never a token.
 */

const client = DynamoDBClient ? new DynamoDBClient({}) : undefined;
const doc = client ? DynamoDBDocumentClient.from(client) : undefined;
const TABLE = process.env.TABLE_NAME;

/** One installation the person has access to, and the repos in it. */
export interface InstallationGrant {
  installationId: number;
  accountLogin: string;
  /** The installation is on the person's own GitHub account, not an organization. */
  ownAccount: boolean;
  /** Repo ids the person may read on GitHub. */
  read: number[];
  /** Repo ids the person administers on GitHub. */
  admin: number[];
}

export function grantPk(userId: number): string {
  return `GRANT#${userId}`;
}
export const GRANT_SK = 'GRANT';

function requireDoc(): DynamoDBDocumentClient {
  if (!doc || !TABLE) {
    throw new Error('grant-store not configured: TABLE_NAME env + DynamoDB SDK required');
  }
  return doc;
}

/** Replace everything stored for this person. `UpdateItem`, because the Mgmt role has no wider Put. */
export async function putGrants(
  userId: number,
  installations: InstallationGrant[],
  ttlSeconds: number,
  now: Date = new Date(),
): Promise<void> {
  const expiresAt = Math.floor(now.getTime() / 1000) + ttlSeconds;
  await requireDoc().send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: grantPk(userId), sk: GRANT_SK },
      UpdateExpression:
        'SET entity = :e, userId = :uid, installations = :inst, expiresAt = :exp, #ttl = :exp, ' +
        'updatedAt = :now',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':e': 'GRANT',
        ':uid': userId,
        ':inst': installations,
        ':exp': expiresAt,
        ':now': now.toISOString(),
      },
    }),
  );
}

const isIdList = (v: unknown): v is number[] => Array.isArray(v) && v.every(Number.isSafeInteger);

function isGrant(v: unknown): v is InstallationGrant {
  const g = v as Partial<InstallationGrant> | null;
  return (
    Number.isSafeInteger(g?.installationId) &&
    typeof g?.accountLogin === 'string' &&
    typeof g.ownAccount === 'boolean' &&
    isIdList(g.read) &&
    isIdList(g.admin)
  );
}

/**
 * This person's grants, or undefined when there is no usable row (never signed in, expired, or not
 * in the expected shape). Expiry is checked here because DynamoDB removes expired rows late.
 */
export async function getGrants(
  userId: number,
  now: Date = new Date(),
): Promise<InstallationGrant[] | undefined> {
  const { Item } = await requireDoc().send(
    new GetCommand({
      TableName: TABLE,
      Key: { pk: grantPk(userId), sk: GRANT_SK },
      ConsistentRead: true,
    }),
  );
  if (typeof Item?.expiresAt !== 'number' || Item.expiresAt <= now.getTime() / 1000) return undefined;
  const list: unknown = Item.installations;
  return Array.isArray(list) && list.every(isGrant) ? list : undefined;
}
