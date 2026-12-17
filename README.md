# hydra

x402 has one failure mode nobody talks about: the facilitator goes down, and all payments stop. Every agent using that facilitator is dead in the water.

Hydra solves this two ways. First, it's a self-hostable x402 facilitator you can run yourself instead of depending on someone else's infrastructure. Second, it ships a failover client that automatically routes around dead facilitators — yours, public ones, friends' instances, whatever you configure.

## Run your own facilitator

```bash
git clone https://github.com/devsoniclk/hydra && cd hydra
npm install && npm run build
PORT=8402 RPC_URL=https://mainnet.base.org SETTLER_KEY=0xYOUR_PRIVATE_KEY npm start

# or build the image yourself
docker build -t hydra .
docker run -p 8402:8402 \
  -e RPC_URL=https://mainnet.base.org \
  -e SETTLER_KEY=0xYOUR_PRIVATE_KEY \
  hydra
```

Implements the full x402 verify + settle flow for Base/USDC (EIP-3009), Solana/USDC, and Casper/wCSPR. Replay protection via nonce deduplication. Receipts via `X-PAYMENT-RESPONSE` header.

## Failover client

```typescript
// Not published to npm. From a clone, import it directly:
import { FailoverClient } from "./client/index.js";

const client = new FailoverClient({
  facilitators: [
    "http://localhost:8402",           // yours
    "https://backup.example.com",      // friend's
    "https://x402-facilitator.cspr.cloud", // Casper (public, hosted)
    "https://public-facilitator.x402.org",  // fallback
  ],
  healthcheckMs: 15_000,
  circuitBreakerDurationMs: 60_000,
  maxRetries: 3,
});

client.on("failover", ({ from, to, error }) => {
  console.log(`failover: ${from} → ${to}`);
});

const result = await client.settle(paymentPayload);
```

The router runs health checks on all configured facilitators and maintains a circuit breaker per endpoint. Failed facilitators get removed from rotation and retried after `circuitBreakerDurationMs`.

## When a settlement is slow or uncertain

A settle is the one call where a failure is not automatically safe to retry: a
facilitator that broadcast the transfer and then lost the receipt has already
moved the payer's money. So every settle result says where it got to, and every
result that has a hash carries it, failures included.

| `outcome` | HTTP | What it means |
|---|---|---|
| `settled` | 200 | Confirmed on chain, `txHash` is final |
| `pending` | 202 | Broadcast, not confirmed inside `RECEIPT_TIMEOUT_MS`. `txHash` identifies the transfer |
| `reverted` | 500 | Mined and reverted. The nonce is spent, so retrying cannot help |
| `not_broadcast` | 500 | Rejected before it reached the chain. Safe to retry, `retryable: true` |
| `unknown` | 202 | Failed after it may have reached the chain, and there is no hash |

A facilitator remembers each authorization nonce it broadcast, so the same
payment sent twice answers with the first attempt's result instead of submitting
a second transfer, and it turns into `settled` if the receipt has landed in the
meantime.

`FailoverClient` reads this. It moves to the next facilitator only when the
facilitator says nothing was broadcast, or refuses with a 4xx. A 5xx with no
outcome, a 202, or its own timeout stops the failover and returns the hash,
because the same authorization can only settle once and a second facilitator
would just fail on the nonce. An exact retry of a payment that settled or is
pending returns the first result rather than posting it again.

The client's `settleTimeout` (default 60s) has to outlast the facilitator's
receipt wait, or the client aborts a settlement the facilitator is still
working on.

## Solana payments

On Solana the payer builds and signs the whole transaction, and pays its fee, so
Hydra needs no key of its own there. The payload carries it like this:

- `payload.signature`: the base64 transaction, fully signed by the payer
- `authorization.from`: the payer's wallet, which must own the source token account and sign the transfer
- `authorization.to`: the recipient's wallet. Hydra checks on chain that the destination token account belongs to it and holds USDC
- `authorization.value`: the amount in base units (6 decimals)
- `authorization.nonce`: the transaction id, which is the transaction's first signature in base58

The transaction may hold one SPL Token `TransferChecked` of USDC and optional
ComputeBudget instructions, and nothing else. Address lookup tables are refused.
`/verify` checks every signature, the transfer, the destination account and a
simulation. `/settle` does the same checks, sends the transaction and waits for
it to be confirmed, answering `202` with the transaction id if it is still
pending when `RECEIPT_TIMEOUT_MS` runs out.

## Casper settlement

Casper settles wCSPR (a CEP-18 token, 9 decimals — the base unit is the mote) by
delegating deploy construction to a Casper x402 facilitator over plain HTTP, so
Hydra needs no Casper SDK dependency. The public hosted facilitator at
`https://x402-facilitator.cspr.cloud` is free to point at and requires no auth,
so a Casper-settling Hydra instance works out of the box:

```bash
PORT=8402 \
CASPER_FACILITATOR_URL=https://x402-facilitator.cspr.cloud \
CASPER_NETWORK=casper:casper \
npm start
```

Payloads use the CAIP-2 network ids `casper:casper` (mainnet) and
`casper:casper-test` (testnet); the short aliases `casper` and `casper-testnet`
are accepted and normalised. Amounts are exact integer motes — sub-mote
precision raises `invalid_casper_amount` rather than being silently truncated.

```typescript
import { CasperSettler } from "hydra/facilitator";

const settler = new CasperSettler({ network: "casper:casper" });
const result = await settler.settle(paymentPayload);
// → { success: true, txHash: "<deploy hash>", proof: { ... } }
```

## API endpoints

`POST /verify` — validates signature, balance, nonce, expiry without settling.

`POST /settle` — settles on-chain and returns `{ txHash, blockNumber, proof }`, or `202` with the `txHash` when the transfer is broadcast but not confirmed yet.

Both take `{ paymentPayload, paymentRequirements }`. Send `paymentRequirements` (`scheme`, `network`, `maxAmountRequired`, `payTo`, optional `asset`) from the resource server: it is the only part that says who must be paid and how much, and Hydra rejects a payment that goes elsewhere (`recipient_mismatch`) or pays less (`insufficient_amount`). Without it Hydra checks only that the payload is consistent, so the resource server has to compare `to` and `value` itself.

`GET /health` — uptime + version check for load balancers and the failover client.

## Config

| Env var | Default | What it does |
|---|---|---|
| `PORT` | `8402` | Listen port |
| `RPC_URL` | `https://mainnet.base.org` | EVM RPC |
| `SETTLER_KEY` | required | Private key for settlement |
| `SOLANA_RPC_URL` | — | Solana RPC. Settling Solana payments is off until it is set; verify falls back to the public mainnet RPC |
| `CASPER_FACILITATOR_URL` | `https://x402-facilitator.cspr.cloud` | Casper x402 facilitator base URL |
| `CASPER_NETWORK` | `casper:casper` | Casper CAIP-2 network id |
| `CASPER_WCSPR_CONTRACT` | — | wCSPR CEP-18 contract hash (optional, pins the settlement asset) |
| `RECEIPT_TIMEOUT_MS` | `30000` | How long `/settle` waits for a receipt before answering `202` with the hash |

The startup log shows only the scheme and host of each RPC URL, because hosted
providers put the API key in the URL.

## Running more than one instance

Each instance keeps its own nonce records in memory, and they are lost on
restart. That is safe: the USDC contract rejects a reused EIP-3009 nonce and
Solana rejects a transaction it has already seen, so one payment can never
settle twice. What a shared store would add is answering a retry that lands on
another instance with the first result, instead of a nonce error. Point the
failover client's retries at the instance that took the payment when that
matters.

## What's not done yet

A shared nonce store, so instances can answer each other's retries.
Additional EVM chains (Optimism, Arbitrum). The core Base + Solana flows and
batched settlement (`BatchSettler`) are implemented and tested.

## License

MIT
