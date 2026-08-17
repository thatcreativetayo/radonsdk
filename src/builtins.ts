import { registerBuiltin } from "./core/registry.js";

/**
 * Built-in provider registrations.
 *
 * Each entry maps a slug to a loader that **dynamically imports** the adapter
 * module. The import runs only when that provider is first used, so a dev who
 * configures S3 + R2 never loads (or, under a splitting bundler, bundles) the
 * other 24 adapters. This is the mechanism that keeps one package lean instead
 * of eagerly pulling in 25+ adapters' code.
 *
 * This file lives at the package root (sibling of index.ts) on purpose: the
 * relative `./providers/<slug>.js` specifier then resolves identically whether
 * we're running the TypeScript source (tests) or the bundled `dist/index.js`
 * (the core is bundled to the dist root, so `./providers/…` points at the
 * sibling adapter entries emitted by tsup).
 *
 * Free tier: s3, r2, local. Everything else is Pro-gated (see src/core/tiers.ts).
 * Gating is a licensing concern only — every adapter is built to the same bar.
 */
let registered = false;

export function registerBuiltins(): void {
  if (registered) return;
  registered = true;

  // ─── Free — object storage + local ──────────────────────────────────────
  registerBuiltin("s3", async () => (await import("./providers/s3.js")).S3Provider);
  registerBuiltin("r2", async () => (await import("./providers/r2.js")).R2Provider);
  registerBuiltin("local", async () => (await import("./providers/local.js")).LocalProvider);

  // ─── Pro — object storage (S3-compatible) ────────────────────────────────
  registerBuiltin("supabase", async () => (await import("./providers/supabase.js")).SupabaseProvider);
  registerBuiltin("backblaze", async () => (await import("./providers/backblaze.js")).BackblazeProvider);
  registerBuiltin("spaces", async () => (await import("./providers/spaces.js")).SpacesProvider);
  registerBuiltin("minio", async () => (await import("./providers/minio.js")).MinioProvider);
  registerBuiltin("wasabi", async () => (await import("./providers/wasabi.js")).WasabiProvider);
  registerBuiltin("linode", async () => (await import("./providers/linode.js")).LinodeProvider);
  registerBuiltin("vultr", async () => (await import("./providers/vultr.js")).VultrProvider);
  registerBuiltin("ibm", async () => (await import("./providers/ibm.js")).IbmProvider);
  registerBuiltin("oracle", async () => (await import("./providers/oracle.js")).OracleProvider);
  registerBuiltin("scaleway", async () => (await import("./providers/scaleway.js")).ScalewayProvider);
  registerBuiltin("alibaba", async () => (await import("./providers/alibaba.js")).AlibabaProvider);

  // ─── Pro — self-hosted / niche (S3-compatible) ───────────────────────────
  registerBuiltin("ceph", async () => (await import("./providers/ceph.js")).CephProvider);
  registerBuiltin("storj", async () => (await import("./providers/storj.js")).StorjProvider);
  registerBuiltin("filebase", async () => (await import("./providers/filebase.js")).FilebaseProvider);
  registerBuiltin("tigris", async () => (await import("./providers/tigris.js")).TigrisProvider);
  registerBuiltin("seaweedfs", async () => (await import("./providers/seaweedfs.js")).SeaweedFsProvider);

  // ─── Pro — native-API object storage ─────────────────────────────────────
  registerBuiltin("gcs", async () => (await import("./providers/gcs.js")).GcsProvider);
  registerBuiltin("azure", async () => (await import("./providers/azure.js")).AzureProvider);

  // ─── Pro — dev / simple ──────────────────────────────────────────────────
  registerBuiltin("vercel-blob", async () => (await import("./providers/vercel-blob.js")).VercelBlobProvider);
  registerBuiltin("uploadthing", async () => (await import("./providers/uploadthing.js")).UploadThingProvider);

  // ─── Pro — CDN / media-focused ───────────────────────────────────────────
  registerBuiltin("bunny", async () => (await import("./providers/bunny.js")).BunnyProvider);
  registerBuiltin("imagekit", async () => (await import("./providers/imagekit.js")).ImageKitProvider);
  registerBuiltin("cloudinary", async () => (await import("./providers/cloudinary.js")).CloudinaryProvider);
}
