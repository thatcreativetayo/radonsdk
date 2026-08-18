import { describe, expect, it } from "vitest";
import { interpolate, interpolateFields, extractVariables } from "../src/templates/engine.js";
import { InMemoryTemplateStore, renderTemplate } from "../src/templates/store.js";
import { TemplateNotFoundError, TemplateInvalidError, LicenseRequiredError } from "../src/errors.js";
import { RadonEmail } from "../src/core/email.js";
import { registerProvider } from "../src/core/registry.js";
import { FakeProvider } from "./helpers.js";

registerProvider("resend", async () => FakeProvider); // free provider for facade tests

function licenseFetch(): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ valid: true, email: "dev@radon.test" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("interpolation engine (the free template primitive)", () => {
  it("substitutes {{var}} with whitespace tolerance and dotted paths", () => {
    expect(interpolate("Hi {{name}}", { name: "Ada" })).toBe("Hi Ada");
    expect(interpolate("Hi {{ name }}!", { name: "Ada" })).toBe("Hi Ada!");
    expect(interpolate("{{user.name}} <{{user.email}}>", { user: { name: "Ada", email: "a@x.com" } })).toBe(
      "Ada <a@x.com>",
    );
  });

  it("renders missing/nullish variables as empty, not the literal placeholder", () => {
    expect(interpolate("Hi {{name}}{{missing}}", { name: "Ada" })).toBe("Hi Ada");
    expect(interpolate("{{a}}", { a: null })).toBe("");
    expect(interpolate("{{a}}", { a: 0 })).toBe("0");
  });

  it("extracts the referenced variable names (deduped, in order)", () => {
    expect(extractVariables("{{a}} {{b}} {{a}} {{ c }}")).toEqual(["a", "b", "c"]);
  });

  it("interpolates only the subject/html/text fields", () => {
    const out = interpolateFields({ subject: "Hi {{n}}", html: "<p>{{n}}</p>", text: "{{n}}" }, { n: "Ada" });
    expect(out).toEqual({ subject: "Hi Ada", html: "<p>Ada</p>", text: "Ada" });
  });
});

describe("template store rendering", () => {
  it("renders a stored template with variables", async () => {
    const store = new InMemoryTemplateStore();
    store.set({ id: "welcome", subject: "Welcome {{name}}", html: "<h1>Hi {{name}}</h1>" });
    const rendered = await renderTemplate(store, "welcome", { name: "Ada" });
    expect(rendered).toEqual({ subject: "Welcome Ada", html: "<h1>Hi Ada</h1>", text: undefined });
  });

  it("throws TemplateNotFoundError for an unknown id", async () => {
    const store = new InMemoryTemplateStore();
    await expect(renderTemplate(store, "nope", {})).rejects.toBeInstanceOf(TemplateNotFoundError);
  });
});

describe("RadonEmail — inline interpolation is free (no license)", () => {
  it("interpolates variables into the message before the adapter sees it", async () => {
    const email = new RadonEmail({ providers: { resend: {} }, defaultFrom: "a@acme.com" });
    await email.send({
      to: "ada@example.com",
      subject: "Welcome {{name}}",
      html: "<p>Hi {{name}}, your plan is {{plan}}</p>",
      variables: { name: "Ada", plan: "Pro" },
    });
    const provider = (await email.provider("resend")) as unknown as FakeProvider;
    const sent = provider.sent[0]!;
    expect(sent.subject).toBe("Welcome Ada");
    expect(sent.html).toBe("<p>Hi Ada, your plan is Pro</p>");
  });
});

describe("RadonEmail — managed templates are Pro", () => {
  it("requires a license to register, then renders a stored template on send", async () => {
    const email = new RadonEmail({
      providers: { resend: {} },
      defaultFrom: "a@acme.com",
      license: { key: "radon_ok", fetch: licenseFetch(), watermark: false },
    });

    // Managing templates is gated before init().
    await expect(
      email.templates.register({ id: "welcome", subject: "Hi {{name}}", html: "<p>{{name}}</p>" }),
    ).rejects.toBeInstanceOf(LicenseRequiredError);

    await email.init();
    await email.templates.register({ id: "welcome", subject: "Hi {{name}}", html: "<p>Welcome {{name}}</p>" });

    await email.send({ to: "ada@example.com", template: { id: "welcome", variables: { name: "Ada" } } });
    const provider = (await email.provider("resend")) as unknown as FakeProvider;
    const sent = provider.sent[0]!;
    expect(sent.subject).toBe("Hi Ada");
    expect(sent.html).toBe("<p>Welcome Ada</p>");
  });

  it("rejects an invalid template (no content)", async () => {
    const email = new RadonEmail({
      providers: { resend: {} },
      defaultFrom: "a@acme.com",
      license: { key: "radon_ok", fetch: licenseFetch(), watermark: false },
    });
    await email.init();
    await expect(email.templates.register({ id: "empty" })).rejects.toBeInstanceOf(TemplateInvalidError);
  });
});
