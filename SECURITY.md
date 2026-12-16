# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Hydra, please report it responsibly.

**DO NOT** open a public GitHub issue for security vulnerabilities.

Instead, open an issue titled "Security contact request" with no details of
the problem, and I'll reply with a private way to send them.

### What to include

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

### Response timeline

- **Acknowledgment**: within 48 hours
- **Initial assessment**: within 1 week
- **Fix or mitigation**: within 2 weeks for critical issues

## Security Considerations

### Private Key Management

The `SETTLER_KEY` environment variable contains a private key with on-chain authority. **Never** commit it to version control. Use:
- Environment variables in production
- Secret managers (AWS Secrets Manager, HashiCorp Vault, etc.)
- Docker secrets for containerized deployments

### Replay Protection

Hydra tracks the nonces it has broadcast in memory, per instance. A payment
still cannot settle twice across instances, because the USDC contract rejects a
reused EIP-3009 nonce and Solana rejects a transaction it has already seen.
There is no shared store yet, so a retry that reaches a different instance gets
a nonce error rather than the first result.

### Network Trust

The facilitator submits transactions on behalf of payers. Ensure:
- The RPC endpoints (`RPC_URL`, `SOLANA_RPC_URL`) are trusted and reliable. Hydra logs only their host, but treat the full URLs as secrets
- TLS is used for all facilitator ↔ client communication
- The settlement private key has minimal on-chain permissions

## Scope

In scope:
- Facilitator server (verify, settle, receipts)
- Failover client
- Replay guard
- Docker configuration

Out of scope:
- Third-party RPC providers
- Underlying blockchain protocol vulnerabilities
- Client application integration bugs
