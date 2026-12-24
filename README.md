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
// Not published to npm. From a clone, import it directly, or after
// `npm run build` install the clone as a dependency and import "hydra"
// (the facilitator modules are at "hydra/facilitator"):
import { FailoverClient } from "./client/index.js";

const client = new FailoverClient({
  facilitators: [
    "http://localhost:8402",           // yours
    "https://backup.example.com",      // friend's
    "https://public-facilitator.x402.org",  // fallback
  ],
  healthcheckMs: 15_000,
  circuitBreakerDurationMs: 60_000,
  maxRetries: 3,
});

client.on("failover", ({ from, to, error }) => {
  console.log(`failover: ${from} → ${to}`);
});

// paymentRequirements is what this resource server charges: scheme, network,
// maxAmountRequired, payTo and optionally asset
const result = await client.settle(paymentPayload, paymentRequirements);
```

Pass your `paymentRequirements` to `settle` and `verify`, as with the HTTP API
below: without them the facilitator cannot tell whether the payment goes to you
or covers your price.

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
meantime. Nonces are tracked per network and payer, since EIP-3009 only needs a
nonce to be unique for one payer, and each is kept at least until the
authorization's `validBefore`. A repeat is still checked against the
`paymentRequirements` it comes with, and refused with `402` when the payment
does not meet them, so a payment made to one resource server is never reported
as settled to another.

An answer given to a repeat carries `repeat: true`. It reports the payment the
resource server may already have served, not a new one, so grant access once
per payment: a server that serves every successful settle would serve a
replayed `X-PAYMENT` header again for the same money.

`FailoverClient` reads this. It moves to the next facilitator only when the
facilitator says nothing was broadcast, or refuses with a 4xx. A refusal of the
payment (`402`) or of the request itself (`400`, `413`) is returned to the
caller instead, since every facilitator would refuse it the same way, and it
does not count against the facilitator's circuit breaker. A 5xx with no
outcome, a 202, or its own timeout stops the failover and returns the hash,
because the same authorization can only settle once and a second facilitator
would just fail on the nonce. An exact retry of a payment that settled or is
pending returns the first result, marked `repeat: true`, rather than posting it
again.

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
- `authorization.validBefore`: required, a unix time in seconds after which Hydra refuses the payment. The chain drops the transaction on its own once its blockhash expires
- `authorization.validAfter`: optional, a unix time in seconds before which Hydra refuses the payment

The transaction may hold one SPL Token `TransferChecked` of USDC and optional
ComputeBudget instructions, and nothing else. Address lookup tables are refused.
`/verify` checks every signature, the transfer, the destination account and a
simulation. `/settle` does the same checks, sends the transaction and waits for
it to be confirmed, answering `202` with the transaction id if it is still
pending when `RECEIPT_TIMEOUT_MS` runs out.

## Casper payments

Casper payments (wCSPR, a CEP-18 token with 9 decimals; the base unit is the
mote) are verified and settled by a Casper x402 facilitator that you choose,
such as CSPR.cloud's hosted one. Hydra checks the payload locally, then calls
the facilitator over plain HTTP, so it needs no Casper SDK. The facilitator
checks the payer's EIP-712 signature, submits the `transfer_with_authorization`
deploy and pays its gas.

Casper is off until you set `CASPER_FACILITATOR_URL`; until then Hydra refuses
Casper payments (`casper_not_configured`) and forwards nothing. CSPR.cloud
requires an access token, which Hydra sends as the `Authorization` header:

```bash
CASPER_FACILITATOR_URL=https://x402-facilitator.cspr.cloud \
CASPER_FACILITATOR_API_KEY=your-cspr-cloud-token \
npm start
```

Casper needs `paymentRequirements` on both `/verify` and `/settle`, and Hydra
refuses without them (`missing_payment_requirements`): they are what the
facilitator checks the payment against. Besides `payTo` and
`maxAmountRequired`, they must carry `asset`, the token's CEP-18 contract
package hash (64 hex characters), and `extra: { name, version }`, the token's
EIP-712 domain. Set `CASPER_WCSPR_CONTRACT` to refuse any other asset.

The payload carries:

- `payload.signature`: the 65-byte signature, hex, starting with the key's algorithm tag (`01` ed25519, `02` secp256k1)
- `payload.publicKey`: the payer's public key, hex, with the same tag
- `authorization.from` / `authorization.to`: account hashes, `00` followed by 64 hex characters
- `authorization.value`: whole motes; sub-mote amounts are refused, never rounded
- `authorization.nonce`: 32 bytes of hex, no `0x`

Networks are the CAIP-2 ids `casper:casper` (mainnet) and `casper:casper-test`
(testnet); the aliases `casper` and `casper-testnet` are accepted. The
facilitator speaks x402 v2, so Hydra re-wraps the payment for it.

When the Casper facilitator times out, cannot be reached or answers with an HTTP
error during verification, that is an outage and not a verdict: `/verify` and
`/settle` answer `503` with `retryable: true`. A `200` that is not
`isValid: true` rejects the payment with `402`.

A settle counts as settled only when the facilitator answers `success: true`
with a deploy hash. Any other answer after the request went out, a timeout
included, is `unknown` (or `pending` when there is a hash), because the deploy
may already be on chain. Only an authorization refusal (`401`/`403`) is
`not_broadcast`.

## API endpoints

`POST /verify` — validates signature, balance, nonce, expiry without settling.

`POST /settle` — settles on-chain and returns `{ txHash, blockNumber, proof }`, or `202` with the `txHash` when the transfer is broadcast but not confirmed yet.

Both take `{ paymentPayload, paymentRequirements }`. Send `paymentRequirements` (`scheme`, `network`, `maxAmountRequired`, `payTo`, optional `asset`) from the resource server: it is the only part that says who must be paid and how much, and Hydra rejects a payment that goes elsewhere (`recipient_mismatch`) or pays less (`insufficient_amount`). Without it Hydra checks only that the payload is consistent, so the resource server has to compare `to` and `value` itself.

A body that is not a JSON object gets `400` with `invalid_json`, and one over `MAX_BODY_BYTES` gets `413`, so a caller can tell a request it must fix from a server error worth retrying.

When Hydra cannot reach its RPC to check a payment, that is its own outage and not a verdict on the payment: `/verify` answers `503` with `retryable: true`, and `/settle` answers `503` with `outcome: "not_broadcast"` and `retryable: true`. `FailoverClient` then asks the next facilitator instead of rejecting the payment.

`GET /health` — uptime + version check for load balancers and the failover client.

## Config

| Env var | Default | What it does |
|---|---|---|
| `PORT` | `8402` | Listen port |
| `RPC_URL` | `https://mainnet.base.org` | EVM RPC |
| `SETTLER_KEY` | — | Private key (`0x` and 64 hex characters) of the account that sends Base settlements and pays their gas. Without it Hydra runs verify only: `/verify` works, and `/settle` answers a Base payment with `500`, `outcome: "not_broadcast"` and `retryable: true`, so `FailoverClient` moves on to the next facilitator. Solana settlement does not use it |
| `SOLANA_RPC_URL` | — | Solana RPC. Settling Solana payments is off until it is set; verify falls back to the public mainnet RPC |
| `CASPER_FACILITATOR_URL` | — | Casper x402 facilitator. Casper payments are refused until it is set |
| `CASPER_FACILITATOR_API_KEY` | — | Access token for that facilitator, sent as the `Authorization` header. CSPR.cloud requires one |
| `CASPER_WCSPR_CONTRACT` | — | CEP-18 contract package hash. When set, Casper requirements naming any other asset are refused |
| `RECEIPT_TIMEOUT_MS` | `30000` | How long `/settle` waits for a receipt before answering `202` with the hash |
| `MAX_BODY_BYTES` | `262144` | Largest request body `/verify` and `/settle` accept; bigger ones get `413` |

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
Additional EVM chains (Optimism, Arbitrum). The core Base, Solana and Casper flows and
batched settlement (`BatchSettler`) are implemented and tested.

## License

MIT
