import { registerBuiltin } from "./core/registry.js";

/**
 * Built-in provider registrations.
 *
 * Each entry maps a slug to a loader that **dynamically imports** the adapter
 * module. The import runs only when that provider is first used, so a dev who
 * configures Stripe + Paystack never loads (or, under a splitting bundler,
 * bundles) the other adapters. This is the mechanism that keeps one package
 * lean instead of eagerly pulling in all 24 adapters' code.
 *
 * This file lives at the package root (sibling of index.ts) on purpose: the
 * relative `./providers/<slug>.js` specifier then resolves identically whether
 * we're running the TypeScript source (tests) or the bundled `dist/index.js`
 * (the core is bundled to the dist root, so `./providers/…` points at the
 * sibling adapter entries emitted by tsup).
 *
 * Entries are added per build phase, alongside each adapter's tsup entry and its
 * package.json `exports` entry.
 */
let registered = false;

export function registerBuiltins(): void {
  if (registered) return;
  registered = true;

  // ─── Phase 2 — Global (batch 1) ─────────────────────────────────────────
  registerBuiltin("stripe", async () => (await import("./providers/stripe.js")).StripeProvider);
  registerBuiltin("paypal", async () => (await import("./providers/paypal.js")).PayPalProvider);
  registerBuiltin("braintree", async () => (await import("./providers/braintree.js")).BraintreeProvider);
  registerBuiltin("adyen", async () => (await import("./providers/adyen.js")).AdyenProvider);
  registerBuiltin("checkout", async () => (await import("./providers/checkout.js")).CheckoutProvider);
  registerBuiltin("square", async () => (await import("./providers/square.js")).SquareProvider);
  registerBuiltin("razorpay", async () => (await import("./providers/razorpay.js")).RazorpayProvider);
  registerBuiltin("mollie", async () => (await import("./providers/mollie.js")).MollieProvider);

  // ─── Phase 3 — Global (batch 2) ─────────────────────────────────────────
  registerBuiltin("authorizenet", async () => (await import("./providers/authorizenet.js")).AuthorizeNetProvider);
  registerBuiltin("gocardless", async () => (await import("./providers/gocardless.js")).GoCardlessProvider);
  registerBuiltin("klarna", async () => (await import("./providers/klarna.js")).KlarnaProvider);
  registerBuiltin("skrill", async () => (await import("./providers/skrill.js")).SkrillProvider);

  // ─── Phase 4 — Africa ────────────────────────────────────────────────────
  registerBuiltin("paystack", async () => (await import("./providers/paystack.js")).PaystackProvider);
  registerBuiltin("flutterwave", async () => (await import("./providers/flutterwave.js")).FlutterwaveProvider);
  registerBuiltin("korapay", async () => (await import("./providers/korapay.js")).KorapayProvider);
  registerBuiltin("fincra", async () => (await import("./providers/fincra.js")).FincraProvider);
  registerBuiltin("opay", async () => (await import("./providers/opay.js")).OpayProvider);
  registerBuiltin("bachs", async () => (await import("./providers/bachs.js")).BachsProvider);

  // ─── Phase 5 — Crypto ────────────────────────────────────────────────────
  registerBuiltin("coinbase", async () => (await import("./providers/coinbase.js")).CoinbaseCommerceProvider);
  registerBuiltin("nowpayments", async () => (await import("./providers/nowpayments.js")).NowPaymentsProvider);
  registerBuiltin("opennode", async () => (await import("./providers/opennode.js")).OpenNodeProvider);

  // ─── Phase 6 — BNPL / regional ───────────────────────────────────────────
  registerBuiltin("afterpay", async () => (await import("./providers/afterpay.js")).AfterpayProvider);
  registerBuiltin("mercadopago", async () => (await import("./providers/mercadopago.js")).MercadoPagoProvider);
  registerBuiltin("payu", async () => (await import("./providers/payu.js")).PayUProvider);
}
