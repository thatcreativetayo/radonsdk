import { describe, expect, it } from "vitest";
import { SupabaseProvider } from "../../src/providers/supabase.js";
import { ObjectNotFoundError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = {
  url: "https://project.supabase.co",
  serviceKey: "service-role-key",
  bucket: "avatars",
};

const API = "https://project.supabase.co/storage/v1";

describe("SupabaseProvider.upload", () => {
  it("POSTs to the object endpoint with Bearer + apikey auth and upsert", async () => {
    const mock = new MockFetch([
      { url: "/object/avatars/ada.png", method: "POST", response: { json: { Key: "avatars/ada.png" } } },
    ]);
    const supabase = new SupabaseProvider(mockContext(mock, CREDS));

    const result = await supabase.upload({ key: "ada.png", body: Buffer.from([1, 2, 3]) });

    expect(mock.last.url).toBe(`${API}/object/avatars/ada.png`);
    expect(mock.last.headers["authorization"]).toBe("Bearer service-role-key");
    expect(mock.last.headers["apikey"]).toBe("service-role-key");
    expect(mock.last.headers["x-upsert"]).toBe("true");
    expect(mock.last.headers["content-type"]).toBe("image/png");

    expect(result.key).toBe("ada.png");
    expect(result.url).toBe(`${API}/object/public/avatars/ada.png`);
    expect(result.provider).toBe("supabase");
  });
});

describe("SupabaseProvider.getUrl", () => {
  it("returns the public object URL for an unsigned GET", async () => {
    const supabase = new SupabaseProvider(mockContext(new MockFetch([]), CREDS));
    expect(await supabase.getUrl("ada.png")).toBe(`${API}/object/public/avatars/ada.png`);
  });

  it("mints a signed URL via the sign endpoint", async () => {
    const mock = new MockFetch([
      {
        url: "/object/sign/avatars/ada.png",
        method: "POST",
        response: { json: { signedURL: "/object/sign/avatars/ada.png?token=xyz" } },
      },
    ]);
    const supabase = new SupabaseProvider(mockContext(mock, CREDS));
    const url = await supabase.getUrl("ada.png", { signed: true, expiresIn: 120 });
    expect(mock.last.body).toContain("120"); // expiresIn forwarded
    expect(url).toBe(`${API}/object/sign/avatars/ada.png?token=xyz`);
  });

  it("mints a signed upload URL for a signed PUT", async () => {
    const mock = new MockFetch([
      {
        url: "/object/upload/sign/avatars/ada.png",
        method: "POST",
        response: { json: { url: "/object/upload/sign/avatars/ada.png?token=up" } },
      },
    ]);
    const supabase = new SupabaseProvider(mockContext(mock, CREDS));
    const url = await supabase.getUrl("ada.png", { signed: true, method: "PUT" });
    expect(url).toBe(`${API}/object/upload/sign/avatars/ada.png?token=up`);
  });
});

describe("SupabaseProvider.list", () => {
  it("POSTs a list query and splits files from folders", async () => {
    const mock = new MockFetch([
      {
        url: "/object/list/avatars",
        method: "POST",
        response: {
          json: [
            { name: "a.png", id: "1", updated_at: "2026-01-01T00:00:00Z", metadata: { size: 100, eTag: '"e1"' } },
            { name: "b.png", id: "2", updated_at: "2026-01-02T00:00:00Z", metadata: { size: 200, eTag: '"e2"' } },
            { name: "thumbs", id: null }, // a folder
          ],
        },
      },
    ]);
    const supabase = new SupabaseProvider(mockContext(mock, CREDS));
    const result = await supabase.list("");
    expect(result.objects.map((o) => o.key)).toEqual(["a.png", "b.png"]);
    expect(result.objects[0]).toMatchObject({ size: 100, etag: "e1" });
    expect(result.prefixes).toEqual(["thumbs/"]);
  });
});

describe("SupabaseProvider delete / exists / metadata", () => {
  it("treats a 404 delete as success (idempotent)", async () => {
    const mock = new MockFetch([{ url: "/object/avatars/x.png", method: "DELETE", response: { status: 404 } }]);
    const supabase = new SupabaseProvider(mockContext(mock, CREDS));
    await expect(supabase.delete("x.png")).resolves.toBeUndefined();
  });

  it("exists reflects the HEAD status", async () => {
    const okMock = new MockFetch([{ url: "/object/avatars/y.png", method: "HEAD", response: { status: 200 } }]);
    expect(await new SupabaseProvider(mockContext(okMock, CREDS)).exists("y.png")).toBe(true);
    const missMock = new MockFetch([{ url: "/object/avatars/y.png", method: "HEAD", response: { status: 404 } }]);
    expect(await new SupabaseProvider(mockContext(missMock, CREDS)).exists("y.png")).toBe(false);
  });

  it("getMetadata throws ObjectNotFoundError when missing", async () => {
    const mock = new MockFetch([{ url: "/object/avatars/z.png", method: "HEAD", response: { status: 404 } }]);
    const supabase = new SupabaseProvider(mockContext(mock, CREDS));
    await expect(supabase.getMetadata("z.png")).rejects.toBeInstanceOf(ObjectNotFoundError);
  });
});
