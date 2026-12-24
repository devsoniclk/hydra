import { describe, it, expect } from "vitest";
import type { PublicClient } from "viem";
import { BatchSettler } from "../facilitator/batch.js";
import { VerifyModule } from "../facilitator/verify.js";
import type { PaymentPayload, SettleResult } from "../facilitator/types.js";

function payment(nonce: string, from = "0x1111111111111111111111111111111111111111"): PaymentPayload {
  return {
    x402Version: 1,
    scheme: "exact",
    network: "base",
    payload: {
      signature: "0xsig",
      authorization: {
        from,
        to: "0x2222222222222222222222222222222222222222",
        value: "1000",
        validAfter: "0",
        validBefore: "9999999999",
        nonce,
      },
    },
  } as PaymentPayload;
}

function setup(options: {
  invalid?: string[];
  settle?: (payload: PaymentPayload) => Promise<SettleResult>;
}) {
  const settled: string[] = [];
  const marked: string[] = [];
  const batch = new BatchSettler({
    batchSize: 100,
    flushIntervalMs: 60_000,
    verifyModule: {
      async verifyPayment(payload) {
        const nonce = payload.payload.authorization.nonce;
        return options.invalid?.includes(nonce)
          ? { valid: false, reason: "invalid_signature" }
          : { valid: true };
      },
    },
    settleModule: {
      async settle(payload) {
        settled.push(payload.payload.authorization.nonce);
        return options.settle
          ? options.settle(payload)
          : { success: true, txHash: `0x${payload.payload.authorization.nonce}`, outcome: "settled" };
      },
    },
    replayGuard: { markNonceUsed: (nonce) => marked.push(nonce) },
  });
  return { batch, settled, marked };
}

describe("BatchSettler", () => {
  it("needs a verify module", () => {
    expect(
      () => new BatchSettler({ settleModule: { settle: async () => ({ success: true }) } } as never),
    ).toThrow(/verifyModule/);
  });

  it("tracks pending payments", async () => {
    const { batch } = setup({});
    await batch.addPayment(payment("a1"));
    await batch.addPayment(payment("a2"));
    expect(batch.pendingCount).toBe(2);
    batch.destroy();
  });

  it("does not settle a payment that fails verification", async () => {
    const { batch, settled, marked } = setup({ invalid: ["bad"] });
    await batch.addPayment(payment("good"));
    await batch.addPayment(payment("bad"));
    const results = await batch.flush();

    expect(settled).toEqual(["good"]);
    expect(marked).toEqual(["good"]);
    expect(results[1]).toMatchObject({
      success: false,
      outcome: "not_broadcast",
      error: "verification_failed: invalid_signature",
    });
    batch.destroy();
  });

  it("says a payment that could not be checked may be retried", async () => {
    const batch = new BatchSettler({
      batchSize: 100,
      flushIntervalMs: 60_000,
      verifyModule: {
        async verifyPayment() {
          return { valid: false, reason: "evm_verification_error: HTTP request failed", retryable: true };
        },
      },
      settleModule: { settle: async () => ({ success: true }) },
    });
    await batch.addPayment(payment("rpc-down"));
    const [result] = await batch.flush();

    expect(result).toMatchObject({ success: false, outcome: "not_broadcast", retryable: true });
    batch.destroy();
  });

  it("queues a malformed payment and reports it as refused instead of throwing", async () => {
    const settled: unknown[] = [];
    const batch = new BatchSettler({
      batchSize: 100,
      flushIntervalMs: 60_000,
      // Hydra's own checks refuse these payloads before any chain call
      verifyModule: new VerifyModule({
        client: {} as PublicClient,
        solanaRpc: { call: async () => { throw new Error("no chain in this test"); } },
      }),
      settleModule: {
        settle: async (p) => {
          settled.push(p);
          return { success: true, txHash: "0xok", outcome: "settled" };
        },
      },
    });

    const numericNonce = payment("x");
    (numericNonce.payload.authorization as unknown as { nonce: unknown }).nonce = 42;
    const objectPayer = payment("y");
    (objectPayer.payload.authorization as unknown as { from: unknown }).from = { address: "0x1" };
    const noAuthorization = { ...payment("z"), payload: { signature: "0xsig" } } as unknown as PaymentPayload;

    await expect(batch.addPayment(numericNonce)).resolves.toBe(0);
    await expect(batch.addPayment(objectPayer)).resolves.toBe(1);
    await expect(batch.addPayment(noAuthorization)).resolves.toBe(2);
    const results = await batch.flush();

    expect(settled).toEqual([]);
    expect(results.map((r) => r.error)).toEqual([
      "verification_failed: invalid_authorization",
      "verification_failed: invalid_authorization",
      "verification_failed: missing_authorization",
    ]);
    expect(results.every((r) => r.outcome === "not_broadcast" && r.retryable === false)).toBe(true);
    batch.destroy();
  });

  it("refuses a second payment with the same nonce in one batch", async () => {
    const { batch } = setup({});
    await batch.addPayment(payment("n1"));
    await expect(batch.addPayment(payment("n1"))).rejects.toThrow("duplicate_nonce_in_batch");
    expect(batch.pendingCount).toBe(1);
    batch.destroy();
  });

  it("keeps the hash and outcome of a transfer that is still pending", async () => {
    const { batch, marked } = setup({
      settle: async () => ({
        success: false,
        txHash: "0xpending",
        outcome: "pending",
        error: "receipt_timeout",
      }),
    });
    await batch.addPayment(payment("p1"));
    const [result] = await batch.flush();

    expect(result).toMatchObject({ success: false, txHash: "0xpending", outcome: "pending" });
    expect(marked).toEqual(["p1"]);
    batch.destroy();
  });

  it("leaves the nonce free when nothing was broadcast", async () => {
    const { batch, marked } = setup({
      settle: async () => ({ success: false, outcome: "not_broadcast", retryable: true, error: "rpc_down" }),
    });
    await batch.addPayment(payment("r1"));
    const [result] = await batch.flush();

    expect(result).toMatchObject({ outcome: "not_broadcast", retryable: true });
    expect(marked).toEqual([]);
    batch.destroy();
  });

  it("treats a settler that throws as possibly sent", async () => {
    const { batch, marked } = setup({
      settle: async () => {
        throw new Error("socket hang up");
      },
    });
    await batch.addPayment(payment("t1"));
    const [result] = await batch.flush();

    expect(result).toMatchObject({ success: false, outcome: "unknown", retryable: false });
    expect(marked).toEqual(["t1"]);
    batch.destroy();
  });

  it("returns results in the order payments were added", async () => {
    const { batch } = setup({});
    for (const nonce of ["o1", "o2", "o3"]) await batch.addPayment(payment(nonce));
    const results = await batch.flush();
    expect(results.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(await batch.flush()).toEqual([]);
    batch.destroy();
  });

  it("hands a flush started by a full batch to onFlush", async () => {
    const flushed: number[][] = [];
    const batch = new BatchSettler({
      batchSize: 2,
      flushIntervalMs: 60_000,
      verifyModule: { verifyPayment: async () => ({ valid: true }) },
      settleModule: {
        settle: async (p) => ({ success: true, txHash: `0x${p.payload.authorization.nonce}`, outcome: "settled" }),
      },
      onFlush: (results) => flushed.push(results.map((r) => r.index)),
    });
    await batch.addPayment(payment("f1"));
    await batch.addPayment(payment("f2"));

    expect(flushed).toEqual([[0, 1]]);
    expect(batch.pendingCount).toBe(0);
    batch.destroy();
  });

  it("refuses a payment whose nonce is still being settled", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { batch, settled } = setup({
      settle: async (p) => {
        await gate;
        return { success: true, txHash: `0x${p.payload.authorization.nonce}`, outcome: "settled" };
      },
    });
    await batch.addPayment(payment("s1"));
    const running = batch.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(batch.addPayment(payment("s1"))).rejects.toThrow("duplicate_nonce_in_batch");
    await expect(batch.addPayment(payment("S1"))).rejects.toThrow("duplicate_nonce_in_batch");

    release();
    await running;
    expect(settled).toEqual(["s1"]);
    // Once settling ends the batch no longer holds it; the replay guard and
    // the chain answer any later attempt.
    await expect(batch.addPayment(payment("s1"))).resolves.toBeTypeOf("number");
    batch.destroy();
  });

  it("accepts the same nonce from two payers", async () => {
    const { batch } = setup({});
    await batch.addPayment(payment("n1", "0x1111111111111111111111111111111111111111"));
    await batch.addPayment(payment("n1", "0x3333333333333333333333333333333333333333"));
    expect(batch.pendingCount).toBe(2);
    batch.destroy();
  });
});
