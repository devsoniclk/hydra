import { describe, it, expect } from "vitest";
import { DEFAULT_MAX_BODY_BYTES, describeUrl, parseMaxBodyBytes, parsePort, parseReceiptTimeout } from "../facilitator/server.js";

describe("describeUrl", () => {
  it("hides an API key in the path", () => {
    expect(describeUrl("https://base-mainnet.g.alchemy.com/v2/SECRETKEY")).toBe(
      "https://base-mainnet.g.alchemy.com (path and credentials hidden)",
    );
  });

  it("hides an API key in the query", () => {
    const shown = describeUrl("https://mainnet.helius-rpc.com/?api-key=SECRETKEY");
    expect(shown).not.toContain("SECRETKEY");
    expect(shown).toContain("mainnet.helius-rpc.com");
  });

  it("hides user info", () => {
    expect(describeUrl("https://user:pass@rpc.example.com")).not.toContain("pass");
  });

  it("shows a plain public URL as it is", () => {
    expect(describeUrl("https://mainnet.base.org")).toBe("https://mainnet.base.org");
  });

  it("does not echo a value that is not a URL", () => {
    expect(describeUrl("not a url SECRETKEY")).toBe("set (not a valid URL)");
  });
});

describe("parseReceiptTimeout", () => {
  it("defaults to 30 seconds", () => {
    expect(parseReceiptTimeout(undefined)).toBe(30_000);
    expect(parseReceiptTimeout("")).toBe(30_000);
  });

  it("reads a whole number of milliseconds", () => {
    expect(parseReceiptTimeout("45000")).toBe(45_000);
  });

  it("refuses values that would make the wait meaningless", () => {
    expect(() => parseReceiptTimeout("abc")).toThrow("RECEIPT_TIMEOUT_MS");
    expect(() => parseReceiptTimeout("0")).toThrow("RECEIPT_TIMEOUT_MS");
    expect(() => parseReceiptTimeout("-5")).toThrow("RECEIPT_TIMEOUT_MS");
    expect(() => parseReceiptTimeout("30s")).toThrow("RECEIPT_TIMEOUT_MS");
  });
});

describe("parsePort", () => {
  it("defaults to 8402 when PORT is unset or empty", () => {
    expect(parsePort(undefined)).toBe(8402);
    expect(parsePort("")).toBe(8402);
  });

  it("reads a port number", () => {
    expect(parsePort("3000")).toBe(3000);
  });

  it("refuses values that are not a port", () => {
    expect(() => parsePort("abc")).toThrow("PORT");
    expect(() => parsePort("8402abc")).toThrow("PORT");
    expect(() => parsePort("0")).toThrow("PORT");
    expect(() => parsePort("70000")).toThrow("PORT");
    expect(() => parsePort("-1")).toThrow("PORT");
  });
});

describe("parseMaxBodyBytes", () => {
  it("defaults to the shared body limit when unset or empty", () => {
    expect(parseMaxBodyBytes(undefined)).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(parseMaxBodyBytes("")).toBe(DEFAULT_MAX_BODY_BYTES);
  });

  it("accepts an explicit byte limit", () => {
    expect(parseMaxBodyBytes("8192")).toBe(8192);
  });

  it.each(["0", "-1", "1.5", "1kb", " "])("rejects an invalid limit (%s)", (raw) => {
    expect(() => parseMaxBodyBytes(raw)).toThrow("MAX_BODY_BYTES");
  });
});


describe("MAX_BODY_BYTES numeric limits", () => {
  it("preserves the largest exactly representable positive integer", () => {
    expect(parseMaxBodyBytes(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each(["9007199254740993", "9".repeat(400)])("rejects unrepresentable byte counts", (raw) => {
    expect(() => parseMaxBodyBytes(raw)).toThrow("MAX_BODY_BYTES");
  });
});
