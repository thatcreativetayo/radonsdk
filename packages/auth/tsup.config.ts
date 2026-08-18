import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    // Database adapters
    "adapters/memory": "src/adapters/memory.ts",
    "adapters/mongo": "src/adapters/mongo.ts",
    "adapters/postgres": "src/adapters/postgres.ts",
    "adapters/mysql": "src/adapters/mysql.ts",
    "adapters/prisma": "src/adapters/prisma.ts",
    "adapters/supabase": "src/adapters/supabase.ts",
    "adapters/firebase": "src/adapters/firebase.ts",
    "adapters/sqlite": "src/adapters/sqlite.ts",
    // Email senders
    "senders/index": "src/senders/index.ts",
    "senders/resend": "src/senders/resend.ts",
    "senders/sendgrid": "src/senders/sendgrid.ts",
    "senders/postmark": "src/senders/postmark.ts",
    "senders/ses": "src/senders/ses.ts",
    // Framework integrations (free)
    "integrations/next": "src/integrations/next.ts",
    "integrations/express": "src/integrations/express.ts",
    "integrations/fastify": "src/integrations/fastify.ts",
    "integrations/hono": "src/integrations/hono.ts",
    // Pro
    "pro/index": "src/pro/index.ts",
    "pro/oauth": "src/pro/oauth/index.ts",
    "pro/sms": "src/pro/sms/index.ts",
    "pro/totp": "src/pro/totp/index.ts",
    "pro/webauthn": "src/pro/webauthn/index.ts",
    "pro/refresh": "src/pro/refresh.ts",
    "pro/sessions": "src/pro/sessions.ts",
    "pro/api-keys": "src/pro/api-keys.ts",
    "pro/orgs": "src/pro/orgs.ts",
    "pro/account": "src/pro/account.ts",
    "pro/events": "src/pro/events.ts",
    // Pro framework integrations
    "pro/integrations/nestjs": "src/pro/integrations/nestjs.ts",
    "pro/integrations/koa": "src/pro/integrations/koa.ts",
    "pro/integrations/sveltekit": "src/pro/integrations/sveltekit.ts",
    "pro/integrations/nuxt": "src/pro/integrations/nuxt.ts",
    "pro/integrations/remix": "src/pro/integrations/remix.ts",
    "pro/integrations/astro": "src/pro/integrations/astro.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  splitting: false,
  // Optional peer deps — never bundle them.
  external: [
    "mongoose",
    "pg",
    "mysql2",
    "@prisma/client",
    "@supabase/supabase-js",
    "firebase-admin",
    "firebase-admin/firestore",
    "better-sqlite3",
    "@aws-sdk/client-sesv2",
    "@simplewebauthn/server",
  ],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
