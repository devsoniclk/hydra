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
import { recordAuthorizationUsed, type NonceRecorder } from "./replay-guard.js";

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
    ): Promise<{ valid: boolean; reason?: string }>;
  };
  /** Records nonces that may have reached the chain, as /settle does */
  replayGuard?: NonceRecorder;
  /** Called with the results of a flush the timer started */
  onFlush?: (results: BatchResult[]) => void;
}

interface PendingPayment {
  payload: PaymentPayload;
  requirements?: PaymentRequirements;
  index: number;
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
        this.flush()
          .then((results) => this.onFlush?.(results))
          .catch(console.error);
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
   * Throws if a payment with the same nonce is already waiting.
   */
  async addPayment(payload: PaymentPayload, requirements?: PaymentRequirements): Promise<number> {
    const nonce = payload.payload.authorization.nonce;
    if (this.pending.some((item) => item.payload.payload.authorization.nonce === nonce)) {
      throw new Error("duplicate_nonce_in_batch");
    }

    const index = this.nextIndex++;
    this.pending.push({ payload, requirements, index });

    if (this.pending.length >= this.batchSize) {
      await this.flush();
    }

    return index;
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
      const verification = await this.verifyModule.verifyPayment(item.payload, item.requirements);
      if (!verification.valid) {
        return {
          index: item.index,
          success: false,
          outcome: "not_broadcast",
          retryable: false,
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
      const result = await this.settleModule.settle(item.payload);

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
    this.pending = [];
  }
}
