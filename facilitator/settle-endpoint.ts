/**
 * Settle endpoint logic
 *
 * Kept out of the HTTP route so the settlement contract can be tested without a
 * chain or an RPC endpoint: which status each result maps to, and what happens
 * when the same authorization arrives twice.
 */

import type {
  AcceptanceProof,
  PaymentPayload,
  PaymentRequirements,
  SettleResult,
  SettlementStatus,
  VerifyResult,
} from "./types.js";
import type { ReceiptGenerator } from "./receipts.js";
import { recordAuthorizationUsed, type NonceRecorder } from "./replay-guard.js";
import { checkRequirements } from "./verify.js";
import { toCaip2Network } from "./settle/casper.js";

/** The part of VerifyModule this endpoint needs */
export interface VerifyLike {
  verifyPayment(
    payload: PaymentPayload,
    requirements?: PaymentRequirements,
  ): Promise<VerifyResult>;
  /**
   * Compare a payload with the resource server's requirements, without the
   * chain. Used for repeats, which are answered without verifying again.
   * Defaults to checkRequirements with mainnet USDC.
   */
  checkRequirements?(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): string | undefined;
}

/** The part of SettleModule this endpoint needs */
export interface SettleLike {
  settle(payload: PaymentPayload, requirements?: PaymentRequirements): Promise<SettleResult>;
  checkSettlement?(
    network: string,
    txHash: string,
  ): Promise<SettlementStatus | undefined>;
}

export interface SettleEndpointOptions {
  verifyModule: VerifyLike;
  settleModule: SettleLike;
  receiptGenerator: Pick<ReceiptGenerator, "generateHeader">;
  /**
   * Marks an authorization's nonce as spent once settlement may have used it.
   * Verification does not mark it, so a retry after a pre-broadcast failure is
   * still possible.
   */
  replayGuard?: NonceRecorder;
  /** How long a broadcast result is remembered per authorization. Default 1 hour. */
  recordTtlMs?: number;
  /** Clock, for tests */
  now?: () => number;
}

export type SettleStatus = 200 | 202 | 400 | 402 | 500 | 503;

export interface SettleResponse {
  status: SettleStatus;
  body: Record<string, unknown>;
  /** X-PAYMENT-RESPONSE header value, set only for a settled payment */
  header?: string;
}

interface SettleRecord {
  result: SettleResult;
  payload: PaymentPayload;
  expiresAt: number;
}

/**
 * An attempt that may have spent the authorization's nonce on chain is
 * remembered against that nonce, so a repeated request answers with the first
 * attempt's result instead of broadcasting the transfer a second time.
 */
export class SettleEndpoint {
  private readonly verifyModule: VerifyLike;
  private readonly settleModule: SettleLike;
  private readonly receiptGenerator: Pick<ReceiptGenerator, "generateHeader">;
  private readonly replayGuard?: NonceRecorder;
  private readonly recordTtlMs: number;
  private readonly now: () => number;
  private readonly records = new Map<string, SettleRecord>();
  private readonly inFlight = new Map<
    string,
    { payload: PaymentPayload; promise: Promise<SettleResponse> }
  >();

  constructor(options: SettleEndpointOptions) {
    this.verifyModule = options.verifyModule;
    this.settleModule = options.settleModule;
    this.receiptGenerator = options.receiptGenerator;
    this.replayGuard = options.replayGuard;
    this.recordTtlMs = options.recordTtlMs ?? 3_600_000;
    this.now = options.now ?? Date.now;
  }

  async handle(body: unknown): Promise<SettleResponse> {
    const request = body as
      | { paymentPayload?: PaymentPayload; paymentRequirements?: PaymentRequirements }
      | null
      | undefined;
    const paymentPayload = request?.paymentPayload;

    if (!paymentPayload) {
      return {
        status: 400,
        body: { success: false, error: "missing_payment_payload" },
      };
    }

    // A duplicate that arrives while the first attempt is still waiting on its
    // receipt shares that attempt instead of broadcasting the transfer again.
    const key = authorizationKey(paymentPayload);
    const running = key ? this.inFlight.get(key) : undefined;
    if (running && sameAuthorization(running.payload, paymentPayload)) {
      return (
        this.refuseUnmet(paymentPayload, request?.paymentRequirements) ??
        running.promise.then(markRepeat)
      );
    }

    const promise = this.process(paymentPayload, key, request?.paymentRequirements);
    if (key && !running) {
      this.inFlight.set(key, { payload: paymentPayload, promise });
      void promise.finally(() => {
        if (this.inFlight.get(key)?.promise === promise) this.inFlight.delete(key);
      });
    }
    return promise;
  }

  private async process(
    paymentPayload: PaymentPayload,
    key: string | undefined,
    requirements: PaymentRequirements | undefined,
  ): Promise<SettleResponse> {
    try {
      const known = key ? this.lookup(key) : undefined;

      // Only an exact retry is answered from the record. A different payment
      // reusing the nonce falls through to verification, which rejects it,
      // rather than being handed the first payment's result and proof.
      if (known && sameAuthorization(known.payload, paymentPayload)) {
        const refused = this.refuseUnmet(paymentPayload, requirements);
        if (refused) return refused;
        return markRepeat(this.respond(await this.refresh(known), key, known.payload));
      }

      // Verify first, as before
      const verifyResult = await this.verifyModule.verifyPayment(paymentPayload, requirements);
      if (!verifyResult.valid && verifyResult.retryable) {
        // The facilitator could not reach the chain to check the payment.
        // That is this facilitator's outage, so it must not read as a
        // rejected payment, which the failover client returns to the caller
        // as final instead of trying the next facilitator.
        return {
          status: 503,
          body: {
            success: false,
            error: `verification_unavailable: ${verifyResult.reason}`,
            outcome: "not_broadcast",
            mayHaveBroadcast: false,
            retryable: true,
          },
        };
      }
      if (!verifyResult.valid) {
        return {
          status: 402,
          body: {
            success: false,
            error: `verification_failed: ${verifyResult.reason}`,
          },
        };
      }

      const result = await this.settleModule.settle(paymentPayload, requirements);

      // The nonce is spent once the transfer may have left this facilitator. A
      // failure that proves nothing was sent leaves it free, which is what
      // makes retryable: true true.
      if (result.outcome !== "not_broadcast") {
        recordAuthorizationUsed(this.replayGuard, paymentPayload);
      }

      return this.respond(result, key, paymentPayload);
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      return {
        status: 500,
        body: { success: false, error: `server_error: ${message}` },
      };
    }
  }

  /**
   * Refuse a repeat whose requirements the payment does not meet
   *
   * A repeat is answered from the first attempt without verifying again, so
   * without this a payment already settled for one resource server came back
   * as settled for any other server that was handed the same payload, even
   * one with a different payTo or a higher price.
   */
  private refuseUnmet(
    payload: PaymentPayload,
    requirements: PaymentRequirements | undefined,
  ): SettleResponse | undefined {
    if (!requirements) return undefined;

    const mismatch = this.verifyModule.checkRequirements
      ? this.verifyModule.checkRequirements(payload, requirements)
      : checkRequirements(payload, requirements);
    if (!mismatch) return undefined;

    return {
      status: 402,
      body: { success: false, error: `verification_failed: ${mismatch}` },
    };
  }

  /**
   * Re-check a remembered transfer that was still pending, so a retry that
   * arrives after the transfer lands reports it as settled rather than pending.
   */
  private async refresh(record: SettleRecord): Promise<SettleResult> {
    const result = record.result;

    if (result.success || result.outcome !== "pending" || !result.txHash) {
      return result;
    }
    if (!this.settleModule.checkSettlement) return result;

    let status: SettlementStatus | undefined;
    try {
      status = await this.settleModule.checkSettlement(
        record.payload.network,
        result.txHash,
      );
    } catch {
      return result;
    }

    if (!status || status.outcome === "pending") return result;

    if (status.outcome === "reverted") {
      return {
        ...result,
        success: false,
        blockNumber: status.blockNumber,
        error: `settlement_reverted: ${result.txHash} reverted on chain`,
        outcome: "reverted",
      };
    }

    const { authorization } = record.payload.payload;
    const proof: AcceptanceProof = {
      transaction: result.txHash,
      network: record.payload.network,
      payer: authorization.from,
      payee: authorization.to,
      amount: authorization.value,
      timestamp: Math.floor(this.now() / 1000),
    };

    return {
      success: true,
      txHash: result.txHash,
      blockNumber: status.blockNumber,
      proof,
      outcome: "settled",
      mayHaveBroadcast: false,
      retryable: false,
    };
  }

  private respond(
    result: SettleResult,
    key: string | undefined,
    payload: PaymentPayload,
  ): SettleResponse {
    // Remembered whenever the nonce was spent, not only when there is a hash.
    // An unknown outcome has none, and its retry used to be verified again,
    // where the spent nonce answered 402 nonce_already_used: a rejection of a
    // payment that may already have moved the payer's money.
    if (key && (result.txHash || result.outcome !== "not_broadcast")) {
      this.prune();
      // Re-inserted rather than updated, so the map stays in expiry order
      this.records.delete(key);
      this.records.set(key, {
        result,
        payload,
        expiresAt: this.now() + this.recordTtlMs,
      });
    }

    const body = toWireResult(result);

    if (result.success) {
      const header = this.receiptGenerator.generateHeader(result, payload.scheme) ?? undefined;
      return { status: 200, body, header };
    }

    // A reverted transfer spent the nonce on chain, and a pre-broadcast failure
    // left it untouched: neither has anything left to wait for.
    if (result.outcome === "reverted" || result.outcome === "not_broadcast") {
      return { status: 500, body };
    }

    // Accepted, but not confirmed: 202 keeps this distinct from the 500 that a
    // client reads as "the facilitator is broken, try the next one".
    if (
      result.outcome === "pending" ||
      result.outcome === "unknown" ||
      result.mayHaveBroadcast
    ) {
      return { status: 202, body };
    }

    return { status: 500, body };
  }

  /**
   * Drop records that have expired
   *
   * A record used to be removed only when the same authorization was looked
   * up again after it expired, which almost never happens, so every payment
   * the process settled stayed in memory for its whole life. Every record gets
   * the same TTL and is inserted at the end, so the oldest are at the front
   * and the sweep stops at the first live one.
   */
  private prune(): void {
    const now = this.now();
    for (const [key, record] of this.records) {
      if (record.expiresAt > now) break;
      this.records.delete(key);
    }
  }

  private lookup(key: string): SettleRecord | undefined {
    const record = this.records.get(key);
    if (!record) return undefined;

    if (record.expiresAt <= this.now()) {
      this.records.delete(key);
      return undefined;
    }

    return record;
  }
}

/**
 * Identify the authorization a request settles, so repeats can be recognised
 */
function authorizationKey(payload: PaymentPayload): string | undefined {
  const auth = payload.payload?.authorization;
  // Anything but text cannot be a payment that was settled, and calling
  // toLowerCase on it threw before the request reached verification, so a
  // malformed payload came back as a 500 that clients read as "may have
  // broadcast". Verification rejects it with a 402 instead.
  if (typeof auth?.nonce !== "string" || typeof auth.from !== "string") return undefined;
  if (!auth.nonce || !auth.from) return undefined;
  // A Casper alias and its CAIP-2 id are one chain, as in replayKey
  return `${toCaip2Network(payload.network)}:${auth.from.toLowerCase()}:${auth.nonce.toLowerCase()}`;
}

/**
 * True when two requests carry the same authorization, not merely the same nonce
 */
function sameAuthorization(a: PaymentPayload, b: PaymentPayload): boolean {
  const left = a.payload?.authorization;
  const right = b.payload?.authorization;
  if (!left || !right) return false;

  const same = (x: unknown, y: unknown) =>
    String(x ?? "").toLowerCase() === String(y ?? "").toLowerCase();

  return (
    same(left.from, right.from) &&
    same(left.to, right.to) &&
    same(left.value, right.value) &&
    same(left.validAfter, right.validAfter) &&
    same(left.validBefore, right.validBefore) &&
    same(left.nonce, right.nonce) &&
    (a.payload?.signature ?? "") === (b.payload?.signature ?? "")
  );
}

/**
 * Settle result as it goes on the wire
 *
 * The block number is a bigint, which JSON cannot serialize, so it leaves as a
 * decimal string.
 */
function toWireResult(result: SettleResult): Record<string, unknown> {
  const body: Record<string, unknown> = { success: result.success };
  if (result.txHash) body.txHash = result.txHash;
  if (result.blockNumber !== undefined) {
    body.blockNumber = result.blockNumber.toString();
  }
  if (result.error) body.error = result.error;
  if (result.proof) body.proof = result.proof;
  if (result.outcome) body.outcome = result.outcome;
  if (result.mayHaveBroadcast !== undefined) {
    body.mayHaveBroadcast = result.mayHaveBroadcast;
  }
  if (result.retryable !== undefined) body.retryable = result.retryable;
  return body;
}

/**
 * Mark an answer given to a repeat of a payment this endpoint already took
 *
 * The answer is the first attempt's, success included, so without the mark a
 * resource server could not tell a replayed X-PAYMENT header from a new
 * payment and would serve the request again for the same money.
 */
function markRepeat(response: SettleResponse): SettleResponse {
  return { ...response, body: { ...response.body, repeat: true } };
}
