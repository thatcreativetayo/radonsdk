import { describe, expect, it, vi } from "vitest";
import { resendSender } from "../src/senders/resend.js";
import { sendgridSender } from "../src/senders/sendgrid.js";
import { postmarkSender } from "../src/senders/postmark.js";
import { multiSender } from "../src/senders/multi.js";
import { EmailSendError } from "../src/index.js";

function okJson(body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Typed fetch mock so `.mock.calls[i]` is a proper [url, init] tuple. */
function mockFetch(impl: (url: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  return vi.fn(impl);
}

describe("senders", () => {
  it("resend posts to the API and returns the id", async () => {
    const fetchMock = mockFetch(async () => okJson({ id: "re_123" }));
    const send = resendSender({
      apiKey: "re_test",
      from: "auth@acme.com",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const res = await send.send({ to: "u@b.com", subject: "Hi", text: "yo" });
    expect(res).toEqual({ id: "re_123", provider: "resend" });

    const call = fetchMock.mock.calls[0]!;
    expect(String(call[0])).toBe("https://api.resend.com/emails");
    const body = JSON.parse(call[1]!.body as string);
    expect(body.from).toBe("auth@acme.com");
    expect(body.to).toBe("u@b.com");
  });

  it("resend throws EmailSendError on non-2xx", async () => {
    const fetchMock = mockFetch(async () => new Response("nope", { status: 422 }));
    const send = resendSender({
      apiKey: "re_test",
      from: "a@b.com",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(send.send({ to: "u@b.com", subject: "s", text: "t" })).rejects.toBeInstanceOf(
      EmailSendError,
    );
  });

  it("sendgrid reads the message id header", async () => {
    const fetchMock = mockFetch(
      async () => new Response(null, { status: 202, headers: { "x-message-id": "sg-9" } }),
    );
    const send = sendgridSender({
      apiKey: "sg",
      from: "Acme <auth@acme.com>",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const res = await send.send({ to: "u@b.com", subject: "s", html: "<b>h</b>" });
    expect(res.provider).toBe("sendgrid");
    expect(res.id).toBe("sg-9");
    // from name is stripped to a bare address.
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body.from.email).toBe("auth@acme.com");
  });

  it("postmark surfaces API errors", async () => {
    const fetchMock = mockFetch(async () =>
      okJson({ ErrorCode: 300, Message: "Invalid email" }),
    );
    const send = postmarkSender({
      serverToken: "pm",
      from: "a@b.com",
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(send.send({ to: "u@b.com", subject: "s", text: "t" })).rejects.toBeInstanceOf(
      EmailSendError,
    );
  });

  it("multiSender fails over to the next sender", async () => {
    const failing = {
      send: vi.fn(async () => {
        throw new Error("down");
      }),
    };
    const working = { send: vi.fn(async () => ({ id: "ok", provider: "backup" })) };
    const onError = vi.fn();
    const send = multiSender([failing, working], { onError });
    const res = await send.send({ to: "u@b.com", subject: "s", text: "t" });
    expect(res.provider).toBe("backup");
    expect(failing.send).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("multiSender throws when all fail", async () => {
    const a = { send: vi.fn(async () => { throw new Error("a"); }) };
    const b = { send: vi.fn(async () => { throw new Error("b"); }) };
    const send = multiSender([a, b]);
    await expect(send.send({ to: "u@b.com", subject: "s", text: "t" })).rejects.toBeInstanceOf(
      EmailSendError,
    );
  });
});
