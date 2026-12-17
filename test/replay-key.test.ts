import { describe, it, expect, afterEach, vi } from "vitest";
import {
  ReplayGuard,
  recordAuthorizationUsed,
  replayKey,
} from "../facilitator/replay-guard.js";
import type { PaymentPayload } from "../facilitator/types.js";

function payment(overrides: Partial<PaymentPayload["payload"]["authorization"]> = {}, network = "base"): PaymentPayload {
  return {
    x402Version: 1,
    scheme: "exact",
    network,
    payload: {
      signature: "0xsig",
      authorization: {
        from: "0xAAaa000000000000000000000000000000000001",
        to: "0xBBbb000000000000000000000000000000000002",
        value: "1000",
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 600),
        nonce: "0xABC123",
        ...overrides,
      },
    },
  };
}

describe("ReplayGuard per authorization", () => {
  let guard: ReplayGuard;

  afterEach(() => {
    guard?.destroy();
    vi.useRealTimers();
  });

  it("lets a second payer use the same nonce", () => {
    guard = new ReplayGuard();
    const first = payment();
    const second = payment({ from: "0xCCcc000000000000000000000000000000000003" });

    guard.markAuthorizationUsed(first);
    expect(guard.isAuthorizationUsed(first)).toBe(true);
    expect(guard.isAuthorizationUsed(second)).toBe(false);
  });

  it("keeps networks apart", () => {
    guard = new ReplayGuard();
    guard.markAuthorizationUsed(payment());
    expect(guard.isAuthorizationUsed(payment({}, "solana"))).toBe(false);
  });

  it("matches EVM addresses and nonces without case, Solana values with it", () => {
    guard = new ReplayGuard();
    guard.markAuthorizationUsed(payment());
    expect(
      guard.isAuthorizationUsed(
        payment({ from: "0xaaaa000000000000000000000000000000000001", nonce: "0xabc123" }),
      ),
    ).toBe(true);

    const sol = payment({ from: "So1anaPayerAbc", nonce: "NonceXyz" }, "solana");
    guard.markAuthorizationUsed(sol);
    expect(guard.isAuthorizationUsed(payment({ from: "so1anapayerabc", nonce: "NonceXyz" }, "solana"))).toBe(false);
    expect(replayKey(sol)).toBe("solana:So1anaPayerAbc:NonceXyz");
  });

  it("remembers an authorization until its validBefore, even past the default TTL", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    guard = new ReplayGuard({ defaultTtlSeconds: 60 });
    const validBefore = Math.floor(Date.now() / 1000) + 7200;
    const p = payment({ validBefore: String(validBefore) });

    guard.markAuthorizationUsed(p);
    vi.setSystemTime(Date.now() + 3600_000);
    expect(guard.isAuthorizationUsed(p)).toBe(true);
    vi.setSystemTime(validBefore * 1000 + 1000);
    expect(guard.isAuthorizationUsed(p)).toBe(false);
  });

  it("falls back to the default TTL when validBefore is unusable", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    guard = new ReplayGuard({ defaultTtlSeconds: 60 });
    const p = payment({ validBefore: "not-a-time" });

    guard.markAuthorizationUsed(p);
    expect(guard.isAuthorizationUsed(p)).toBe(true);
    vi.setSystemTime(Date.now() + 61_000);
    expect(guard.isAuthorizationUsed(p)).toBe(false);
  });
});

describe("recordAuthorizationUsed", () => {
  it("prefers markAuthorizationUsed", () => {
    const seen: string[] = [];
    recordAuthorizationUsed(
      {
        markAuthorizationUsed: (p) => seen.push(`auth:${p.payload.authorization.nonce}`),
        markNonceUsed: (n) => seen.push(`nonce:${n}`),
      },
      payment(),
    );
    expect(seen).toEqual(["auth:0xABC123"]);
  });

  it("still works with a recorder that only has markNonceUsed", () => {
    const seen: string[] = [];
    recordAuthorizationUsed({ markNonceUsed: (n) => seen.push(n) }, payment());
    expect(seen).toEqual(["0xABC123"]);
  });

  it("does nothing without a recorder", () => {
    expect(() => recordAuthorizationUsed(undefined, payment())).not.toThrow();
  });
});
