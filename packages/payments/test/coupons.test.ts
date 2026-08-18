import { beforeEach, describe, expect, it } from "vitest";
import { CouponEngine, computeDiscount } from "../src/coupons/engine.js";
import { InMemoryCouponStore } from "../src/coupons/store.js";
import { money } from "../src/core/money.js";
import {
  CouponExpiredError,
  CouponInvalidError,
  CouponLimitReachedError,
  CouponNotFoundError,
  CurrencyMismatchError,
} from "../src/errors.js";

let engine: CouponEngine;
let clock: Date;

beforeEach(() => {
  clock = new Date("2026-01-01T00:00:00Z");
  engine = new CouponEngine(new InMemoryCouponStore(), () => clock);
});

describe("computeDiscount", () => {
  it("computes a percentage discount, rounded", () => {
    expect(computeDiscount({ code: "X", type: "percentage", value: 20 }, 1999)).toBe(400);
  });

  it("computes a fixed discount", () => {
    expect(computeDiscount({ code: "X", type: "fixed", value: 500, currency: "USD" }, 1999)).toBe(500);
  });

  it("never discounts more than the amount", () => {
    expect(computeDiscount({ code: "X", type: "fixed", value: 5000, currency: "USD" }, 1999)).toBe(1999);
  });
});

describe("create validation", () => {
  it("rejects out-of-range percentages", async () => {
    await expect(engine.create({ code: "A", type: "percentage", value: 150 })).rejects.toThrow(
      CouponInvalidError,
    );
  });

  it("requires a currency on fixed coupons", async () => {
    await expect(engine.create({ code: "B", type: "fixed", value: 500 })).rejects.toThrow(
      CouponInvalidError,
    );
  });
});

describe("apply / validate", () => {
  it("applies a percentage coupon", async () => {
    await engine.create({ code: "SAVE20", type: "percentage", value: 20 });
    const result = await engine.apply("save20", money(1999, "USD"));
    expect(result.amountDiscounted).toBe(400);
    expect(result.finalAmount).toBe(1599);
  });

  it("throws on unknown coupon", async () => {
    await expect(engine.apply("NOPE", money(1000, "USD"))).rejects.toThrow(CouponNotFoundError);
  });

  it("enforces expiry", async () => {
    await engine.create({
      code: "OLD",
      type: "percentage",
      value: 10,
      expiresAt: new Date("2025-12-31T00:00:00Z"),
    });
    await expect(engine.apply("OLD", money(1000, "USD"))).rejects.toThrow(CouponExpiredError);
  });

  it("enforces a currency allowlist", async () => {
    await engine.create({ code: "USDONLY", type: "percentage", value: 10, currencies: ["USD"] });
    await expect(engine.apply("USDONLY", money(1000, "NGN"))).rejects.toThrow(CurrencyMismatchError);
  });

  it("requires matching currency for fixed coupons", async () => {
    await engine.create({ code: "FIVE", type: "fixed", value: 500, currency: "USD" });
    await expect(engine.apply("FIVE", money(100000, "NGN"))).rejects.toThrow(CurrencyMismatchError);
  });

  it("enforces a minimum amount", async () => {
    await engine.create({ code: "BIG", type: "percentage", value: 10, minAmount: 5000 });
    await expect(engine.apply("BIG", money(1000, "USD"))).rejects.toThrow(CouponInvalidError);
  });

  it("enforces max redemptions", async () => {
    await engine.create({ code: "ONCE", type: "percentage", value: 10, maxRedemptions: 1 });
    const first = await engine.apply("ONCE", money(1000, "USD"));
    await engine.redeem("ONCE", first.amountDiscounted);
    await expect(engine.apply("ONCE", money(1000, "USD"))).rejects.toThrow(CouponLimitReachedError);
  });

  it("enforces per-customer limits", async () => {
    await engine.create({ code: "PERUSER", type: "percentage", value: 10, perCustomerLimit: 1 });
    await engine.redeem("PERUSER", 100, "cus_1");
    await expect(engine.apply("PERUSER", money(1000, "USD"), "cus_1")).rejects.toThrow(
      CouponLimitReachedError,
    );
    // A different customer is unaffected.
    await expect(engine.apply("PERUSER", money(1000, "USD"), "cus_2")).resolves.toBeTruthy();
  });
});

describe("expire", () => {
  it("disables a coupon without deleting it", async () => {
    await engine.create({ code: "TEMP", type: "percentage", value: 10 });
    await engine.expire("TEMP");
    await expect(engine.apply("TEMP", money(1000, "USD"))).rejects.toThrow(CouponInvalidError);
    expect(await engine.get("TEMP")).not.toBeNull();
  });
});
