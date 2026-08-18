import { describe, expect, it } from "vitest";
import { RadonAI } from "../src/core/ai.js";
import { registerProvider } from "../src/core/registry.js";
import { InvalidConfigError, ProviderNotConfiguredError } from "../src/errors.js";
import { FakeProvider } from "./helpers.js";

registerProvider("openai", async () => FakeProvider);
registerProvider("anthropic", async () => FakeProvider);

describe("RadonAI facade dispatch", () => {
  it("requires at least one configured provider", () => {
    expect(() => new RadonAI({ providers: {} })).toThrow(InvalidConfigError);
  });

  it("uses the sole provider as the default", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    expect(ai.defaultProvider).toBe("openai");
    const res = await ai.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(res.provider).toBe("fake"); // FakeProvider stands in for openai
  });

  it("requires an explicit defaultProvider when several are configured", async () => {
    const ai = new RadonAI({ providers: { openai: {}, anthropic: {} } });
    expect(() => ai.defaultProvider).toThrow(InvalidConfigError);
    // ...but a per-call provider override works.
    const res = await ai.chat({ messages: [{ role: "user", content: "hi" }], provider: "anthropic" });
    expect(res.content).toBe("ok");
  });

  it("honors a configured defaultProvider", () => {
    const ai = new RadonAI({ providers: { openai: {}, anthropic: {} }, defaultProvider: "anthropic" });
    expect(ai.defaultProvider).toBe("anthropic");
  });

  it("rejects a defaultProvider that isn't configured", () => {
    const ai = new RadonAI({ providers: { openai: {} }, defaultProvider: "groq" });
    expect(() => ai.defaultProvider).toThrow(InvalidConfigError);
  });

  it("throws ProviderNotConfiguredError for a per-call provider that wasn't configured", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    await expect(
      ai.chat({ messages: [{ role: "user", content: "hi" }], provider: "anthropic" }),
    ).rejects.toBeInstanceOf(ProviderNotConfiguredError);
  });

  it("resolves the model from options → provider default", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    const withModel = await ai.chat({ messages: [{ role: "user", content: "hi" }], model: "gpt-x" });
    expect(withModel.model).toBe("gpt-x");
    const withDefault = await ai.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(withDefault.model).toBe("fake-1"); // FakeProvider.defaultModel
  });

  it("exposes the configured provider slugs", () => {
    const ai = new RadonAI({ providers: { openai: {}, anthropic: {} } });
    expect(ai.configuredProviders.sort()).toEqual(["anthropic", "openai"]);
  });
});

describe("escape hatches", () => {
  it("rawClient() returns a preconfigured HttpClient", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    const client = await ai.rawClient();
    expect(client.baseUrl).toBe("https://fake.test");
    expect(client.provider).toBe("fake");
  });
});
