/**
 * Solana settlement for x402 payments
 *
 * The payer sends a USDC TransferChecked they have already signed. The
 * facilitator checks it, submits it to the cluster and waits for it to be
 * confirmed. Nothing is signed here, so no settlement key is needed for Solana.
 *
 * Every result after submission carries the transaction id, which is known
 * before sending because it is the payer's signature. A payment that may be on
 * chain is never reported as a plain failure.
 */

import type {
  PaymentPayload,
  SettleResult,
  AcceptanceProof,
  SettlementStatus,
} from "../types.js";
import {
  SolanaRpc,
  SolanaRpcError,
  USDC_SOLANA_MINT,
  checkDestination,
  checkPaymentTransaction,
  getSignatureStatus,
  type SolanaRpcLike,
  type SignatureStatus,
} from "../solana-tx.js";

/** Public mainnet RPC; rate limited, so production should set its own */
export const DEFAULT_SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

export interface SolanaSettlerOptions {
  /** Solana RPC URL */
  rpcUrl?: string;
  /**
   * No longer used: the payer signs and pays the fee, so the facilitator signs
   * nothing on Solana. Accepted so existing configs keep working.
   */
  privateKey?: string;
  /** USDC mint to accept; defaults to mainnet USDC */
  mint?: string;
  /** How long to wait for confirmation before reporting pending. Default 30s. */
  confirmTimeoutMs?: number;
  /** How often to poll for the signature status. Default 1s. */
  pollIntervalMs?: number;
  /** Injected RPC client, for tests */
  rpc?: SolanaRpcLike;
  /** Sleep, for tests */
  sleep?: (ms: number) => Promise<void>;
}

export class SolanaSettler {
  private rpc: SolanaRpcLike;
  private mint: string;
  private confirmTimeoutMs: number;
  private pollIntervalMs: number;
  private sleep: (ms: number) => Promise<void>;

  constructor(options: SolanaSettlerOptions = {}) {
    this.rpc = options.rpc ?? new SolanaRpc(options.rpcUrl ?? DEFAULT_SOLANA_RPC_URL);
    this.mint = options.mint ?? USDC_SOLANA_MINT;
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? 30_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Settle a payment on Solana
   *
   * 1. Check the transaction is the signed USDC transfer the authorization describes
   * 2. Submit it, with the node's own preflight simulation
   * 3. Wait for it to be confirmed, keeping its id whatever happens
   */
  async settle(payload: PaymentPayload): Promise<SettleResult> {
    const { authorization, signature: transaction } = payload.payload;

    let txId: string;
    try {
      const checked = checkPaymentTransaction(transaction, authorization, this.mint);
      txId = checked.txId;
      // Verify checks this too; settle repeats it because SettleModule can be
      // called directly, and the payee is the one thing the bytes cannot show.
      await checkDestination(this.rpc, checked.transfer.destination, authorization.to, this.mint);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid_solana_transaction";
      return notBroadcast(`solana_settlement_error: ${reason}`);
    }

    try {
      await this.rpc.call<string>("sendTransaction", [
        transaction,
        { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" },
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "send_failed";

      if (error instanceof SolanaRpcError) {
        // The node answered and refused it. It may still have seen this exact
        // transaction before (a retry of one that landed), so look before
        // calling it unsent.
        const seen = await this.lookup(txId);
        if (!seen) {
          return notBroadcast(`solana_settlement_error: ${message}`);
        }
        return this.fromStatus(txId, seen, payload) ?? this.awaitConfirmation(txId, payload);
      }

      // The request may have reached the node with the answer lost on the way
      // back. The id is known, so report it rather than invite a second send.
      return {
        success: false,
        txHash: txId,
        error: `solana_settlement_pending: ${txId} may have been sent: ${message}`,
        outcome: "pending",
        mayHaveBroadcast: true,
        retryable: false,
      };
    }

    return this.awaitConfirmation(txId, payload);
  }

  /**
   * Check a transaction this settler already submitted, without waiting
   */
  async checkSettlement(txHash: string): Promise<SettlementStatus> {
    try {
      const status = await getSignatureStatus(this.rpc, txHash, true);
      if (!status) return { outcome: "pending" };
      if (status.err) return { outcome: "reverted", blockNumber: BigInt(status.slot) };
      if (isConfirmed(status)) return { outcome: "settled", blockNumber: BigInt(status.slot) };
      return { outcome: "pending" };
    } catch {
      return { outcome: "pending" };
    }
  }

  private async lookup(txId: string): Promise<SignatureStatus | null> {
    try {
      return await getSignatureStatus(this.rpc, txId, true);
    } catch {
      return null;
    }
  }

  private async awaitConfirmation(txId: string, payload: PaymentPayload): Promise<SettleResult> {
    const deadline = Date.now() + this.confirmTimeoutMs;
    let lastError = "confirmation_not_observed";

    while (true) {
      try {
        const status = await getSignatureStatus(this.rpc, txId);
        const result = status ? this.fromStatus(txId, status, payload) : undefined;
        if (result) return result;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }

      if (Date.now() >= deadline) break;
      await this.sleep(this.pollIntervalMs);
    }

    return {
      success: false,
      txHash: txId,
      error: `solana_settlement_pending: ${txId} was sent but confirmation was not observed: ${lastError}`,
      outcome: "pending",
      mayHaveBroadcast: true,
      retryable: false,
    };
  }

  /** Map a final status onto a result; undefined while it is still processing */
  private fromStatus(
    txId: string,
    status: SignatureStatus,
    payload: PaymentPayload,
  ): SettleResult | undefined {
    if (status.err) {
      return {
        success: false,
        txHash: txId,
        blockNumber: BigInt(status.slot),
        error: `solana_settlement_failed: ${txId} failed on chain: ${JSON.stringify(status.err)}`,
        outcome: "reverted",
        mayHaveBroadcast: true,
        retryable: false,
      };
    }

    if (!isConfirmed(status)) return undefined;

    const { from, to, value } = payload.payload.authorization;
    const proof: AcceptanceProof = {
      transaction: txId,
      network: "solana",
      payer: from,
      payee: to,
      amount: value,
      timestamp: Math.floor(Date.now() / 1000),
    };

    return {
      success: true,
      txHash: txId,
      blockNumber: BigInt(status.slot),
      proof,
      outcome: "settled",
      mayHaveBroadcast: false,
      retryable: false,
    };
  }
}

function isConfirmed(status: SignatureStatus): boolean {
  return status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized";
}

function notBroadcast(error: string): SettleResult {
  return {
    success: false,
    error,
    outcome: "not_broadcast",
    mayHaveBroadcast: false,
    retryable: true,
  };
}
