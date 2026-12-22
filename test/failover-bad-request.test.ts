import { describe, it, expect, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { FailoverClient } from "../client/failover.js";
import { createApp } from "../facilitator/server.js";
import { SettleEndpoint } from "../facilitator/settle-endpoint.js";
import { ReceiptGenerator } from "../facilitator/receipts.js";
import type { PaymentPayload } from "../facilitator/types.js";

/** A Hydra facilitator over HTTP, with modules that never reach a chain */
async function hydra(maxBodyBytes?: number): Promise<{ url: string; server: ServerType; settles: () => number }> {
  let settles = 0;
  const verifyModule = { verifyPayment: async () => ({ valid: true }) };
  const receiptGenerator = new ReceiptGenerator();
  const settleEndpoint = new SettleEndpoint({
    verifyModule,
    settleModule: {
      settle: async () => {
        settles++;
        return { success: true, txHash: "0xok", outcome: "settled" as const };
      },
    },
    receiptGenerator,
  });
  const app = createApp({ verifyModule, settleEndpoint, receiptGenerator }, { maxBodyBytes });
  const server = await new Promise<ServerType>((resolve) => {
    const started = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(started));
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, server, settles: () => settles };
}

describe("FailoverClient and requests a facilitator cannot read", () => {
  const servers: ServerType[] = [];
  let client: FailoverClient | undefined;

  afterEach(async () => {
    client?.destroy();
    client = undefined;
    while (servers.length > 0) {
      const server = servers.pop()!;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("does not take facilitators out of rotation for a payload that is not an object", async () => {
    const first = await hydra();
    const second = await hydra();
    servers.push(first.server, second.server);

    client = new FailoverClient({
      facilitators: [first.url, second.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    // What a resource server passes on when a payer sends X-PAYMENT "0"
    const junk = 0 as unknown as PaymentPayload;
    for (let i = 0; i < 3; i++) {
      const result = await client.settle(junk);
      expect(result.success).toBe(false);
      expect(result.error).toBe("missing_payment_payload");
    }

    expect(client.getHealthyFacilitators()).toEqual([first.url, second.url]);
  });

  it("does not take a facilitator out of rotation for an oversized payload", async () => {
    const facilitator = await hydra(64);
    servers.push(facilitator.server);

    client = new FailoverClient({
      facilitators: [facilitator.url],
      healthcheckMs: 60_000,
      maxRetries: 1,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const oversized = { x402Version: 1, padding: "x".repeat(200) } as unknown as PaymentPayload;
    for (let i = 0; i < 3; i++) {
      expect((await client.settle(oversized)).success).toBe(false);
    }

    expect(client.getHealthyFacilitators()).toEqual([facilitator.url]);
    expect(facilitator.settles()).toBe(0);
  });

  it("returns an oversized verify request as invalid without failing over", async () => {
    const first = await hydra(64);
    const second = await hydra(64);
    servers.push(first.server, second.server);

    client = new FailoverClient({
      facilitators: [first.url, second.url],
      healthcheckMs: 60_000,
      maxRetries: 2,
      timeout: 1000,
      settleTimeout: 2000,
    });

    const failovers: unknown[] = [];
    client.on("failover", (event) => failovers.push(event));

    const oversized = { x402Version: 1, padding: "x".repeat(200) } as unknown as PaymentPayload;
    for (let i = 0; i < 3; i++) {
      expect(await client.verify(oversized)).toEqual({ valid: false, reason: "payload_too_large" });
    }

    expect(failovers).toEqual([]);
    expect(client.getHealthyFacilitators()).toEqual([first.url, second.url]);
  });
});
