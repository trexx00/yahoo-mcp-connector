// Tests DynamoPendingStore against a tiny in-memory stand-in for DynamoDB
// that understands exactly the four requests the store makes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoPendingStore, type DocClient } from "../src/dynamo-store.js";
import type { PendingAction } from "../src/pending.js";

function fakeDb(): DocClient {
  const items = new Map<string, Record<string, any>>();
  const conditionFailed = () => Object.assign(new Error("condition"), { name: "ConditionalCheckFailedException" });
  return {
    async send(cmd: any) {
      const input = cmd.input;
      if (cmd instanceof PutCommand) {
        if (items.has(input.Item.pk)) throw conditionFailed();
        items.set(input.Item.pk, { ...input.Item });
        return {};
      }
      if (cmd instanceof GetCommand) return { Item: items.get(input.Key.pk) };
      if (cmd instanceof DeleteCommand) {
        const old = items.get(input.Key.pk);
        items.delete(input.Key.pk);
        return { Attributes: old };
      }
      if (cmd instanceof UpdateCommand) {
        const item = items.get(input.Key.pk) ?? { pk: input.Key.pk };
        const v = input.ExpressionAttributeValues;
        const count = item.count;
        if (":limit" in v && !(count === undefined || count < v[":limit"])) throw conditionFailed();
        if (":zero" in v && !(count !== undefined && count > v[":zero"])) throw conditionFailed();
        item.count = (count ?? 0) + (v[":one"] ?? v[":minus"]);
        items.set(input.Key.pk, item);
        return {};
      }
      throw new Error("unexpected command");
    },
  };
}

const send: PendingAction = {
  kind: "send",
  raw: Buffer.from("Subject: hi\r\n\r\nbody"),
  envelope: { from: "me@yahoo.com", to: ["a@example.com"] },
  preview: { subject: "hi" },
};

test("a code works once and returns the exact email, bytes intact", async () => {
  const store = new DynamoPendingStore("t", fakeDb());
  const code = await store.put(send, 60_000);
  const got = await store.take(code);
  assert.ok(got && got.kind === "send");
  assert.ok(Buffer.isBuffer(got.raw));
  assert.equal(got.raw.toString(), send.raw.toString());
  assert.deepEqual(got.envelope, send.envelope);
  assert.equal(await store.take(code), undefined);
});

test("expired and malformed codes are refused", async () => {
  const store = new DynamoPendingStore("t", fakeDb());
  const code = await store.put({ kind: "delete", folder: "INBOX", uid: 1, preview: {} }, -1);
  assert.equal(await store.take(code), undefined);
  assert.equal(await store.take("not a code!"), undefined);
});

test("emails too large for DynamoDB are refused up front", async () => {
  const store = new DynamoPendingStore("t", fakeDb());
  await assert.rejects(store.put({ ...send, raw: Buffer.alloc(400 * 1024) }, 60_000), /too large/);
  // 280 KB of email becomes about 373 KB as base64, so it is refused too.
  await assert.rejects(store.put({ ...send, raw: Buffer.alloc(280 * 1024) }, 60_000), /too large/);
  // A big preview counts as well.
  await assert.rejects(
    store.put({ ...send, preview: { body: "x".repeat(360 * 1024) } }, 60_000),
    /too large/,
  );
  assert.ok(await store.put({ ...send, raw: Buffer.alloc(200 * 1024) }, 60_000));
});

test("the daily limit holds and failed sends give their slot back", async () => {
  const store = new DynamoPendingStore("t", fakeDb());
  const results = await Promise.all(Array.from({ length: 4 }, () => store.reserveSend(2)));
  assert.equal(results.filter(Boolean).length, 2);
  assert.equal(await store.sentToday(), 2);
  await store.releaseSend(results.find(Boolean)!);
  assert.equal(await store.sentToday(), 1);
  assert.ok(await store.reserveSend(2));
  assert.equal(await store.reserveSend(2), undefined);
});

test("a slot is given back to the day it was taken from", async () => {
  const store = new DynamoPendingStore("t", fakeDb());
  const day = await store.reserveSend(5);
  assert.ok(day);
  // Pretend the send failed after midnight: the slot goes back to "yesterday".
  await store.releaseSend("2000-01-01");
  assert.equal(await store.sentToday(), 1);
  await store.releaseSend(day);
  assert.equal(await store.sentToday(), 0);
});

test("a limit of 0 allows no sends", async () => {
  const store = new DynamoPendingStore("t", fakeDb());
  assert.equal(await store.reserveSend(0), undefined);
  assert.equal(await store.sentToday(), 0);
});
