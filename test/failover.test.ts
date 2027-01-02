import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { FailoverClient } from "../client/failover.js";
import type { PaymentPayload, PaymentRequirements } from "../facilitator/types.js";

// Mock payment payload
const mockPayment: PaymentPayload = {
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

describe("FailoverClient", () => {
  let client: FailoverClient;

  afterEach(() => {
    if (client) client.destroy();
  });

  it("should initialize with facilitator URLs", () => {
    client = new FailoverClient({
      facilitators: ["http://localhost:8402", "http://localhost:8403"],
      healthcheckMs: 60_000,
    });

    const healthy = client.getHealthyFacilitators();
    expect(healthy).toHaveLength(2);
    expect(healthy).toContain("http://localhost:8402");
    expect(healthy).toContain("http://localhost:8403");
  });

  it("should start with all facilitators healthy", () => {
    client = new FailoverClient({
      facilitators: ["http://a.com", "http://b.com", "http://c.com"],
      healthcheckMs: 60_000,
    });

    expect(client.getHealthyFacilitators()).toHaveLength(3);
  });

  it("should emit failover event on settle failure", async () => {
    // Use unreachable URLs to trigger failures
    client = new FailoverClient({
      facilitators: ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      healthcheckMs: 60_000,
      circuitBreakerDurationMs: 1000,
      maxRetries: 2,
      timeout: 500,
    });

    const failoverEvents: Array<{ from: string; to: string; error: string }> = [];
    client.on("failover", (event) => failoverEvents.push(event));

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("should return error when all facilitators are down", async () => {
    client = new FailoverClient({
      facilitators: ["http://127.0.0.1:1"],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 200,
    });

    const result = await client.settle(mockPayment);
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("should verify with failover", async () => {
    client = new FailoverClient({
      facilitators: ["http://127.0.0.1:1"],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 200,
    });

    const result = await client.verify(mockPayment);
    expect(result.valid).toBe(false);
    expect(result.reason).toBeTruthy();
  });

  it("should clean up on destroy", () => {
    client = new FailoverClient({
      facilitators: ["http://localhost:8402"],
      healthcheckMs: 60_000,
    });

    // Should not throw
    client.destroy();
  });
});

interface StubFacilitator {
  url: string;
  requests: Array<{ path: string; body: unknown }>;
  close: () => Promise<void>;
}

type StubHandler = (
  request: { path: string; body: unknown },
  respond: (status: number, body: unknown) => void,
) => void;

async function stubFacilitator(handler: StubHandler): Promise<StubFacilitator> {
  const requests: Array<{ path: string; body: unknown }> = [];

  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }

      const path = req.url ?? "";
      requests.push({ path, body });

      if (path === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }

      handler({ path, body }, (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe("FailoverClient settlement safety", () => {
  let client: FailoverClient;
  const stubs: StubFacilitator[] = [];

  async function stub(handler: StubHandler): Promise<StubFacilitator> {
    const created = await stubFacilitator(handler);
    stubs.push(created);
    return created;
  }

  const settleRequests = (facilitator: StubFacilitator) =>
    facilitator.requests.filter((request) => request.path === "/settle");

  afterEach(async () => {
    if (client) client.destroy();
    while (stubs.length > 0) {
      await stubs.pop()!.close();
    }
  });

  it("keeps the hash of a pending transfer and does not resend it elsewhere", async () => {
    const pending = await stub((_request, respond) =>
      respond(202, {
        success: false,
        txHash: "0xdeadbeef",
        outcome: "pending",
        mayHaveBroadcast: true,
        retryable: false,
        error: "base_settlement_pending: 0xdeadbeef was broadcast but confirmation was not observed",
      }),
    );
    const next = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xsecond", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [pending.url, next.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(false);
    expect(result.txHash).toBe("0xdeadbeef");
    expect(result.outcome).toBe("pending");
    expect(result.mayHaveBroadcast).toBe(true);
    expect(settleRequests(next)).toHaveLength(0);
  });

  it("does not resend a payment when a facilitator answers 500 without saying what it did", async () => {
    const failed = await stub((_request, respond) =>
      respond(500, {
        success: false,
        error: "base_settlement_error: Timed out while waiting for transaction to be confirmed.",
      }),
    );
    const next = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xsecond", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [failed.url, next.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(false);
    expect(result.error).toContain("base_settlement_error");
    expect(result.mayHaveBroadcast).toBe(true);
    expect(settleRequests(next)).toHaveLength(0);
  });

  it("answers an exact retry with the first transaction instead of broadcasting again", async () => {
    const pending = await stub((_request, respond) =>
      respond(202, {
        success: false,
        txHash: "0xfirst",
        outcome: "pending",
        mayHaveBroadcast: true,
        retryable: false,
      }),
    );

    client = new FailoverClient({
      facilitators: [pending.url],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const first = await client.settle(mockPayment);
    const second = await client.settle(mockPayment);

    expect(first.txHash).toBe("0xfirst");
    expect(second.txHash).toBe("0xfirst");
    expect(settleRequests(pending)).toHaveLength(1);
  });

  it("does not fail over when the facilitator never answered the settle request", async () => {
    const silent = await stub(() => {
      // Accepts the request and never responds
    });
    const next = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xsecond", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [silent.url, next.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 100,
    });

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(false);
    expect(result.outcome).toBe("unknown");
    expect(result.mayHaveBroadcast).toBe(true);
    expect(settleRequests(next)).toHaveLength(0);
  });

  it("remembers a non-retryable result that carries no hash", async () => {
    const unknown = await stub((_request, respond) =>
      respond(202, {
        success: false,
        outcome: "unknown",
        mayHaveBroadcast: true,
        retryable: false,
        error: "base_settlement_error: nonce too low",
      }),
    );

    client = new FailoverClient({
      facilitators: [unknown.url],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const first = await client.settle(mockPayment);
    const second = await client.settle(mockPayment);

    expect(first.txHash).toBeUndefined();
    expect(second.outcome).toBe("unknown");
    expect(settleRequests(unknown)).toHaveLength(1);
  });

  it("reads the block number the facilitator sends as a string", async () => {
    const settled = await stub((_request, respond) =>
      respond(200, {
        success: true,
        txHash: "0xfeed",
        blockNumber: "11",
        outcome: "settled",
      }),
    );

    client = new FailoverClient({
      facilitators: [settled.url],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(true);
    expect(result.blockNumber).toBe(11n);
  });

  it("still fails over when the facilitator never accepted the connection", async () => {
    const healthy = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xok", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: ["http://127.0.0.1:1", healthy.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 500,
      settleTimeout: 500,
    });

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(true);
    expect(result.txHash).toBe("0xok");
    expect(settleRequests(healthy)).toHaveLength(1);
  });

  it("fails over when the facilitator says nothing was broadcast", async () => {
    const refused = await stub((_request, respond) =>
      respond(500, {
        success: false,
        error: "base_settlement_error: insufficient funds for gas",
        outcome: "not_broadcast",
        mayHaveBroadcast: false,
        retryable: true,
      }),
    );
    const healthy = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xok", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [refused.url, healthy.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(true);
    expect(result.txHash).toBe("0xok");
  });

  const requirements: PaymentRequirements = {
    scheme: "exact",
    network: "base",
    maxAmountRequired: "1000000",
    payTo: mockPayment.payload.authorization.to,
  };

  it("sends the resource server's requirements with settle and verify", async () => {
    const facilitator = await stub((request, respond) =>
      request.path === "/verify"
        ? respond(200, { valid: true })
        : respond(200, { success: true, txHash: "0xfirst", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [facilitator.url],
      healthcheckMs: 60_000,
      timeout: 1000,
      settleTimeout: 2000,
    });

    await client.verify(mockPayment, requirements);
    await client.settle(mockPayment, requirements);

    const sent = facilitator.requests.filter((request) => request.path !== "/health");
    expect(sent.map((request) => request.path)).toEqual(["/verify", "/settle"]);
    for (const request of sent) {
      expect(request.body).toEqual({ paymentPayload: mockPayment, paymentRequirements: requirements });
    }
  });

  it("does not report a remembered payment as settled for requirements it does not meet", async () => {
    const facilitator = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xfirst", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [facilitator.url],
      healthcheckMs: 60_000,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const first = await client.settle(mockPayment, requirements);
    expect(first.success).toBe(true);

    const otherPayee = await client.settle(mockPayment, {
      ...requirements,
      payTo: "0x9999999999999999999999999999999999999999",
    });
    expect(otherPayee).toEqual({ success: false, error: "verification_failed: recipient_mismatch" });

    const higherPrice = await client.settle(mockPayment, { ...requirements, maxAmountRequired: "2000000" });
    expect(higherPrice).toEqual({ success: false, error: "verification_failed: insufficient_amount" });

    const retry = await client.settle(mockPayment, requirements);
    expect(retry.success).toBe(true);
    expect(retry.txHash).toBe("0xfirst");
    expect(settleRequests(facilitator)).toHaveLength(1);
  });

  it("returns a rejected payload without asking another facilitator", async () => {
    const rejected = await stub((_request, respond) =>
      respond(402, { success: false, error: "verification_failed: nonce_already_used" }),
    );
    const next = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xsecond", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [rejected.url, next.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(false);
    expect(result.error).toContain("verification_failed");
    expect(settleRequests(next)).toHaveLength(0);
  });
  it("does not take a facilitator out of rotation for rejecting bad payments", async () => {
    const facilitator = await stub((_request, respond) =>
      respond(402, { success: false, error: "verification_failed: authorization_expired" }),
    );

    client = new FailoverClient({
      facilitators: [facilitator.url],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const failovers: unknown[] = [];
    client.on("failover", (event) => failovers.push(event));

    for (let i = 0; i < 3; i++) {
      const result = await client.settle({
        ...mockPayment,
        payload: {
          ...mockPayment.payload,
          authorization: {
            ...mockPayment.payload.authorization,
            nonce: "0x" + "00".repeat(31) + String(10 + i),
          },
        },
      });
      expect(result.error).toContain("verification_failed");
    }

    expect(client.getHealthyFacilitators()).toEqual([facilitator.url]);
    expect(failovers).toHaveLength(0);
  });

  it("tries the next facilitator when one cannot reach the chain to verify", async () => {
    const unavailable = await stub((request, respond) =>
      request.path === "/verify"
        ? respond(503, {
            valid: false,
            reason: "evm_verification_error: HTTP request failed",
            retryable: true,
          })
        : respond(503, {
            success: false,
            error: "verification_unavailable: evm_verification_error: HTTP request failed",
            outcome: "not_broadcast",
            mayHaveBroadcast: false,
            retryable: true,
          }),
    );
    const working = await stub((request, respond) =>
      request.path === "/verify"
        ? respond(200, { valid: true })
        : respond(200, { success: true, txHash: "0xsecond", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [unavailable.url, working.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const verified = await client.verify(mockPayment);
    expect(verified).toEqual({ valid: true });

    const settled = await client.settle(mockPayment);
    expect(settled.success).toBe(true);
    expect(settled.txHash).toBe("0xsecond");
  });

  it("retries a facilitator once its circuit breaker has run out", async () => {
    let calls = 0;
    const facilitator = await stub((_request, respond) => {
      calls++;
      if (calls <= 3) {
        respond(500, {
          success: false,
          error: "base_settlement_error: insufficient funds for gas",
          outcome: "not_broadcast",
          retryable: true,
        });
      } else {
        respond(200, { success: true, txHash: "0xback", outcome: "settled" });
      }
    });

    client = new FailoverClient({
      facilitators: [facilitator.url],
      healthcheckMs: 60_000,
      circuitBreakerDurationMs: 50,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });

    for (let i = 0; i < 3; i++) {
      expect((await client.settle(mockPayment)).success).toBe(false);
    }
    expect(client.getHealthyFacilitators()).toEqual([]);

    // No health check runs in this window; the breaker alone decides
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(client.getHealthyFacilitators()).toEqual([facilitator.url]);

    const recovered: unknown[] = [];
    client.on("recovery", (event) => recovered.push(event));
    const result = await client.settle(mockPayment);
    expect(result.success).toBe(true);
    expect(recovered).toEqual([{ facilitator: facilitator.url }]);
  });

  it("reopens the breaker at once when the retried facilitator fails again", async () => {
    client = new FailoverClient({
      facilitators: ["http://127.0.0.1:1"],
      healthcheckMs: 60_000,
      circuitBreakerDurationMs: 50,
      maxRetries: 1,
      timeout: 500,
      settleTimeout: 500,
    });

    for (let i = 0; i < 3; i++) await client.settle(mockPayment);
    expect(client.getHealthyFacilitators()).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(client.getHealthyFacilitators()).toEqual(["http://127.0.0.1:1"]);

    await client.settle(mockPayment);
    expect(client.getHealthyFacilitators()).toEqual([]);
  });

  it("accepts facilitator URLs written with a trailing slash", async () => {
    const facilitator = await stub((request, respond) =>
      request.path === "/verify"
        ? respond(200, { valid: true })
        : request.path === "/settle"
          ? respond(200, { success: true, txHash: "0xslash", outcome: "settled" })
          : respond(404, { error: "not_found" }),
    );

    client = new FailoverClient({
      facilitators: [`${facilitator.url}/`],
      healthcheckMs: 60_000,
      timeout: 1000,
      settleTimeout: 2000,
    });

    expect(await client.verify(mockPayment)).toEqual({ valid: true });
    expect((await client.settle(mockPayment)).txHash).toBe("0xslash");
    expect(facilitator.requests.map((request) => request.path)).toEqual(["/verify", "/settle"]);
    expect(client.getHealthyFacilitators()).toEqual([facilitator.url]);
  });

  it("moves on from a refusal whose error is an object instead of calling it indeterminate", async () => {
    // How many API gateways answer a rate limited request
    const limited = await stub((_request, respond) =>
      respond(429, { error: { code: 429, message: "Too many requests" } }),
    );
    const working = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xsecond", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [limited.url, working.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const failovers: Array<{ from: string; to: string; error: string }> = [];
    client.on("failover", (event) => failovers.push(event));

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(true);
    expect(result.txHash).toBe("0xsecond");
    expect(failovers).toEqual([
      { from: limited.url, to: working.url, error: "Too many requests" },
    ]);
  });

  it("does not take a body that is not an object for a settle result", async () => {
    const empty = await stub((_request, respond) => respond(429, null));
    const working = await stub((_request, respond) =>
      respond(200, { success: true, txHash: "0xsecond", outcome: "settled" }),
    );

    client = new FailoverClient({
      facilitators: [empty.url, working.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const result = await client.settle(mockPayment);

    expect(result.success).toBe(true);
    expect(result.txHash).toBe("0xsecond");
  });

  it("asks the next facilitator when a verify answer has no verdict", async () => {
    // A rate limiter in front of a facilitator, and a URL that is not one
    for (const [status, body] of [
      [429, { error: "rate_limited" }],
      [404, { error: "not_found" }],
    ] as const) {
      const broken = await stub((_request, respond) => respond(status, body));
      const working = await stub((_request, respond) => respond(200, { valid: true }));

      client = new FailoverClient({
        facilitators: [broken.url, working.url],
        healthcheckMs: 60_000,
        maxRetries: 2,
        timeout: 1000,
        settleTimeout: 2000,
      });

      const failovers: Array<{ from: string; to: string }> = [];
      client.on("failover", ({ from, to }) => failovers.push({ from, to }));

      expect(await client.verify(mockPayment)).toEqual({ valid: true });
      expect(failovers).toEqual([{ from: broken.url, to: working.url }]);
      client.destroy();
    }
  });

  it("does not mistake a rate limit for a verification verdict", async () => {
    const limited = await stub((_request, respond) =>
      respond(429, { valid: false, reason: "rate_limited" }),
    );
    const working = await stub((_request, respond) => respond(200, { valid: true }));

    client = new FailoverClient({
      facilitators: [limited.url, working.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
    });

    const failovers: Array<{ from: string; to: string }> = [];
    client.on("failover", ({ from, to }) => failovers.push({ from, to }));

    expect(await client.verify(mockPayment)).toEqual({ valid: true });
    expect(limited.requests.map(({ path }) => path)).toEqual(["/verify"]);
    expect(working.requests.map(({ path }) => path)).toEqual(["/verify"]);
    expect(failovers).toEqual([{ from: limited.url, to: working.url }]);
  });

  it("never accepts a positive verdict carried by an HTTP error", async () => {
    const broken = await stub((_request, respond) => respond(404, { valid: true }));
    const rejecting = await stub((_request, respond) =>
      respond(402, { valid: false, reason: "insufficient_amount" }),
    );

    client = new FailoverClient({
      facilitators: [broken.url, rejecting.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
    });

    expect(await client.verify(mockPayment)).toEqual({ valid: false, reason: "insufficient_amount" });
    expect(broken.requests.map(({ path }) => path)).toEqual(["/verify"]);
    expect(rejecting.requests.map(({ path }) => path)).toEqual(["/verify"]);
  });

  it("still returns a rejected payment from verify without failing over", async () => {
    const rejecting = await stub((_request, respond) =>
      respond(402, { valid: false, reason: "insufficient_amount" }),
    );
    const other = await stub((_request, respond) => respond(200, { valid: true }));

    client = new FailoverClient({
      facilitators: [rejecting.url, other.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    expect(await client.verify(mockPayment)).toEqual({ valid: false, reason: "insufficient_amount" });
    expect(other.requests).toEqual([]);
  });
});
