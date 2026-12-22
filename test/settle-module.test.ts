import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { SettleModule } from "../facilitator/settle/index.js";
import { SettleEndpoint } from "../facilitator/settle-endpoint.js";
import { ReceiptGenerator } from "../facilitator/receipts.js";
import { ReplayGuard } from "../facilitator/replay-guard.js";
import { FailoverClient } from "../client/failover.js";
import type { PaymentPayload } from "../facilitator/types.js";

const now = Math.floor(Date.now() / 1000);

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
      nonce: "0x" + "00".repeat(31) + "05",
    },
  },
};

/** A facilitator started without SETTLER_KEY or SOLANA_RPC_URL */
function verifyOnlyModule(): SettleModule {
  vi.stubEnv("SETTLER_KEY", "");
  vi.stubEnv("SOLANA_RPC_URL", "");
  return new SettleModule({});
}

/** Serve an endpoint over HTTP the way the facilitator's /settle route does */
async function listen(
  handle: (body: unknown) => Promise<{ status: number; body: unknown }>,
): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      const { status, body } = await handle(JSON.parse(raw));
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, server };
}

describe("SettleModule without a settler", () => {
  const servers: Server[] = [];
  let client: FailoverClient | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    client?.destroy();
    client = undefined;
    while (servers.length > 0) {
      const server = servers.pop()!;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("says that nothing was broadcast, on either network", async () => {
    const module = verifyOnlyModule();

    for (const network of ["base", "solana"]) {
      const result = await module.settle({ ...payment, network });
      expect(result.success).toBe(false);
      expect(result.error).toBe(`${network}_settler_not_configured`);
      expect(result.outcome).toBe("not_broadcast");
      expect(result.mayHaveBroadcast).toBe(false);
      expect(result.retryable).toBe(true);
    }
  });

  it("leaves the nonce free when /settle cannot send the payment", async () => {
    const replayGuard = new ReplayGuard();
    const endpoint = new SettleEndpoint({
      verifyModule: { verifyPayment: async () => ({ valid: true }) },
      settleModule: verifyOnlyModule(),
      receiptGenerator: new ReceiptGenerator(),
      replayGuard,
    });

    const response = await endpoint.handle({ paymentPayload: payment });

    expect(response.status).toBe(500);
    expect(response.body.outcome).toBe("not_broadcast");
    expect(response.body.retryable).toBe(true);
    expect(replayGuard.isAuthorizationUsed(payment)).toBe(false);
    replayGuard.destroy();
  });

  it("lets the failover client settle on the next facilitator", async () => {
    const endpoint = new SettleEndpoint({
      verifyModule: { verifyPayment: async () => ({ valid: true }) },
      settleModule: verifyOnlyModule(),
      receiptGenerator: new ReceiptGenerator(),
    });
    const verifyOnly = await listen((body) => endpoint.handle(body));
    let settledByNext = 0;
    const next = await listen(async () => {
      settledByNext++;
      return { status: 200, body: { success: true, txHash: "0xsecond", outcome: "settled" } };
    });
    servers.push(verifyOnly.server, next.server);

    client = new FailoverClient({
      facilitators: [verifyOnly.url, next.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const result = await client.settle(payment);

    expect(result.success).toBe(true);
    expect(result.txHash).toBe("0xsecond");
    expect(settledByNext).toBe(1);
  });
});
