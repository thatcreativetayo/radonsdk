import { defineConfig } from "tsup";

/**
 * Build config.
 *
 * The core (`index`) contains ZERO provider code — only the `PaymentProvider`
 * interface, the registry, the webhook/coupon/hook engines, and the shared
 * types. Provider adapters are loaded on demand via dynamic `import()` at
 * runtime (see src/core/registry.ts) and each is ALSO emitted as its own
 * subpath entry, so a dev importing only `@radonsdk/payments/providers/stripe`
 * never pulls another provider's code into their bundle.
 *
 * Adapter entries are added here as each one is implemented (per build phase),
 * alongside its registry entry and its `exports` map entry in package.json.
 * See the "Install size & lazy loading" section of the README.
 */
export default defineConfig({
  entry: {
    index: "src/index.ts",
    // ─── Phase 2 — Global (batch 1) ─────────────────────────────────────────
    "providers/stripe": "src/providers/stripe.ts",
    "providers/paypal": "src/providers/paypal.ts",
    "providers/braintree": "src/providers/braintree.ts",
    "providers/adyen": "src/providers/adyen.ts",
    "providers/checkout": "src/providers/checkout.ts",
    "providers/square": "src/providers/square.ts",
    "providers/razorpay": "src/providers/razorpay.ts",
    "providers/mollie": "src/providers/mollie.ts",
    // ─── Phase 3 — Global (batch 2) ─────────────────────────────────────────
    "providers/authorizenet": "src/providers/authorizenet.ts",
    "providers/gocardless": "src/providers/gocardless.ts",
    "providers/klarna": "src/providers/klarna.ts",
    "providers/skrill": "src/providers/skrill.ts",
    // ─── Phase 4 — Africa ────────────────────────────────────────────────────
    "providers/paystack": "src/providers/paystack.ts",
    "providers/flutterwave": "src/providers/flutterwave.ts",
    "providers/korapay": "src/providers/korapay.ts",
    "providers/fincra": "src/providers/fincra.ts",
    "providers/opay": "src/providers/opay.ts",
    "providers/bachs": "src/providers/bachs.ts",
    // ─── Phase 5 — Crypto ────────────────────────────────────────────────────
    "providers/coinbase": "src/providers/coinbase.ts",
    "providers/nowpayments": "src/providers/nowpayments.ts",
    "providers/opennode": "src/providers/opennode.ts",
    // ─── Phase 6 — BNPL / regional ───────────────────────────────────────────
    "providers/afterpay": "src/providers/afterpay.ts",
    "providers/mercadopago": "src/providers/mercadopago.ts",
    "providers/payu": "src/providers/payu.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  splitting: false,
  // Keep adapters OUT of the core bundle: leave the registry's dynamic
  // `import("./providers/<slug>.js")` calls as real runtime imports pointing at
  // the sibling adapter entries, instead of inlining every adapter into
  // index.js. This is what makes `import "@radonsdk/payments"` stay tiny and load
  // only the providers a consumer actually uses.
  external: [/^\.\/providers\//],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
