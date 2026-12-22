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

/** Refuses every settle as not broadcast; answers /health after healthDelayMs */
async function facilitator(healthDelayMs: number): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/health") {
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
        }, healthDelayMs);
        return;
      }
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ success: false, error: "down", outcome: "not_broadcast", retryable: true }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, server };
}

describe("FailoverClient health checks", () => {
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

  /** Open the facilitator's breaker, then collect recovery events for a while */
  async function recoveriesAfterBreakerOpens(healthDelayMs: number): Promise<unknown[]> {
    const { url, server } = await facilitator(healthDelayMs);
    servers.push(server);

    client = new FailoverClient({
      facilitators: [url],
      healthcheckMs: 50,
      circuitBreakerDurationMs: 1,
      maxRetries: 1,
      timeout: 100,
      settleTimeout: 1000,
    });
    const recoveries: unknown[] = [];
    client.on("recovery", (event) => recoveries.push(event));

    for (let i = 0; i < 3; i++) await client.settle(payment(i + 1));
    await new Promise((resolve) => setTimeout(resolve, 700));
    return recoveries;
  }

  it("brings a facilitator back when /health answers within the timeout", async () => {
    expect((await recoveriesAfterBreakerOpens(0)).length).toBeGreaterThan(0);
  });

  it("treats a /health slower than the configured timeout as failed", async () => {
    expect(await recoveriesAfterBreakerOpens(300)).toEqual([]);
  });
});
