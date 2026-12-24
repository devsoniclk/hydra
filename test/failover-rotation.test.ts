import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { FailoverClient } from "../client/failover.js";
import type { PaymentPayload } from "../facilitator/types.js";

const now = Math.floor(Date.now() / 1000);

function payment(nonce: number): PaymentPayload {
  return {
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
        nonce: "0x" + nonce.toString(16).padStart(64, "0"),
      },
    },
  };
}

/** A facilitator that answers every request with the same status and body */
async function facilitator(
  status: number,
  body: unknown,
  delayMs = 0,
): Promise<{ url: string; server: Server; paths: string[] }> {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    req.resume();
    req.on("end", () => {
      setTimeout(() => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, server, paths };
}

describe("FailoverClient rotation", () => {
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

  it("asks every healthy facilitator when payments settle at the same time", async () => {
    // The first facilitator cannot reach its RPC; the second works. The
    // second payment advances the shared rotation, which used to land the
    // first payment back on the facilitator it had already tried.
    const down = await facilitator(
      503,
      { success: false, error: "verification_unavailable", outcome: "not_broadcast", retryable: true },
      50,
    );
    const up = await facilitator(200, { success: true, txHash: "0xok", outcome: "settled" });
    servers.push(down.server, up.server);

    client = new FailoverClient({
      facilitators: [down.url, up.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const [first, second] = await Promise.all([
      client.settle(payment(1)),
      client.settle(payment(2)),
    ]);

    expect(second.success).toBe(true);
    expect(first.success).toBe(true);
    expect(first.txHash).toBe("0xok");
    expect(up.paths.filter((path) => path === "/settle")).toHaveLength(2);
  });

  it("asks every healthy facilitator when verifying at the same time", async () => {
    const down = await facilitator(503, { valid: false, reason: "rpc down", retryable: true }, 50);
    const up = await facilitator(200, { valid: true });
    servers.push(down.server, up.server);

    client = new FailoverClient({
      facilitators: [down.url, up.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
    });

    const [first, second] = await Promise.all([
      client.verify(payment(3)),
      client.verify(payment(4)),
    ]);

    expect(second.valid).toBe(true);
    expect(first.valid).toBe(true);
  });

  it("still reports exhaustion once every facilitator has been asked", async () => {
    const body = { success: false, error: "insufficient funds for gas", outcome: "not_broadcast", retryable: true };
    const a = await facilitator(500, body);
    const b = await facilitator(500, body);
    servers.push(a.server, b.server);

    client = new FailoverClient({
      facilitators: [a.url, b.url],
      healthcheckMs: 60_000,
      maxRetries: 5,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const result = await client.settle(payment(5));

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^all_retries_exhausted/);
    expect(a.paths).toEqual(["/settle"]);
    expect(b.paths).toEqual(["/settle"]);
  });
});

describe("FailoverClient failover events", () => {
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

  it("emits failover when a settle moves on after nothing was broadcast", async () => {
    const down = await facilitator(503, {
      success: false,
      error: "verification_unavailable: evm_verification_error: HTTP request failed",
      outcome: "not_broadcast",
      retryable: true,
    });
    const up = await facilitator(200, { success: true, txHash: "0xok", outcome: "settled" });
    servers.push(down.server, up.server);

    client = new FailoverClient({
      facilitators: [down.url, up.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });
    const events: Array<{ from: string; to: string; error: string }> = [];
    client.on("failover", (event) => events.push(event));

    const result = await client.settle(payment(6));

    expect(result.success).toBe(true);
    expect(events).toEqual([
      {
        from: down.url,
        to: up.url,
        error: "verification_unavailable: evm_verification_error: HTTP request failed",
      },
    ]);
  });

  it("does not emit failover for a transfer that may be on chain", async () => {
    const pending = await facilitator(202, {
      success: false,
      txHash: "0xpending",
      outcome: "pending",
      mayHaveBroadcast: true,
      retryable: false,
    });
    const up = await facilitator(200, { success: true, txHash: "0xok", outcome: "settled" });
    servers.push(pending.server, up.server);

    client = new FailoverClient({
      facilitators: [pending.url, up.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });
    const events: unknown[] = [];
    client.on("failover", (event) => events.push(event));

    const result = await client.settle(payment(7));

    expect(result.txHash).toBe("0xpending");
    expect(events).toEqual([]);
  });

  it("emits one failover per move when the breaker opens", async () => {
    const down = await facilitator(503, {
      success: false,
      error: "verification_unavailable: evm_verification_error: HTTP request failed",
      outcome: "not_broadcast",
      retryable: true,
    });
    const up = await facilitator(200, { success: true, txHash: "0xok", outcome: "settled" });
    servers.push(down.server, up.server);

    client = new FailoverClient({
      facilitators: [down.url, up.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });
    const events: Array<{ from: string; to: string }> = [];
    client.on("failover", (event) => events.push(event));

    for (let i = 0; i < 6; i++) {
      expect((await client.settle(payment(20 + i))).success).toBe(true);
    }

    // The third refusal opens the breaker, and after that the facilitator is
    // not asked at all
    expect(down.paths).toHaveLength(3);
    expect(events).toHaveLength(3);
    for (const event of events) {
      expect(event).toMatchObject({ from: down.url, to: up.url });
    }
  });

  it("emits one failover per move when verify opens the breaker", async () => {
    const down = await facilitator(503, {
      valid: false,
      reason: "evm_verification_error: HTTP request failed",
      retryable: true,
    });
    const up = await facilitator(200, { valid: true });
    servers.push(down.server, up.server);

    client = new FailoverClient({
      facilitators: [down.url, up.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
    });
    const events: Array<{ from: string; to: string }> = [];
    client.on("failover", (event) => events.push(event));

    for (let i = 0; i < 6; i++) {
      expect((await client.verify(payment(30 + i))).valid).toBe(true);
    }

    expect(down.paths).toHaveLength(3);
    expect(events).toHaveLength(3);
    for (const event of events) {
      expect(event).toMatchObject({ from: down.url, to: up.url });
    }
  });

  it("does not emit failover when a pending transfer opens the breaker", async () => {
    const pending = await facilitator(202, {
      success: false,
      txHash: "0xpending",
      outcome: "pending",
      mayHaveBroadcast: true,
      retryable: false,
    });
    servers.push(pending.server);

    client = new FailoverClient({
      facilitators: [pending.url],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });
    const events: unknown[] = [];
    client.on("failover", (event) => events.push(event));

    for (let i = 0; i < 3; i++) {
      expect((await client.settle(payment(40 + i))).txHash).toBe("0xpending");
    }

    expect(client.getHealthyFacilitators()).toEqual([]);
    expect(events).toEqual([]);
  });
});
