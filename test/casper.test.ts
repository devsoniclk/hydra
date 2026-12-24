import { createServer, type Server } from "node:http";
import { describe, it, expect, afterEach } from "vitest";
import {
  CasperFacilitator,
  checkCasperPayment,
  isCasperNetwork,
  resolveCasperFacilitator,
  toCaip2Network,
  parseMotes,
  csprToMotes,
  motesToCspr,
  CASPER_MAINNET,
  CASPER_TESTNET,
  WCSPR_DECIMALS,
} from "../facilitator/settle/casper.js";
import { SettleModule } from "../facilitator/settle/index.js";
import { VerifyModule } from "../facilitator/verify.js";
import { ReplayGuard } from "../facilitator/replay-guard.js";
import { SettleEndpoint } from "../facilitator/settle-endpoint.js";
import { ReceiptGenerator } from "../facilitator/receipts.js";
import { FailoverClient } from "../client/failover.js";
import type { PaymentPayload, PaymentRequirements } from "../facilitator/types.js";

import validCasperPayment from "./fixtures/valid-casper-payment.json";

const basePayment = validCasperPayment as unknown as PaymentPayload;
const URL_ = "https://casper-facilitator.example";
const WCSPR = "3d".repeat(32);

/** Deep clone so per-test mutations never leak between tests */
function payment(mutate: (p: PaymentPayload) => void = () => {}): PaymentPayload {
  const clone = JSON.parse(JSON.stringify(basePayment)) as PaymentPayload;
  mutate(clone);
  return clone;
}

/** What the resource server asked for */
function requirements(overrides: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    scheme: "exact",
    network: CASPER_MAINNET,
    maxAmountRequired: "2500000000",
    payTo: basePayment.payload.authorization.to,
    asset: WCSPR,
    maxTimeoutSeconds: 60,
    extra: { name: "Wrapped CSPR", version: "1" },
    ...overrides,
  };
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body: any;
}

/** A fetch that records each call and answers from the given replies in turn */
function stubFetch(...replies: Array<{ status?: number; body?: unknown } | Error>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({
      url: String(url),
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    return new Response(text, { status: reply.status ?? 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/** A fetch that never answers and only ends when it is aborted */
const hang = ((_url: string, init: RequestInit) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")));
  })) as unknown as typeof fetch;

function facilitator(fetchImpl: typeof fetch, extra: { apiKey?: string; assetContractHash?: string } = {}) {
  return new CasperFacilitator({ facilitatorUrl: URL_, fetchImpl, ...extra });
}

const SETTLED = { status: 200, body: { success: true, transaction: "de".repeat(32), network: CASPER_MAINNET } };

describe("Casper network identifiers", () => {
  it("recognises the CAIP-2 mainnet and testnet ids", () => {
    expect(isCasperNetwork(CASPER_MAINNET)).toBe(true);
    expect(isCasperNetwork(CASPER_TESTNET)).toBe(true);
    expect(CASPER_MAINNET).toBe("casper:casper");
    expect(CASPER_TESTNET).toBe("casper:casper-test");
  });

  it("recognises the short aliases", () => {
    expect(isCasperNetwork("casper")).toBe(true);
    expect(isCasperNetwork("casper-testnet")).toBe(true);
  });

  it("does not claim other networks", () => {
    expect(isCasperNetwork("base")).toBe(false);
    expect(isCasperNetwork("solana")).toBe(false);
    expect(isCasperNetwork("")).toBe(false);
  });

  it("normalises aliases to canonical CAIP-2 ids", () => {
    expect(toCaip2Network("casper")).toBe(CASPER_MAINNET);
    expect(toCaip2Network("casper-testnet")).toBe(CASPER_TESTNET);
    expect(toCaip2Network(CASPER_MAINNET)).toBe(CASPER_MAINNET);
  });
});

describe("wCSPR mote arithmetic", () => {
  it("uses 9 decimals", () => {
    expect(WCSPR_DECIMALS).toBe(9);
  });

  it("parses integer mote strings exactly, without float loss", () => {
    // Larger than Number.MAX_SAFE_INTEGER: must survive as bigint
    expect(parseMotes("9007199254740993")).toBe(9007199254740993n);
    expect(parseMotes("1")).toBe(1n);
    expect(parseMotes(" 2500000000 ")).toBe(2500000000n);
  });

  it("throws on sub-mote precision rather than truncating", () => {
    expect(() => parseMotes("1.5")).toThrow(/sub-mote precision/);
    expect(() => parseMotes("0.000000000001")).toThrow(/sub-mote precision/);
  });

  it("rejects non-numeric, negative, and zero amounts", () => {
    expect(() => parseMotes("abc")).toThrow(/invalid_casper_amount/);
    expect(() => parseMotes("-5")).toThrow(/invalid_casper_amount/);
    expect(() => parseMotes("0")).toThrow(/must be positive/);
    expect(() => parseMotes("")).toThrow(/invalid_casper_amount/);
  });

  it("converts CSPR to motes exactly", () => {
    expect(csprToMotes("1")).toBe(1_000_000_000n);
    expect(csprToMotes("2.5")).toBe(2_500_000_000n);
    expect(csprToMotes("0.000000001")).toBe(1n);
    expect(csprToMotes("123456789.123456789")).toBe(123456789123456789n);
  });

  it("throws when a CSPR amount has more than 9 decimals", () => {
    expect(() => csprToMotes("1.0000000001")).toThrow(/sub-mote precision/);
    expect(() => csprToMotes("0.1234567891")).toThrow(/wCSPR supports 9/);
  });

  it("round-trips motes -> CSPR -> motes losslessly", () => {
    for (const motes of [1n, 999_999_999n, 2_500_000_000n, 123456789123456789n]) {
      expect(csprToMotes(motesToCspr(motes))).toBe(motes);
    }
  });

  it("formats motes as CSPR without trailing zeros", () => {
    expect(motesToCspr(1_000_000_000n)).toBe("1");
    expect(motesToCspr(2_500_000_000n)).toBe("2.5");
    expect(motesToCspr(1n)).toBe("0.000000001");
    expect(motesToCspr(0n)).toBe("0");
  });
});

describe("Casper configuration", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("is off when no facilitator URL is configured", () => {
    delete process.env.CASPER_FACILITATOR_URL;
    expect(resolveCasperFacilitator()).toBeNull();
    expect(resolveCasperFacilitator({ apiKey: "k" })).toBeNull();
  });

  it("uses CASPER_FACILITATOR_URL, and explicit options over it", () => {
    process.env.CASPER_FACILITATOR_URL = "https://from-env.example/";
    expect(resolveCasperFacilitator()?.endpoint).toBe("https://from-env.example");
    expect(resolveCasperFacilitator({ facilitatorUrl: URL_ })?.endpoint).toBe(URL_);
  });

  it("SettleModule does not forward Casper payments when Casper is off", async () => {
    delete process.env.CASPER_FACILITATOR_URL;
    const result = await new SettleModule().settle(payment(), requirements());
    expect(result).toEqual({
      success: false,
      error: "casper_settler_not_configured",
      outcome: "not_broadcast",
      mayHaveBroadcast: false,
      retryable: true,
    });
  });

  it("VerifyModule refuses Casper payments when Casper is off", async () => {
    delete process.env.CASPER_FACILITATOR_URL;
    const result = await new VerifyModule().verifyPayment(payment(), requirements());
    expect(result).toEqual({ valid: false, reason: "casper_not_configured" });
  });
});

describe("checkCasperPayment", () => {
  it("accepts a well-formed payment", () => {
    expect(checkCasperPayment(payment(), requirements())).toBeUndefined();
  });

  it.each([
    ["a short signature", (p: PaymentPayload) => (p.payload.signature = "01" + "bb".repeat(63))],
    ["a 0x-prefixed signature", (p: PaymentPayload) => (p.payload.signature = "0x01" + "bb".repeat(63))],
    ["a non-hex signature", (p: PaymentPayload) => (p.payload.signature = "01" + "zz".repeat(64))],
    ["an unknown algorithm tag", (p: PaymentPayload) => (p.payload.signature = "03" + "bb".repeat(64))],
    [
      "a tag that is not the key's",
      (p: PaymentPayload) => (p.payload.signature = "02" + "bb".repeat(64)),
    ],
  ])("rejects %s", (_name, mutate) => {
    expect(checkCasperPayment(payment(mutate), requirements())).toBe("invalid_casper_signature");
  });

  it("rejects a missing or malformed public key", () => {
    expect(checkCasperPayment(payment((p) => delete p.payload.publicKey), requirements())).toBe(
      "invalid_casper_public_key",
    );
    expect(
      checkCasperPayment(payment((p) => (p.payload.publicKey = "01" + "5c".repeat(31))), requirements()),
    ).toBe("invalid_casper_public_key");
  });

  it("rejects malformed addresses, nonces, amounts and windows", () => {
    expect(
      checkCasperPayment(payment((p) => (p.payload.authorization.to = "hash-" + "9f".repeat(32))), requirements()),
    ).toBe("invalid_casper_address");
    expect(
      checkCasperPayment(payment((p) => (p.payload.authorization.nonce = "0x" + "00".repeat(32))), requirements()),
    ).toBe("invalid_casper_nonce");
    expect(
      checkCasperPayment(payment((p) => (p.payload.authorization.value = "1.5")), requirements()),
    ).toBe("invalid_casper_amount");
    expect(
      checkCasperPayment(payment((p) => (p.payload.authorization.validAfter = "")), requirements()),
    ).toBe("invalid_validity_window");
  });

  it("requires the asset, and the pinned one when an operator pins it", () => {
    expect(checkCasperPayment(payment(), requirements({ asset: undefined }))).toBe("invalid_casper_asset");
    expect(checkCasperPayment(payment(), requirements(), "4e".repeat(32))).toBe("unsupported_asset");
    expect(checkCasperPayment(payment(), requirements(), WCSPR.toUpperCase())).toBeUndefined();
  });
});

describe("CasperFacilitator.verify", () => {
  it("asks the facilitator, in x402 v2, with the resource server's requirements", async () => {
    const { impl, calls } = stubFetch({ status: 200, body: { isValid: true } });
    const result = await facilitator(impl, { apiKey: "token-1" }).verify(payment(), requirements());

    expect(result).toEqual({ valid: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${URL_}/verify`);
    expect(calls[0].headers.Authorization).toBe("token-1");

    const accepted = {
      scheme: "exact",
      network: CASPER_MAINNET,
      amount: "2500000000",
      asset: WCSPR,
      payTo: basePayment.payload.authorization.to,
      maxTimeoutSeconds: 60,
      extra: { name: "Wrapped CSPR", version: "1" },
    };
    expect(calls[0].body).toEqual({
      paymentPayload: {
        x402Version: 2,
        accepted,
        payload: {
          signature: basePayment.payload.signature,
          publicKey: basePayment.payload.publicKey,
          authorization: basePayment.payload.authorization,
        },
      },
      paymentRequirements: accepted,
    });
  });

  it("does not call the facilitator for a malformed payment", async () => {
    const { impl, calls } = stubFetch({ status: 200, body: { isValid: true } });
    const result = await facilitator(impl).verify(
      payment((p) => (p.payload.signature = "01" + "b".repeat(128 - 1))),
      requirements(),
    );
    expect(result.valid).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["a refusal", { status: 200, body: { isValid: false, invalidReason: "invalid_exact_casper_facilitator_invalid_signature" } }, "invalid_exact_casper_facilitator_invalid_signature"],
    ["a reply without isValid", { status: 200, body: {} }, "http_200"],
    ["a truthy non-boolean isValid", { status: 200, body: { isValid: "true" } }, "http_200"],
  ])("rejects the payment for good on %s", async (_name, reply, reason) => {
    const { impl } = stubFetch(reply);
    const result = await facilitator(impl).verify(payment(), requirements());
    expect(result).toEqual({ valid: false, reason: `casper_verification_failed: ${reason}` });
  });

  it.each([
    ["refuses Hydra's access token", { status: 401, body: "authorization is not provided" }, "casper_verification_error: http_401"],
    ["answers with a server error", { status: 502, body: "bad gateway" }, "casper_verification_error: http_502"],
    ["cannot be reached", new Error("connect ECONNREFUSED"), "casper_verification_error: connect ECONNREFUSED"],
  ])("is retryable when the facilitator %s", async (_name, reply, reason) => {
    const { impl } = stubFetch(reply);
    const result = await facilitator(impl).verify(payment(), requirements());
    expect(result).toEqual({ valid: false, reason, retryable: true });
  });

  it("is retryable when the facilitator never answers", async () => {
    const client = new CasperFacilitator({ facilitatorUrl: URL_, fetchImpl: hang, timeoutMs: 20 });
    const result = await client.verify(payment(), requirements());
    expect(result).toEqual({
      valid: false,
      reason: "casper_verification_error: This operation was aborted",
      retryable: true,
    });
  });
});

describe("CasperFacilitator.settle", () => {
  it("settles only on success === true with a deploy hash, and builds the proof from the payload", async () => {
    const { impl, calls } = stubFetch(SETTLED);
    const result = await facilitator(impl).settle(payment(), requirements());

    expect(result).toMatchObject({
      success: true,
      txHash: "de".repeat(32),
      outcome: "settled",
      mayHaveBroadcast: false,
      retryable: false,
    });
    expect(result.proof).toMatchObject({
      transaction: "de".repeat(32),
      network: CASPER_MAINNET,
      payer: basePayment.payload.authorization.from,
      payee: basePayment.payload.authorization.to,
      amount: "2500000000",
    });
    expect(calls[0].url).toBe(`${URL_}/settle`);
  });

  it("forwards the resource server's price and recipient, not the payer's", async () => {
    const { impl, calls } = stubFetch(SETTLED);
    const otherPayee = "00" + "77".repeat(32);
    await facilitator(impl).settle(payment(), requirements({ payTo: otherPayee, maxAmountRequired: "3000000000" }));

    expect(calls[0].body.paymentRequirements).toMatchObject({ payTo: otherPayee, amount: "3000000000" });
    expect(calls[0].body.paymentPayload.accepted).toMatchObject({ payTo: otherPayee, amount: "3000000000" });
  });

  it("refuses without requirements and sends nothing", async () => {
    const { impl, calls } = stubFetch(SETTLED);
    const result = await facilitator(impl).settle(payment());
    expect(result).toMatchObject({
      success: false,
      error: "casper_settlement_error: missing_payment_requirements",
      outcome: "not_broadcast",
      retryable: true,
    });
    expect(calls).toHaveLength(0);
  });

  it("refuses a malformed payment before sending", async () => {
    const { impl, calls } = stubFetch(SETTLED);
    const result = await facilitator(impl).settle(
      payment((p) => (p.payload.signature = "01" + "bb".repeat(63))),
      requirements(),
    );
    expect(result).toMatchObject({ outcome: "not_broadcast", error: "casper_settlement_error: invalid_casper_signature" });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["no success field", { status: 200, body: { transaction: "de".repeat(32) } }],
    ["success that is not true", { status: 200, body: { success: "true", transaction: "de".repeat(32) } }],
  ])("does not count %s as settled", async (_name, reply) => {
    const { impl } = stubFetch(reply);
    const result = await facilitator(impl).settle(payment(), requirements());
    expect(result.success).toBe(false);
    expect(result).toMatchObject({ outcome: "pending", txHash: "de".repeat(32), mayHaveBroadcast: true, retryable: false });
  });

  it("reports a failure without a hash as unknown, never as not broadcast", async () => {
    const { impl } = stubFetch({
      status: 200,
      body: { success: false, transaction: "", errorReason: "invalid_exact_casper_facilitator_settle_failed" },
    });
    const result = await facilitator(impl).settle(payment(), requirements());
    expect(result).toMatchObject({
      success: false,
      error: "casper_settlement_failed: invalid_exact_casper_facilitator_settle_failed",
      outcome: "unknown",
      mayHaveBroadcast: true,
      retryable: false,
    });
    expect(result.txHash).toBeUndefined();
  });

  it("reports success without a deploy hash as unknown", async () => {
    const { impl } = stubFetch({ status: 200, body: { success: true } });
    const result = await facilitator(impl).settle(payment(), requirements());
    expect(result).toMatchObject({ success: false, outcome: "unknown" });
  });

  it("reports a 5xx and a lost reply as unknown", async () => {
    for (const reply of [{ status: 500, body: { error: "boom" } }, new Error("This operation was aborted")]) {
      const { impl } = stubFetch(reply);
      const result = await facilitator(impl).settle(payment(), requirements());
      expect(result).toMatchObject({ success: false, outcome: "unknown", mayHaveBroadcast: true, retryable: false });
    }
  });

  it("reports an authorization refusal as not broadcast", async () => {
    const { impl } = stubFetch({ status: 401, body: "authorization is not provided" });
    const result = await facilitator(impl).settle(payment(), requirements());
    expect(result).toMatchObject({ success: false, outcome: "not_broadcast", retryable: true });
  });

  it("times out a facilitator that never answers", async () => {
    const client = new CasperFacilitator({ facilitatorUrl: URL_, fetchImpl: hang, timeoutMs: 20 });
    const result = await client.settle(payment(), requirements());
    expect(result).toMatchObject({ outcome: "unknown", error: "casper_settlement_unknown: This operation was aborted" });
  });
});

describe("Casper through VerifyModule, SettleModule and SettleEndpoint", () => {
  function stack(impl: typeof fetch) {
    const replayGuard = new ReplayGuard();
    const casper = { facilitatorUrl: URL_, fetchImpl: impl };
    const verifyModule = new VerifyModule({ replayGuard, casper });
    const settleModule = new SettleModule({ casper });
    const endpoint = new SettleEndpoint({
      verifyModule,
      settleModule,
      receiptGenerator: new ReceiptGenerator(),
      replayGuard,
    });
    return { replayGuard, verifyModule, endpoint };
  }

  it("verify leaves the nonce free, so verify-then-settle settles", async () => {
    const { impl, calls } = stubFetch({ status: 200, body: { isValid: true } }, { status: 200, body: { isValid: true } }, SETTLED);
    const { replayGuard, verifyModule, endpoint } = stack(impl);

    expect(await verifyModule.verifyPayment(payment(), requirements())).toEqual({ valid: true });
    expect(replayGuard.isAuthorizationUsed(payment())).toBe(false);

    const response = await endpoint.handle({ paymentPayload: payment(), paymentRequirements: requirements() });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, txHash: "de".repeat(32), outcome: "settled" });
    expect(calls.map((c) => c.url)).toEqual([`${URL_}/verify`, `${URL_}/verify`, `${URL_}/settle`]);
    expect(calls[2].body.paymentRequirements.payTo).toBe(requirements().payTo);

    // Settlement, not verification, spends the nonce.
    expect(replayGuard.isAuthorizationUsed(payment())).toBe(true);
  });

  it("/settle answers 503, not 402, when the Casper facilitator is down", async () => {
    const { impl, calls } = stubFetch({ status: 502, body: "bad gateway" });
    const { replayGuard, endpoint } = stack(impl);
    const response = await endpoint.handle({ paymentPayload: payment(), paymentRequirements: requirements() });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      success: false,
      error: "verification_unavailable: casper_verification_error: http_502",
      outcome: "not_broadcast",
      mayHaveBroadcast: false,
      retryable: true,
    });
    expect(calls.map((c) => c.url)).toEqual([`${URL_}/verify`]);
    expect(replayGuard.isAuthorizationUsed(payment())).toBe(false);
  });

  it("/settle still answers 402 when the Casper facilitator rejects the payment", async () => {
    const { impl } = stubFetch({ status: 200, body: { isValid: false, invalidReason: "bad_signature" } });
    const { endpoint } = stack(impl);
    const response = await endpoint.handle({ paymentPayload: payment(), paymentRequirements: requirements() });
    expect(response.status).toBe(402);
    expect(response.body.error).toBe("verification_failed: casper_verification_failed: bad_signature");
  });

  it("/settle leaves the nonce free when there is no Casper settler", async () => {
    const { impl } = stubFetch({ status: 200, body: { isValid: true } });
    const { replayGuard, verifyModule } = stack(impl);
    const endpoint = new SettleEndpoint({
      verifyModule,
      settleModule: new SettleModule({ casper: { facilitatorUrl: "" } }),
      receiptGenerator: new ReceiptGenerator(),
      replayGuard,
    });
    const response = await endpoint.handle({ paymentPayload: payment(), paymentRequirements: requirements() });

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({
      error: "casper_settler_not_configured",
      outcome: "not_broadcast",
      retryable: true,
    });
    expect(replayGuard.isAuthorizationUsed(payment())).toBe(false);
  });

  it.each([
    ["casper", CASPER_MAINNET],
    ["casper-testnet", CASPER_TESTNET],
  ])("the replay guard knows %s and %s as one network", async (alias, caip2) => {
    const { impl, calls } = stubFetch({ status: 200, body: { isValid: true } });
    const { replayGuard, verifyModule } = stack(impl);
    replayGuard.markAuthorizationUsed(payment((p) => (p.network = alias)));

    const result = await verifyModule.verifyPayment(
      payment((p) => (p.network = caip2)),
      requirements({ network: caip2 }),
    );
    expect(result).toEqual({ valid: false, reason: "nonce_already_used" });
    expect(calls).toHaveLength(0);

    // Mainnet and testnet stay apart.
    const other = caip2 === CASPER_MAINNET ? CASPER_TESTNET : CASPER_MAINNET;
    expect(replayGuard.isAuthorizationUsed(payment((p) => (p.network = other)))).toBe(false);
  });

  it("/settle answers a repeat under the other network name from the first result", async () => {
    const { impl, calls } = stubFetch({ status: 200, body: { isValid: true } }, SETTLED);
    const { endpoint } = stack(impl);
    const send = (network: string) =>
      endpoint.handle({
        paymentPayload: payment((p) => (p.network = network)),
        paymentRequirements: requirements({ network }),
      });

    const first = await send("casper");
    const second = await send(CASPER_MAINNET);

    expect(first.status).toBe(200);
    expect(first.body.repeat).toBeUndefined();
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ success: true, txHash: "de".repeat(32), repeat: true });
    expect(calls.map((c) => c.url)).toEqual([`${URL_}/verify`, `${URL_}/settle`]);
  });

  it("/settle shares one attempt between concurrent requests under both names", async () => {
    const { impl, calls } = stubFetch({ status: 200, body: { isValid: true } }, SETTLED);
    const { endpoint } = stack(impl);
    const responses = await Promise.all(
      ["casper", CASPER_MAINNET].map((network) =>
        endpoint.handle({
          paymentPayload: payment((p) => (p.network = network)),
          paymentRequirements: requirements({ network }),
        }),
      ),
    );
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(calls.map((c) => c.url)).toEqual([`${URL_}/verify`, `${URL_}/settle`]);
  });

  it("/settle refuses a Casper payment without requirements", async () => {
    const { impl, calls } = stubFetch(SETTLED);
    const { endpoint } = stack(impl);
    const response = await endpoint.handle({ paymentPayload: payment() });
    expect(response.status).toBe(402);
    expect(response.body.error).toBe("verification_failed: missing_payment_requirements");
    expect(calls).toHaveLength(0);
  });

  it("checks the payment against the requirements before asking the facilitator", async () => {
    const { impl, calls } = stubFetch({ status: 200, body: { isValid: true } });
    const { verifyModule } = stack(impl);
    const result = await verifyModule.verifyPayment(payment(), requirements({ payTo: "00" + "77".repeat(32) }));
    expect(result).toEqual({ valid: false, reason: "recipient_mismatch" });
    expect(calls).toHaveLength(0);
  });

  it("rejects an expired Casper authorization", async () => {
    const { impl } = stubFetch({ status: 200, body: { isValid: true } });
    const { verifyModule } = stack(impl);
    const result = await verifyModule.verifyPayment(
      payment((p) => (p.payload.authorization.validBefore = "1700000001")),
      requirements(),
    );
    expect(result).toEqual({ valid: false, reason: "authorization_expired" });
  });

  it("routes the alias networks and still rejects unknown ones", async () => {
    const { impl, calls } = stubFetch(SETTLED);
    const settleModule = new SettleModule({ casper: { facilitatorUrl: URL_, fetchImpl: impl } });
    const result = await settleModule.settle(
      payment((p) => (p.network = "casper")),
      requirements({ network: "casper" }),
    );
    expect(result.success).toBe(true);
    expect(calls[0].body.paymentRequirements.network).toBe(CASPER_MAINNET);

    const unknown = await settleModule.settle(payment((p) => (p.network = "ethereum")), requirements());
    expect(unknown).toMatchObject({ success: false, error: "unsupported_network: ethereum" });
  });
});

describe("FailoverClient when a Casper facilitator is down", () => {
  const servers: Server[] = [];
  let client: FailoverClient | undefined;

  afterEach(async () => {
    client?.destroy();
    client = undefined;
    while (servers.length > 0) {
      const server = servers.pop()!;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /** A Hydra /settle over HTTP whose Casper facilitator is the given fetch */
  async function hydra(fetchImpl: typeof fetch): Promise<string> {
    const casper = { facilitatorUrl: URL_, fetchImpl, timeoutMs: 20 };
    const replayGuard = new ReplayGuard();
    const endpoint = new SettleEndpoint({
      verifyModule: new VerifyModule({ replayGuard, casper }),
      settleModule: new SettleModule({ casper }),
      receiptGenerator: new ReceiptGenerator(),
      replayGuard,
    });
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", async () => {
        const { status, body } = await endpoint.handle(JSON.parse(raw));
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }

  it.each([
    ["an HTTP error", stubFetch({ status: 502, body: "bad gateway" }).impl],
    [
      "an HTTP error that names a reason",
      stubFetch({ status: 500, body: { invalidReason: "verification_failed" } }).impl,
    ],
    ["a timeout", hang],
    ["a refused connection", stubFetch(new Error("connect ECONNREFUSED")).impl],
  ])("settles with the next facilitator after %s", async (_name, down) => {
    const working = stubFetch({ status: 200, body: { isValid: true } }, SETTLED);
    client = new FailoverClient({ facilitators: [await hydra(down), await hydra(working.impl)] });

    const result = await client.settle(payment(), requirements());
    expect(result).toMatchObject({ success: true, txHash: "de".repeat(32) });
  });

  it("stops at a payment the Casper facilitator rejected", async () => {
    const rejecting = stubFetch({ status: 200, body: { isValid: false, invalidReason: "bad_signature" } });
    const second = stubFetch({ status: 200, body: { isValid: true } }, SETTLED);
    client = new FailoverClient({ facilitators: [await hydra(rejecting.impl), await hydra(second.impl)] });

    const result = await client.settle(payment(), requirements());
    expect(result.success).toBe(false);
    expect(second.calls).toHaveLength(0);
  });
});
