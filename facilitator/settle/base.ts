/**
 * Base/EVM USDC settlement via EIP-3009 transferWithAuthorization
 */

import {
  type WalletClient,
  type HttpTransport,
  createWalletClient,
  createPublicClient,
  http,
  type PublicClient,
  type Hash,
} from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type {
  PaymentPayload,
  SettleResult,
  AcceptanceProof,
  SettlementStatus,
} from "../types.js";

/** USDC contract address on Base */
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

/** EIP-3009 ABI */
const EIP3009_ABI = [
  {
    name: "transferWithAuthorization",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

/**
 * A wallet client that already knows which chain it settles on
 *
 * writeContract only accepts a call without a per-call chain when the client is
 * bound to one, which is what makes the transaction go to Base rather than
 * wherever the node defaults to.
 */
export type BaseWalletClient = WalletClient<HttpTransport, typeof base, PrivateKeyAccount>;

/**
 * Submission errors that prove the transaction never reached the mempool,
 * because the node refused it while simulating or encoding it.
 *
 * Everything else, including a transport failure part-way through
 * eth_sendRawTransaction, may have been broadcast with the hash lost on the way
 * back, so it is reported as unknown rather than inviting a second attempt.
 */
const PROVEN_PRE_BROADCAST_NAME =
  /^(EstimateGasExecutionError|InsufficientFundsError|ChainMismatchError|ChainNotFoundError|AccountNotFoundError|InvalidAddressError|EncodeFunctionDataError|AbiEncodingError|InvalidInputRpcError)$/;

const PROVEN_PRE_BROADCAST_MESSAGE =
  /insufficient funds|exceeds the balance|gas required exceeds|cannot estimate gas|intrinsic gas too low|exceeds block gas limit|invalid sender|invalid argument|no chain was provided|does not match the target chain/i;

/**
 * True when gas estimation failed somewhere under the error
 *
 * writeContract wraps every failure in ContractFunctionExecutionError, so a
 * revert during estimation (an expired authorization, a nonce another
 * facilitator already used, a bad signature) never shows its own name at the
 * top. Estimation runs before the transaction is signed, so an
 * EstimateGasExecutionError anywhere in the cause chain proves nothing was
 * sent. Other names in the chain do not: the node's answer to a broadcast
 * that was already accepted can surface as InvalidInputRpcError too.
 */
function failedInGasEstimation(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if ((current as { name?: unknown }).name === "EstimateGasExecutionError") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** True when the error proves nothing was sent */
function isProvenPreBroadcast(error: unknown, message: string): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof name === "string" && PROVEN_PRE_BROADCAST_NAME.test(name)) return true;
  if (failedInGasEstimation(error)) return true;
  return PROVEN_PRE_BROADCAST_MESSAGE.test(message);
}

export interface BaseSettlerOptions {
  /** EVM RPC URL */
  rpcUrl?: string;
  /** Private key for the settlement wallet */
  privateKey: string;
  /** Recipient address (where USDC is sent) */
  recipientAddress?: string;
  /**
   * How long to wait for a receipt before reporting the transfer as pending.
   * Default 30s. The failover client's settle timeout has to outlast this.
   */
  receiptTimeoutMs?: number;
  /** Injected wallet client, for tests */
  walletClient?: BaseWalletClient;
  /** Injected public client, for tests */
  publicClient?: PublicClient;
}

export class BaseSettler {
  private walletClient: BaseWalletClient;
  private publicClient: PublicClient;
  private account: ReturnType<typeof privateKeyToAccount>;
  private receiptTimeoutMs: number;

  constructor(options: BaseSettlerOptions) {
    this.account = privateKeyToAccount(options.privateKey as `0x${string}`);
    this.receiptTimeoutMs = options.receiptTimeoutMs ?? 30_000;

    this.walletClient =
      options.walletClient ??
      createWalletClient({
        account: this.account,
        chain: base,
        transport: http(options.rpcUrl ?? "https://mainnet.base.org"),
      });

    this.publicClient =
      options.publicClient ??
      (createPublicClient({
        chain: base,
        transport: http(options.rpcUrl ?? "https://mainnet.base.org"),
      }) as PublicClient);
  }

  /**
   * Settle a payment on Base via EIP-3009 transferWithAuthorization
   *
   * Every result after the transaction is submitted carries its hash, including
   * failures: a transfer that is in the mempool or landed is the caller's only
   * handle on the money, and reporting it as a plain error is what makes a
   * caller re-pay for a payment that already went through.
   */
  async settle(payload: PaymentPayload): Promise<SettleResult> {
    const { authorization, signature } = payload.payload;
    const { from, to, value, validAfter, validBefore, nonce } = authorization;

    let hash: Hash;
    try {
      hash = await this.walletClient.writeContract({
        address: USDC_BASE,
        abi: EIP3009_ABI,
        functionName: "transferWithAuthorization",
        args: [
          from as `0x${string}`,
          to as `0x${string}`,
          BigInt(value),
          BigInt(validAfter || "0"),
          BigInt(validBefore),
          nonce as `0x${string}`,
          signature as `0x${string}`,
        ],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "settlement_failed";

      if (isProvenPreBroadcast(error, message)) {
        // The node refused the transaction before it was sent, so the
        // authorization is untouched and the same payment can be retried.
        return {
          success: false,
          error: `base_settlement_error: ${message}`,
          outcome: "not_broadcast",
          mayHaveBroadcast: false,
          retryable: true,
        };
      }

      // Ambiguous: the submission may have reached the mempool and the hash
      // been lost on the way back.
      return {
        success: false,
        error: `base_settlement_error: ${message}`,
        outcome: "unknown",
        mayHaveBroadcast: true,
        retryable: false,
      };
    }

    // From here the transfer is out of this process. Nothing below may drop the
    // hash.
    return this.awaitReceipt(hash, { from, to, value });
  }

  /**
   * Wait for a receipt, keeping the hash whatever the outcome
   */
  private async awaitReceipt(
    hash: Hash,
    parties: { from: string; to: string; value: string },
  ): Promise<SettleResult> {
    try {
      const receipt = await this.publicClient.waitForTransactionReceipt({
        hash,
        confirmations: 1,
        timeout: this.receiptTimeoutMs,
      });

      if (receipt.status === "reverted") {
        return {
          success: false,
          txHash: hash,
          error: `base_settlement_reverted: ${hash} reverted on chain`,
          outcome: "reverted",
          mayHaveBroadcast: true,
          retryable: false,
        };
      }

      const proof: AcceptanceProof = {
        transaction: hash,
        network: "base",
        payer: parties.from,
        payee: parties.to,
        amount: parties.value,
        timestamp: Math.floor(Date.now() / 1000),
      };

      return {
        success: true,
        txHash: hash,
        blockNumber: receipt.blockNumber,
        proof,
        outcome: "settled",
        mayHaveBroadcast: false,
        retryable: false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "confirmation_not_observed";
      return {
        success: false,
        txHash: hash,
        error: `base_settlement_pending: ${hash} was broadcast but confirmation was not observed: ${message}`,
        outcome: "pending",
        mayHaveBroadcast: true,
        retryable: false,
      };
    }
  }

  /**
   * Check a hash this settler already broadcast, without waiting for it
   */
  async checkSettlement(txHash: string): Promise<SettlementStatus> {
    try {
      const receipt = await this.publicClient.getTransactionReceipt({
        hash: txHash as Hash,
      });

      if (receipt.status === "reverted") {
        return { outcome: "reverted", blockNumber: receipt.blockNumber };
      }

      return { outcome: "settled", blockNumber: receipt.blockNumber };
    } catch {
      return { outcome: "pending" };
    }
  }
}
