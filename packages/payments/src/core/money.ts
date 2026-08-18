/**
 * Money & currency handling.
 *
 * Radon's canonical representation of a fiat amount is an **integer in the
 * currency's minor unit** (e.g. cents for USD, kobo for NGN) plus an ISO-4217
 * currency code. Integers avoid the floating-point rounding bugs that plague
 * payment code, and minor units are what most provider APIs actually expect on
 * the wire.
 *
 * Some providers (many African and a few European ones) take a *major-unit*
 * decimal instead (e.g. `"100.00"` naira, not `10000` kobo). Each adapter is
 * responsible for converting Radon's minor-unit integer to whatever its API
 * wants using the helpers here — the caller never has to think about it.
 *
 * Crypto is different: native asset amounts (0.0123 BTC) don't fit an integer
 * minor unit cleanly, so crypto amounts are represented separately as decimal
 * strings via {@link CryptoAmount}. A crypto charge still specifies the fiat
 * price with {@link Money}; the provider returns the settled crypto amount.
 */

/** A fiat monetary amount: integer minor units + ISO-4217 code. */
export interface Money {
  /**
   * Integer amount in the currency's minor unit. For a 2-decimal currency this
   * is cents ($1.00 → `100`); for a 0-decimal currency (JPY) it's the whole
   * number (¥100 → `100`); for a 3-decimal currency (KWD) it's thousandths.
   */
  amount: number;
  /** ISO-4217 alphabetic code, uppercase, e.g. "USD", "NGN", "JPY". */
  currency: string;
}

/**
 * A native crypto amount. Kept as a decimal *string* (not a number) so 18-dp
 * assets like ETH never lose precision. `asset` is the ticker, uppercase.
 */
export interface CryptoAmount {
  /** Decimal amount in whole asset units, e.g. "0.0123" (BTC), "25.5" (USDC). */
  amount: string;
  /** Asset ticker, uppercase: "BTC", "ETH", "USDC", "USDT", "LTC", … */
  asset: string;
}

/**
 * ISO-4217 minor-unit exponents that differ from the default of 2.
 *
 * Anything not listed here is assumed to have 2 decimal places. This is the
 * same table Stripe/Adyen document for zero- and three-decimal currencies.
 */
const CURRENCY_EXPONENTS: Readonly<Record<string, number>> = {
  // Zero-decimal (no minor unit — the integer IS the whole amount).
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, JPY: 0, KMF: 0, KRW: 0, MGA: 0,
  PYG: 0, RWF: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  // Three-decimal.
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

/** Number of decimal places in a currency's minor unit (default 2). */
export function currencyExponent(currency: string): number {
  return CURRENCY_EXPONENTS[currency.toUpperCase()] ?? 2;
}

/** True for currencies with no minor unit (JPY, KRW, XOF, …). */
export function isZeroDecimal(currency: string): boolean {
  return currencyExponent(currency) === 0;
}

/**
 * Convert a human/major-unit amount (e.g. `10.5` dollars) to Radon's integer
 * minor-unit form (`1050`). Rounds to the nearest minor unit to absorb binary
 * float error. Use when a caller hands you a decimal price.
 */
export function toMinorUnits(major: number, currency: string): number {
  const factor = 10 ** currencyExponent(currency);
  return Math.round(major * factor);
}

/**
 * Convert Radon's integer minor units back to a major-unit number
 * (`1050` → `10.5`). Prefer {@link formatMinorUnits} for display; this returns
 * a `number` for arithmetic/serialization.
 */
export function fromMinorUnits(minor: number, currency: string): number {
  const factor = 10 ** currencyExponent(currency);
  return minor / factor;
}

/**
 * Format minor units as a fixed-precision **major-unit decimal string**, e.g.
 * `12345` USD → `"123.45"`, `100` JPY → `"100"`, `12345` KWD → `"12.345"`.
 *
 * This is the string most "major-unit" provider APIs (Paystack amount echoes,
 * Mollie, PayPal) want. It never uses locale grouping or a currency symbol.
 */
export function formatMinorUnits(minor: number, currency: string): string {
  const exp = currencyExponent(currency);
  if (exp === 0) return String(Math.trunc(minor));
  const factor = 10 ** exp;
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.trunc(abs / factor);
  const frac = String(abs % factor).padStart(exp, "0");
  return `${sign}${whole}.${frac}`;
}

/** Construct a {@link Money} from an integer minor-unit amount. */
export function money(amount: number, currency: string): Money {
  assertValidCurrencyCode(currency);
  if (!Number.isInteger(amount)) {
    throw new RangeError(
      `Money.amount must be an integer in minor units (got ${amount}). ` +
        `Use toMinorUnits(${amount}, "${currency}") if you have a decimal.`,
    );
  }
  return { amount, currency: currency.toUpperCase() };
}

/** Construct a {@link Money} from a major-unit decimal (e.g. dollars). */
export function majorMoney(major: number, currency: string): Money {
  assertValidCurrencyCode(currency);
  return { amount: toMinorUnits(major, currency), currency: currency.toUpperCase() };
}

/** Throw if `currency` isn't a plausible ISO-4217 alpha code (3 letters). */
export function assertValidCurrencyCode(currency: string): void {
  if (!/^[A-Za-z]{3}$/.test(currency)) {
    throw new RangeError(
      `Invalid currency code "${currency}". Expected a 3-letter ISO-4217 code, e.g. "USD".`,
    );
  }
}
