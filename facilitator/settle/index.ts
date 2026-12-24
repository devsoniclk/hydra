/**
 * Settle module - routes settlements to the appropriate chain settler
 */

import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResult,
  SettlementStatus,
} from "../types.js";
import { BaseSettler, type BaseSettlerOptions } from "./base.js";
import { SolanaSettler, type SolanaSettlerOptions } from "./solana.js";
import {
  CasperFacilitator,
  isCasperNetwork,
  resolveCasperFacilitator,
  type CasperFacilitatorOptions,
} from "./casper.js";

export interface SettleModuleOptions {
  /** Base/EVM settler options */
  base?: BaseSettlerOptions;
  /** Solana settler options */
  solana?: SolanaSettlerOptions;
  /**
   * Casper facilitator options. Casper settlement is off unless a facilitator
   * URL is given here or in CASPER_FACILITATOR_URL.
   */
  casper?: CasperFacilitatorOptions;
  /** Default RPC URL */
  rpcUrl?: string;
  /** Settler private key */
  settlerKey?: string;
  /** How long to wait for a receipt before reporting the transfer as pending */
  receiptTimeoutMs?: number;
}

export { BaseSettler } from "./base.js";
export { SolanaSettler, DEFAULT_SOLANA_RPC_URL } from "./solana.js";
export {
  CasperFacilitator,
  resolveCasperFacilitator,
  isCasperNetwork,
  parseMotes,
  csprToMotes,
  motesToCspr,
  CASPER_MAINNET,
  CASPER_TESTNET,
  CASPER_NETWORKS,
  WCSPR_DECIMALS,
} from "./casper.js";

export class SettleModule {
  private baseSettler: BaseSettler | null = null;
  private solanaSettler: SolanaSettler | null = null;
  private casperSettler: CasperFacilitator | null = null;

  constructor(options: SettleModuleOptions = {}) {
    const rpcUrl = options.rpcUrl ?? process.env.RPC_URL ?? "https://mainnet.base.org";
    const settlerKey = options.settlerKey ?? process.env.SETTLER_KEY;

    // Initialize Base settler if key is available
    if (options.base || settlerKey) {
      // Spread first so the rest of the Base options, such as injected
      // clients, reach the settler instead of being dropped.
      this.baseSettler = new BaseSettler({
        ...options.base,
        rpcUrl: options.base?.rpcUrl ?? rpcUrl,
        privateKey: options.base?.privateKey ?? settlerKey!,
        receiptTimeoutMs: options.receiptTimeoutMs ?? options.base?.receiptTimeoutMs,
      });
    }

    // Initialize the Solana settler when an RPC is configured. The payer signs
    // and pays the fee, so no settlement key is needed.
    const solanaRpcUrl = options.solana?.rpcUrl ?? process.env.SOLANA_RPC_URL;
    if (options.solana || solanaRpcUrl) {
      this.solanaSettler = new SolanaSettler({
        ...options.solana,
        rpcUrl: solanaRpcUrl,
        confirmTimeoutMs: options.solana?.confirmTimeoutMs ?? options.receiptTimeoutMs,
      });
    }

    // Casper settles through the Casper x402 facilitator the operator names.
    // With none configured it stays off: nothing is forwarded to a third party.
    this.casperSettler = resolveCasperFacilitator({
      timeoutMs: options.receiptTimeoutMs,
      ...options.casper,
    });
  }

  /**
   * Settle a payment, routing to the appropriate chain
   *
   * Casper needs the resource server's requirements and refuses without them;
   * Base and Solana settle from the payload.
   */
  async settle(payload: PaymentPayload, requirements?: PaymentRequirements): Promise<SettleResult> {
    if (isCasperNetwork(payload.network)) {
      if (!this.casperSettler) {
        return { success: false, error: "casper_settler_not_configured" };
      }
      return this.casperSettler.settle(payload, requirements);
    }

    switch (payload.network) {
      case "base":
        if (!this.baseSettler) {
          return notBroadcast("base_settler_not_configured");
        }
        return this.baseSettler.settle(payload);

      case "solana":
        if (!this.solanaSettler) {
          return notBroadcast("solana_settler_not_configured");
        }
        return this.solanaSettler.settle(payload);

      default:
        return notBroadcast(`unsupported_network: ${payload.network}`);
    }
  }

  /**
   * Check a hash this facilitator already broadcast, without waiting for it
   *
   * Returns undefined for networks that cannot look a hash up, which leaves the
   * original result in place.
   */
  async checkSettlement(
    network: string,
    txHash: string,
  ): Promise<SettlementStatus | undefined> {
    if (network === "base" && this.baseSettler) {
      return this.baseSettler.checkSettlement(txHash);
    }
    if (network === "solana" && this.solanaSettler) {
      return this.solanaSettler.checkSettlement(txHash);
    }
    return undefined;
  }
}

/**
 * A payment this module refused before sending anything
 *
 * Without an outcome, /settle answered a facilitator running without a
 * settler with a bare 500, which the failover client reads as a transfer that
 * may have been broadcast, so it stopped instead of trying the next
 * facilitator, and /settle recorded the nonce as spent.
 */
function notBroadcast(error: string): SettleResult {
  return {
    success: false,
    error,
    outcome: "not_broadcast",
    mayHaveBroadcast: false,
    retryable: true,
  };
}
