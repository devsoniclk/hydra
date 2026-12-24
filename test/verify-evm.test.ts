import { describe, it, expect, afterEach } from "vitest";
import { type PublicClient, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { VerifyModule } from "../facilitator/verify.js";
import { ReplayGuard } from "../facilitator/replay-guard.js";
import type { PaymentPayload } from "../facilitator/types.js";

/** Written out here rather than imported, so a wrong domain in verify.ts fails */
const DOMAIN = {
  name: "USD Coin",
  version: "2",
  chainId: 8453,
  verifyingContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
} as const;

const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const payer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const payee = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";

async function signedPayment(
  signer = payer,
  overrides: Partial<PaymentPayload["payload"]["authorization"]> = {},
): Promise<PaymentPayload> {
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: payer.address,
    to: payee,
    value: "1000000",
    validAfter: String(now - 60),
    validBefore: String(now + 300),
    nonce: `0x${"00".repeat(31)}07`,
    ...overrides,
  };

  const signature = await signer.signTypedData({
    domain: DOMAIN,
    types: TYPES,
    primaryType: "TransferWithAuthorization",
    message: {
      from: authorization.from as `0x${string}`,
      to: authorization.to as `0x${string}`,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce as `0x${string}`,
    },
  });

  return {
    x402Version: 1,
    scheme: "exact",
    network: "base",
    payload: { signature, authorization },
  };
}

/** A chain with a funded payer: ECDSA checks offline, reads are canned */
function stubClient(state: { balance?: bigint; nonceSpent?: boolean } = {}): PublicClient {
  return {
    verifyTypedData: (args: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(args),
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "balanceOf") return state.balance ?? 5_000_000n;
      if (functionName === "authorizationState") return state.nonceSpent ?? false;
      throw new Error(`unexpected read: ${functionName}`);
    },
  } as unknown as PublicClient;
}

describe("VerifyModule EVM signature checks", () => {
  let guard: ReplayGuard;

  afterEach(() => guard?.destroy());

  function verifier(state?: { balance?: bigint; nonceSpent?: boolean }) {
    guard = new ReplayGuard();
    return new VerifyModule({ client: stubClient(state), replayGuard: guard });
  }

  it("accepts an authorization signed by the payer", async () => {
    const result = await verifier().verifyPayment(await signedPayment());
    expect(result).toEqual({ valid: true });
  });

  it("rejects a signature of the right length that nobody made", async () => {
    const payment = await signedPayment();
    payment.payload.signature = "0x" + "a".repeat(130);

    const result = await verifier().verifyPayment(payment);
    expect(result.valid).toBe(false);
  });

  it("rejects an authorization signed by someone other than the payer", async () => {
    const result = await verifier().verifyPayment(await signedPayment(stranger));
    expect(result).toEqual({ valid: false, reason: "invalid_signature" });
  });

  it("rejects a payment whose recipient was changed after signing", async () => {
    const payment = await signedPayment();
    payment.payload.authorization.to = stranger.address;

    const result = await verifier().verifyPayment(payment);
    expect(result).toEqual({ valid: false, reason: "invalid_signature" });
  });

  it("rejects a payment whose amount was changed after signing", async () => {
    const payment = await signedPayment();
    payment.payload.authorization.value = "1";

    const result = await verifier().verifyPayment(payment);
    expect(result).toEqual({ valid: false, reason: "invalid_signature" });
  });

  it("rejects a nonce the contract has already used", async () => {
    const result = await verifier({ nonceSpent: true }).verifyPayment(await signedPayment());
    expect(result).toEqual({ valid: false, reason: "nonce_already_used" });
  });

  it("still checks the balance", async () => {
    const result = await verifier({ balance: 1n }).verifyPayment(await signedPayment());
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/^insufficient_balance/);
  });

  it("marks a check the RPC could not answer as retryable", async () => {
    guard = new ReplayGuard();
    const client = {
      verifyTypedData: (args: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(args),
      readContract: async () => {
        throw new Error("HTTP request failed. Status: 503");
      },
    } as unknown as PublicClient;
    const verifier = new VerifyModule({ client, replayGuard: guard });

    const result = await verifier.verifyPayment(await signedPayment());
    expect(result.valid).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.reason).toMatch(/^evm_verification_error/);
  });

  it("rejects amounts and times too large for a uint256 instead of calling it an outage", async () => {
    const tooBig = (2n ** 256n).toString();
    for (const field of ["value", "validBefore"] as const) {
      const payment = await signedPayment();
      payment.payload.authorization[field] = tooBig;

      const result = await verifier().verifyPayment(payment);
      expect(result.valid).toBe(false);
      expect(result.retryable).toBeUndefined();
    }
  });

  it("does not mark a bad signature as retryable", async () => {
    const result = await verifier().verifyPayment(await signedPayment(stranger));
    expect(result.retryable).toBeUndefined();
  });

  it("reads validAfter in seconds, as the contract does", async () => {
    // A millisecond timestamp for a minute ago is, to the contract, a time
    // tens of thousands of years from now: the transfer would always revert.
    const payment = await signedPayment(payer, { validAfter: String(Date.now() - 60_000) });

    const result = await verifier().verifyPayment(payment);
    expect(result).toEqual({ valid: false, reason: "authorization_not_yet_valid" });
  });

  it("accepts a validBefore the contract reads as far in the future", async () => {
    const payment = await signedPayment(payer, { validBefore: String(Date.now() + 60_000) });

    const result = await verifier().verifyPayment(payment);
    expect(result).toEqual({ valid: true });
  });

  it("rejects a payer, payee or nonce that is not text", async () => {
    for (const field of ["from", "to", "nonce"] as const) {
      const payment = await signedPayment();
      (payment.payload.authorization as Record<string, unknown>)[field] = 12345;

      const result = await verifier().verifyPayment(payment);
      expect(result).toEqual({ valid: false, reason: "invalid_authorization" });
    }
  });

  it("rejects a nonce that is not 32 bytes", async () => {
    const payment = await signedPayment();
    payment.payload.authorization.nonce = "0x01";

    const result = await verifier().verifyPayment(payment);
    expect(result).toEqual({ valid: false, reason: "invalid_nonce" });
  });

  it("rejects an amount that is not a decimal integer", async () => {
    const payment = await signedPayment();
    payment.payload.authorization.value = "1e6";

    const result = await verifier().verifyPayment(payment);
    expect(result).toEqual({ valid: false, reason: "invalid_value" });
  });
});
