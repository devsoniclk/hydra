import { describe, it, expect } from "vitest";
import { SettleEndpoint } from "../facilitator/settle-endpoint.js";
import { ReceiptGenerator } from "../facilitator/receipts.js";
import type { PaymentPayload, SettleResult } from "../facilitator/types.js";

const now = Math.floor(Date.now() / 1000);
const HASH = "0x" + "cd".repeat(32);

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
      validAfter: String(now - 60),
      validBefore: String(now + 300),
      nonce: "0x" + "00".repeat(31) + "0a",
    },
  },
};

const settled: SettleResult = {
  success: true,
  txHash: HASH,
  outcome: "settled",
  proof: {
    transaction: HASH,
    network: "base",
    payer: payment.payload.authorization.from,
    payee: payment.payload.authorization.to,
    amount: payment.payload.authorization.value,
    timestamp: now,
  },
};

function endpoint(settle: () => Promise<SettleResult>) {
  let settles = 0;
  const instance = new SettleEndpoint({
    verifyModule: { verifyPayment: async () => ({ valid: true }) },
    settleModule: {
      settle: async () => {
        settles++;
        return settle();
      },
    },
    receiptGenerator: new ReceiptGenerator(),
  });
  return { instance, settles: () => settles };
}

describe("SettleEndpoint repeats", () => {
  it("marks the answer to a repeated payment, so it is not taken for a new one", async () => {
    const { instance, settles } = endpoint(async () => settled);

    const first = await instance.handle({ paymentPayload: payment });
    const again = await instance.handle({ paymentPayload: structuredClone(payment) });

    expect(first.status).toBe(200);
    expect(first.body.repeat).toBeUndefined();
    expect(again.status).toBe(200);
    expect(again.body.success).toBe(true);
    expect(again.body.repeat).toBe(true);
    expect(settles()).toBe(1);
  });

  it("marks a duplicate that arrives while the first is still settling", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { instance, settles } = endpoint(async () => {
      await gate;
      return settled;
    });

    const first = instance.handle({ paymentPayload: payment });
    const duplicate = instance.handle({ paymentPayload: structuredClone(payment) });
    release();
    const [original, repeated] = await Promise.all([first, duplicate]);

    expect(original.body.repeat).toBeUndefined();
    expect(repeated.body.success).toBe(true);
    expect(repeated.body.repeat).toBe(true);
    expect(settles()).toBe(1);
  });
});
