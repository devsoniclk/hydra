/**
 * ReplayGuard - nonce/expiry/replay protection
 *
 * Tracks used nonces to prevent replay attacks.
 *
 * The store is in memory and belongs to one process. Several instances behind
 * a load balancer each keep their own, which costs only wasted broadcasts: the
 * token contract rejects a reused EIP-3009 nonce and Solana rejects a
 * transaction it has already seen, so the same payment cannot settle twice.
 *
 * Nonces are tracked per authorization (network, payer and nonce), because an
 * EIP-3009 nonce only has to be unique for one payer: two payers may pick the
 * same value, and the second payment is still valid on chain.
 */

import type { PaymentPayload } from "./types.js";
import { toCaip2Network } from "./settle/casper.js";

/**
 * The key a payment's nonce is tracked under: network, payer and nonce.
 * EVM addresses and hex nonces are compared without case; Solana's base58
 * values are case sensitive and kept as they are. Casper's short names are
 * the same chains as their CAIP-2 ids, so both give the same key.
 */
export function replayKey(payload: PaymentPayload): string {
  const auth = payload.payload.authorization;
  const evm = payload.network !== "solana";
  const norm = (value: string) => (evm ? value.toLowerCase() : value);
  return `${toCaip2Network(payload.network)}:${norm(auth.from)}:${norm(auth.nonce)}`;
}

/**
 * What /settle and the batch settler need from a replay guard. A recorder
 * with only markNonceUsed is still accepted and gets the bare nonce.
 */
export interface NonceRecorder {
  markAuthorizationUsed?(payload: PaymentPayload): void;
  markNonceUsed?(nonce: string): void;
}

/** Record that a payment's authorization may have been used on chain */
export function recordAuthorizationUsed(
  recorder: NonceRecorder | undefined,
  payload: PaymentPayload,
): void {
  if (!recorder) return;
  if (recorder.markAuthorizationUsed) {
    recorder.markAuthorizationUsed(payload);
  } else {
    recorder.markNonceUsed?.(payload.payload.authorization.nonce);
  }
}

export interface ReplayGuardOptions {
  /** Default TTL in seconds for nonce entries (default: 3600) */
  defaultTtlSeconds?: number;
}

export class ReplayGuard {
  private usedNonces: Map<string, number> = new Map();
  private defaultTtl: number;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ReplayGuardOptions = {}) {
    this.defaultTtl = (options.defaultTtlSeconds ?? 3600) * 1000;

    // Periodic cleanup every 60 seconds
    this.cleanupTimer = setInterval(() => this.cleanup(), 60_000);
    if (this.cleanupTimer.unref) {
      this.cleanupTimer.unref();
    }
  }

  /**
   * Check if a nonce has already been used
   */
  isNonceUsed(nonce: string): boolean {
    const expiry = this.usedNonces.get(nonce);
    if (expiry === undefined) return false;

    // If expired, treat as unused and clean up
    if (Date.now() > expiry) {
      this.usedNonces.delete(nonce);
      return false;
    }

    return true;
  }

  /**
   * Mark a nonce as used with an optional expiry
   * @param nonce - The nonce string
   * @param expiryMs - Optional absolute expiry timestamp in ms. Defaults to now + defaultTtl.
   */
  markNonceUsed(nonce: string, expiryMs?: number): void {
    const expiry = expiryMs ?? Date.now() + this.defaultTtl;
    this.usedNonces.set(nonce, expiry);
  }

  /**
   * Check whether this payment's authorization has already been used
   */
  isAuthorizationUsed(payload: PaymentPayload): boolean {
    return this.isNonceUsed(replayKey(payload));
  }

  /**
   * Mark this payment's authorization as used
   *
   * The entry is kept at least until the authorization's validBefore, so a
   * payment that may still be accepted on chain is never forgotten early.
   */
  markAuthorizationUsed(payload: PaymentPayload): void {
    const fallback = Date.now() + this.defaultTtl;
    const validBefore = ReplayGuard.parseTimestampMs(payload.payload.authorization.validBefore);
    this.markNonceUsed(replayKey(payload), Math.max(fallback, validBefore ?? 0));
  }

  /**
   * Parse a unix timestamp the way the token contract reads it, in ms
   *
   * Only a plain non-negative integer counts: "abc" parsed to NaN, which
   * compares false against everything, and "12abc" parsed to 12. Returns
   * null for anything else.
   */
  static parseTimestampMs(value: string | number): number | null {
    let timestamp: number;

    if (typeof value === "number") {
      if (!Number.isInteger(value) || value < 0) return null;
      timestamp = value;
    } else {
      if (!/^\d+$/.test(value)) return null;
      timestamp = Number(value);
    }

    // x402 uses seconds; convert to ms if needed
    return timestamp > 1e12 ? timestamp : timestamp * 1000;
  }

  /**
   * Check if a timestamp-based expiry has passed
   *
   * An expiry that is not a valid timestamp counts as passed. It used to
   * count as never expiring, because NaN is not greater than anything.
   */
  isExpired(validBefore: string | number): boolean {
    const expiryMs = ReplayGuard.parseTimestampMs(validBefore);
    if (expiryMs === null) return true;

    return Date.now() > expiryMs;
  }

  /**
   * Remove expired nonces from the store
   */
  cleanup(): number {
    const now = Date.now();
    let removed = 0;

    for (const [nonce, expiry] of this.usedNonces.entries()) {
      if (now > expiry) {
        this.usedNonces.delete(nonce);
        removed++;
      }
    }

    return removed;
  }

  /**
   * Get the number of tracked nonces
   */
  get size(): number {
    return this.usedNonces.size;
  }

  /**
   * Destroy the replay guard, clearing timers
   */
  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.usedNonces.clear();
  }
}
