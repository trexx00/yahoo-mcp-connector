// Preview-then-confirm.
//
// send_email and delete_message never act right away. They store exactly what
// would happen under a one-time code and return a preview. Only confirm_action
// with that code carries it out, and the code works once, then is gone.
// confirm_action takes nothing but the code, so what runs is exactly what was
// previewed: nothing can be swapped in between the two calls.
//
// This store also counts emails sent today, for the daily send limit.
//
// It keeps everything in memory, which is right for the local server (one
// long-running process). On AWS Lambda each request may run in a fresh copy,
// so Step 5 swaps this for a DynamoDB table with the same interface.
import { randomBytes } from "node:crypto";

export type PendingAction =
  | {
      kind: "send";
      /** Which account sends it. Missing only on codes made before accounts existed. */
      account?: string;
      raw: Buffer; // the complete email, exactly as it will be sent
      envelope: { from: string; to: string[] };
      preview: Record<string, unknown>;
      /** When sending a saved draft, remove it from Drafts afterwards. */
      draft?: { folder: string; uid: number };
    }
  | {
      kind: "delete";
      account?: string;
      folder: string;
      uid: number;
      preview: Record<string, unknown>;
    };

export interface PendingStore {
  put(action: PendingAction, ttlMs: number): Promise<string>;
  /** Returns the action and removes it, so a code can only be used once. */
  take(code: string): Promise<PendingAction | undefined>;
  sentToday(): Promise<number>;
  /**
   * Claims one of today's send slots in a single step, so two confirmations
   * at the same moment can't both slip under the limit. Returns the day the
   * slot was taken from (pass it to releaseSend), or undefined when the limit
   * is reached.
   */
  reserveSend(limit: number): Promise<string | undefined>;
  /**
   * Gives a slot back when the send failed. Takes the day reserveSend
   * returned, so a send that fails just after midnight (UTC) returns the slot
   * to the day it came from.
   */
  releaseSend(day: string): Promise<void>;
}

function today(): string {
  return new Date().toISOString().slice(0, 10); // UTC date, YYYY-MM-DD
}

export class MemoryPendingStore implements PendingStore {
  private actions = new Map<string, { action: PendingAction; expiresAt: number }>();
  private sends = { day: today(), count: 0 };

  async put(action: PendingAction, ttlMs: number): Promise<string> {
    this.dropExpired();
    const code = randomBytes(6).toString("hex"); // 12 characters, hard to guess
    this.actions.set(code, { action, expiresAt: Date.now() + ttlMs });
    return code;
  }

  async take(code: string): Promise<PendingAction | undefined> {
    this.dropExpired();
    const entry = this.actions.get(code);
    this.actions.delete(code);
    return entry?.action;
  }

  async sentToday(): Promise<number> {
    if (this.sends.day !== today()) this.sends = { day: today(), count: 0 };
    return this.sends.count;
  }

  async reserveSend(limit: number): Promise<string | undefined> {
    // No await between the check and the increment, so this can't interleave.
    if (this.sends.day !== today()) this.sends = { day: today(), count: 0 };
    if (this.sends.count >= limit) return undefined;
    this.sends.count += 1;
    return this.sends.day;
  }

  async releaseSend(day: string): Promise<void> {
    // Only today's count is kept, so a slot from an earlier day has nothing to return to.
    if (this.sends.day === day && this.sends.count > 0) this.sends.count -= 1;
  }

  private dropExpired() {
    const now = Date.now();
    for (const [code, entry] of this.actions) {
      if (entry.expiresAt <= now) this.actions.delete(code);
    }
  }
}
