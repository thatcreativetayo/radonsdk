import { registerBuiltin } from "./core/registry.js";

/**
 * Built-in provider registrations.
 *
 * Each entry maps a slug to a loader that **dynamically imports** the adapter
 * module. The import runs only when that provider is first used, so a dev who
 * configures Resend + SendGrid never loads (or, under a splitting bundler,
 * bundles) the other 14 adapters. This is the mechanism that keeps one package
 * lean instead of eagerly pulling in 16 adapters' code.
 *
 * This file lives at the package root (sibling of index.ts) on purpose: the
 * relative `./providers/<slug>.js` specifier then resolves identically whether
 * we're running the TypeScript source (tests) or the bundled `dist/index.js`
 * (the core is bundled to the dist root, so `./providers/…` points at the
 * sibling adapter entries emitted by tsup).
 *
 * These entries stay in lockstep with the tsup `entry` map and the package.json
 * `exports` map.
 */
let registered = false;

export function registerBuiltins(): void {
  if (registered) return;
  registered = true;

  // ─── Free ────────────────────────────────────────────────────────────────
  registerBuiltin("resend", async () => (await import("./providers/resend.js")).ResendProvider);
  registerBuiltin("sendgrid", async () => (await import("./providers/sendgrid.js")).SendGridProvider);
  registerBuiltin("smtp", async () => (await import("./providers/smtp.js")).SmtpProvider);

  // ─── Pro — Western / global ────────────────────────────────────────────────
  registerBuiltin("postmark", async () => (await import("./providers/postmark.js")).PostmarkProvider);
  registerBuiltin("ses", async () => (await import("./providers/ses.js")).SesProvider);
  registerBuiltin("mailgun", async () => (await import("./providers/mailgun.js")).MailgunProvider);
  registerBuiltin("brevo", async () => (await import("./providers/brevo.js")).BrevoProvider);
  registerBuiltin("loops", async () => (await import("./providers/loops.js")).LoopsProvider);
  registerBuiltin("mailjet", async () => (await import("./providers/mailjet.js")).MailjetProvider);
  registerBuiltin("sparkpost", async () => (await import("./providers/sparkpost.js")).SparkPostProvider);
  registerBuiltin("elasticemail", async () => (await import("./providers/elasticemail.js")).ElasticEmailProvider);
  registerBuiltin("mailersend", async () => (await import("./providers/mailersend.js")).MailerSendProvider);
  registerBuiltin("smtp2go", async () => (await import("./providers/smtp2go.js")).Smtp2GoProvider);
  registerBuiltin("pinpoint", async () => (await import("./providers/pinpoint.js")).PinpointProvider);
  registerBuiltin("zeptomail", async () => (await import("./providers/zeptomail.js")).ZeptoMailProvider);

  // ─── Pro — Africa (first-class) ────────────────────────────────────────────
  registerBuiltin("termii", async () => (await import("./providers/termii.js")).TermiiProvider);
}
