import { describe, it, expect } from "vitest";
import { type PublicClient, createWalletClient, custom } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { BaseSettler, type BaseWalletClient } from "../facilitator/settle/base.js";
import { SettleModule } from "../facilitator/settle/index.js";
import { SettleEndpoint } from "../facilitator/settle-endpoint.js";
import { ReceiptGenerator } from "../facilitator/receipts.js";
import { createApp, parseSettlerKey } from "../facilitator/server.js";
import { VerifyModule } from "../facilitator/verify.js";
import type {
  PaymentPayload,
  SettleResult,
  SettlementStatus,
  VerifyResult,
} from "../facilitator/types.js";

const HASH = "0x" + "ab".repeat(32);
const PRIVATE_KEY = ("0x" + "11".repeat(32)) as `0x${string}`;

const payment: PaymentPayload = {
  x402Version: 1,
  scheme: "exact",
  network: "base",
  payload: {
    signature: "0x" + "a".repeat(130),
    authorization: {
      from: "0x1234567890abcdef1234567890abcdef12345678",
      to: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
      value: "1000000",
      validAfter: String(Math.floor(Date.now() / 1000) - 60),
      validBefore: String(Math.floor(Date.now() / 1000) + 300),
      nonce: "0x" + "00".repeat(31) + "01",
    },
  },
};

interface SettlerStubs {
  writeContract?: () => Promise<string>;
  waitForTransactionReceipt?: () => Promise<{ status: string; blockNumber: bigint }>;
  getTransactionReceipt?: () => Promise<{ status: string; blockNumber: bigint }>;
}

function settlerWith(stubs: SettlerStubs): BaseSettler {
  const walletClient = {
    writeContract: stubs.writeContract ?? (async () => HASH),
  } as unknown as BaseWalletClient;

  const publicClient = {
    waitForTransactionReceipt:
      stubs.waitForTransactionReceipt ??
      (async () => ({ status: "success", blockNumber: 42n })),
    getTransactionReceipt:
      stubs.getTransactionReceipt ??
      (async () => ({ status: "success", blockNumber: 42n })),
  } as unknown as PublicClient;

  return new BaseSettler({
    privateKey: PRIVATE_KEY,
    walletClient,
    publicClient,
    receiptTimeoutMs: 25,
  });
}

describe("BaseSettler settlement outcome", () => {
  it("keeps the transaction hash when the receipt wait times out", async () => {
    const settler = settlerWith({
      waitForTransactionReceipt: async () => {
        throw new Error("Timed out while waiting for transaction to be confirmed.");
      },
    });

    const result = await settler.settle(payment);

    expect(result.success).toBe(false);
    expect(result.txHash).toBe(HASH);
    expect(result.outcome).toBe("pending");
    expect(result.mayHaveBroadcast).toBe(true);
    expect(result.retryable).toBe(false);
    expect(result.error).toContain(HASH);
  });

  it("keeps the hash of a transfer that reverted and marks it unretryable", async () => {
    const settler = settlerWith({
      waitForTransactionReceipt: async () => ({ status: "reverted", blockNumber: 9n }),
    });

    const result = await settler.settle(payment);

    expect(result.success).toBe(false);
    expect(result.txHash).toBe(HASH);
    expect(result.outcome).toBe("reverted");
    expect(result.retryable).toBe(false);
  });

  it("marks a submission the node rejected as safe to retry", async () => {
    const settler = settlerWith({
      writeContract: async () => {
        throw new Error("insufficient funds for gas * price + value");
      },
    });

    const result = await settler.settle(payment);

    expect(result.success).toBe(false);
    expect(result.txHash).toBeUndefined();
    expect(result.outcome).toBe("not_broadcast");
    expect(result.mayHaveBroadcast).toBe(false);
    expect(result.retryable).toBe(true);
  });

  it("does not treat a submission rejected as already known as safe to retry", async () => {
    const settler = settlerWith({
      writeContract: async () => {
        throw new Error("nonce too low: next nonce 42, tx nonce 41");
      },
    });

    const result = await settler.settle(payment);

    expect(result.success).toBe(false);
    expect(result.outcome).toBe("unknown");
    expect(result.mayHaveBroadcast).toBe(true);
    expect(result.retryable).toBe(false);
  });

  it("does not treat a transport failure during submission as safe to retry", async () => {
    const settler = settlerWith({
      writeContract: async () => {
        const error = new Error(
          "HTTP request failed. URL: https://mainnet.base.org",
        );
        error.name = "HttpRequestError";
        throw error;
      },
    });

    const result = await settler.settle(payment);

    expect(result.success).toBe(false);
    expect(result.outcome).toBe("unknown");
    expect(result.mayHaveBroadcast).toBe(true);
    expect(result.retryable).toBe(false);
  });

  it("reports a confirmed transfer with its hash, block number and proof", async () => {
    const settler = settlerWith({});

    const result = await settler.settle(payment);

    expect(result.success).toBe(true);
    expect(result.txHash).toBe(HASH);
    expect(result.blockNumber).toBe(42n);
    expect(result.outcome).toBe("settled");
    expect(result.proof?.transaction).toBe(HASH);
    expect(result.proof?.amount).toBe("1000000");
  });

  it("finds a hash this settler broadcast once its receipt exists", async () => {
    const settler = settlerWith({
      getTransactionReceipt: async () => ({ status: "success", blockNumber: 77n }),
    });

    const status = await settler.checkSettlement(HASH);

    expect(status.outcome).toBe("settled");
    expect(status.blockNumber).toBe(77n);
  });
});

describe("SettleModule", () => {
  it("passes the Base options it is given on to the settler", async () => {
    let writes = 0;
    const module = new SettleModule({
      base: {
        privateKey: PRIVATE_KEY,
        // Nothing listens here: reaching it means the injected clients were ignored
        rpcUrl: "http://127.0.0.1:1",
        walletClient: {
          writeContract: async () => {
            writes++;
            return HASH;
          },
        } as unknown as BaseWalletClient,
        publicClient: {
          waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 5n }),
        } as unknown as PublicClient,
      },
    });

    const result = await module.settle(payment);

    expect(writes).toBe(1);
    expect(result.success).toBe(true);
    expect(result.txHash).toBe(HASH);
  });
});

interface EndpointStubs {
  verify?: (payload: PaymentPayload) => Promise<VerifyResult>;
  settle?: (payload: PaymentPayload) => Promise<SettleResult>;
  checkSettlement?: (
    network: string,
    txHash: string,
  ) => Promise<SettlementStatus | undefined>;
}

function endpointWith(stubs: EndpointStubs) {
  const calls = { settle: 0, verify: 0 };
  const marked: string[] = [];

  const settleModule = {
    async settle(payload: PaymentPayload): Promise<SettleResult> {
      calls.settle++;
      if (stubs.settle) return stubs.settle(payload);
      return { success: true, txHash: "0xabc", blockNumber: 7n, outcome: "settled" };
    },
    checkSettlement: stubs.checkSettlement,
  };

  const verifyModule = {
    async verifyPayment(payload: PaymentPayload): Promise<VerifyResult> {
      calls.verify++;
      if (stubs.verify) return stubs.verify(payload);
      return { valid: true };
    },
  };

  const endpoint = new SettleEndpoint({
    verifyModule,
    settleModule,
    receiptGenerator: new ReceiptGenerator(),
    replayGuard: { markNonceUsed: (nonce: string) => marked.push(nonce) },
  });

  return { endpoint, calls, verifyModule, marked };
}

const pendingResult: SettleResult = {
  success: false,
  txHash: "0xdeadbeef",
  error: "base_settlement_pending: 0xdeadbeef was broadcast but confirmation was not observed",
  outcome: "pending",
  mayHaveBroadcast: true,
  retryable: false,
};

describe("SettleEndpoint", () => {
  it("answers 202 with the hash for a transfer that is not confirmed yet", async () => {
    const { endpoint } = endpointWith({ settle: async () => pendingResult });

    const response = await endpoint.handle({ paymentPayload: payment });

    expect(response.status).toBe(202);
    expect(response.body.txHash).toBe("0xdeadbeef");
    expect(response.body.outcome).toBe("pending");
    expect(response.body.success).toBe(false);
    expect(response.header).toBeUndefined();
  });

  it("does not settle the same authorization twice", async () => {
    const { endpoint, calls } = endpointWith({ settle: async () => pendingResult });

    const first = await endpoint.handle({ paymentPayload: payment });
    const second = await endpoint.handle({ paymentPayload: payment });

    expect(calls.settle).toBe(1);
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body.txHash).toBe(first.body.txHash);
  });

  it("does not broadcast twice when the same authorization arrives concurrently", async () => {
    let release: (r: SettleResult) => void = () => {};
    const { endpoint, calls } = endpointWith({
      settle: () => new Promise<SettleResult>((resolve) => (release = resolve)),
    });

    const first = endpoint.handle({ paymentPayload: payment });
    const second = endpoint.handle({ paymentPayload: payment });
    await new Promise((r) => setTimeout(r, 0));
    release({ success: true, txHash: "0xabc", blockNumber: 7n, outcome: "settled" });

    const [a, b] = await Promise.all([first, second]);
    expect(calls.settle).toBe(1);
    expect(calls.verify).toBe(1);
    expect(a.status).toBe(200);
    expect(b.body.txHash).toBe(a.body.txHash);
  });

  it("does not hand a settled payment to a server it does not pay", async () => {
    const { endpoint, calls } = endpointWith({});
    const requirements = {
      scheme: "exact" as const,
      network: "base",
      maxAmountRequired: "1000000",
      payTo: payment.payload.authorization.to,
    };

    const first = await endpoint.handle({ paymentPayload: payment, paymentRequirements: requirements });
    expect(first.status).toBe(200);

    const otherPayee = await endpoint.handle({
      paymentPayload: payment,
      paymentRequirements: { ...requirements, payTo: "0x9999999999999999999999999999999999999999" },
    });
    expect(otherPayee.status).toBe(402);
    expect(otherPayee.body.error).toBe("verification_failed: recipient_mismatch");
    expect(otherPayee.header).toBeUndefined();

    const higherPrice = await endpoint.handle({
      paymentPayload: payment,
      paymentRequirements: { ...requirements, maxAmountRequired: "5000000" },
    });
    expect(higherPrice.status).toBe(402);
    expect(higherPrice.body.error).toBe("verification_failed: insufficient_amount");

    const sameServer = await endpoint.handle({ paymentPayload: payment, paymentRequirements: requirements });
    expect(sameServer.status).toBe(200);
    expect(calls.settle).toBe(1);
  });

  it("checks the requirements of a repeat that arrives while the first is settling", async () => {
    let release: (r: SettleResult) => void = () => {};
    const { endpoint, calls } = endpointWith({
      settle: () => new Promise<SettleResult>((resolve) => (release = resolve)),
    });

    const first = endpoint.handle({ paymentPayload: payment });
    const second = endpoint.handle({
      paymentPayload: payment,
      paymentRequirements: {
        scheme: "exact",
        network: "base",
        maxAmountRequired: "1000000",
        payTo: "0x9999999999999999999999999999999999999999",
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    release({ success: true, txHash: "0xabc", blockNumber: 7n, outcome: "settled" });

    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(402);
    expect(b.body.error).toBe("verification_failed: recipient_mismatch");
    expect(calls.settle).toBe(1);
  });

  it("forgets expired settlements instead of keeping every one in memory", async () => {
    let clock = 0;
    let settles = 0;
    const endpoint = new SettleEndpoint({
      verifyModule: { verifyPayment: async () => ({ valid: true }) },
      settleModule: {
        settle: async () => {
          settles++;
          return { success: true, txHash: `0x${settles}`, outcome: "settled" };
        },
      },
      receiptGenerator: new ReceiptGenerator(),
      recordTtlMs: 1000,
      now: () => clock,
    });
    const withNonce = (n: number): PaymentPayload => ({
      ...payment,
      payload: {
        ...payment.payload,
        authorization: {
          ...payment.payload.authorization,
          nonce: "0x" + n.toString(16).padStart(64, "0"),
        },
      },
    });

    for (let n = 1; n <= 50; n++) {
      await endpoint.handle({ paymentPayload: withNonce(n) });
      clock += 100;
    }

    // Only the payments settled in the last second are still remembered
    const records = (endpoint as unknown as { records: Map<string, unknown> }).records;
    expect(records.size).toBe(10);

    // and a recent one is still answered from its record
    const repeat = await endpoint.handle({ paymentPayload: withNonce(50) });
    expect(repeat.body.txHash).toBe("0x50");
    expect(settles).toBe(50);
  });

  it("re-checks a pending transfer and reports it settled once it lands", async () => {
    const { endpoint, calls } = endpointWith({
      settle: async () => pendingResult,
      checkSettlement: async () => ({ outcome: "settled", blockNumber: 91n }),
    });

    const first = await endpoint.handle({ paymentPayload: payment });
    const second = await endpoint.handle({ paymentPayload: payment });

    expect(first.status).toBe(202);
    expect(calls.settle).toBe(1);
    expect(second.status).toBe(200);
    expect(second.body.success).toBe(true);
    expect(second.body.txHash).toBe("0xdeadbeef");
    expect(second.body.blockNumber).toBe("91");
    expect(second.header).toBeTruthy();
  });

  it("puts the block number on the wire as a string, not a bigint", async () => {
    const { endpoint } = endpointWith({
      settle: async () => ({
        success: true,
        txHash: "0xfeed",
        blockNumber: 11n,
        proof: {
          transaction: "0xfeed",
          network: "base",
          payer: payment.payload.authorization.from,
          payee: payment.payload.authorization.to,
          amount: "1000000",
          timestamp: 1700000000,
        },
        outcome: "settled",
      }),
    });

    const response = await endpoint.handle({ paymentPayload: payment });

    expect(response.status).toBe(200);
    expect(response.body.blockNumber).toBe("11");
    expect(() => JSON.stringify(response.body)).not.toThrow();
  });

  it("marks the nonce spent once a transfer may have been broadcast", async () => {
    const pending = endpointWith({ settle: async () => pendingResult });
    await pending.endpoint.handle({ paymentPayload: payment });
    expect(pending.marked).toEqual([payment.payload.authorization.nonce]);

    const failed = endpointWith({
      settle: async () => ({
        success: false,
        error: "base_settlement_error: insufficient funds for gas",
        outcome: "not_broadcast",
        mayHaveBroadcast: false,
        retryable: true,
      }),
    });
    await failed.endpoint.handle({ paymentPayload: payment });
    expect(failed.marked).toEqual([]);
  });

  it("answers a repeat of an unknown outcome with that outcome, not a rejection", async () => {
    const spent = new Set<string>();
    const { endpoint, calls } = endpointWith({
      // As VerifyModule does once the nonce has been marked
      verify: async (payload) =>
        spent.has(payload.payload.authorization.nonce)
          ? { valid: false, reason: "nonce_already_used" }
          : { valid: true },
      settle: async (payload) => {
        spent.add(payload.payload.authorization.nonce);
        return {
          success: false,
          error: "base_settlement_error: HTTP request failed",
          outcome: "unknown",
          mayHaveBroadcast: true,
          retryable: false,
        };
      },
    });

    const first = await endpoint.handle({ paymentPayload: payment });
    const again = await endpoint.handle({ paymentPayload: structuredClone(payment) });

    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    expect(again.body.outcome).toBe("unknown");
    expect(again.body.mayHaveBroadcast).toBe(true);
    expect(again.body.repeat).toBe(true);
    expect(calls.settle).toBe(1);
  });

  it("does not answer a different payment that reuses the nonce", async () => {
    let verifyCalls = 0;
    const { endpoint, calls } = endpointWith({
      settle: async () => pendingResult,
      verify: async () => {
        verifyCalls++;
        return verifyCalls === 1
          ? { valid: true }
          : { valid: false, reason: "nonce_already_used" };
      },
    });

    const first = await endpoint.handle({ paymentPayload: payment });
    expect(first.status).toBe(202);

    const conflicting: PaymentPayload = {
      ...payment,
      payload: {
        ...payment.payload,
        authorization: {
          ...payment.payload.authorization,
          to: "0x9999999999999999999999999999999999999999",
        },
      },
    };

    const second = await endpoint.handle({ paymentPayload: conflicting });

    expect(second.status).toBe(402);
    expect(calls.settle).toBe(1);
  });

  it("answers 503 and retryable when the payment could not be checked", async () => {
    const { endpoint, calls, marked } = endpointWith({
      verify: async () => ({
        valid: false,
        reason: "evm_verification_error: HTTP request failed",
        retryable: true,
      }),
    });

    const response = await endpoint.handle({ paymentPayload: payment });

    expect(response.status).toBe(503);
    expect(response.body.outcome).toBe("not_broadcast");
    expect(response.body.retryable).toBe(true);
    expect(String(response.body.error)).not.toContain("verification_failed");
    expect(calls.settle).toBe(0);
    expect(marked).toEqual([]);
  });

  it("rejects a payer that is not text with 402 instead of throwing", async () => {
    let settles = 0;
    const endpoint = new SettleEndpoint({
      verifyModule: new VerifyModule({ client: {} as PublicClient }),
      settleModule: {
        settle: async () => {
          settles++;
          return { success: true, txHash: HASH, outcome: "settled" };
        },
      },
      receiptGenerator: new ReceiptGenerator(),
    });
    const malformed = {
      ...payment,
      payload: {
        ...payment.payload,
        authorization: { ...payment.payload.authorization, from: 12345 },
      },
    } as unknown as PaymentPayload;

    const response = await endpoint.handle({ paymentPayload: malformed });

    expect(response.status).toBe(402);
    expect(response.body.error).toBe("verification_failed: invalid_authorization");
    expect(settles).toBe(0);
  });

  it("rejects a payload that fails verification without settling it", async () => {
    const { endpoint, calls } = endpointWith({
      verify: async () => ({ valid: false, reason: "nonce_already_used" }),
    });

    const response = await endpoint.handle({ paymentPayload: payment });

    expect(response.status).toBe(402);
    expect(response.body.error).toContain("verification_failed");
    expect(calls.settle).toBe(0);
  });

  it("keeps a pre-broadcast failure a 500 and says it is retryable", async () => {
    const { endpoint } = endpointWith({
      settle: async () => ({
        success: false,
        error: "base_settler_not_configured",
        outcome: "not_broadcast",
        retryable: true,
      }),
    });

    const response = await endpoint.handle({ paymentPayload: payment });

    expect(response.status).toBe(500);
    expect(response.body.retryable).toBe(true);
  });

  it("answers 400 when the request has no payment payload", async () => {
    const { endpoint, calls } = endpointWith({});

    const response = await endpoint.handle({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBe("missing_payment_payload");
    expect(calls.verify).toBe(0);
  });
});

describe("SETTLER_KEY", () => {
  it("accepts an empty key and a 32-byte hex key", () => {
    expect(parseSettlerKey("")).toBe("");
    const key = "0x" + "11".repeat(32);
    expect(parseSettlerKey(key)).toBe(key);
  });

  it("rejects a placeholder instead of crashing inside viem", () => {
    expect(() => parseSettlerKey("0x...")).toThrow(/32-byte hex private key/);
  });
});

describe("POST /settle", () => {
  it("answers 200 with a receipt header and a JSON-safe block number", async () => {
    const { endpoint, verifyModule } = endpointWith({
      settle: async () => ({
        success: true,
        txHash: "0xfeed",
        blockNumber: 11n,
        proof: {
          transaction: "0xfeed",
          network: "base",
          payer: payment.payload.authorization.from,
          payee: payment.payload.authorization.to,
          amount: "1000000",
          timestamp: 1700000000,
        },
        outcome: "settled",
      }),
    });

    const app = createApp({
      verifyModule,
      settleEndpoint: endpoint,
      receiptGenerator: new ReceiptGenerator(),
    });

    const response = await app.fetch(
      new Request("http://hydra.test/settle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentPayload: payment }),
      }),
    );

    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.txHash).toBe("0xfeed");
    expect(body.blockNumber).toBe("11");

    const header = response.headers.get("X-PAYMENT-RESPONSE");
    expect(header).toBeTruthy();
    expect(new ReceiptGenerator().decodeHeader(header!).transaction).toBe("0xfeed");
  });

  it("names the scheme of the payment in the receipt", async () => {
    const upto: PaymentPayload = { ...payment, scheme: "upto" };
    const { endpoint } = endpointWith({
      settle: async () => ({
        success: true,
        txHash: "0xfeed",
        proof: {
          transaction: "0xfeed",
          network: "base",
          payer: upto.payload.authorization.from,
          payee: upto.payload.authorization.to,
          amount: "1000000",
          timestamp: 1700000000,
        },
        outcome: "settled",
      }),
    });

    const response = await endpoint.handle({ paymentPayload: upto });

    expect(response.status).toBe(200);
    expect(new ReceiptGenerator().decodeHeader(response.header!).scheme).toBe("upto");
  });
});

describe("BaseSettler with viem's own submission errors", () => {
  /**
   * A real wallet client over a scripted node, so the error reaching the
   * settler is wrapped exactly as viem wraps it in production.
   */
  function settlerOverNode(node: {
    estimateGas?: () => unknown;
    sendRawTransaction?: () => unknown;
  }): BaseSettler {
    const provider = {
      async request({ method }: { method: string }) {
        switch (method) {
          case "eth_chainId":
            return "0x2105";
          case "eth_estimateGas":
            return node.estimateGas ? node.estimateGas() : "0x5208";
          case "eth_getTransactionCount":
            return "0x1";
          case "eth_getBlockByNumber":
            return { baseFeePerGas: "0x1", number: "0x1" };
          case "eth_maxPriorityFeePerGas":
            return "0x1";
          case "eth_sendRawTransaction":
            return node.sendRawTransaction ? node.sendRawTransaction() : HASH;
          default:
            throw new Error(`unexpected call: ${method}`);
        }
      },
    };
    const walletClient = createWalletClient({
      account: privateKeyToAccount(PRIVATE_KEY),
      chain: base,
      transport: custom(provider, { retryCount: 0 }),
    }) as unknown as BaseWalletClient;

    return new BaseSettler({
      privateKey: PRIVATE_KEY,
      walletClient,
      publicClient: {} as PublicClient,
      receiptTimeoutMs: 25,
    });
  }

  it("treats a revert during gas estimation as never broadcast", async () => {
    const settler = settlerOverNode({
      estimateGas: () => {
        const error = new Error("execution reverted: FiatTokenV2: authorization is expired");
        (error as Error & { code: number }).code = 3;
        throw error;
      },
    });

    const result = await settler.settle(payment);

    expect(result.success).toBe(false);
    expect(result.txHash).toBeUndefined();
    expect(result.outcome).toBe("not_broadcast");
    expect(result.mayHaveBroadcast).toBe(false);
    expect(result.retryable).toBe(true);
  });

  it("treats a revert with no reason during gas estimation as never broadcast", async () => {
    const settler = settlerOverNode({
      estimateGas: () => {
        const error = new Error("execution reverted");
        (error as Error & { code: number }).code = -32000;
        throw error;
      },
    });

    const result = await settler.settle(payment);

    expect(result.outcome).toBe("not_broadcast");
    expect(result.retryable).toBe(true);
  });

  it("still treats a node refusing the broadcast itself as possibly sent", async () => {
    const settler = settlerOverNode({
      sendRawTransaction: () => {
        const error = new Error("already known");
        (error as Error & { code: number }).code = -32000;
        throw error;
      },
    });

    const result = await settler.settle(payment);

    expect(result.outcome).toBe("unknown");
    expect(result.mayHaveBroadcast).toBe(true);
    expect(result.retryable).toBe(false);
  });
});
