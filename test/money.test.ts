import { describe, expect, it } from "vitest";
import {
  currencyExponent,
  formatMinorUnits,
  fromMinorUnits,
  isZeroDecimal,
  majorMoney,
  money,
  toMinorUnits,
} from "../src/core/money.js";

describe("currency exponents", () => {
  it("defaults to 2 decimals", () => {
    expect(currencyExponent("USD")).toBe(2);
    expect(currencyExponent("NGN")).toBe(2);
    expect(currencyExponent("EUR")).toBe(2);
  });

  it("knows zero-decimal currencies", () => {
    expect(currencyExponent("JPY")).toBe(0);
    expect(currencyExponent("XOF")).toBe(0);
    expect(isZeroDecimal("KRW")).toBe(true);
    expect(isZeroDecimal("USD")).toBe(false);
  });

  it("knows three-decimal currencies", () => {
    expect(currencyExponent("KWD")).toBe(3);
    expect(currencyExponent("BHD")).toBe(3);
  });

  it("is case-insensitive", () => {
    expect(currencyExponent("jpy")).toBe(0);
  });
});

describe("minor/major conversion", () => {
  it("converts major to minor units", () => {
    expect(toMinorUnits(10.5, "USD")).toBe(1050);
    expect(toMinorUnits(100, "JPY")).toBe(100);
    expect(toMinorUnits(12.345, "KWD")).toBe(12345);
  });

  it("absorbs float error when converting", () => {
    // 19.99 * 100 = 1998.9999999... in binary float; must round to 1999.
    expect(toMinorUnits(19.99, "USD")).toBe(1999);
    expect(toMinorUnits(0.1 + 0.2, "USD")).toBe(30);
  });

  it("converts minor back to major", () => {
    expect(fromMinorUnits(1050, "USD")).toBe(10.5);
    expect(fromMinorUnits(100, "JPY")).toBe(100);
  });

  it("formats minor units as a major decimal string", () => {
    expect(formatMinorUnits(12345, "USD")).toBe("123.45");
    expect(formatMinorUnits(100, "JPY")).toBe("100");
    expect(formatMinorUnits(12345, "KWD")).toBe("12.345");
    expect(formatMinorUnits(5, "USD")).toBe("0.05");
    expect(formatMinorUnits(-1099, "USD")).toBe("-10.99");
  });
});

describe("money constructors", () => {
  it("builds Money from integer minor units", () => {
    expect(money(1999, "usd")).toEqual({ amount: 1999, currency: "USD" });
  });

  it("rejects non-integer minor amounts", () => {
    expect(() => money(19.99, "USD")).toThrow(/integer/);
  });

  it("rejects invalid currency codes", () => {
    expect(() => money(100, "US")).toThrow(/currency/i);
    expect(() => money(100, "DOLLARS")).toThrow(/currency/i);
  });

  it("builds Money from a major decimal", () => {
    expect(majorMoney(19.99, "USD")).toEqual({ amount: 1999, currency: "USD" });
    expect(majorMoney(100, "JPY")).toEqual({ amount: 100, currency: "JPY" });
  });
});
