import type { Metadata } from "../core/types.js";

/**
 * The provider-agnostic coupon model. Coupons live entirely on the Radon side —
 * most providers either lack native coupons or model them incompatibly, so Radon
 * validates and applies the discount, then charges the provider the final
 * amount. That means one coupon works identically across Stripe, Paystack, and
 * Coinbase Commerce.
 */

export type DiscountType = "percentage" | "fixed";

export interface Coupon {
  /** Case-insensitive code the customer enters, e.g. "LAUNCH20". Stored uppercased. */
  code: string;
  type: DiscountType;
  /**
   * For `percentage`: a number 0–100. For `fixed`: an integer amount in the
   * minor units of {@link Coupon.currency}.
   */
  value: number;
  /** Required for `fixed` coupons — the currency the fixed amount is denominated in. */
  currency?: string;
  /**
   * Restrict the coupon to charges in these currencies (uppercase ISO codes).
   * Omit to allow any currency (percentage coupons are currency-independent).
   */
  currencies?: string[];
  /** Minimum charge amount (minor units, in the charge currency) for validity. */
  minAmount?: number;
  /** Cap total redemptions across all customers. */
  maxRedemptions?: number;
  /** Cap redemptions per customer id. */
  perCustomerLimit?: number;
  /** After this instant the coupon is expired. */
  expiresAt?: Date;
  /** Set false to disable without deleting. Defaults to true. */
  active?: boolean;
  metadata?: Metadata;
}

/** A single redemption record, used to enforce usage caps. */
export interface CouponRedemption {
  code: string;
  customerId?: string;
  /** Minor units discounted at redemption time. */
  amountDiscounted: number;
  at: Date;
}

/**
 * Pluggable persistence for coupons. Implement this against your own database to
 * make coupons durable and shareable across instances; the default
 * {@link InMemoryCouponStore} is fine for a single process, tests, or demos.
 */
export interface CouponStore {
  get(code: string): Promise<Coupon | null>;
  upsert(coupon: Coupon): Promise<Coupon>;
  delete(code: string): Promise<void>;
  list(): Promise<Coupon[]>;
  recordRedemption(redemption: CouponRedemption): Promise<void>;
  /** Total redemptions for a code; if `customerId` is given, scope to that customer. */
  countRedemptions(code: string, customerId?: string): Promise<number>;
}

/** In-memory {@link CouponStore}. Not durable — state is lost on restart. */
export class InMemoryCouponStore implements CouponStore {
  private readonly coupons = new Map<string, Coupon>();
  private readonly redemptions: CouponRedemption[] = [];

  async get(code: string): Promise<Coupon | null> {
    return this.coupons.get(code.toUpperCase()) ?? null;
  }

  async upsert(coupon: Coupon): Promise<Coupon> {
    const stored: Coupon = { ...coupon, code: coupon.code.toUpperCase() };
    this.coupons.set(stored.code, stored);
    return stored;
  }

  async delete(code: string): Promise<void> {
    this.coupons.delete(code.toUpperCase());
  }

  async list(): Promise<Coupon[]> {
    return [...this.coupons.values()];
  }

  async recordRedemption(redemption: CouponRedemption): Promise<void> {
    this.redemptions.push({ ...redemption, code: redemption.code.toUpperCase() });
  }

  async countRedemptions(code: string, customerId?: string): Promise<number> {
    const upper = code.toUpperCase();
    return this.redemptions.filter(
      (r) => r.code === upper && (customerId === undefined || r.customerId === customerId),
    ).length;
  }
}
