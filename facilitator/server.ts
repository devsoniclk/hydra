/**
 * Hydra Facilitator HTTP Server
 *
 * Hono-based HTTP server implementing the x402 verify/settle API.
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { VerifyModule } from "./verify.js";
import { SettleModule } from "./settle/index.js";
import { SettleEndpoint, type SettleResponse, type VerifyLike } from "./settle-endpoint.js";
import { ReceiptGenerator } from "./receipts.js";
import { ReplayGuard } from "./replay-guard.js";
import type { PaymentPayload, PaymentRequirements } from "./types.js";

/** Request body of /verify and /settle */
interface PaymentRequest {
  paymentPayload: PaymentPayload;
  /** The resource server's price and address; checked when present */
  paymentRequirements?: PaymentRequirements;
}

const PORT = parseInt(process.env.PORT ?? "8402", 10);
const RPC_URL = process.env.RPC_URL ?? "https://mainnet.base.org";

/**
 * Read SETTLER_KEY, refusing anything that is not a 32-byte hex key
 *
 * A placeholder left in place used to crash on the first privateKeyToAccount
 * call with a viem stack trace, which reads as a broken install rather than a
 * bad environment variable.
 */
export function parseSettlerKey(raw: string): string {
  if (!raw) return "";

  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(
      "SETTLER_KEY is not a 32-byte hex private key: expected 0x followed by 64 " +
        `hex characters, got ${raw.length} characters. Unset SETTLER_KEY to run ` +
        "in verify-only mode.",
    );
  }

  return raw;
}

const SETTLER_KEY = (() => {
  try {
    return parseSettlerKey(process.env.SETTLER_KEY ?? "");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
})();
const REDIS_URL = process.env.REDIS_URL ?? "";
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL ?? "";
const LOG_LEVEL = process.env.LOG_LEVEL ?? "info";
const RECEIPT_TIMEOUT_MS = parseInt(process.env.RECEIPT_TIMEOUT_MS ?? "30000", 10);

const startTime = Date.now();

/** The parts of the server that a test can replace */
export interface AppDependencies {
  verifyModule: VerifyLike;
  settleEndpoint: { handle(body: unknown): Promise<SettleResponse> };
  receiptGenerator: Pick<ReceiptGenerator, "generateHeader">;
}

/**
 * Build the HTTP app around the modules it answers from
 */
export function createApp(deps: AppDependencies): Hono {
  const app = new Hono();

  // Middleware
  app.use("*", cors());
  app.use("*", logger());

  // Health check
  app.get("/health", (c) => {
    return c.json({
      status: "ok",
      uptime: Math.floor((Date.now() - startTime) / 1000),
      version: "0.1.0",
    });
  });

  // Verify endpoint
  app.post("/verify", async (c) => {
    try {
      const body = await c.req.json<PaymentRequest>();

      if (!body.paymentPayload) {
        return c.json({ valid: false, reason: "missing_payment_payload" }, 400);
      }

      const result = await deps.verifyModule.verifyPayment(
        body.paymentPayload,
        body.paymentRequirements,
      );

      if (!result.valid) {
        return c.json(result, 402);
      }

      return c.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      return c.json({ valid: false, reason: `server_error: ${message}` }, 500);
    }
  });

  // Settle endpoint
  app.post("/settle", async (c) => {
    try {
      const body = await c.req.json<PaymentRequest>();
      const response = await deps.settleEndpoint.handle(body);

      if (response.header) {
        c.header("X-PAYMENT-RESPONSE", response.header);
      }

      return c.json(response.body, response.status);
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal_error";
      return c.json({ success: false, error: `server_error: ${message}` }, 500);
    }
  });

  // 404 handler
  app.notFound((c) => {
    return c.json({ error: "not_found" }, 404);
  });

  // Error handler
  app.onError((err, c) => {
    console.error("Unhandled error:", err);
    return c.json({ error: "internal_server_error" }, 500);
  });

  return app;
}

// Initialize components
const replayGuard = new ReplayGuard({
  redisUrl: REDIS_URL || undefined,
  defaultTtlSeconds: 3600,
});

const verifyModule = new VerifyModule({
  rpcUrl: RPC_URL,
  replayGuard,
  solanaRpcUrl: SOLANA_RPC_URL || undefined,
});

const settleModule = new SettleModule({
  rpcUrl: RPC_URL,
  settlerKey: SETTLER_KEY || undefined,
  receiptTimeoutMs: RECEIPT_TIMEOUT_MS,
  solana: SOLANA_RPC_URL ? { rpcUrl: SOLANA_RPC_URL } : undefined,
});

const receiptGenerator = new ReceiptGenerator();

const settleEndpoint = new SettleEndpoint({
  verifyModule,
  settleModule,
  receiptGenerator,
  replayGuard,
});

const app = createApp({ verifyModule, settleEndpoint, receiptGenerator });

// Start server
const server = {
  port: PORT,
  fetch: app.fetch,
};

console.log(`Hydra facilitator starting on port ${PORT}`);
console.log(`  RPC URL: ${RPC_URL}`);
console.log(`  Settler: ${SETTLER_KEY ? "configured" : "not configured (verify-only mode)"}`);
console.log(`  Solana: ${SOLANA_RPC_URL ? `settling via ${SOLANA_RPC_URL}` : "not configured (set SOLANA_RPC_URL to settle)"}`);
console.log(`  Redis: ${REDIS_URL || "in-memory nonces"}`);
console.log(`  Receipt wait: ${RECEIPT_TIMEOUT_MS}ms`);

export { app };
export default server;

// Run if executed directly
const isMainModule = import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  const { serve } = await import("@hono/node-server");
  serve(server, (info) => {
    console.log(`Hydra facilitator listening on http://localhost:${info.port}`);
  });
}
