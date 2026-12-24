/**
 * Example: Paying agent that uses x402 to access paid resources
 *
 * This demonstrates how an agent can:
 * 1. Discover a paid resource (receive 402)
 * 2. Create a payment payload
 * 3. Send payment with the request
 * 4. Handle the response
 *
 * The agent never settles. The resource server settles the payment it is
 * sent, so a payment the agent settled itself would reach the server already
 * spent, and a server using another facilitator would refuse it.
 */

import { FailoverClient } from "../client/failover.js";
import type { PaymentPayload, PaymentRequirements } from "../facilitator/types.js";

const FACILITATORS = [
  process.env.FACILITATOR_URL ?? "http://localhost:8402",
  "https://facilitator.example.com",
];

const RESOURCE_URL = process.env.RESOURCE_URL ?? "http://localhost:3000/api/complete";

/**
 * Create a mock payment payload
 * In production, this would be created by the wallet/agent
 * using the actual EIP-3009 signing flow.
 */
function createPaymentPayload(
  from: string,
  requirements: PaymentRequirements,
  nonce: string,
): PaymentPayload {
  const now = Math.floor(Date.now() / 1000);

  return {
    x402Version: 1,
    scheme: requirements.scheme,
    network: requirements.network,
    payload: {
      signature: "0x" + "a".repeat(130), // Mock signature
      authorization: {
        from,
        to: requirements.payTo,
        value: requirements.maxAmountRequired,
        validAfter: String(now - 60),
        validBefore: String(now + 300), // 5 min window
        nonce: "0x" + nonce.padStart(64, "0"),
      },
    },
  };
}

async function main() {
  console.log("=== Hydra Paying Agent Example ===\n");

  // Initialize failover client
  const client = new FailoverClient({
    facilitators: FACILITATORS,
    healthcheckMs: 10_000,
    circuitBreakerDurationMs: 30_000,
    maxRetries: 2,
  });

  // Listen for failover events
  client.on("failover", ({ from, to, error }) => {
    console.log(`[FAILOVER] ${from} -> ${to}: ${error}`);
  });

  client.on("recovery", ({ facilitator }) => {
    console.log(`[RECOVERY] ${facilitator} is back online`);
  });

  const request = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Hello, world!" }),
  };

  try {
    // 1. Ask for the resource and learn its price
    const offer = await fetch(RESOURCE_URL, request);
    if (offer.status !== 402) {
      console.log(`No payment asked for (HTTP ${offer.status}):`, await offer.json());
      return;
    }
    const { paymentRequired } = (await offer.json()) as { paymentRequired: PaymentRequirements };
    console.log("Payment required:", paymentRequired);

    // 2. Pay exactly what the server asked for
    const payment = createPaymentPayload("0xPAYER_ADDRESS", paymentRequired, "abc123");

    // Optional: check the payment before sending it. This settles nothing.
    const verifyResult = await client.verify(payment, paymentRequired);
    console.log("Verify result:", verifyResult);
    if (!verifyResult.valid) return;

    // 3. Send the payment with the request; the resource server settles it
    const paymentHeader = Buffer.from(JSON.stringify(payment)).toString("base64");
    const response = await fetch(RESOURCE_URL, {
      ...request,
      headers: { ...request.headers, "X-PAYMENT": paymentHeader },
    });

    // 4. A 202 means the transfer is on its way: send the same X-PAYMENT
    // again later rather than paying a second time
    console.log(`\nResource response (HTTP ${response.status}):`, await response.json());
    const receipt = response.headers.get("X-PAYMENT-RESPONSE");
    if (receipt) console.log("Receipt:", receipt);
  } catch (error) {
    console.error("Payment failed:", error);
  } finally {
    // Cleanup
    client.destroy();
  }
}

main().catch(console.error);
