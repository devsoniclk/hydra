/**
 * Verify module - signature / balance / nonce / expiry / replay verification
 *
 * Validates x402 payment payloads before settlement.
 */

import {
  type PublicClient,
  createPublicClient,
  http,
  formatUnits,
  isAddress,
  parseAbi,
} from "viem";
import { base } from "viem/chains";
import type { PaymentPayload, PaymentRequirements, VerifyResult } from "./types.js";
import { ReplayGuard } from "./replay-guard.js";
import {
  isCasperNetwork,
  resolveCasperFacilitator,
  type CasperFacilitator,
  type CasperFacilitatorOptions,
} from "./settle/casper.js";
import {
  SolanaPaymentError,
  SolanaRpc,
  USDC_SOLANA_MINT,
  checkDestination,
  checkPaymentTransaction,
  simulatePayment,
  type SolanaRpcLike,
} from "./solana-tx.js";

/** USDC contract address on Base */
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

/** EIP-3009 transferWithAuthorization ABI fragment */
const EIP3009_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);

/**
 * EIP-712 domain USDC on Base signs TransferWithAuthorization under. A
 * signature made for any other token, chain or contract does not verify.
 */
const USDC_BASE_DOMAIN = {
  name: "USD Coin",
  version: "2",
  chainId: base.id,
  verifyingContract: USDC_BASE,
} as const;

/** EIP-3009 TransferWithAuthorization typed data */
const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** A uint256 written as a plain decimal string */
const DECIMAL_UINT = /^\d{1,78}$/;

/** True when the text is a decimal that fits in a uint256 */
function isUint256(text: string): boolean {
  return DECIMAL_UINT.test(text) && BigInt(text) < 2n ** 256n;
}

/** A bytes32 written as 0x-prefixed hex */
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

export interface VerifyModuleOptions {
  /** EVM RPC URL */
  rpcUrl?: string;
  /** Replay guard instance */
  replayGuard?: ReplayGuard;
  /** Injected public client, for tests */
  client?: PublicClient;
  /** Solana RPC URL; defaults to SOLANA_RPC_URL, then public mainnet */
  solanaRpcUrl?: string;
  /** Injected Solana RPC client, for tests */
  solanaRpc?: SolanaRpcLike;
  /** USDC mint accepted on Solana; defaults to mainnet USDC */
  solanaMint?: string;
  /**
   * Casper facilitator options. Casper payments are refused unless a
   * facilitator URL is given here or in CASPER_FACILITATOR_URL.
   */
  casper?: CasperFacilitatorOptions;
}

/**
 * Compare a payload with the requirements it claims to satisfy
 *
 * Returns the reason it falls short, or undefined when it matches.
 */
export function checkRequirements(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  solanaMint: string = USDC_SOLANA_MINT,
): string | undefined {
  const { to, value } = payload.payload.authorization;

  if (requirements.scheme !== payload.scheme) return "scheme_mismatch";
  if (requirements.network !== payload.network) return "network_mismatch";

  // EVM addresses are case-insensitive hex; Solana's base58 is not.
  if (typeof requirements.payTo !== "string" || !requirements.payTo) return "recipient_mismatch";
  const sameRecipient =
    payload.network === "base"
      ? to.toLowerCase() === requirements.payTo.toLowerCase()
      : to === requirements.payTo;
  if (!sameRecipient) return "recipient_mismatch";

  if (!/^\d+$/.test(value) || !/^\d+$/.test(String(requirements.maxAmountRequired))) {
    return "invalid_amount";
  }
  if (BigInt(value) < BigInt(requirements.maxAmountRequired)) {
    return "insufficient_amount";
  }

  if (
    requirements.asset &&
    payload.network === "base" &&
    requirements.asset.toLowerCase() !== USDC_BASE.toLowerCase()
  ) {
    return "unsupported_asset";
  }
  if (requirements.asset && payload.network === "solana" && requirements.asset !== solanaMint) {
    return "unsupported_asset";
  }

  return undefined;
}

export class VerifyModule {
  private client: PublicClient;
  private replayGuard: ReplayGuard;
  private solanaRpc: SolanaRpcLike;
  private solanaMint: string;
  private casper: CasperFacilitator | null;

  constructor(options: VerifyModuleOptions = {}) {
    this.client =
      options.client ??
      (createPublicClient({
        chain: base,
        transport: http(options.rpcUrl ?? "https://mainnet.base.org"),
      }) as PublicClient);

    this.replayGuard = options.replayGuard ?? new ReplayGuard();

    this.solanaRpc =
      options.solanaRpc ??
      new SolanaRpc(
        options.solanaRpcUrl ?? process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com",
      );
    this.solanaMint = options.solanaMint ?? USDC_SOLANA_MINT;
    this.casper = resolveCasperFacilitator(options.casper);
  }

  /**
   * Compare a payload with the resource server's requirements, using the mint
   * this module accepts on Solana
   */
  checkRequirements(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): string | undefined {
    return checkRequirements(payload, requirements, this.solanaMint);
  }

  /**
   * Verify a payment payload
   *
   * Pass the resource server's requirements to check that the payment goes to
   * its address and covers its price. Without them only the payload's own
   * consistency is checked, and a payer can name any recipient and amount.
   */
  async verifyPayment(
    payload: PaymentPayload,
    requirements?: PaymentRequirements,
  ): Promise<VerifyResult> {
    try {
      // 1. Check x402 version
      if (payload.x402Version !== 1) {
        return { valid: false, reason: "unsupported_x402_version" };
      }

      // 2. Check scheme
      if (payload.scheme !== "exact" && payload.scheme !== "upto") {
        return { valid: false, reason: "unsupported_scheme" };
      }

      // 3. Check network
      const casper = isCasperNetwork(payload.network);
      if (payload.network !== "base" && payload.network !== "solana" && !casper) {
        return { valid: false, reason: "unsupported_network" };
      }
      if (casper && !this.casper) {
        return { valid: false, reason: "casper_not_configured" };
      }

      // 4. Validate authorization fields
      const { authorization, signature } = payload.payload;
      if (!authorization || !signature) {
        return { valid: false, reason: "missing_authorization" };
      }

      const { from, to, value, validAfter, validBefore, nonce } = authorization;

      if (!from || !to || !value || !validBefore || !nonce) {
        return { valid: false, reason: "incomplete_authorization" };
      }

      // Addresses and nonces are text on every network. A number or an object
      // here used to surface as "verification_error: value.toLowerCase is not
      // a function" from deep inside the replay check.
      if (typeof from !== "string" || typeof to !== "string" || typeof nonce !== "string") {
        return { valid: false, reason: "invalid_authorization" };
      }

      // 4b. Check the payment against what the resource server asked for
      if (requirements) {
        const mismatch = checkRequirements(payload, requirements, this.solanaMint);
        if (mismatch) {
          return { valid: false, reason: mismatch };
        }
      }

      // 5. Check expiry
      if (this.replayGuard.isExpired(validBefore)) {
        return { valid: false, reason: "authorization_expired" };
      }

      // 6. Check validAfter (not before this time)
      if (validAfter) {
        const validAfterMs = ReplayGuard.parseTimestampMs(validAfter);
        if (validAfterMs === null) {
          return { valid: false, reason: "invalid_valid_after" };
        }
        if (Date.now() < validAfterMs) {
          return { valid: false, reason: "authorization_not_yet_valid" };
        }
      }

      // 7. Check nonce replay
      if (this.replayGuard.isAuthorizationUsed(payload)) {
        return { valid: false, reason: "nonce_already_used" };
      }

      // 8. Network-specific verification
      if (payload.network === "base") {
        return await this.verifyEvmPayment(payload);
      } else if (payload.network === "solana") {
        return await this.verifySolanaPayment(payload);
      } else if (casper) {
        return await this.verifyCasperPayment(payload, requirements);
      }

      return { valid: false, reason: "unsupported_network" };
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown_error";
      return { valid: false, reason: `verification_error: ${message}` };
    }
  }

  /**
   * Verify an EVM (Base) payment
   */
  private async verifyEvmPayment(payload: PaymentPayload): Promise<VerifyResult> {
    const { authorization, signature } = payload.payload;
    const { from, to, value, validAfter, validBefore, nonce } = authorization;

    try {
      // The fields are signed as typed data, so they have to parse exactly as
      // the contract will read them.
      if (!isAddress(from, { strict: false }) || !isAddress(to, { strict: false })) {
        return { valid: false, reason: "invalid_address" };
      }
      if (!isUint256(value) || BigInt(value) === 0n) {
        return { valid: false, reason: "invalid_value" };
      }
      const after = validAfter || "0";
      // 78 digits can exceed a uint256, which made the typed-data encoding
      // throw below, where a throw is taken for an RPC outage.
      if (!isUint256(after) || !isUint256(validBefore)) {
        return { valid: false, reason: "invalid_validity_window" };
      }
      if (!BYTES32.test(nonce)) {
        return { valid: false, reason: "invalid_nonce" };
      }

      // The contract reads both bounds as unix seconds and accepts only
      // validAfter < block time < validBefore. The shared check above guesses
      // that a large number is milliseconds, so validAfter "1700000000000"
      // passed it while the contract read it as a time thousands of years
      // away, and the payment verified but could never settle.
      const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
      if (BigInt(after) > nowSeconds) {
        return { valid: false, reason: "authorization_not_yet_valid" };
      }
      if (BigInt(validBefore) <= nowSeconds) {
        return { valid: false, reason: "authorization_expired" };
      }

      if (!/^0x[0-9a-fA-F]+$/.test(signature)) {
        return { valid: false, reason: "invalid_signature_format" };
      }

      // The signature has to be the payer's over exactly these fields.
      // Checking its length only let any 130 hex characters through, so a
      // forged payment verified and its settlement reverted on the
      // facilitator's gas. verifyTypedData also accepts ERC-1271 smart-wallet
      // signatures, which USDC's bytes-signature overload settles.
      const signedByPayer = await this.client.verifyTypedData({
        address: from as `0x${string}`,
        domain: USDC_BASE_DOMAIN,
        types: TRANSFER_WITH_AUTHORIZATION_TYPES,
        primaryType: "TransferWithAuthorization",
        message: {
          from: from as `0x${string}`,
          to: to as `0x${string}`,
          value: BigInt(value),
          validAfter: BigInt(after),
          validBefore: BigInt(validBefore),
          nonce: nonce as `0x${string}`,
        },
        signature: signature as `0x${string}`,
      });

      if (!signedByPayer) {
        return { valid: false, reason: "invalid_signature" };
      }

      // The contract is the authority on whether the nonce is spent. The
      // in-memory replay guard is lost on restart, is not shared between
      // instances and forgets after its TTL, while the authorization can stay
      // valid far longer.
      const nonceSpent = await this.client.readContract({
        address: USDC_BASE,
        abi: EIP3009_ABI,
        functionName: "authorizationState",
        args: [from as `0x${string}`, nonce as `0x${string}`],
      });

      if (nonceSpent) {
        return { valid: false, reason: "nonce_already_used" };
      }

      // Check USDC balance of the payer
      const balance = await this.client.readContract({
        address: USDC_BASE,
        abi: EIP3009_ABI,
        functionName: "balanceOf",
        args: [from as `0x${string}`],
      });

      const requiredAmount = BigInt(value);

      if (balance < requiredAmount) {
        return {
          valid: false,
          reason: `insufficient_balance: has ${formatUnits(balance, 6)} USDC, needs ${formatUnits(requiredAmount, 6)} USDC`,
        };
      }

      // Kept as a cheap backstop; the signature itself was verified above
      if (!signature || signature.length < 130) {
        return { valid: false, reason: "invalid_signature_format" };
      }

      // The nonce is marked when settlement is attempted, not here: a verify
      // that burned it would make an ordinary verify-then-settle flow, or a
      // retry after a pre-broadcast failure, impossible.
      return { valid: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown_error";
      // The inputs were checked above and a bad signature returns false, so
      // what throws here is the RPC: an outage, not a bad payment.
      return { valid: false, reason: `evm_verification_error: ${message}`, retryable: true };
    }
  }

  /**
   * Verify a Solana payment
   *
   * The payload's signature field carries the payer's signed transaction,
   * base64. It has to be a single USDC TransferChecked from the payer, for
   * exactly the authorized amount, into a token account the payee owns, and it
   * has to pass simulation. The authorization's nonce is the transaction id.
   */
  private async verifySolanaPayment(payload: PaymentPayload): Promise<VerifyResult> {
    const { authorization, signature: transaction } = payload.payload;

    try {
      const { transfer } = checkPaymentTransaction(transaction, authorization, this.solanaMint);
      await checkDestination(this.solanaRpc, transfer.destination, authorization.to, this.solanaMint);
      await simulatePayment(this.solanaRpc, transaction);
      return { valid: true };
    } catch (error) {
      if (error instanceof SolanaPaymentError) {
        return { valid: false, reason: error.message };
      }
      const message = error instanceof Error ? error.message : "unknown_error";
      // Every check of the payment itself throws SolanaPaymentError, so this
      // is the RPC failing, not the payment.
      return { valid: false, reason: `solana_verification_error: ${message}`, retryable: true };
    }
  }

  /**
   * Verify a Casper payment
   *
   * Hydra checks the payload's shape (hex, the signature's algorithm tag,
   * addresses, whole motes) and asks the Casper facilitator, which verifies
   * the EIP-712 signature against the requirements. The requirements are
   * mandatory: without them the facilitator would only be checking the payer's
   * own numbers.
   */
  private async verifyCasperPayment(
    payload: PaymentPayload,
    requirements: PaymentRequirements | undefined,
  ): Promise<VerifyResult> {
    if (!requirements) {
      return { valid: false, reason: "missing_payment_requirements" };
    }
    if (!this.casper) {
      return { valid: false, reason: "casper_not_configured" };
    }
    // The nonce is marked at settle time, as for every other network.
    return this.casper.verify(payload, requirements);
  }
}
