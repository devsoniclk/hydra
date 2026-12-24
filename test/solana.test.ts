import { describe, it, expect } from "vitest";
import {
  base58Decode,
  base58Encode,
  checkPaymentTransaction,
  decodeTransaction,
  SolanaRpcError,
  USDC_SOLANA_MINT,
} from "../facilitator/solana-tx.js";
import { SolanaSettler } from "../facilitator/settle/solana.js";
import { VerifyModule } from "../facilitator/verify.js";
import type { PaymentPayload } from "../facilitator/types.js";
import { FakeRpc, buildPaymentTx, keypair, tokenAccount } from "./helpers/solana.js";

const payer = keypair();
const payee = keypair();
const destination = keypair().address;

function payment(base64: string, txId: string, overrides: Partial<PaymentPayload["payload"]["authorization"]> = {}): PaymentPayload {
  return {
    x402Version: 1,
    scheme: "exact",
    network: "solana",
    payload: {
      signature: base64,
      authorization: {
        from: payer.address,
        to: payee.address,
        value: "1000000",
        validAfter: "0",
        validBefore: "9999999999",
        nonce: txId,
        ...overrides,
      },
    },
  };
}

function healthyRpc(extra: Record<string, (params: unknown[]) => unknown> = {}) {
  return new FakeRpc({
    getAccountInfo: () => tokenAccount(payee.address),
    simulateTransaction: () => ({ value: { err: null, logs: [] } }),
    ...extra,
  });
}

describe("base58", () => {
  it("matches known Solana encodings", () => {
    expect(base58Encode(new Uint8Array(32))).toBe("11111111111111111111111111111111");
    expect(base58Decode("11111111111111111111111111111111")).toEqual(new Uint8Array(32));
    const bytes = base58Decode(USDC_SOLANA_MINT);
    expect(bytes).toHaveLength(32);
    expect(base58Encode(bytes)).toBe(USDC_SOLANA_MINT);
  });

  it("rejects characters outside the alphabet", () => {
    expect(() => base58Decode("0OIl")).toThrow();
  });
});

describe("checkPaymentTransaction", () => {
  it("accepts a signed USDC transfer that matches the authorization", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n, computeBudget: true });
    const checked = checkPaymentTransaction(tx.base64, {
      from: payer.address,
      value: "1000000",
      nonce: tx.txId,
    });
    expect(checked.txId).toBe(tx.txId);
    expect(checked.transfer.destination).toBe(destination);
    expect(checked.transfer.amount).toBe(1_000_000n);
  });

  it("reads version 0 transactions", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 5n, v0: true });
    expect(decodeTransaction(tx.base64).version).toBe(0);
    expect(() =>
      checkPaymentTransaction(tx.base64, { from: payer.address, value: "5", nonce: tx.txId }),
    ).not.toThrow();
  });

  const reject = (tx: { base64: string; txId: string }, auth: Partial<{ from: string; value: string; nonce: string }>, reason: string) =>
    expect(() =>
      checkPaymentTransaction(tx.base64, {
        from: payer.address,
        value: "1000000",
        nonce: tx.txId,
        ...auth,
      }),
    ).toThrow(reason);

  it("rejects a transaction changed after signing", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n, tamperAmount: 9_000_000n });
    reject(tx, { value: "9000000" }, "invalid_solana_signature");
  });

  it("rejects a signature by someone other than the signer", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n, signWith: keypair() });
    reject(tx, {}, "invalid_solana_signature");
  });

  it("rejects an amount that differs from the authorization", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1n });
    reject(tx, {}, "amount_mismatch");
  });

  it("rejects a payer that differs from the authorization", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    reject(tx, { from: keypair().address }, "payer_mismatch");
  });

  it("rejects a token other than USDC", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n, mint: keypair().address });
    reject(tx, {}, "unsupported_asset");
  });

  it("rejects wrong decimals", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n, decimals: 9 });
    reject(tx, {}, "unsupported_asset");
  });

  it("rejects a nonce other than the transaction id", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    reject(tx, { nonce: "1".repeat(64) }, "nonce_mismatch");
  });

  it("rejects instructions for other programs", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n, extraProgram: keypair().address });
    reject(tx, {}, "unexpected program");
  });

  it("rejects more than one transfer", () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n, doubleTransfer: true });
    reject(tx, {}, "more than one transfer");
  });

  it("rejects text that is not a transaction", () => {
    reject({ base64: "not base64!", txId: "x" }, {}, "invalid_solana_transaction");
    reject({ base64: "AAAA", txId: "x" }, {}, "invalid_solana_transaction");
  });
});

describe("VerifyModule on Solana", () => {
  it("accepts a payment into the payee's USDC account that simulates", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const rpc = healthyRpc();
    const verifier = new VerifyModule({ solanaRpc: rpc });
    const result = await verifier.verifyPayment(payment(tx.base64, tx.txId), {
      scheme: "exact",
      network: "solana",
      maxAmountRequired: "1000000",
      payTo: payee.address,
    });
    expect(result).toEqual({ valid: true });
    expect(rpc.calls.map((c) => c.method)).toEqual(["getAccountInfo", "simulateTransaction"]);
  });

  it("rejects a transfer into an account someone else owns", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const verifier = new VerifyModule({
      solanaRpc: healthyRpc({ getAccountInfo: () => tokenAccount(keypair().address) }),
    });
    const result = await verifier.verifyPayment(payment(tx.base64, tx.txId));
    expect(result).toEqual({ valid: false, reason: "recipient_mismatch" });
  });

  it("rejects a transfer into a missing account", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const verifier = new VerifyModule({
      solanaRpc: healthyRpc({ getAccountInfo: () => ({ value: null }) }),
    });
    const result = await verifier.verifyPayment(payment(tx.base64, tx.txId));
    expect(result).toEqual({ valid: false, reason: "destination_account_missing" });
  });

  it("rejects a payment that fails simulation", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const verifier = new VerifyModule({
      solanaRpc: healthyRpc({
        simulateTransaction: () => ({ value: { err: { InstructionError: [0, { Custom: 1 }] } } }),
      }),
    });
    const result = await verifier.verifyPayment(payment(tx.base64, tx.txId));
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/^simulation_failed/);
  });

  it("marks a check the RPC could not answer as retryable", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const verifier = new VerifyModule({
      solanaRpc: healthyRpc({
        getAccountInfo: () => {
          throw new Error("solana rpc http 503");
        },
      }),
    });
    const result = await verifier.verifyPayment(payment(tx.base64, tx.txId));
    expect(result.valid).toBe(false);
    expect(result.retryable).toBe(true);
  });

  it("no longer accepts any 64 characters as a payment", async () => {
    const verifier = new VerifyModule({ solanaRpc: healthyRpc() });
    const result = await verifier.verifyPayment(payment("A".repeat(64), "nonce"));
    expect(result.valid).toBe(false);
  });
});

describe("SolanaSettler", () => {
  const noSleep = async () => {};

  it("submits the transaction and reports it settled once confirmed", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    let polls = 0;
    const rpc = healthyRpc({
      sendTransaction: () => tx.txId,
      getSignatureStatuses: () => {
        polls++;
        return {
          value: [
            polls < 2
              ? { slot: 10, err: null, confirmationStatus: "processed" }
              : { slot: 12, err: null, confirmationStatus: "confirmed" },
          ],
        };
      },
    });
    const settler = new SolanaSettler({ rpc, sleep: noSleep });
    const result = await settler.settle(payment(tx.base64, tx.txId));

    expect(result.success).toBe(true);
    expect(result.outcome).toBe("settled");
    expect(result.txHash).toBe(tx.txId);
    expect(result.blockNumber).toBe(12n);
    expect(result.proof?.transaction).toBe(tx.txId);
    expect(rpc.calls.find((c) => c.method === "sendTransaction")?.params[0]).toBe(tx.base64);
  });

  it("does not send a payment that fails its checks", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1n });
    const rpc = healthyRpc({ sendTransaction: () => tx.txId });
    const result = await new SolanaSettler({ rpc, sleep: noSleep }).settle(payment(tx.base64, tx.txId));

    expect(result.success).toBe(false);
    expect(result.outcome).toBe("not_broadcast");
    expect(result.retryable).toBe(true);
    expect(rpc.calls.some((c) => c.method === "sendTransaction")).toBe(false);
  });

  it("does not send to an account the payee does not own", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const rpc = healthyRpc({
      getAccountInfo: () => tokenAccount(keypair().address),
      sendTransaction: () => tx.txId,
    });
    const result = await new SolanaSettler({ rpc, sleep: noSleep }).settle(payment(tx.base64, tx.txId));

    expect(result.outcome).toBe("not_broadcast");
    expect(result.error).toContain("recipient_mismatch");
    expect(rpc.calls.some((c) => c.method === "sendTransaction")).toBe(false);
  });

  it("reports a refused send as not broadcast", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const rpc = healthyRpc({
      sendTransaction: () => {
        throw new SolanaRpcError(-32002, "Transaction simulation failed: insufficient funds");
      },
      getSignatureStatuses: () => ({ value: [null] }),
    });
    const result = await new SolanaSettler({ rpc, sleep: noSleep }).settle(payment(tx.base64, tx.txId));

    expect(result.success).toBe(false);
    expect(result.outcome).toBe("not_broadcast");
    expect(result.txHash).toBeUndefined();
  });

  it("treats a refused resend of a landed transaction as settled", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const rpc = healthyRpc({
      sendTransaction: () => {
        throw new SolanaRpcError(-32002, "This transaction has already been processed");
      },
      getSignatureStatuses: () => ({
        value: [{ slot: 99, err: null, confirmationStatus: "finalized" }],
      }),
    });
    const result = await new SolanaSettler({ rpc, sleep: noSleep }).settle(payment(tx.base64, tx.txId));

    expect(result.success).toBe(true);
    expect(result.blockNumber).toBe(99n);
  });

  it("keeps the transaction id when the send's answer is lost", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const rpc = healthyRpc({
      sendTransaction: () => {
        throw new Error("socket hang up");
      },
    });
    const result = await new SolanaSettler({ rpc, sleep: noSleep }).settle(payment(tx.base64, tx.txId));

    expect(result.success).toBe(false);
    expect(result.outcome).toBe("pending");
    expect(result.txHash).toBe(tx.txId);
    expect(result.mayHaveBroadcast).toBe(true);
  });

  it("reports a transaction that failed on chain as reverted", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const rpc = healthyRpc({
      sendTransaction: () => tx.txId,
      getSignatureStatuses: () => ({
        value: [{ slot: 5, err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed" }],
      }),
    });
    const result = await new SolanaSettler({ rpc, sleep: noSleep }).settle(payment(tx.base64, tx.txId));

    expect(result.success).toBe(false);
    expect(result.outcome).toBe("reverted");
    expect(result.txHash).toBe(tx.txId);
  });

  it("reports pending with the id when confirmation is not seen in time", async () => {
    const tx = buildPaymentTx({ payer, destination, amount: 1_000_000n });
    const rpc = healthyRpc({
      sendTransaction: () => tx.txId,
      getSignatureStatuses: () => ({ value: [null] }),
    });
    const result = await new SolanaSettler({ rpc, sleep: noSleep, confirmTimeoutMs: 0 }).settle(
      payment(tx.base64, tx.txId),
    );

    expect(result.outcome).toBe("pending");
    expect(result.txHash).toBe(tx.txId);
  });

  it("checks a submitted transaction without waiting", async () => {
    const statuses: Record<string, unknown> = {
      a: { slot: 1, err: null, confirmationStatus: "finalized" },
      b: { slot: 2, err: { x: 1 }, confirmationStatus: "confirmed" },
      c: null,
    };
    const rpc = new FakeRpc({
      getSignatureStatuses: (params) => ({ value: [statuses[(params[0] as string[])[0]]] }),
    });
    const settler = new SolanaSettler({ rpc });

    expect(await settler.checkSettlement("a")).toEqual({ outcome: "settled", blockNumber: 1n });
    expect(await settler.checkSettlement("b")).toEqual({ outcome: "reverted", blockNumber: 2n });
    expect(await settler.checkSettlement("c")).toEqual({ outcome: "pending" });
  });
});
