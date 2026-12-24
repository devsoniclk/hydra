/**
 * Hydra Facilitator HTTP Server
 *
 * Hono-based HTTP server implementing the x402 verify/settle API.
 */

import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { bodyLimit } from "hono/body-limit";
import type { Context } from "hono";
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

/**
 * Describe an RPC URL for the startup log without leaking its credentials
 *
 * Hosted RPC providers put the API key in the path, the query or the user
 * info, and the whole URL used to be printed, so the key ended up in every log
 * aggregator the process wrote to. Only the scheme and host are shown.
 */
export function describeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const hidden = url.username || url.password || url.pathname.length > 1 || url.search;
    return `${url.protocol}//${url.host}${hidden ? " (path and credentials hidden)" : ""}`;
  } catch {
    return "set (not a valid URL)";
  }
}

/** Read RECEIPT_TIMEOUT_MS, refusing anything that is not a positive whole number */
export function parseReceiptTimeout(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 30_000;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new Error(`RECEIPT_TIMEOUT_MS must be a positive number of milliseconds, got "${raw}"`);
  }
  return Number(raw);
}

/** Read MAX_BODY_BYTES, refusing anything that is not a positive whole number */
export function parseMaxBodyBytes(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_MAX_BODY_BYTES;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new Error(`MAX_BODY_BYTES must be a positive number of bytes, got "${raw}"`);
  }
  return Number(raw);
}

/** A batch of a few hundred payments fits comfortably; anything bigger is refused */
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

/**
 * Read PORT, refusing anything that is not a TCP port number
 *
 * parseInt turned an empty PORT into NaN, which crashed the listen call with
 * a Node stack trace, and read "8402abc" as 8402 without a word.
 */
export function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 8402;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    throw new Error(`PORT must be a whole number from 1 to 65535, got "${raw}"`);
  }
  return Number(raw);
}

const PORT = (() => {
  try {
    return parsePort(process.env.PORT);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
})();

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
const CASPER_FACILITATOR_URL = process.env.CASPER_FACILITATOR_URL ?? "";
const LOG_LEVEL = process.env.LOG_LEVEL ?? "info";
const RECEIPT_TIMEOUT_MS = (() => {
  try {
    return parseReceiptTimeout(process.env.RECEIPT_TIMEOUT_MS);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
})();

const MAX_BODY_BYTES = (() => {
  try {
    return parseMaxBodyBytes(process.env.MAX_BODY_BYTES);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
})();

const startTime = Date.now();

/** Options for createApp that do not replace a module */
export interface AppOptions {
  /** Largest request body /verify and /settle accept, in bytes */
  maxBodyBytes?: number;
}

type JsonBody =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; reason: "invalid_json" | "payload_too_large" };

/**
 * Read the request body as a JSON object
 *
 * A malformed body used to throw inside the route and come back as a 500
 * server_error, which tells the caller to retry rather than fix the request.
 * A body sent without Content-Length is measured while it is read, so the
 * size limit can also surface here.
 */
async function readJsonBody(c: Context): Promise<JsonBody> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (error) {
    if (error instanceof Error && error.name === "BodyLimitError") {
      return { ok: false, reason: "payload_too_large" };
    }
    return { ok: false, reason: "invalid_json" };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, reason: "invalid_json" };
  }
  return { ok: true, body: body as Record<string, unknown> };
}

/** The parts of the server that a test can replace */
export interface AppDependencies {
  verifyModule: VerifyLike;
  settleEndpoint: { handle(body: unknown): Promise<SettleResponse> };
  receiptGenerator: Pick<ReceiptGenerator, "generateHeader">;
}

/**
 * Build the HTTP app around the modules it answers from
 */
export function createApp(deps: AppDependencies, options: AppOptions = {}): Hono {
  const app = new Hono();
  const maxSize = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const tooLarge = (c: Context) => c.json({ error: "payload_too_large", maxBytes: maxSize }, 413);

  // Middleware
  app.use("*", cors());
  app.use("*", logger());

  // A payment request is a few kilobytes. Without a cap the whole body was
  // buffered and parsed whatever its size.
  for (const path of ["/verify", "/settle"]) {
    app.use(
      path,
      bodyLimit({
        maxSize,
        onError: tooLarge,
      }),
    );
  }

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
      const read = await readJsonBody(c);
      if (!read.ok) {
        return read.reason === "payload_too_large"
          ? tooLarge(c)
          : c.json({ valid: false, reason: "invalid_json" }, 400);
      }
      const body = read.body as unknown as PaymentRequest;

      if (!body.paymentPayload) {
        return c.json({ valid: false, reason: "missing_payment_payload" }, 400);
      }

      const result = await deps.verifyModule.verifyPayment(
        body.paymentPayload,
        body.paymentRequirements,
      );

      // A check the facilitator could not run is its own outage: 503 lets a
      // client try another facilitator, where 402 says the payment is bad.
      if (!result.valid) {
        return c.json(result, result.retryable ? 503 : 402);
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
      const read = await readJsonBody(c);
      if (!read.ok) {
        return read.reason === "payload_too_large"
          ? tooLarge(c)
          : c.json({ success: false, error: "invalid_json" }, 400);
      }

      const response = await deps.settleEndpoint.handle(read.body);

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

const app = createApp({ verifyModule, settleEndpoint, receiptGenerator }, { maxBodyBytes: MAX_BODY_BYTES });

// Start server
const server = {
  port: PORT,
  fetch: app.fetch,
};

console.log(`Hydra facilitator starting on port ${PORT}`);
console.log(`  RPC URL: ${describeUrl(RPC_URL)}`);
console.log(`  Settler: ${SETTLER_KEY ? "configured" : "not configured (verify-only mode)"}`);
console.log(`  Solana: ${SOLANA_RPC_URL ? `settling via ${describeUrl(SOLANA_RPC_URL)}` : "not configured (set SOLANA_RPC_URL to settle)"}`);
console.log(
  `  Casper: ${
    CASPER_FACILITATOR_URL
      ? `via ${describeUrl(CASPER_FACILITATOR_URL)}${process.env.CASPER_FACILITATOR_API_KEY ? "" : " (no CASPER_FACILITATOR_API_KEY set)"}`
      : "off (set CASPER_FACILITATOR_URL to verify and settle Casper payments)"
  }`,
);
console.log("  Nonces: in memory, per instance");
if (REDIS_URL) {
  console.warn(
    "  REDIS_URL is set but not used: Hydra has no shared nonce store yet, so each instance keeps its own.",
  );
}
console.log(`  Receipt wait: ${RECEIPT_TIMEOUT_MS}ms`);
console.log(`  Body limit: ${MAX_BODY_BYTES} bytes`);

export { app };
export default server;

// Run if executed directly
// Compared as URLs, so a path with spaces or other escaped characters still
// matches. A plain "file://" + path comparison never did for those.
const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  const { serve } = await import("@hono/node-server");
  serve(server, (info) => {
    console.log(`Hydra facilitator listening on http://localhost:${info.port}`);
  });
}
