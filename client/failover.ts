/**
 * FailoverClient - health-check + auto-failover router
 *
 * Wraps multiple facilitator endpoints and automatically routes
 * around failures using circuit breaker pattern.
 *
 * Settlement is the one call where a failure is not necessarily safe to retry.
 * A facilitator that broadcast the transfer and then lost track of it has
 * already moved the payer's money, so the client only moves on when the
 * facilitator says nothing was broadcast, and it always hands the caller the
 * transaction hash when one exists.
 */

import { EventEmitter } from "events";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResult,
  VerifyResult,
  FailoverConfig,
  FailoverEvents,
} from "../facilitator/types.js";

interface FacilitatorState {
  url: string;
  healthy: boolean;
  failures: number;
  lastFailure: number;
  lastHealthCheck: number;
  circuitOpenUntil: number;
}

interface SettleRecord {
  result: SettleResult;
  payload: PaymentPayload;
  expiresAt: number;
}

/** How long a settled or pending result is remembered per authorization */
const SETTLE_RECORD_TTL_MS = 3_600_000;

/** Errors that mean the request never reached the facilitator */
const CONNECT_FAILURES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export class FailoverClient extends EventEmitter {
  private facilitators: Map<string, FacilitatorState> = new Map();
  private healthcheckMs: number;
  private circuitBreakerDurationMs: number;
  private maxRetries: number;
  private timeout: number;
  private settleTimeout: number;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private currentIndex = 0;
  private settleRecords: Map<string, SettleRecord> = new Map();

  constructor(config: FailoverConfig) {
    super();

    this.healthcheckMs = config.healthcheckMs ?? 15_000;
    this.circuitBreakerDurationMs = config.circuitBreakerDurationMs ?? 60_000;
    this.maxRetries = config.maxRetries ?? 3;
    this.timeout = config.timeout ?? 10_000;
    this.settleTimeout = config.settleTimeout ?? 60_000;

    // Initialize facilitator states. Request paths are appended to the URL,
    // so a trailing slash used to produce "//settle", which a facilitator
    // answers with 404: settles silently went elsewhere and verify returned
    // the 404 body as its result.
    for (const configured of config.facilitators) {
      const url = configured.replace(/\/+$/, "");
      this.facilitators.set(url, {
        url,
        healthy: true,
        failures: 0,
        lastFailure: 0,
        lastHealthCheck: 0,
        circuitOpenUntil: 0,
      });
    }

    // Start health checks
    this.startHealthChecks();
  }

  /**
   * Get list of healthy facilitator URLs
   *
   * A facilitator whose circuit breaker has run out is back in rotation and
   * the next request decides. It used to wait for a passing /health check as
   * well, so a facilitator that does not serve /health, as other x402
   * facilitators need not, was shut out for good after three failures. A
   * failure on that next request reopens the breaker at once, because the
   * failure count is only reset by a success.
   */
  getHealthyFacilitators(): string[] {
    const now = Date.now();
    return Array.from(this.facilitators.values())
      .filter((f) => now >= f.circuitOpenUntil)
      .map((f) => f.url);
  }

  /**
   * Get the next healthy facilitator using round-robin
   *
   * Facilitators this request already asked are skipped. The rotation index
   * is shared by every request and the healthy list shrinks as breakers open,
   * so without this the rotation could land on one already tried, and the
   * request gave up with a healthy facilitator never asked.
   */
  private getNextFacilitator(exclude?: ReadonlySet<string>): FacilitatorState | null {
    const healthy = this.untried(exclude);
    if (healthy.length === 0) return null;

    const url = healthy[this.currentIndex % healthy.length];
    this.currentIndex++;
    return this.facilitators.get(url) ?? null;
  }

  /**
   * Name the facilitator the rotation would pick next, without consuming it
   */
  private peekNextFacilitatorUrl(exclude?: ReadonlySet<string>): string {
    const healthy = this.untried(exclude);
    if (healthy.length === 0) return "none";
    return healthy[this.currentIndex % healthy.length];
  }

  /** Healthy facilitators, less the ones a request has already asked */
  private untried(exclude?: ReadonlySet<string>): string[] {
    const healthy = this.getHealthyFacilitators();
    return exclude ? healthy.filter((url) => !exclude.has(url)) : healthy;
  }

  /**
   * Settle a payment with failover
   *
   * Pass the resource server's requirements so the facilitator checks that
   * the payment goes to its payTo and covers its price. Without them the
   * facilitator only checks that the payload is consistent, and the payer
   * chooses the recipient and the amount.
   *
   * Fails over only when the facilitator reports that nothing was broadcast.
   * A transfer that may already be on chain is returned to the caller with its
   * hash instead of being posted to another facilitator.
   */
  async settle(
    payload: PaymentPayload,
    requirements?: PaymentRequirements,
  ): Promise<SettleResult> {
    const key = authorizationKey(payload);
    const record = key ? this.lookupSettle(key) : undefined;
    // Only an exact retry is answered from memory, as the facilitator does. A
    // different payment reusing the nonce goes to a facilitator, which
    // rejects it, rather than being handed the first payment's result.
    const known = record && sameAuthorization(record.payload, payload) ? record : undefined;

    if (known) {
      // The first result is answered without asking a facilitator again, so
      // the requirements are checked here, or a payment made for one price or
      // payee would be reported as settled for another.
      const unmet = requirements ? unmetRequirement(known.payload, requirements) : undefined;
      if (unmet) {
        return { success: false, error: `verification_failed: ${unmet}` };
      }

      // An exact retry of a payment that already settled or is pending. Sending
      // it again cannot produce a second charge, but it can hide the first
      // transfer, so the first result stands.
      return { ...known.result, repeat: true };
    }

    const errors: string[] = [];
    const tried = new Set<string>();
    const maxAttempts = Math.min(this.maxRetries, this.facilitators.size);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const facilitator = this.getNextFacilitator(tried);

      if (!facilitator) {
        // Every facilitator still in rotation has been asked
        if (tried.size > 0) break;
        return {
          success: false,
          error: `all_facilitators_unavailable: ${errors.join("; ")}`,
        };
      }

      tried.add(facilitator.url);

      try {
        const { status, result } = await this.settleWithFacilitator(
          facilitator.url,
          payload,
          requirements,
        );

        if (result.success) {
          this.markSuccess(facilitator.url);
          this.rememberSettle(key, payload, result);
          return result;
        }

        // A rejected payload is the payer's problem, not the facilitator's:
        // sending it somewhere else would be rejected the same way. The
        // facilitator answered correctly, so it is not counted as a failure;
        // otherwise three bad payments opened its circuit breaker and took a
        // healthy facilitator out of rotation.
        if (result.error?.includes("verification_failed")) {
          this.markSuccess(facilitator.url);
          return result;
        }

        // The same holds for a request the facilitator could not read, such
        // as a payload that is not an object (400) or one over its size limit
        // (413). Counting these let a payer who sent X-PAYMENT "0" three times
        // open the breaker of every facilitator and stop all payments.
        if (status === 400 || status === 413) {
          this.markSuccess(facilitator.url);
          return {
            ...result,
            success: false,
            error: result.error ?? `request_refused (HTTP ${status})`,
          };
        }

        const reason = result.error ?? `settle_failed (HTTP ${status})`;
        errors.push(`${facilitator.url}: ${reason}`);
        this.markFailure(facilitator.url);

        if (mayHaveBroadcast(result, status)) {
          // Say so on the result the caller receives, even when the facilitator
          // itself did not: a failure with no outcome is still a failure that
          // may have moved money.
          const unconfirmed: SettleResult = {
            ...result,
            outcome: result.outcome ?? "unknown",
            mayHaveBroadcast: true,
            retryable: false,
          };
          this.rememberSettle(key, payload, unconfirmed);
          return unconfirmed;
        }

        // Nothing was broadcast, so the payment moves on. Only a refused
        // connection used to emit this, so a facilitator answering 503 or
        // not_broadcast was routed around without the event saying so.
        this.emit("failover", {
          from: facilitator.url,
          to: this.peekNextFacilitatorUrl(tried),
          error: reason,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "network_error";
        errors.push(`${facilitator.url}: ${message}`);
        this.markFailure(facilitator.url);

        if (!isConnectFailure(error)) {
          // The request went out and no answer came back. The transfer may have
          // been broadcast, and there is no hash to prove otherwise.
          const result: SettleResult = {
            success: false,
            error: `settle_indeterminate: ${facilitator.url} gave no answer within ${this.settleTimeout}ms: ${message}`,
            outcome: "unknown",
            mayHaveBroadcast: true,
            retryable: false,
          };
          this.rememberSettle(key, payload, result);
          return result;
        }

        this.emit("failover", {
          from: facilitator.url,
          to: this.peekNextFacilitatorUrl(tried),
          error: message,
        });
      }
    }

    return {
      success: false,
      error: `all_retries_exhausted: ${errors.join("; ")}`,
    };
  }

  /**
   * Verify a payment with failover
   *
   * Pass the resource server's requirements to have the payee and the price
   * checked, as for settle.
   */
  async verify(
    payload: PaymentPayload,
    requirements?: PaymentRequirements,
  ): Promise<VerifyResult> {
    const tried = new Set<string>();
    const maxAttempts = Math.min(this.maxRetries, this.facilitators.size);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const facilitator = this.getNextFacilitator(tried);

      if (!facilitator) {
        if (tried.size > 0) break;
        return { valid: false, reason: "all_facilitators_unavailable" };
      }

      tried.add(facilitator.url);

      try {
        const result = await this.verifyWithFacilitator(facilitator.url, payload, requirements);
        this.markSuccess(facilitator.url);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : "network_error";
        this.markFailure(facilitator.url);

        this.emit("failover", {
          from: facilitator.url,
          to: this.peekNextFacilitatorUrl(tried),
          error: message,
        });
      }
    }

    return { valid: false, reason: "all_retries_exhausted" };
  }

  /**
   * Settle with a specific facilitator
   */
  private async settleWithFacilitator(
    facilitatorUrl: string,
    payload: PaymentPayload,
    requirements: PaymentRequirements | undefined,
  ): Promise<{ status: number; result: SettleResult }> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.settleTimeout);

    try {
      const response = await fetch(`${facilitatorUrl}/settle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentPayload: payload, paymentRequirements: requirements }),
        signal: controller.signal,
      });

      const raw = await response.text();
      let result: SettleResult;
      try {
        result = fromWire(JSON.parse(raw));
      } catch {
        // A body we cannot read says nothing about whether the transfer was
        // broadcast, so it is reported as a failure with no outcome.
        result = {
          success: false,
          error: `invalid_response: HTTP ${response.status} ${raw.slice(0, 200)}`,
        };
      }

      return { status: response.status, result };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Verify with a specific facilitator
   */
  private async verifyWithFacilitator(
    facilitatorUrl: string,
    payload: PaymentPayload,
    requirements: PaymentRequirements | undefined,
  ): Promise<VerifyResult> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(`${facilitatorUrl}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentPayload: payload, paymentRequirements: requirements }),
        signal: controller.signal,
      });

      // Server errors and rate limits say nothing about the payment,
      // even if the gateway returns a boolean "valid" field.
      if (response.status >= 500 || response.status === 429) {
        throw new Error(`verify_unavailable: HTTP ${response.status} from ${facilitatorUrl}`);
      }

      let data: unknown;
      try {
        data = await response.json();
      } catch {
        data = undefined;
      }

      // Only an answer with a verdict is one. Any other body, such as a 404
      // or a rate limiter's 429, used to be returned as the result, so the
      // payment read as invalid and no other facilitator was asked.
      const valid = (data as { valid?: unknown } | null)?.valid;
      // An HTTP error cannot establish a positive verification verdict.
      if (valid === false || (valid === true && response.ok)) {
        return data as VerifyResult;
      }

      // A request the facilitator could not read would be refused the same
      // way everywhere, as settle treats it.
      if (response.status === 400 || response.status === 413) {
        const body = data as { reason?: unknown; error?: unknown } | null | undefined;
        const reason =
          typeof body?.reason === "string"
            ? body.reason
            : typeof body?.error === "string"
              ? body.error
              : `request_refused (HTTP ${response.status})`;
        return { valid: false, reason };
      }

      throw new Error(`verify_unexpected_response: HTTP ${response.status} from ${facilitatorUrl}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Remember a result the caller must not have re-sent
   *
   * A result counts even without a hash: an unknown outcome that may have
   * broadcast is exactly what a later call must not post again.
   */
  private rememberSettle(
    key: string | undefined,
    payload: PaymentPayload,
    result: SettleResult,
  ): void {
    if (!key || !mustNotResend(result)) return;

    const now = Date.now();
    for (const [nonce, record] of this.settleRecords) {
      if (record.expiresAt <= now) this.settleRecords.delete(nonce);
    }

    this.settleRecords.set(key, {
      result,
      payload,
      expiresAt: now + SETTLE_RECORD_TTL_MS,
    });
  }

  /**
   * Look up a remembered result for this authorization
   */
  private lookupSettle(key: string): SettleRecord | undefined {
    const record = this.settleRecords.get(key);
    if (!record) return undefined;

    if (record.expiresAt <= Date.now()) {
      this.settleRecords.delete(key);
      return undefined;
    }

    return record;
  }

  /**
   * Mark a facilitator as failed, potentially opening circuit breaker
   *
   * Opening the breaker emits nothing. The request that moves on emits the
   * failover event itself, so this used to report the same move twice, and it
   * reported a failover with "to" set to "none" for a pending transfer the
   * client returned without trying anywhere else.
   */
  private markFailure(url: string): void {
    const state = this.facilitators.get(url);
    if (!state) return;

    state.failures++;
    state.lastFailure = Date.now();

    // Open circuit breaker after 3 failures
    if (state.failures >= 3) {
      state.healthy = false;
      state.circuitOpenUntil = Date.now() + this.circuitBreakerDurationMs;
    }
  }

  /**
   * Mark a facilitator as successful, resetting failure count
   */
  private markSuccess(url: string): void {
    const state = this.facilitators.get(url);
    if (!state) return;

    const wasUnhealthy = !state.healthy;

    state.failures = 0;
    state.healthy = true;
    state.circuitOpenUntil = 0;

    if (wasUnhealthy) {
      this.emit("recovery", { facilitator: url });
    }
  }

  /**
   * Health check all facilitators
   *
   * Bounded by the configured timeout, as FailoverConfig documents. A fixed
   * five seconds used to apply whatever timeout was set, so a /health that
   * answered after the timeout still brought a facilitator back.
   */
  private async checkHealth(url: string): Promise<boolean> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(`${url}/health`, {
        signal: controller.signal,
      });

      const ok = response.ok;
      const state = this.facilitators.get(url);

      if (state) {
        state.lastHealthCheck = Date.now();

        if (ok && !state.healthy && Date.now() >= state.circuitOpenUntil) {
          state.healthy = true;
          state.failures = 0;
          state.circuitOpenUntil = 0;
          this.emit("recovery", { facilitator: url });
        }
      }

      return ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Start periodic health checks
   */
  private startHealthChecks(): void {
    this.healthTimer = setInterval(() => {
      for (const [url] of this.facilitators) {
        this.checkHealth(url).catch(() => {});
      }
    }, this.healthcheckMs);

    if (this.healthTimer.unref) {
      this.healthTimer.unref();
    }
  }

  /**
   * Stop health checks and clean up
   */
  destroy(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    this.settleRecords.clear();
    this.removeAllListeners();
  }
}

/**
 * Identify the authorization a settle request pays with
 */
function authorizationKey(payload: PaymentPayload): string | undefined {
  const auth = payload.payload?.authorization;
  // A payer can put anything in X-PAYMENT. A nonce or payer that is not text
  // made settle throw "toLowerCase is not a function" before any facilitator
  // was asked; the facilitator rejects such a payment with a 402 instead.
  if (typeof auth?.nonce !== "string" || typeof auth.from !== "string") return undefined;
  if (!auth.nonce || !auth.from) return undefined;
  return `${payload.network}:${auth.from.toLowerCase()}:${auth.nonce.toLowerCase()}`;
}

/**
 * True when two payloads carry the same authorization, not merely the same nonce
 */
function sameAuthorization(a: PaymentPayload, b: PaymentPayload): boolean {
  const left = a.payload?.authorization;
  const right = b.payload?.authorization;
  if (!left || !right) return false;

  const same = (x: unknown, y: unknown) =>
    String(x ?? "").toLowerCase() === String(y ?? "").toLowerCase();

  return (
    a.network === b.network &&
    same(left.from, right.from) &&
    same(left.to, right.to) &&
    same(left.value, right.value) &&
    same(left.validAfter, right.validAfter) &&
    same(left.validBefore, right.validBefore) &&
    same(left.nonce, right.nonce) &&
    String(a.payload?.signature ?? "") === String(b.payload?.signature ?? "")
  );
}

/**
 * Name the first requirement a payment does not meet, or undefined
 *
 * Covers what decides who is paid and how much. The facilitator applies the
 * full check, including the asset, before anything is broadcast; this is for
 * results the client answers from memory.
 */
function unmetRequirement(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): string | undefined {
  const { to, value } = payload.payload.authorization;

  if (requirements.scheme !== payload.scheme) return "scheme_mismatch";
  if (requirements.network !== payload.network) return "network_mismatch";

  // EVM addresses are case-insensitive hex; Solana's base58 is not.
  const sameRecipient =
    payload.network === "solana"
      ? to === requirements.payTo
      : String(to).toLowerCase() === String(requirements.payTo).toLowerCase();
  if (!requirements.payTo || !sameRecipient) return "recipient_mismatch";

  const amount = String(value);
  const price = String(requirements.maxAmountRequired);
  if (!/^\d+$/.test(amount) || !/^\d+$/.test(price)) return "invalid_amount";
  if (BigInt(amount) < BigInt(price)) return "insufficient_amount";

  return undefined;
}

/**
 * Read a settle body off the wire
 *
 * The facilitator sends the block number as a decimal string, because a bigint
 * cannot be serialized, so it is converted back to the type callers are
 * promised.
 */
function fromWire(data: unknown): SettleResult {
  // Anything but an object is not a settle result. null used to be returned
  // as one, and reading it threw inside the request, which reads as "no
  // answer, may have broadcast".
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("settle response is not an object");
  }

  const result = data as SettleResult;

  // Gateways in front of a facilitator often answer {"error": {"message":
  // ...}}. Calling includes on that object threw the same way, so a 429 from
  // a rate limiter was reported as a transfer that may be on chain.
  const error = (data as { error?: unknown }).error;
  if (error !== undefined && typeof error !== "string") {
    const message = (error as { message?: unknown } | null)?.message;
    result.error = typeof message === "string" ? message : JSON.stringify(error);
  }

  const blockNumber = (data as { blockNumber?: unknown }).blockNumber;

  if (typeof blockNumber === "string" || typeof blockNumber === "number") {
    try {
      result.blockNumber = BigInt(blockNumber);
    } catch {
      delete result.blockNumber;
    }
  }

  return result;
}

/**
 * True when a result must not be posted again, hash or no hash
 */
function mustNotResend(result: SettleResult): boolean {
  if (result.success) return true;
  if (typeof result.retryable === "boolean") return !result.retryable;
  if (result.outcome) return result.outcome !== "not_broadcast";
  return result.mayHaveBroadcast === true;
}

/**
 * Decide whether a failed settle may have moved money on chain
 *
 * An explicit answer from the facilitator wins. Without one, a 5xx or an
 * accepted-but-unconfirmed answer may hide a broadcast, while a 4xx is a
 * refusal that never touched the chain.
 */
function mayHaveBroadcast(result: SettleResult, httpStatus: number): boolean {
  if (typeof result.retryable === "boolean") return !result.retryable;
  if (result.outcome) return result.outcome !== "not_broadcast";
  if (typeof result.mayHaveBroadcast === "boolean") return result.mayHaveBroadcast;
  return httpStatus >= 500 || httpStatus === 202;
}

/**
 * True when the request never reached the facilitator, so retrying is safe
 */
function isConnectFailure(error: unknown): boolean {
  const codes: string[] = [];
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);

    const candidate = current as {
      code?: unknown;
      message?: unknown;
      errors?: unknown;
    };

    if (typeof candidate.code === "string") codes.push(candidate.code);
    if (typeof candidate.message === "string") messages.push(candidate.message);

    if (Array.isArray(candidate.errors)) {
      for (const nested of candidate.errors) {
        const code = (nested as { code?: unknown } | null)?.code;
        const message = (nested as { message?: unknown } | null)?.message;
        if (typeof code === "string") codes.push(code);
        if (typeof message === "string") messages.push(message);
      }
    }

    current = (candidate as { cause?: unknown }).cause;
  }

  if (codes.some((code) => CONNECT_FAILURES.has(code))) return true;

  // A URL fetch refuses to dial at all, such as a blocked port, never reached
  // the facilitator either.
  return messages.some((message) => /bad port/i.test(message));
}
