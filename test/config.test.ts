import { describe, it, expect } from "vitest";
import { describeUrl, parseReceiptTimeout } from "../facilitator/server.js";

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
