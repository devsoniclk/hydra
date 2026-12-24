/**
 * Batch settler - queues payments and settles them together
 *
 * Every payment is verified before it is sent, exactly as /settle does, and the
 * batch reports each payment's outcome and hash, so a transfer that was sent
 * but not confirmed is never reported as a plain failure. Payments are settled
 * concurrently; this saves round trips, not gas.
 */

import type { PaymentPayload, PaymentRequirements, BatchResult } from "./types.js";
import type { SettleModule } from "./settle/index.js";
import { recordAuthorizationUsed, replayKey, type NonceRecorder } from "./replay-guard.js";

export interface BatchSettlerOptions {
  /** Maximum batch size before auto-flush (default: 10) */
  batchSize?: number;
  /** Auto-flush interval in ms (default: 30000) */
  flushIntervalMs?: number;
  /** Settle module instance */
  settleModule: Pick<SettleModule, "settle">;
  /** Verifies each payment before it is sent */
  verifyModule: {
    verifyPayment(
      payload: PaymentPayload,
      requirements?: PaymentRequirements,
    ): Promise<{ valid: boolean; reason?: string; retryable?: boolean }>;
  };
  /** Records nonces that may have reached the chain, as /settle does */
  replayGuard?: NonceRecorder;
  /**
   * Called with the results of every flush the settler starts itself, when the
   * timer fires or a batch fills up. A flush you call directly returns its
   * results instead.
   */
  onFlush?: (results: BatchResult[]) => void;
}

interface PendingPayment {
  payload: PaymentPayload;
  requirements?: PaymentRequirements;
  index: number;
  /** Missing when the payload has no text payer and nonce to track */
  key?: string;
}

export class BatchSettler {
  private pending: PendingPayment[] = [];
  private batchSize: number;
  private flushIntervalMs: number;
  private settleModule: BatchSettlerOptions["settleModule"];
  private verifyModule: BatchSettlerOptions["verifyModule"];
  private replayGuard?: BatchSettlerOptions["replayGuard"];
  private onFlush?: BatchSettlerOptions["onFlush"];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private nextIndex = 0;
  /** Payments queued or still settling, by network, payer and nonce */
  private readonly active = new Set<string>();

  constructor(options: BatchSettlerOptions) {
    if (!options.verifyModule) {
      throw new Error("BatchSettler needs a verifyModule, so it never settles an unchecked payment");
    }
    this.batchSize = options.batchSize ?? 10;
    this.flushIntervalMs = options.flushIntervalMs ?? 30_000;
    this.settleModule = options.settleModule;
    this.verifyModule = options.verifyModule;
    this.replayGuard = options.replayGuard;
    this.onFlush = options.onFlush;

    // Auto-flush on interval
    this.flushTimer = setInterval(() => {
      if (this.pending.length > 0) {
        void this.autoFlush();
      }
    }, this.flushIntervalMs);

    if (this.flushTimer.unref) {
      this.flushTimer.unref();
    }
  }

  /**
   * Add a payment to the batch
   *
   * Pass the resource server's requirements so the payment is checked against
   * who must be paid and how much. Auto-flushes if batch size is reached.
   * Throws if the same payer's nonce on the same network is already waiting or
   * still being settled, so one authorization is never broadcast twice.
   * When the batch fills up, its results go to onFlush.
   */
  async addPayment(payload: PaymentPayload, requirements?: PaymentRequirements): Promise<number> {
    const key = batchKey(payload);
    if (key !== undefined && this.active.has(key)) {
      throw new Error("duplicate_nonce_in_batch");
    }

    const index = this.nextIndex++;
    if (key !== undefined) this.active.add(key);
    this.pending.push({ payload, requirements, index, key });

    if (this.pending.length >= this.batchSize) {
      await this.autoFlush();
    }

    return index;
  }

  /** A flush the settler started itself; its results go to onFlush */
  private async autoFlush(): Promise<void> {
    try {
      const results = await this.flush();
      this.onFlush?.(results);
    } catch (error) {
      console.error(error);
    }
  }

  /**
   * Flush all pending payments, verifying and settling each one
   */
  async flush(): Promise<BatchResult[]> {
    const toSettle = [...this.pending];
    this.pending = [];

    if (toSettle.length === 0) {
      return [];
    }

    return Promise.all(toSettle.map((item) => this.settleOne(item)));
  }

  private async settleOne(item: PendingPayment): Promise<BatchResult> {
    try {
      return await this.verifyAndSettle(item);
    } finally {
      if (item.key !== undefined) this.active.delete(item.key);
    }
  }

  private async verifyAndSettle(item: PendingPayment): Promise<BatchResult> {
    try {
      const verification = await this.verifyModule.verifyPayment(item.payload, item.requirements);
      if (!verification.valid) {
        return {
          index: item.index,
          success: false,
          outcome: "not_broadcast",
          retryable: verification.retryable === true,
          error: `verification_failed: ${verification.reason ?? "unknown"}`,
        };
      }
    } catch (error) {
      return {
        index: item.index,
        success: false,
        outcome: "not_broadcast",
        retryable: true,
        error: `verification_error: ${error instanceof Error ? error.message : "unknown"}`,
      };
    }

    try {
      const result = await this.settleModule.settle(item.payload, item.requirements);

      if (result.outcome !== "not_broadcast") {
        recordAuthorizationUsed(this.replayGuard, item.payload);
      }

      return {
        index: item.index,
        success: result.success,
        txHash: result.txHash,
        blockNumber: result.blockNumber,
        error: result.error,
        outcome: result.outcome,
        retryable: result.retryable,
      };
    } catch (error) {
      // The settler threw after verification passed, so the transfer may have
      // been sent. Keep the nonce spent and do not call this safe to retry.
      recordAuthorizationUsed(this.replayGuard, item.payload);
      return {
        index: item.index,
        success: false,
        outcome: "unknown",
        retryable: false,
        error: error instanceof Error ? error.message : "batch_settle_error",
      };
    }
  }

  /**
   * Get the number of pending payments
   */
  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * Destroy the batch settler, clearing timers
   */
  destroy(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    for (const item of this.pending) {
      if (item.key !== undefined) this.active.delete(item.key);
    }
    this.pending = [];
  }
}

/**
 * The key a queued payment is tracked under, or undefined when its payer or
 * nonce is not text. replayKey threw a TypeError on such a payload before it
 * was verified; it is queued instead and verification refuses it.
 */
function batchKey(payload: PaymentPayload): string | undefined {
  const auth = payload?.payload?.authorization;
  if (typeof auth?.from !== "string" || typeof auth.nonce !== "string") return undefined;
  return replayKey(payload);
}
