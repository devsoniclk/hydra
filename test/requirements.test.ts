import { describe, it, expect, afterEach } from "vitest";
import { VerifyModule, checkRequirements } from "../facilitator/verify.js";
import { ReplayGuard } from "../facilitator/replay-guard.js";
import type { PaymentPayload, PaymentRequirements } from "../facilitator/types.js";

const PAY_TO = "0xAbCdEfabcdefabcdefabcdefabcdefabcdefABCD";

function payment(overrides: Partial<PaymentPayload["payload"]["authorization"]> = {}): PaymentPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    x402Version: 1,
    scheme: "exact",
    network: "base",
    payload: {
      signature: "0x" + "a".repeat(130),
      authorization: {
        from: "0x1234567890abcdef1234567890abcdef12345678",
        to: PAY_TO.toLowerCase(),
        value: "1000000",
        validAfter: String(now - 60),
        validBefore: String(now + 300),
        nonce: "0x" + "00".repeat(31) + "03",
        ...overrides,
      },
    },
  };
}

const requirements: PaymentRequirements = {
  scheme: "exact",
  network: "base",
  maxAmountRequired: "1000000",
  payTo: PAY_TO,
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};

describe("checkRequirements", () => {
  it("accepts a payment of the price to the resource server", () => {
    expect(checkRequirements(payment(), requirements)).toBeUndefined();
  });

  it("compares EVM recipients without regard to case", () => {
    expect(checkRequirements(payment({ to: PAY_TO.toUpperCase().replace("0X", "0x") }), requirements)).toBeUndefined();
  });

  it("accepts paying more than asked", () => {
    expect(checkRequirements(payment({ value: "2000000" }), requirements)).toBeUndefined();
  });

  it("rejects a payment to another address", () => {
    const toSelf = payment({ to: "0x1234567890abcdef1234567890abcdef12345678" });
    expect(checkRequirements(toSelf, requirements)).toBe("recipient_mismatch");
  });

  it("rejects a payment below the price", () => {
    expect(checkRequirements(payment({ value: "1" }), requirements)).toBe("insufficient_amount");
  });

  it("compares amounts as integers, not strings", () => {
    expect(checkRequirements(payment({ value: "999999" }), { ...requirements, maxAmountRequired: "1000000" })).toBe(
      "insufficient_amount",
    );
    expect(checkRequirements(payment({ value: "10000000" }), { ...requirements, maxAmountRequired: "9000000" })).toBeUndefined();
  });

  it("rejects amounts that are not decimal integers", () => {
    expect(checkRequirements(payment({ value: "1e6" }), requirements)).toBe("invalid_amount");
    expect(checkRequirements(payment(), { ...requirements, maxAmountRequired: "-1" })).toBe("invalid_amount");
  });

  it("rejects another network, scheme or asset", () => {
    expect(checkRequirements(payment(), { ...requirements, network: "solana" })).toBe("network_mismatch");
    expect(checkRequirements(payment(), { ...requirements, scheme: "upto" })).toBe("scheme_mismatch");
    expect(checkRequirements(payment(), { ...requirements, asset: "0x0000000000000000000000000000000000000001" })).toBe(
      "unsupported_asset",
    );
  });

  it("rejects requirements without a recipient", () => {
    expect(checkRequirements(payment(), { ...requirements, payTo: "" })).toBe("recipient_mismatch");
  });

  it("compares Solana recipients exactly", () => {
    const solana = { ...payment({ to: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" }), network: "solana" };
    const solanaReq = { ...requirements, network: "solana", payTo: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", asset: undefined };
    expect(checkRequirements(solana, solanaReq)).toBeUndefined();
    expect(checkRequirements(solana, { ...solanaReq, payTo: solanaReq.payTo.toLowerCase() })).toBe("recipient_mismatch");
  });
});

describe("VerifyModule with requirements", () => {
  let guard: ReplayGuard;

  afterEach(() => guard?.destroy());

  it("rejects a mismatched payment before touching the chain", async () => {
    guard = new ReplayGuard();
    // An RPC URL that cannot answer: a mismatch has to be decided without it
    const verifier = new VerifyModule({ rpcUrl: "http://127.0.0.1:1", replayGuard: guard });

    const result = await verifier.verifyPayment(payment({ value: "1" }), requirements);
    expect(result).toEqual({ valid: false, reason: "insufficient_amount" });
    expect(guard.isNonceUsed(payment().payload.authorization.nonce)).toBe(false);
  });
});
