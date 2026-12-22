import { describe, it, expect } from "vitest";
import { describeUrl, parsePort, parseReceiptTimeout } from "../facilitator/server.js";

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
