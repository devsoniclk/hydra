# Contributing

Thanks for helping. Hydra moves real money, so changes to verify and settle
get read closely.

## Setup

```
npm ci
npm run build
npm test
```

Node 22 or later. `npm run lint` type-checks without writing files.

## Before you open a pull request

- Add a test for the behaviour you change. Payment code needs a test for the
  failure path as well as the happy one.
- Keep `npm run build` and `npm test` green. CI also builds the Docker image and
  checks that the server answers `/health`.
- Update the README when you change a setting, an endpoint or a response.

## Rules for payment code

- Never trust the payer's payload for who gets paid or how much. Check it
  against the resource server's `paymentRequirements`.
- A settle result must say whether the transfer may have reached the chain.
  Report `not_broadcast` only when you know nothing was sent.
- Don't mark a nonce as used in verify. It is marked when settlement may have
  started.
- Log RPC URLs with `describeUrl`, never in full.

[docs/architecture.md](docs/architecture.md) walks through the flow.

## Security issues

Please don't open a public issue with details. See [SECURITY.md](SECURITY.md).
