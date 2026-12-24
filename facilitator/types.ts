/**
 * Shared types for the Hydra x402 facilitator
 */

/** x402 payment payload as defined by the spec */
export interface PaymentPayload {
  x402Version: number;
  scheme: "exact" | "upto";
  network: string;
  payload: {
    signature: string;
    /** Casper only: the payer's public key, hex with its algorithm tag (01/02) */
    publicKey?: string;
    authorization: {
      from: string;
      to: string;
      value: string;
      validAfter: string;
      validBefore: string;
      nonce: string;
    };
  };
}

/**
 * What the resource server asked to be paid, as x402 sends it to /verify and
 * /settle next to the payload. The payload is written by the payer, so only
 * this says who must be paid and how much.
 */
export interface PaymentRequirements {
  scheme: "exact" | "upto";
  network: string;
  /** Amount in the asset's base units, as a decimal string */
  maxAmountRequired: string;
  /** Address the payment must go to */
  payTo: string;
  /**
   * Token contract; when given it must be the one this facilitator settles.
   * Casper requires it: the wCSPR CEP-18 contract package hash.
   */
  asset?: string;
  /** Seconds the resource server allows for the payment; forwarded to Casper */
  maxTimeoutSeconds?: number;
  /**
   * Scheme-specific data. Casper needs the token's EIP-712 domain here,
   * `{ name, version }`, and Hydra forwards it to the Casper facilitator.
   */
  extra?: Record<string, unknown>;
}

/** Result of payment verification */
export interface VerifyResult {
  valid: boolean;
  reason?: string;
  /**
   * True when the payment could not be checked because the facilitator failed
   * to reach the chain, not because anything is wrong with the payment.
   * Another facilitator, or this one later, may still accept it.
   */
  retryable?: boolean;
}

/**
 * Where a settle attempt got to. This is what decides whether the same payment
 * may be handed to another facilitator.
 *
 * - `settled`       the transfer is confirmed on chain and `txHash` is final
 * - `pending`       the transfer was broadcast but not confirmed before the
 *                   wait ran out; `txHash` identifies it, so it must not be
 *                   re-broadcast anywhere else
 * - `reverted`      the transfer was mined and reverted; the authorization's
 *                   nonce is spent on chain, so a retry elsewhere cannot succeed
 * - `not_broadcast` nothing left the facilitator; the same payment can safely be
 *                   retried, here or elsewhere
 * - `unknown`       the attempt failed after it may have reached the chain, and
 *                   no hash is available
 */
export type SettleOutcome = "settled" | "pending" | "reverted" | "not_broadcast" | "unknown";

/** Result of payment settlement */
export interface SettleResult {
  success: boolean;
  txHash?: string;
  blockNumber?: bigint;
  proof?: AcceptanceProof;
  error?: string;
  /** Where the attempt got to, when the facilitator can say. */
  outcome?: SettleOutcome;
  /** True when the transfer may already be on chain. */
  mayHaveBroadcast?: boolean;
  /** True when re-sending the same payment cannot hide a transfer that landed. */
  retryable?: boolean;
  /**
   * True when this answers a payment that was already settled or sent, with
   * the first attempt's result. It is not a new payment, so a resource server
   * should not grant access for it a second time.
   */
  repeat?: boolean;
}

/** State of a hash this facilitator already broadcast, checked without waiting */
export interface SettlementStatus {
  outcome: "settled" | "reverted" | "pending";
  blockNumber?: bigint;
}

/** Structured acceptance proof for X-PAYMENT-RESPONSE */
export interface AcceptanceProof {
  transaction: string;
  network: string;
  payer: string;
  payee: string;
  amount: string;
  timestamp: number;
}

/** X-PAYMENT-RESPONSE header value */
export interface XPaymentResponse {
  x402Version: number;
  scheme: string;
  network: string;
  transaction: string;
  proof: AcceptanceProof;
}

/** Health check response */
export interface HealthResponse {
  status: "ok" | "degraded";
  uptime: number;
  version: string;
  facilitators?: number;
}

/** Failover client configuration */
export interface FailoverConfig {
  facilitators: string[];
  healthcheckMs?: number;
  circuitBreakerDurationMs?: number;
  maxRetries?: number;
  /** Timeout for /verify and /health requests (default 10s) */
  timeout?: number;
  /**
   * Timeout for /settle requests (default 60s). This has to outlast the
   * facilitator's own receipt wait, or the client aborts a settlement that the
   * facilitator is still working on.
   */
  settleTimeout?: number;
}

/** Batch settlement result */
export interface BatchResult {
  index: number;
  success: boolean;
  txHash?: string;
  blockNumber?: bigint;
  error?: string;
  /** Where the attempt got to. A failure with a hash may still land. */
  outcome?: SettleOutcome;
  /** True when re-sending the same payment cannot hide a transfer that landed. */
  retryable?: boolean;
}

/** Facilitator event types */
export interface FailoverEvents {
  failover: { from: string; to: string; error: string };
  recovery: { facilitator: string };
  error: { facilitator: string; error: string };
}
