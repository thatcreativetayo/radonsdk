import {
  CouponExpiredError,
  CouponInvalidError,
  CouponLimitReachedError,
  CouponNotFoundError,
  CurrencyMismatchError,
} from "../errors.js";
import type { Money } from "../core/money.js";
import type { Coupon, CouponStore } from "./store.js";

/** Result of applying a coupon to an amount. */
export interface DiscountResult {
  coupon: Coupon;
  /** The amount before discount (minor units). */
  originalAmount: number;
  /** Minor units removed. Never exceeds the original amount. */
  amountDiscounted: number;
  /** The amount to actually charge (minor units), i.e. original − discounted. */
  finalAmount: number;
  currency: string;
}

/**
 * Provider-agnostic coupon engine.
 *
 * Sits in core, above every adapter: `charge()` calls {@link apply} to resolve
 * and validate a coupon, reduces the charge amount, and only then hands the
 * discounted total to the provider. The provider never learns a coupon existed —
 * which is exactly why the same coupon works across all 30 of them.
 *
 * `create`/`validate`/`apply`/`expire` and usage caps are all here. Redemptions
 * are recorded via {@link redeem} once the underlying charge succeeds, so a
 * failed charge doesn't burn a customer's per-coupon allowance.
 */
export class CouponEngine {
  constructor(
    private readonly store: CouponStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Create or replace a coupon. Validates the definition before storing. */
  async create(coupon: Coupon): Promise<Coupon> {
    if (coupon.type === "percentage") {
      if (coupon.value <= 0 || coupon.value > 100) {
        throw new CouponInvalidError(
          `Percentage coupon "${coupon.code}" must have a value in (0, 100]; got ${coupon.value}.`,
        );
      }
    } else if (coupon.type === "fixed") {
      if (!Number.isInteger(coupon.value) || coupon.value <= 0) {
        throw new CouponInvalidError(
          `Fixed coupon "${coupon.code}" must have a positive integer minor-unit value; got ${coupon.value}.`,
        );
      }
      if (!coupon.currency) {
        throw new CouponInvalidError(
          `Fixed coupon "${coupon.code}" requires a \`currency\` (the fixed amount's denomination).`,
        );
      }
    } else {
      throw new CouponInvalidError(`Unknown coupon type "${(coupon as Coupon).type}".`);
    }
    return this.store.upsert(coupon);
  }

  /** Fetch a coupon by code, or null. */
  get(code: string): Promise<Coupon | null> {
    return this.store.get(code);
  }

  /** List all coupons. */
  list(): Promise<Coupon[]> {
    return this.store.list();
  }

  /** Delete a coupon entirely. */
  delete(code: string): Promise<void> {
    return this.store.delete(code);
  }

  /** Disable a coupon without deleting it (sets `active: false`). */
  async expire(code: string): Promise<void> {
    const coupon = await this.store.get(code);
    if (!coupon) throw new CouponNotFoundError(code);
    await this.store.upsert({ ...coupon, active: false });
  }

  /**
   * Validate that a coupon can be applied to `amount` for `customerId`, throwing
   * a typed error if not. Returns the resolved coupon on success. Does NOT record
   * a redemption — call {@link redeem} after the charge succeeds.
   */
  async validate(code: string, amount: Money, customerId?: string): Promise<Coupon> {
    const coupon = await this.store.get(code);
    if (!coupon) throw new CouponNotFoundError(code);

    if (coupon.active === false) {
      throw new CouponInvalidError(`Coupon "${coupon.code}" is not active.`);
    }
    if (coupon.expiresAt && this.now().getTime() >= coupon.expiresAt.getTime()) {
      throw new CouponExpiredError(coupon.code);
    }

    const currency = amount.currency.toUpperCase();
    if (coupon.currencies && !coupon.currencies.map((c) => c.toUpperCase()).includes(currency)) {
      throw new CurrencyMismatchError(
        `Coupon "${coupon.code}" is not valid for ${currency}.`,
      );
    }
    if (coupon.type === "fixed" && coupon.currency!.toUpperCase() !== currency) {
      throw new CurrencyMismatchError(
        `Fixed coupon "${coupon.code}" is denominated in ${coupon.currency} but the charge is in ${currency}.`,
      );
    }
    if (coupon.minAmount !== undefined && amount.amount < coupon.minAmount) {
      throw new CouponInvalidError(
        `Coupon "${coupon.code}" requires a minimum amount of ${coupon.minAmount} ${currency}.`,
      );
    }

    if (coupon.maxRedemptions !== undefined) {
      const total = await this.store.countRedemptions(coupon.code);
      if (total >= coupon.maxRedemptions) throw new CouponLimitReachedError(coupon.code);
    }
    if (coupon.perCustomerLimit !== undefined && customerId) {
      const perCustomer = await this.store.countRedemptions(coupon.code, customerId);
      if (perCustomer >= coupon.perCustomerLimit) throw new CouponLimitReachedError(coupon.code);
    }

    return coupon;
  }

  /**
   * Validate and compute the discounted amount for `amount`. Pure with respect
   * to storage except for the validation reads — records nothing.
   */
  async apply(code: string, amount: Money, customerId?: string): Promise<DiscountResult> {
    const coupon = await this.validate(code, amount, customerId);
    const amountDiscounted = computeDiscount(coupon, amount.amount);
    return {
      coupon,
      originalAmount: amount.amount,
      amountDiscounted,
      finalAmount: amount.amount - amountDiscounted,
      currency: amount.currency.toUpperCase(),
    };
  }

  /** Record that a coupon was redeemed (call after the charge succeeds). */
  async redeem(code: string, amountDiscounted: number, customerId?: string): Promise<void> {
    await this.store.recordRedemption({
      code,
      customerId,
      amountDiscounted,
      at: this.now(),
    });
  }
}

/**
 * Compute the discount in minor units for a coupon against an amount. Clamped so
 * a discount never exceeds the amount (no negative charges) and always yields an
 * integer number of minor units.
 */
export function computeDiscount(coupon: Coupon, amount: number): number {
  let discount: number;
  if (coupon.type === "percentage") {
    discount = Math.round((amount * coupon.value) / 100);
  } else {
    discount = coupon.value;
  }
  return Math.max(0, Math.min(discount, amount));
}
