import { defineConfig } from "tsup";

/**
 * Build config.
 *
 * The core (`index`) contains ZERO provider code — only the `StorageProvider`
 * interface, the registry, the RadonStorage facade, the SigV4 signer + HTTP
 * helpers, the Pro license/failover engines, and the shared types. Provider
 * adapters are loaded on demand via dynamic `import()` at runtime (see
 * src/core/registry.ts) and each is ALSO emitted as its own subpath entry, so a
 * dev importing only `@radonsdk/storage/providers/s3` never pulls another
 * provider's code into their bundle.
 *
 * Adapter entries are added here as each one is implemented (per build phase),
 * alongside its registry entry and its `exports` map entry in package.json.
 * See the "Install size & lazy loading" section of the README.
 */
export default defineConfig({
  entry: {
    index: "src/index.ts",
    // ─── Phase 1 — Free (object storage + local) ────────────────────────────
    "providers/s3": "src/providers/s3.ts",
    "providers/r2": "src/providers/r2.ts",
    "providers/local": "src/providers/local.ts",
    // ─── Phase 2 — Pro: S3-compatible object storage ────────────────────────
    "providers/supabase": "src/providers/supabase.ts",
    "providers/backblaze": "src/providers/backblaze.ts",
    "providers/spaces": "src/providers/spaces.ts",
    "providers/minio": "src/providers/minio.ts",
    "providers/wasabi": "src/providers/wasabi.ts",
    "providers/linode": "src/providers/linode.ts",
    "providers/vultr": "src/providers/vultr.ts",
    "providers/ibm": "src/providers/ibm.ts",
    "providers/oracle": "src/providers/oracle.ts",
    "providers/alibaba": "src/providers/alibaba.ts",
    "providers/scaleway": "src/providers/scaleway.ts",
    // ─── Phase 3 — Pro: self-hosted / niche (S3-compatible) ─────────────────
    "providers/ceph": "src/providers/ceph.ts",
    "providers/storj": "src/providers/storj.ts",
    "providers/filebase": "src/providers/filebase.ts",
    "providers/tigris": "src/providers/tigris.ts",
    "providers/seaweedfs": "src/providers/seaweedfs.ts",
    // ─── Phase 4 — Pro: native-API object storage ───────────────────────────
    "providers/gcs": "src/providers/gcs.ts",
    "providers/azure": "src/providers/azure.ts",
    // ─── Phase 5 — Pro: dev/simple + CDN/media ──────────────────────────────
    "providers/vercel-blob": "src/providers/vercel-blob.ts",
    "providers/uploadthing": "src/providers/uploadthing.ts",
    "providers/bunny": "src/providers/bunny.ts",
    "providers/imagekit": "src/providers/imagekit.ts",
    "providers/cloudinary": "src/providers/cloudinary.ts",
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
  // index.js. This is what makes `import "@radonsdk/storage"` stay tiny and load
  // only the providers a consumer actually uses.
  external: [/^\.\/providers\//, /^\.\.\/providers\//],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
