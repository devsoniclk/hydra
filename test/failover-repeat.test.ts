import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { FailoverClient } from "../client/failover.js";
import type { PaymentPayload, PaymentRequirements } from "../facilitator/types.js";

const now = Math.floor(Date.now() / 1000);

const first: PaymentPayload = {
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
      nonce: "0x" + "00".repeat(31) + "09",
    },
  },
};

const requirements: PaymentRequirements = {
  scheme: "exact",
  network: "base",
  maxAmountRequired: "1000000",
  payTo: first.payload.authorization.to,
};

describe("FailoverClient repeated payments", () => {
  let server: Server | undefined;
  let client: FailoverClient | undefined;

  afterEach(async () => {
    client?.destroy();
    client = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  /** A facilitator that settles the first payment and refuses its nonce after */
  async function facilitator(): Promise<{ url: string; settles: unknown[] }> {
    const settles: unknown[] = [];
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        settles.push(JSON.parse(raw));
        const [status, body] =
          settles.length === 1
            ? [200, { success: true, txHash: "0xfirst", outcome: "settled" }]
            : [402, { success: false, error: "verification_failed: nonce_already_used" }];
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return { url: `http://127.0.0.1:${port}`, settles };
  }

  it("does not answer a different payment with the same nonce from memory", async () => {
    const { url, settles } = await facilitator();
    client = new FailoverClient({
      facilitators: [url],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });

    expect((await client.settle(first, requirements)).txHash).toBe("0xfirst");

    // Same payer and nonce, but another payment: a fresh signature over a
    // larger amount. Only the facilitator can say whether it is valid.
    const other: PaymentPayload = {
      ...first,
      payload: {
        signature: "0x" + "b".repeat(130),
        authorization: { ...first.payload.authorization, value: "5000000" },
      },
    };
    const result = await client.settle(other, requirements);

    expect(result.success).toBe(false);
    expect(result.txHash).toBeUndefined();
    expect(result.error).toBe("verification_failed: nonce_already_used");
    expect(settles).toHaveLength(2);
  });

  it("still answers an exact retry from memory", async () => {
    const { url, settles } = await facilitator();
    client = new FailoverClient({
      facilitators: [url],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const original = await client.settle(first, requirements);
    const retry = await client.settle(structuredClone(first), requirements);

    expect(original.repeat).toBeUndefined();
    expect(retry.success).toBe(true);
    expect(retry.txHash).toBe("0xfirst");
    expect(retry.repeat).toBe(true);
    expect(settles).toHaveLength(1);
  });
});
