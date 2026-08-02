import { describe, expect, it } from "vitest";
import { RadonEngine } from "../src/index.js";
import { MemoryAdapter } from "../src/adapters/memory.js";
import { PhoneOtpProvider, normalizePhone } from "../src/pro/sms/index.js";
import { TotpProvider } from "../src/pro/totp/index.js";
import { generateTotp } from "../src/pro/totp/totp.js";
import { createEncryptor, resolveEncryptionKey } from "../src/engine/encryption.js";

// TOTP secrets are reversible, so the provider requires an encryptor.
const encryptor = createEncryptor(resolveEncryptionKey("c".repeat(64)));

class FakeSms {
  sent: Array<{ to: string; text: string }> = [];
  async send(m: { to: string; text: string }) {
    this.sent.push(m);
    return { provider: "fake" };
  }
  get last() {
    return this.sent[this.sent.length - 1];
  }
}

describe("phone OTP", () => {
  it("normalizes phone numbers", () => {
    expect(normalizePhone("+1 (415) 555-0123")).toBe("+14155550123");
    expect(normalizePhone(" 415.555.0123 ")).toBe("4155550123");
  });

  it("sends a code and verifies into a user", async () => {
    const engine = new RadonEngine({ adapter: new MemoryAdapter() });
    const sms = new FakeSms();
    const provider = new PhoneOtpProvider({ engine, sender: sms, appName: "Test" });

    await provider.sendCode({ phone: "+14155550123" });
    expect(sms.sent).toHaveLength(1);
    const code = sms.last!.text.match(/\b(\d{6})\b/)![1]!;

    const { user, created } = await provider.verify({ phone: "+14155550123", code });
    expect(created).toBe(true);
    expect((user.metadata as { phone?: string }).phone).toBe("+14155550123");

    // Same phone resolves to the same user next time.
    await provider.sendCode({ phone: "+14155550123" });
    const code2 = sms.last!.text.match(/\b(\d{6})\b/)![1]!;
    const again = await provider.verify({ phone: "+14155550123", code: code2 });
    expect(again.created).toBe(false);
    expect(again.user.id).toBe(user.id);
  });

  it("rejects a wrong code", async () => {
    const engine = new RadonEngine({ adapter: new MemoryAdapter() });
    const provider = new PhoneOtpProvider({ engine, sender: new FakeSms() });
    await provider.sendCode({ phone: "+14155550100" });
    await expect(provider.verify({ phone: "+14155550100", code: "000000" })).rejects.toThrow();
  });
});

describe("TOTP provider (2FA)", () => {
  async function makeUser(engine: RadonEngine) {
    const { user } = await engine.resolveUser({
      email: "2fa@b.com",
      provider: "email",
      providerAccountId: "2fa@b.com",
    });
    return user;
  }

  it("enrolls, confirms, and verifies", async () => {
    const engine = new RadonEngine({ adapter: new MemoryAdapter() });
    const totp = new TotpProvider({ engine, issuer: "TestApp", encryptor });
    const user = await makeUser(engine);

    expect(await totp.isEnabled(user.id)).toBe(false);
    const { secret, uri } = await totp.beginEnrollment(user.id);
    expect(uri).toContain("otpauth://totp/");
    expect(uri).toContain("issuer=TestApp");

    // Confirm with a live code.
    const code = generateTotp(secret);
    const { recoveryCodes } = await totp.confirmEnrollment(user.id, code);
    expect(recoveryCodes).toHaveLength(10);
    expect(await totp.isEnabled(user.id)).toBe(true);

    // Second factor verifies.
    expect(await totp.verify(user.id, generateTotp(secret))).toBe(true);
    expect(await totp.verify(user.id, "000000")).toBe(false);
  });

  it("consumes a recovery code once", async () => {
    const engine = new RadonEngine({ adapter: new MemoryAdapter() });
    const totp = new TotpProvider({ engine, issuer: "TestApp", encryptor });
    const user = await makeUser(engine);
    const { secret } = await totp.beginEnrollment(user.id);
    const { recoveryCodes } = await totp.confirmEnrollment(user.id, generateTotp(secret));

    const one = recoveryCodes[0]!;
    expect(await totp.verifyRecoveryCode(user.id, one)).toBe(true);
    // Second use fails.
    expect(await totp.verifyRecoveryCode(user.id, one)).toBe(false);
  });

  it("rejects enrollment confirmation with a wrong code", async () => {
    const engine = new RadonEngine({ adapter: new MemoryAdapter() });
    const totp = new TotpProvider({ engine, issuer: "TestApp", encryptor });
    const user = await makeUser(engine);
    await totp.beginEnrollment(user.id);
    await expect(totp.confirmEnrollment(user.id, "000000")).rejects.toThrow();
  });
});
