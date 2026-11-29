// The DynamoDB version of PendingStore, used on AWS Lambda.
//
// Lambda may run each request in a separate copy of the code, so preview
// codes and the daily send count can't live in memory there. This stores
// them in one small DynamoDB table instead, with the same behaviour as
// MemoryPendingStore:
//   - a code works once (it is deleted in the same step it is read),
//   - codes expire (checked on read; DynamoDB's TTL also deletes old items),
//   - the daily send limit is enforced by a single conditional write, so two
//     requests at the same moment still can't go over it.
//
// Item layout (partition key "pk"):
//   code#<code>    { action, expiresAt, ttl }
//   sends#<date>   { count, ttl }
import { randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type { PendingAction, PendingStore } from "./pending.js";

/** The one method of the DynamoDB client we use; tests pass a fake. */
export interface DocClient {
  send(command: PutCommand | GetCommand | DeleteCommand | UpdateCommand): Promise<any>;
}

// DynamoDB items can be at most 400 KB; leave room for the other fields.
const MAX_EMAIL_BYTES = 300 * 1024;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// Buffers don't survive JSON, so the email is stored as base64 text.
function serialize(action: PendingAction): string {
  return JSON.stringify(action.kind === "send" ? { ...action, raw: action.raw.toString("base64") } : action);
}
function deserialize(text: string): PendingAction {
  const parsed = JSON.parse(text);
  return parsed.kind === "send" ? { ...parsed, raw: Buffer.from(parsed.raw, "base64") } : parsed;
}

export class DynamoPendingStore implements PendingStore {
  private db: DocClient;

  constructor(private table: string, db?: DocClient) {
    this.db = db ?? DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }

  async put(action: PendingAction, ttlMs: number): Promise<string> {
    if (action.kind === "send" && action.raw.length > MAX_EMAIL_BYTES) {
      throw new Error("This email is too large to prepare (over 300 KB). Shorten it and try again.");
    }
    const code = randomBytes(6).toString("hex");
    const expiresAt = Date.now() + ttlMs;
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: `code#${code}`, action: serialize(action), expiresAt, ttl: Math.ceil(expiresAt / 1000) + 60 },
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
    return code;
  }

  async take(code: string): Promise<PendingAction | undefined> {
    if (!/^[0-9a-f]{1,64}$/.test(code)) return undefined; // not a code we could have made
    const res = await this.db.send(
      new DeleteCommand({ TableName: this.table, Key: { pk: `code#${code}` }, ReturnValues: "ALL_OLD" }),
    );
    const item = res.Attributes;
    if (!item || typeof item.expiresAt !== "number" || item.expiresAt <= Date.now()) return undefined;
    return deserialize(item.action);
  }

  async sentToday(): Promise<number> {
    const res = await this.db.send(new GetCommand({ TableName: this.table, Key: { pk: `sends#${today()}` } }));
    return Number(res.Item?.count ?? 0);
  }

  async reserveSend(limit: number): Promise<boolean> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: `sends#${today()}` },
          UpdateExpression: "ADD #c :one SET #t = :ttl",
          ConditionExpression: "attribute_not_exists(#c) OR #c < :limit",
          ExpressionAttributeNames: { "#c": "count", "#t": "ttl" },
          ExpressionAttributeValues: { ":one": 1, ":limit": limit, ":ttl": Math.floor(Date.now() / 1000) + 3 * 86400 },
        }),
      );
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === "ConditionalCheckFailedException") return false;
      throw err;
    }
  }

  async releaseSend(): Promise<void> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: `sends#${today()}` },
          UpdateExpression: "ADD #c :minus",
          ConditionExpression: "#c > :zero",
          ExpressionAttributeNames: { "#c": "count" },
          ExpressionAttributeValues: { ":minus": -1, ":zero": 0 },
        }),
      );
    } catch {
      // Nothing to give back; ignore.
    }
  }
}
