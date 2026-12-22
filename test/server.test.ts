import { describe, expect, it } from "vitest";
import { createApp, DEFAULT_MAX_BODY_BYTES, parseMaxBodyBytes } from "../facilitator/server.js";
import { ReceiptGenerator } from "../facilitator/receipts.js";
import type { VerifyLike } from "../facilitator/settle-endpoint.js";

function appWith(maxBodyBytes?: number) {
  const calls = { verify: 0, settle: 0 };
  const verifyModule = {
    verifyPayment: async () => {
      calls.verify++;
      return { valid: true };
    },
  } as unknown as VerifyLike;
  const settleEndpoint = {
    handle: async () => {
      calls.settle++;
      return { status: 200 as const, body: { success: true } };
    },
  };
  const app = createApp(
    { verifyModule, settleEndpoint, receiptGenerator: new ReceiptGenerator() },
    { maxBodyBytes },
  );
  return { app, calls };
}

function post(path: string, body: string) {
  return new Request(`http://hydra.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

describe("request bodies", () => {
  for (const path of ["/verify", "/settle"]) {
    it(`${path} answers 400 invalid_json for a body that is not JSON`, async () => {
      const { app, calls } = appWith();
      const response = await app.fetch(post(path, "{not json"));
      expect(response.status).toBe(400);
      expect(JSON.stringify(await response.json())).toContain("invalid_json");
      expect(calls.verify + calls.settle).toBe(0);
    });

    it(`${path} answers 400 for JSON that is not an object`, async () => {
      const { app } = appWith();
      for (const body of ["null", "[]", "42", '"text"']) {
        const response = await app.fetch(post(path, body));
        expect(response.status).toBe(400);
      }
    });

    it(`${path} answers 413 when Content-Length is over the limit`, async () => {
      const { app, calls } = appWith(1024);
      const big = JSON.stringify({ paymentPayload: { pad: "x".repeat(2048) } });
      const request = new Request(`http://hydra.test${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": String(big.length) },
        body: big,
      });
      const response = await app.fetch(request);
      expect(response.status).toBe(413);
      expect(calls.verify + calls.settle).toBe(0);
    });

    it(`${path} answers 413 for a streamed body over the limit`, async () => {
      const { app, calls } = appWith(1024);
      const big = JSON.stringify({ paymentPayload: { pad: "x".repeat(2048) } });
      const response = await app.fetch(post(path, big));
      expect(response.status).toBe(413);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.error).toBe("payload_too_large");
      expect(body.maxBytes).toBe(1024);
      expect(calls.verify + calls.settle).toBe(0);
    });
  }

  it("still passes a valid body through", async () => {
    const { app, calls } = appWith(1024);
    const response = await app.fetch(post("/settle", JSON.stringify({ paymentPayload: {} })));
    expect(response.status).toBe(200);
    expect(calls.settle).toBe(1);
  });
});

describe("parseMaxBodyBytes", () => {
  it("defaults when unset", () => {
    expect(parseMaxBodyBytes(undefined)).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(parseMaxBodyBytes("")).toBe(DEFAULT_MAX_BODY_BYTES);
  });

  it("reads a positive whole number", () => {
    expect(parseMaxBodyBytes("4096")).toBe(4096);
  });

  it("refuses anything else", () => {
    for (const raw of ["0", "-1", "1.5", "64kb", "abc"]) {
      expect(() => parseMaxBodyBytes(raw)).toThrow(/MAX_BODY_BYTES/);
    }
  });
});

describe("POST /verify", () => {
  function appVerifying(result: { valid: boolean; reason?: string; retryable?: boolean }) {
    const verifyModule = { verifyPayment: async () => result } as unknown as VerifyLike;
    const settleEndpoint = { handle: async () => ({ status: 200 as const, body: {} }) };
    return createApp({ verifyModule, settleEndpoint, receiptGenerator: new ReceiptGenerator() });
  }

  it("answers 402 for a payment that fails its checks", async () => {
    const app = appVerifying({ valid: false, reason: "invalid_signature" });
    const response = await app.fetch(post("/verify", JSON.stringify({ paymentPayload: {} })));
    expect(response.status).toBe(402);
  });

  it("answers 503 when the checks could not be run", async () => {
    const app = appVerifying({
      valid: false,
      reason: "evm_verification_error: HTTP request failed",
      retryable: true,
    });
    const response = await app.fetch(post("/verify", JSON.stringify({ paymentPayload: {} })));
    expect(response.status).toBe(503);
    expect(((await response.json()) as { retryable?: boolean }).retryable).toBe(true);
  });
});
