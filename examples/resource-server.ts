/**
 * Example: x402-accepting resource server
 *
 * This demonstrates how to use Hydra as a payment gate for an API.
 * When a request comes in without payment, it returns 402 with payment instructions.
 * When payment is provided, it verifies and settles via the facilitator.
 */

import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { PaymentPayload, PaymentRequirements } from "../facilitator/types.js";

const FACILITATOR_URL = process.env.FACILITATOR_URL ?? "http://localhost:8402";
const PORT = parseInt(process.env.PORT ?? "3000", 10);

/**
 * What this server charges. It goes to the facilitator with every payment, so
 * the facilitator checks the payer paid this address at least this much: the
 * payload alone is written by the payer and can name any recipient or amount.
 */
const REQUIREMENTS: PaymentRequirements = {
  scheme: "exact",
  network: "base",
  maxAmountRequired: "1000000", // 1 USDC (6 decimals)
  payTo: process.env.PAY_TO ?? "0xYOUR_RECIPIENT_ADDRESS",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC on Base
};

/**
 * Transfers this server has already served. The facilitator answers a repeat
 * of a payment with the first success again, marked repeat: true, so without
 * this a replayed X-PAYMENT header would be served again for the same money.
 * Keep it in a shared store when more than one instance runs.
 */
const served = new Set<string>();

const app = new Hono();

/**
 * Example paid resource: AI completion endpoint
 */
app.post("/api/complete", async (c) => {
  // Check for x402 payment header
  const paymentHeader = c.req.header("X-PAYMENT");

  if (!paymentHeader) {
    // Return 402 with payment required instructions
    return c.json(
      {
        x402Version: 1,
        paymentRequired: {
          ...REQUIREMENTS,
          description: "AI completion request",
        },
      },
      402,
    );
  }

  let paymentPayload: PaymentPayload;
  try {
    paymentPayload = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf-8"));
  } catch {
    return c.json({ error: "invalid_payment_header" }, 400);
  }

  try {
    // Verify with facilitator
    const verifyResponse = await fetch(`${FACILITATOR_URL}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentPayload, paymentRequirements: REQUIREMENTS }),
    });

    const verifyResult = (await verifyResponse.json()) as { valid: boolean; reason?: string };

    if (!verifyResult.valid) {
      // A 5xx means the facilitator could not check the payment, for example
      // because it lost its RPC. That says nothing about the payment.
      if (verifyResponse.status >= 500) {
        return c.json({ error: "facilitator_unavailable", reason: verifyResult.reason }, 503);
      }
      return c.json({ error: "payment_invalid", reason: verifyResult.reason }, 402);
    }

    // Settle the payment
    const settleResponse = await fetch(`${FACILITATOR_URL}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentPayload, paymentRequirements: REQUIREMENTS }),
    });

    const settleResult = (await settleResponse.json()) as {
      success: boolean;
      txHash?: string;
      error?: string;
      outcome?: string;
      repeat?: boolean;
    };

    // Broadcast but not confirmed yet. The payer must not pay again: the same
    // X-PAYMENT sent later is answered with the transfer once it lands.
    if (settleResponse.status === 202) {
      return c.json(
        { error: "payment_pending", txHash: settleResult.txHash, outcome: settleResult.outcome },
        202,
      );
    }

    if (!settleResult.success) {
      if (settleResponse.status === 402) {
        return c.json({ error: "payment_invalid", reason: settleResult.error }, 402);
      }
      if (settleResponse.status === 503) {
        return c.json({ error: "facilitator_unavailable", reason: settleResult.error }, 503);
      }
      return c.json(
        { error: "settlement_failed", reason: settleResult.error, outcome: settleResult.outcome },
        502,
      );
    }

    // Grant access once per payment
    const paymentId = `${paymentPayload.network}:${settleResult.txHash}`;
    if (served.has(paymentId)) {
      return c.json({ error: "payment_already_used", txHash: settleResult.txHash }, 402);
    }
    served.add(paymentId);

    // Return the resource with payment proof header
    const paymentResponseHeader = settleResponse.headers.get("X-PAYMENT-RESPONSE");
    if (paymentResponseHeader) {
      c.header("X-PAYMENT-RESPONSE", paymentResponseHeader);
    }

    // Generate the actual resource
    return c.json({
      completion: "This is a simulated AI completion response.",
      model: "hydra-demo-v1",
      usage: { tokens: 42 },
    });
  } catch (error) {
    console.error("Payment processing error:", error);
    return c.json({ error: "payment_processing_failed" }, 500);
  }
});

// Health check
app.get("/health", (c) => c.json({ status: "ok" }));

export default app;

// Exporting the app alone never opened a port, so running this file printed
// its banner and exited.
const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  serve({ fetch: app.fetch, port: PORT }, (info) => {
    console.log(`Resource server listening on http://localhost:${info.port}`);
    console.log(`  Facilitator: ${FACILITATOR_URL}`);
  });
}
