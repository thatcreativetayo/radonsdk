import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalProvider } from "../../src/providers/local.js";
import { ObjectNotFoundError, UnsupportedOperationError } from "../../src/errors.js";
import type { ProviderContext } from "../../src/core/provider.js";

const roots: string[] = [];

async function makeProvider(): Promise<LocalProvider> {
  const root = await mkdtemp(join(tmpdir(), "radon-local-"));
  roots.push(root);
  const ctx: ProviderContext = {
    mode: "test",
    options: { root },
    fetch: globalThis.fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
  const provider = new LocalProvider(ctx);
  await provider.init();
  return provider;
}

afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

describe("LocalProvider", () => {
  it("uploads bytes and reads them back", async () => {
    const local = await makeProvider();
    const result = await local.upload({ key: "docs/hello.txt", body: "hello world" });
    expect(result.key).toBe("docs/hello.txt");
    expect(result.size).toBe(11);
    expect(result.contentType).toBe("text/plain");

    expect(await local.exists("docs/hello.txt")).toBe(true);
    expect((await local.download("docs/hello.txt")).toString()).toBe("hello world");
  });

  it("infers content type from the key extension", async () => {
    const local = await makeProvider();
    const png = await local.upload({ key: "img/a.png", body: Buffer.from([1, 2, 3]) });
    expect(png.contentType).toBe("image/png");
  });

  it("reports metadata and lists with prefix + delimiter grouping", async () => {
    const local = await makeProvider();
    await local.upload({ key: "a/1.txt", body: "1" });
    await local.upload({ key: "a/2.txt", body: "22" });
    await local.upload({ key: "a/sub/3.txt", body: "333" });
    await local.upload({ key: "b/4.txt", body: "4444" });

    const meta = await local.getMetadata("a/2.txt");
    expect(meta.size).toBe(2);

    const underA = await local.list("a/");
    expect(underA.objects.map((o) => o.key).sort()).toEqual(["a/1.txt", "a/2.txt", "a/sub/3.txt"]);

    // Delimiter view: files directly under a/, plus the a/sub/ folder as a prefix.
    const folders = await local.list("a/", { delimiter: "/" });
    expect(folders.objects.map((o) => o.key).sort()).toEqual(["a/1.txt", "a/2.txt"]);
    expect(folders.prefixes).toEqual(["a/sub/"]);
  });

  it("paginates via cursor", async () => {
    const local = await makeProvider();
    for (let i = 0; i < 5; i++) await local.upload({ key: `f${i}.txt`, body: "x" });
    const page1 = await local.list("", { limit: 2 });
    expect(page1.objects).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    const page2 = await local.list("", { limit: 2, cursor: page1.cursor });
    expect(page2.objects).toHaveLength(2);
    expect(page2.objects[0]!.key).not.toBe(page1.objects[0]!.key);
  });

  it("deletes idempotently and reports a missing object", async () => {
    const local = await makeProvider();
    await local.upload({ key: "gone.txt", body: "x" });
    await local.delete("gone.txt");
    await local.delete("gone.txt"); // no throw the second time
    expect(await local.exists("gone.txt")).toBe(false);
    await expect(local.getMetadata("gone.txt")).rejects.toBeInstanceOf(ObjectNotFoundError);
    await expect(local.download("gone.txt")).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it("copies an object", async () => {
    const local = await makeProvider();
    await local.upload({ key: "src.txt", body: "copy me" });
    await local.copy("src.txt", "dst.txt");
    expect((await local.download("dst.txt")).toString()).toBe("copy me");
  });

  it("returns a file:// URL by default and refuses to sign", async () => {
    const local = await makeProvider();
    await local.upload({ key: "a.txt", body: "x" });
    expect(local.getUrl("a.txt")).toMatch(/^file:\/\//);
    expect(() => local.getUrl("a.txt", { signed: true })).toThrow(UnsupportedOperationError);
  });

  it("uses a publicUrl base when configured", async () => {
    const root = await mkdtemp(join(tmpdir(), "radon-local-"));
    roots.push(root);
    const local = new LocalProvider({
      mode: "test",
      options: { root, publicUrl: "https://cdn.example.com/files" },
      fetch: globalThis.fetch,
      now: () => new Date(),
    });
    await local.init();
    await local.upload({ key: "a/b.txt", body: "x" });
    expect(local.getUrl("a/b.txt")).toBe("https://cdn.example.com/files/a/b.txt");
  });

  it("refuses keys that escape the storage root", async () => {
    const local = await makeProvider();
    await expect(local.upload({ key: "../escape.txt", body: "x" })).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });
});
