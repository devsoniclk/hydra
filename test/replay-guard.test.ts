import { describe, it, expect, afterEach, vi } from "vitest";
import { ReplayGuard } from "../facilitator/replay-guard.js";

describe("ReplayGuard timestamps", () => {
  let guard: ReplayGuard;

  afterEach(() => {
    guard?.destroy();
    vi.useRealTimers();
  });

  it("treats an expiry that is not a number as expired", () => {
    guard = new ReplayGuard();
    // parseInt made these NaN, which is never "in the past"
    expect(guard.isExpired("abc")).toBe(true);
    expect(guard.isExpired("")).toBe(true);
    expect(guard.isExpired(Number.NaN)).toBe(true);
  });

  it("does not read a number off the front of a malformed string", () => {
    guard = new ReplayGuard();
    expect(guard.isExpired("9999999999abc")).toBe(true);
    expect(guard.isExpired("9999999999.5")).toBe(true);
    expect(guard.isExpired("-9999999999")).toBe(true);
  });

  it("still reads plain seconds and milliseconds", () => {
    guard = new ReplayGuard();
    expect(guard.isExpired("1700000000")).toBe(true);
    expect(guard.isExpired("9999999999")).toBe(false);
    expect(guard.isExpired(String(Date.now() + 60_000))).toBe(false);
    expect(guard.isExpired(9999999999)).toBe(false);
  });

  it("parses timestamps strictly", () => {
    expect(ReplayGuard.parseTimestampMs("1700000000")).toBe(1_700_000_000_000);
    expect(ReplayGuard.parseTimestampMs("1700000000000")).toBe(1_700_000_000_000);
    expect(ReplayGuard.parseTimestampMs(1700000000)).toBe(1_700_000_000_000);
    expect(ReplayGuard.parseTimestampMs("0x10")).toBeNull();
    expect(ReplayGuard.parseTimestampMs("1e10")).toBeNull();
    expect(ReplayGuard.parseTimestampMs(" 1700000000")).toBeNull();
    expect(ReplayGuard.parseTimestampMs(1.5)).toBeNull();
    expect(ReplayGuard.parseTimestampMs(-1)).toBeNull();
  });
});


describe("ReplayGuard cleanup", () => {
  it("prunes only expired entries and preserves entries at the expiry boundary", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const guard = new ReplayGuard({ defaultTtlSeconds: 120 });
    try {
      const now = Date.now();
      guard.markNonceUsed("expired", now - 1);
      guard.markNonceUsed("boundary", now);
      guard.markNonceUsed("active");
      expect(guard.cleanup()).toBe(1);
      expect(guard.size).toBe(2);
      expect(guard.isNonceUsed("boundary")).toBe(true);
      vi.setSystemTime(now + 1);
      expect(guard.cleanup()).toBe(1);
      expect(guard.size).toBe(1);
      expect(guard.isNonceUsed("active")).toBe(true);
    } finally {
      guard.destroy();
      vi.useRealTimers();
    }
  });
});

describe("ReplayGuard timestamp range", () => {
  it("rejects timestamps that cannot be represented as safe milliseconds", () => {
    const guard = new ReplayGuard();
    try {
      for (const value of ["9".repeat(310), "9007199254740993", Number.MAX_SAFE_INTEGER + 1]) {
        expect(ReplayGuard.parseTimestampMs(value)).toBeNull();
        expect(guard.isExpired(value)).toBe(true);
      }
      expect(ReplayGuard.parseTimestampMs("1700000000")).toBe(1_700_000_000_000);
      expect(ReplayGuard.parseTimestampMs("1700000000000")).toBe(1_700_000_000_000);
    } finally {
      guard.destroy();
    }
  });
});
