import { defineConfig } from "tsup";

/**
 * Build config.
 *
 * The core (`index`) contains ZERO provider code — only the `EmailProvider`
 * interface, the registry, the template/webhook/hook engines, the license gate,
 * and the shared types. Provider adapters are loaded on demand via dynamic
 * `import()` at runtime (see src/core/registry.ts) and each is ALSO emitted as
 * its own subpath entry, so a dev importing only `@radonsdk/email/providers/resend`
 * never pulls another provider's code into their bundle.
 *
 * Adapter entries mirror the registry entries in src/builtins.ts and the
 * `exports` map in package.json — the three lists stay in lockstep.
 */
export default defineConfig({
  entry: {
    index: "src/index.ts",
    // ─── Free ────────────────────────────────────────────────────────────────
    "providers/resend": "src/providers/resend.ts",
    "providers/sendgrid": "src/providers/sendgrid.ts",
    "providers/smtp": "src/providers/smtp.ts",
    // ─── Pro — Western / global ────────────────────────────────────────────────
    "providers/postmark": "src/providers/postmark.ts",
    "providers/ses": "src/providers/ses.ts",
    "providers/mailgun": "src/providers/mailgun.ts",
    "providers/brevo": "src/providers/brevo.ts",
    "providers/loops": "src/providers/loops.ts",
    "providers/mailjet": "src/providers/mailjet.ts",
    "providers/sparkpost": "src/providers/sparkpost.ts",
    "providers/elasticemail": "src/providers/elasticemail.ts",
    "providers/mailersend": "src/providers/mailersend.ts",
    "providers/smtp2go": "src/providers/smtp2go.ts",
    "providers/pinpoint": "src/providers/pinpoint.ts",
    "providers/zeptomail": "src/providers/zeptomail.ts",
    // ─── Pro — Africa ──────────────────────────────────────────────────────────
    "providers/termii": "src/providers/termii.ts",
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
  // index.js. This is what makes `import "@radonsdk/email"` stay tiny and load
  // only the providers a consumer actually uses.
  external: [/^\.\/providers\//, "nodemailer"],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
