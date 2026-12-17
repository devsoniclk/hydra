import { describe, it, expect, afterEach } from "vitest";
import { ReplayGuard } from "../facilitator/replay-guard.js";

describe("ReplayGuard timestamps", () => {
  let guard: ReplayGuard;

  afterEach(() => guard?.destroy());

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
