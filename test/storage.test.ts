import { describe, expect, it } from "vitest";
import { RadonStorage } from "../src/core/storage.js";
import { registerProvider } from "../src/core/registry.js";
import { AllProvidersFailedError, ObjectNotFoundError } from "../src/errors.js";
import { FakeProvider } from "./helpers.js";

/**
 * Facade tests. Every provider slug here is bound to a fresh FakeProvider so we
 * exercise RadonStorage's own logic — provider resolution, the unified surface,
 * provider swapping, resumable orchestration, and failover — without any network
 * or real adapter. A valid license (injected fetch) unlocks the Pro paths.
 */

const licenseOk = (async () =>
  new Response(JSON.stringify({ valid: true, email: "dev@radon.test" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as unknown as typeof fetch;

/** Register a distinct FakeProvider instance per slug and hand back the instances. */
function bindFakes(...slugs: string[]): Map<string, FakeProvider> {
  const instances = new Map<string, FakeProvider>();
  for (const slug of slugs) {
    const instance = new FakeProvider({
      mode: "test",
      options: {},
      fetch: globalThis.fetch,
      now: () => new Date("2026-01-01T00:00:00Z"),
    });
    instances.set(slug, instance);
    registerProvider(slug, async () => class extends FakeProvider {
      // Return the shared instance so the test can inspect state.
      constructor() {
        super({ mode: "test", options: {}, fetch: globalThis.fetch, now: () => new Date() });
        return instance as unknown as FakeProvider;
      }
    } as never);
  }
  return instances;
}

describe("RadonStorage unified API (single free provider)", () => {
  it("uploads, reads back, lists, and deletes through one surface", async () => {
    registerProvider("s3", async () => FakeProvider);
    const storage = new RadonStorage({ providers: { s3: {} } });

    const up = await storage.upload({ key: "docs/a.txt", body: "hello world" });
    expect(up.key).toBe("docs/a.txt");
    expect(up.size).toBe(11);

    expect(await storage.exists("docs/a.txt")).toBe(true);
    expect((await storage.download("docs/a.txt")).toString()).toBe("hello world");

    const meta = await storage.getMetadata("docs/a.txt");
    expect(meta.size).toBe(11);

    const list = await storage.list("docs/");
    expect(list.objects.map((o) => o.key)).toContain("docs/a.txt");

    await storage.delete("docs/a.txt");
    expect(await storage.exists("docs/a.txt")).toBe(false);
  });

  it("getMetadata throws ObjectNotFoundError for a missing key", async () => {
    registerProvider("s3", async () => FakeProvider);
    const storage = new RadonStorage({ providers: { s3: {} } });
    await expect(storage.getMetadata("nope.txt")).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it("produces public and signed URLs", async () => {
    registerProvider("s3", async () => FakeProvider);
    const storage = new RadonStorage({ providers: { s3: {} } });
    expect(await storage.getUrl("a.txt")).toBe("https://fake.local/a.txt");
    const signed = await storage.getUrl("a.txt", { signed: true, expiresIn: 60 });
    expect(signed).toContain("sig=");
    expect(signed).toContain("expires=60");
  });
});

describe("RadonStorage provider swap", () => {
  it("routes each call to the named provider — same code, different store", async () => {
    const fakes = bindFakes("s3", "r2");
    const storage = new RadonStorage({ providers: { s3: {}, r2: {} }, defaultProvider: "s3" });

    await storage.upload({ key: "only-on-s3.txt", body: "x" }); // default → s3
    await storage.upload({ key: "only-on-r2.txt", body: "y" }, { provider: "r2" });

    expect(fakes.get("s3")!.store.has("only-on-s3.txt")).toBe(true);
    expect(fakes.get("s3")!.store.has("only-on-r2.txt")).toBe(false);
    expect(fakes.get("r2")!.store.has("only-on-r2.txt")).toBe(true);
  });

  it("requires an explicit defaultProvider when several are configured", async () => {
    bindFakes("s3", "r2");
    const storage = new RadonStorage({ providers: { s3: {}, r2: {} } });
    // No default and no per-call provider → clear config error.
    await expect(storage.upload({ key: "a.txt", body: "x" })).rejects.toThrow(/defaultProvider/);
  });
});

describe("RadonStorage resumable upload (Pro)", () => {
  it("splits a large object into multipart parts and reassembles it", async () => {
    const fakes = bindFakes("s3");
    const storage = new RadonStorage({
      providers: { s3: {} },
      license: { key: "radon_ok", fetch: licenseOk, watermark: false },
    });
    await storage.init(); // unlock Pro

    // 20 MiB across 8 MiB parts → 3 parts.
    const big = Buffer.alloc(20 * 1024 * 1024, 7);
    const result = await storage.uploadResumable({ key: "big.bin", body: big });
    expect(result.size).toBe(big.length);
    expect((result.raw as { parts: number }).parts).toBe(3);
    expect(fakes.get("s3")!.store.get("big.bin")!.body.length).toBe(big.length);
  });

  it("falls back to a single upload when the object is smaller than one part", async () => {
    bindFakes("s3");
    const storage = new RadonStorage({
      providers: { s3: {} },
      license: { key: "radon_ok", fetch: licenseOk, watermark: false },
    });
    await storage.init();
    const small = Buffer.from("tiny");
    const result = await storage.uploadResumable({ key: "small.txt", body: small });
    expect(result.size).toBe(4);
    // Single-shot path → no multipart marker in raw.
    expect((result.raw as { parts?: number }).parts).toBeUndefined();
  });
});

describe("RadonStorage failover (Pro)", () => {
  it("falls through to the next provider when the first fails", async () => {
    const fakes = bindFakes("s3", "r2");
    fakes.get("s3")!.failNext = 1; // primary fails once

    const storage = new RadonStorage({
      providers: { s3: {}, r2: {} },
      failover: ["s3", "r2"],
      license: { key: "radon_ok", fetch: licenseOk, watermark: false },
    });
    await storage.init();

    const result = await storage.upload({ key: "a.txt", body: "x" });
    expect(result.provider).toBe("fake");
    // s3 failed, so the object landed on r2.
    expect(fakes.get("r2")!.store.has("a.txt")).toBe(true);
    expect(fakes.get("s3")!.store.has("a.txt")).toBe(false);
  });

  it("throws AllProvidersFailedError when every provider in the chain fails", async () => {
    const fakes = bindFakes("s3", "r2");
    fakes.get("s3")!.failNext = 1;
    fakes.get("r2")!.failNext = 1;

    const storage = new RadonStorage({
      providers: { s3: {}, r2: {} },
      failover: ["s3", "r2"],
      license: { key: "radon_ok", fetch: licenseOk, watermark: false },
    });
    await storage.init();

    await expect(storage.upload({ key: "a.txt", body: "x" })).rejects.toBeInstanceOf(
      AllProvidersFailedError,
    );
  });
});
