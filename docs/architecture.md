# How Hydra works

Hydra is an x402 facilitator: a resource server hands it a payment that a
client signed, and Hydra checks it and moves the money on chain. This page
follows a payment through the code.

## The two calls

```
client ──X-PAYMENT──▶ resource server ──/verify──▶ Hydra ──reads──▶ chain
                                       ──/settle──▶ Hydra ──sends──▶ chain
```

Both calls take `{ paymentPayload, paymentRequirements }`. The requirements
come from the resource server and say who must be paid and how much. The
payload comes from the payer, so nothing in it is trusted until it has been
checked against the requirements and the chain.

## Verify (`facilitator/verify.ts`)

`VerifyModule.verifyPayment` runs the same checks for every network, then the
network's own:

1. Version, scheme and network are ones Hydra supports.
2. The authorization has every field.
3. `checkRequirements` compares it with the resource server's requirements:
   network, recipient, asset and amount.
4. The validity window has started and has not ended.
5. The nonce is not one this instance has already broadcast.

On **Base**, the authorization is an EIP-3009 `transferWithAuthorization`. Hydra
checks the payer's typed-data signature (EOA or ERC-1271), asks the USDC
contract whether the nonce is spent, and checks the payer's balance.

On **Solana**, the payload carries a transaction the payer has fully signed
(`facilitator/solana-tx.ts`). Hydra parses it, checks every ed25519 signature,
allows only one USDC `TransferChecked` plus ComputeBudget instructions, matches
it with the authorization, checks on chain that the destination token account
belongs to the recipient, and simulates it.

On **Casper** (`facilitator/settle/casper.ts`), the payload carries an EIP-712
signed CEP-18 `transfer_with_authorization`. Hydra checks its shape (hex, the
signature's algorithm tag against the payer's public key, addresses, whole
motes), then asks the Casper x402 facilitator the operator configured, which
verifies the signature against the resource server's requirements. Casper
refuses payments without requirements, and is off entirely until
`CASPER_FACILITATOR_URL` is set. A facilitator that cannot be reached or answers
with an HTTP error makes the result `retryable`, like an RPC outage elsewhere.

Verify never marks a nonce as used, so a verify followed by a settle works.

## Settle (`facilitator/settle-endpoint.ts`, `facilitator/settle/`)

`SettleEndpoint` verifies again, then hands the payment to `SettleModule`,
which routes it by network:

- `BaseSettler` sends `transferWithAuthorization` from the settler key and
  waits for the receipt.
- `SolanaSettler` sends the payer's transaction and polls its status. It needs
  no key of its own.
- `CasperFacilitator` forwards the payment, with the resource server's
  requirements, to the Casper facilitator's `/settle`, which submits the deploy
  and pays its gas. Only `success: true` with a deploy hash is settled; any
  other answer after the request left is `unknown`, because the deploy may
  already be on chain.

Every result says where the attempt got to (`outcome`): `settled`, `pending`,
`reverted`, `not_broadcast` or `unknown`. Anything other than `not_broadcast`
marks the nonce as used, because the transfer may have left. The endpoint
remembers each result for an hour, so a retry of the same payment gets the
first answer, refreshed if a pending transfer has since landed, instead of a
second broadcast.

`BatchSettler` (`facilitator/batch.ts`) queues payments and runs the same
verify, settle and nonce steps for each one. It refuses a payment whose payer
and nonce are already queued or still settling, and sends the results of every
flush it starts itself, by timer or because the batch filled up, to `onFlush`.

## Replay protection (`facilitator/replay-guard.ts`)

Nonces live in memory, per instance. The chains are the final word: the USDC
contract rejects a reused EIP-3009 nonce and Solana rejects a transaction it
has already seen. The guard exists to answer duplicates quickly and to avoid
paying gas for a transfer that will fail.

## Receipts (`facilitator/receipts.ts`)

A settled payment gets an `X-PAYMENT-RESPONSE` header with the transaction and
an acceptance proof the resource server can keep.

## Failover client (`client/failover.ts`)

`FailoverClient` spreads calls over several facilitators with health checks
and a circuit breaker per endpoint. It moves to the next facilitator only when
the current one says nothing was broadcast, because a second facilitator
cannot settle an authorization the first one may already have sent.
