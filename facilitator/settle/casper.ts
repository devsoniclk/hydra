/**
 * Casper payments for x402
 *
 * Handles wCSPR (CEP-18) payments on the Casper Network by delegating to a
 * Casper x402 facilitator, which checks the payer's EIP-712 signature, builds
 * the `transfer_with_authorization` deploy and pays its gas. Hydra talks to it
 * over plain HTTP, so it needs no Casper SDK.
 *
 * Casper is off unless an operator names that facilitator, with
 * `CASPER_FACILITATOR_URL` or the `facilitatorUrl` option: Hydra never forwards
 * payments to a third-party service on its own. The facilitator speaks x402 v2,
 * so Hydra's v1 payload is re-wrapped, and the resource server's
 * `paymentRequirements` (never the payer's own numbers) are what it is checked
 * against.
 */

import type {
  AcceptanceProof,
  PaymentPayload,
  PaymentRequirements,
  SettleResult,
  VerifyResult,
} from "../types.js";

/** CAIP-2 network id for Casper mainnet */
export const CASPER_MAINNET = "casper:casper";

/** CAIP-2 network id for Casper testnet */
export const CASPER_TESTNET = "casper:casper-test";

/**
 * Network identifiers accepted for Casper settlement.
 *
 * The CAIP-2 ids are canonical; the bare aliases exist because the rest of
 * Hydra models networks as short names ("base", "solana").
 */
export const CASPER_NETWORKS = [
  CASPER_MAINNET,
  CASPER_TESTNET,
  "casper",
  "casper-testnet",
] as const;

/** wCSPR is a CEP-18 token with 9 decimals; the base unit is the mote */
export const WCSPR_DECIMALS = 9;

/** 1 CSPR = 10^9 motes */
export const MOTES_PER_CSPR = 10n ** BigInt(WCSPR_DECIMALS);

/** Returns true if `network` refers to the Casper Network */
export function isCasperNetwork(network: string): boolean {
  return (CASPER_NETWORKS as readonly string[]).includes(network);
}

/** Resolve any accepted Casper alias to its canonical CAIP-2 id */
export function toCaip2Network(network: string): string {
  if (network === "casper") return CASPER_MAINNET;
  if (network === "casper-testnet") return CASPER_TESTNET;
  return network;
}

/**
 * Parse an amount string denominated in motes.
 *
 * Amounts crossing the facilitator boundary are always integer mote strings.
 * Anything fractional, signed, or non-numeric is rejected rather than
 * truncated: silently rounding a payment amount is never acceptable.
 */
export function parseMotes(value: string): bigint {
  if (typeof value !== "string" || value.trim() === "") {
    return throwInvalid("empty_amount");
  }

  const trimmed = value.trim();

  if (!/^\d+$/.test(trimmed)) {
    if (/^\d*\.\d+$/.test(trimmed)) {
      return throwInvalid(
        `sub-mote precision is not representable: "${trimmed}" (wCSPR has ${WCSPR_DECIMALS} decimals; amounts must be whole motes)`,
      );
    }
    return throwInvalid(`not an integer mote amount: "${trimmed}"`);
  }

  const motes = BigInt(trimmed);
  if (motes <= 0n) {
    return throwInvalid(`amount must be positive: "${trimmed}"`);
  }

  return motes;
}

/**
 * Convert a decimal CSPR amount to motes exactly.
 *
 * Throws when the input carries more than {@link WCSPR_DECIMALS} decimal
 * places, since that value cannot be represented on-chain. No rounding,
 * no truncation.
 */
export function csprToMotes(amount: string): bigint {
  if (typeof amount !== "string" || amount.trim() === "") {
    return throwInvalid("empty_amount");
  }

  const trimmed = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return throwInvalid(`not a decimal CSPR amount: "${trimmed}"`);
  }

  const [whole, fraction = ""] = trimmed.split(".");

  if (fraction.length > WCSPR_DECIMALS) {
    return throwInvalid(
      `sub-mote precision is not representable: "${trimmed}" has ${fraction.length} decimals, wCSPR supports ${WCSPR_DECIMALS}`,
    );
  }

  const padded = fraction.padEnd(WCSPR_DECIMALS, "0");
  return BigInt(whole) * MOTES_PER_CSPR + BigInt(padded === "" ? "0" : padded);
}

/** Format a mote amount as a decimal CSPR string (lossless) */
export function motesToCspr(motes: bigint): string {
  const negative = motes < 0n;
  const abs = negative ? -motes : motes;
  const whole = abs / MOTES_PER_CSPR;
  const fraction = (abs % MOTES_PER_CSPR).toString().padStart(WCSPR_DECIMALS, "0");
  const trimmed = fraction.replace(/0+$/, "");
  const body = trimmed === "" ? `${whole}` : `${whole}.${trimmed}`;
  return negative ? `-${body}` : body;
}

function throwInvalid(reason: string): never {
  throw new Error(`invalid_casper_amount: ${reason}`);
}

/** Casper account hash or hash address: `00` or `01`, then 32 bytes of hex */
const CASPER_ADDRESS = /^(00|01)[0-9a-fA-F]{64}$/;

/** Casper public key: `01` + 32-byte ed25519 key, or `02` + 33-byte secp256k1 key */
const CASPER_PUBLIC_KEY = /^(01[0-9a-fA-F]{64}|02[0-9a-fA-F]{66})$/;

/** 65-byte signature: the key's algorithm tag (`01`/`02`), then 64 bytes */
const CASPER_SIGNATURE = /^(01|02)[0-9a-fA-F]{128}$/;

/** 32-byte nonce, and a CEP-18 contract package hash, as plain hex */
const HEX_32 = /^[0-9a-fA-F]{64}$/;

const DECIMAL = /^\d+$/;

/**
 * Check what Hydra can check locally before asking the facilitator
 *
 * Shapes only: the signature itself is verified by the facilitator, against
 * the EIP-712 domain of the token named in the requirements. Returns the
 * reason the payment falls short, or undefined.
 */
export function checkCasperPayment(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  pinnedAsset?: string,
): string | undefined {
  if (payload.scheme !== "exact") return "unsupported_casper_scheme";

  const asset = requirements.asset;
  if (typeof asset !== "string" || !HEX_32.test(asset)) return "invalid_casper_asset";
  if (pinnedAsset && asset.toLowerCase() !== pinnedAsset.toLowerCase()) return "unsupported_asset";

  const { signature, publicKey, authorization } = payload.payload;
  if (typeof signature !== "string" || !CASPER_SIGNATURE.test(signature)) {
    return "invalid_casper_signature";
  }
  if (typeof publicKey !== "string" || !CASPER_PUBLIC_KEY.test(publicKey)) {
    return "invalid_casper_public_key";
  }
  // The tag says which algorithm signed; it has to be the key's.
  if (signature.slice(0, 2) !== publicKey.slice(0, 2)) return "invalid_casper_signature";

  const { from, to, value, validAfter, validBefore, nonce } = authorization;
  if (!CASPER_ADDRESS.test(from) || !CASPER_ADDRESS.test(to)) return "invalid_casper_address";
  if (typeof nonce !== "string" || !HEX_32.test(nonce)) return "invalid_casper_nonce";
  try {
    parseMotes(value);
  } catch {
    return "invalid_casper_amount";
  }
  if (!DECIMAL.test(validAfter ?? "") || !DECIMAL.test(validBefore ?? "")) {
    return "invalid_validity_window";
  }

  return undefined;
}

/**
 * The x402 v2 request the facilitator expects
 *
 * `accepted` is built from the resource server's requirements, and only the
 * signed authorization fields are forwarded.
 */
function toFacilitatorRequest(payload: PaymentPayload, requirements: PaymentRequirements) {
  const accepted: Record<string, unknown> = {
    scheme: requirements.scheme,
    network: toCaip2Network(requirements.network),
    amount: requirements.maxAmountRequired,
    asset: requirements.asset,
    payTo: requirements.payTo,
  };
  if (requirements.maxTimeoutSeconds !== undefined) {
    accepted.maxTimeoutSeconds = requirements.maxTimeoutSeconds;
  }
  if (requirements.extra !== undefined) accepted.extra = requirements.extra;

  const { signature, publicKey, authorization } = payload.payload;
  const { from, to, value, validAfter, validBefore, nonce } = authorization;

  return {
    paymentPayload: {
      x402Version: 2,
      accepted,
      payload: {
        signature,
        publicKey,
        authorization: { from, to, value, validAfter, validBefore, nonce },
      },
    },
    paymentRequirements: accepted,
  };
}

export interface CasperFacilitatorOptions {
  /**
   * Casper x402 facilitator base URL. Casper is off when neither this nor
   * CASPER_FACILITATOR_URL is set.
   */
  facilitatorUrl?: string;
  /**
   * Access token, sent as the Authorization header. CSPR.cloud's hosted
   * facilitator requires one. Defaults to CASPER_FACILITATOR_API_KEY.
   */
  apiKey?: string;
  /**
   * wCSPR (CEP-18) contract package hash. When set, requirements naming any
   * other asset are refused. Defaults to CASPER_WCSPR_CONTRACT.
   */
  assetContractHash?: string;
  /** Request timeout in milliseconds; settle waits for the deploy. Default 30s. */
  timeoutMs?: number;
  /** Injectable fetch implementation (tests, proxies, custom agents) */
  fetchImpl?: typeof fetch;
}

/**
 * Build the Casper facilitator client the operator configured, or null when
 * Casper is off
 */
export function resolveCasperFacilitator(
  options: CasperFacilitatorOptions = {},
): CasperFacilitator | null {
  const facilitatorUrl = options.facilitatorUrl ?? process.env.CASPER_FACILITATOR_URL;
  if (!facilitatorUrl) return null;
  return new CasperFacilitator({ ...options, facilitatorUrl });
}

/** A reply from the facilitator: its HTTP status and parsed JSON body, if any */
interface FacilitatorReply {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Client for a Casper x402 facilitator's /verify and /settle
 */
export class CasperFacilitator {
  private readonly facilitatorUrl: string;
  private readonly apiKey?: string;
  private readonly assetContractHash?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CasperFacilitatorOptions & { facilitatorUrl: string }) {
    this.facilitatorUrl = options.facilitatorUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? process.env.CASPER_FACILITATOR_API_KEY;
    this.assetContractHash = options.assetContractHash ?? process.env.CASPER_WCSPR_CONTRACT;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Base URL of the Casper facilitator this client talks to */
  get endpoint(): string {
    return this.facilitatorUrl;
  }

  /**
   * Verify a payment with the facilitator, which checks the signature, the
   * validity window and the payment against the requirements
   *
   * A facilitator that times out, cannot be reached or answers with an HTTP
   * error has not judged the payment, so that is `retryable`. A 2xx answer
   * that is not `isValid: true` is a rejection.
   */
  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResult> {
    const problem = checkCasperPayment(payload, requirements, this.assetContractHash);
    if (problem) return { valid: false, reason: problem };

    let reply: FacilitatorReply;
    try {
      reply = await this.post("/verify", toFacilitatorRequest(payload, requirements));
    } catch (error) {
      const message = error instanceof Error ? error.message : "request_failed";
      return { valid: false, reason: `casper_verification_error: ${message}`, retryable: true };
    }

    // Named an error, not a failure, and without the facilitator's own text:
    // FailoverClient takes "verification_failed" in a settle error for a
    // rejected payment and stops there.
    if (!isSuccess(reply.status)) {
      return { valid: false, reason: `casper_verification_error: http_${reply.status}`, retryable: true };
    }

    if (reply.body.isValid !== true) {
      const reason =
        typeof reply.body.invalidReason === "string" ? reply.body.invalidReason : `http_${reply.status}`;
      return { valid: false, reason: `casper_verification_failed: ${reason}` };
    }

    return { valid: true };
  }

  /**
   * Settle a payment through the facilitator
   *
   * Only a reply with `success: true` and a deploy hash counts as settled.
   * Anything else after the request was sent may already have put a deploy
   * on chain, so it is reported as `unknown` (or `pending` with a hash),
   * never as `not_broadcast`.
   */
  async settle(payload: PaymentPayload, requirements?: PaymentRequirements): Promise<SettleResult> {
    if (!requirements) {
      return notBroadcast("casper_settlement_error: missing_payment_requirements");
    }
    const problem = checkCasperPayment(payload, requirements, this.assetContractHash);
    if (problem) return notBroadcast(`casper_settlement_error: ${problem}`);

    let reply: FacilitatorReply;
    try {
      reply = await this.post("/settle", toFacilitatorRequest(payload, requirements));
    } catch (error) {
      // A timeout or a lost reply: the facilitator may still be settling.
      const message = error instanceof Error ? error.message : "request_failed";
      return mayHaveBroadcast(undefined, `casper_settlement_unknown: ${message}`);
    }

    // An authorization refusal comes from the gateway before any settlement
    // logic runs.
    if (reply.status === 401 || reply.status === 403) {
      return notBroadcast(`casper_settlement_error: facilitator refused the request (http_${reply.status})`);
    }

    const { body } = reply;
    const txHash =
      typeof body.transaction === "string" && body.transaction !== "" ? body.transaction : undefined;

    if (!isSuccess(reply.status) || body.success !== true || !txHash) {
      const reason = typeof body.errorReason === "string" ? body.errorReason : `http_${reply.status}`;
      return mayHaveBroadcast(txHash, `casper_settlement_failed: ${reason}`);
    }

    const { from, to, value } = payload.payload.authorization;
    const proof: AcceptanceProof = {
      transaction: txHash,
      network: toCaip2Network(payload.network),
      payer: from,
      payee: to,
      amount: value,
      timestamp: Math.floor(Date.now() / 1000),
    };

    return {
      success: true,
      txHash,
      proof,
      outcome: "settled",
      mayHaveBroadcast: false,
      retryable: false,
    };
  }

  /** POST a JSON body to the facilitator, bounded by the timeout, body included */
  private async post(path: string, body: unknown): Promise<FacilitatorReply> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.apiKey) headers.Authorization = this.apiKey;

      const response = await this.fetchImpl(`${this.facilitatorUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }

      const record =
        typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
      return { status: response.status, body: record };
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

function notBroadcast(error: string): SettleResult {
  return { success: false, error, outcome: "not_broadcast", mayHaveBroadcast: false, retryable: true };
}

function mayHaveBroadcast(txHash: string | undefined, error: string): SettleResult {
  return {
    success: false,
    txHash,
    error,
    outcome: txHash ? "pending" : "unknown",
    mayHaveBroadcast: true,
    retryable: false,
  };
}
