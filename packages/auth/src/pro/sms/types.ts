import { SmsSendError } from "../../errors.js";
import { getFetch } from "../../senders/types.js";

/**
 * Pluggable SMS transport — the phone/OTP analogue of `EmailSender`.
 *
 * Any SMS service implements this one method. Twilio is the default
 * implementation; swap transports without touching provider logic.
 */
export interface SmsSender {
  send(message: SmsMessage): Promise<SmsSendResult>;
}

export interface SmsMessage {
  /** Destination phone number in E.164 form, e.g. "+14155550123". */
  to: string;
  /** Message body. */
  text: string;
  /** Sender id / from number; usually defaulted at construction. */
  from?: string;
}

export interface SmsSendResult {
  id?: string;
  provider: string;
}

export interface TwilioSenderOptions {
  /** Twilio Account SID. Falls back to RADON_TWILIO_ACCOUNT_SID. */
  accountSid?: string;
  /** Twilio Auth Token. Falls back to RADON_TWILIO_AUTH_TOKEN. */
  authToken?: string;
  /** Default From number or Messaging Service SID. Falls back to RADON_TWILIO_FROM. */
  from?: string;
  /**
   * If `from` is a Messaging Service SID (starts with "MG"), it is sent as
   * MessagingServiceSid instead of From. Auto-detected, but can be forced.
   */
  messagingServiceSid?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

/**
 * Twilio SMS sender — the default transport.
 *
 * Uses the Twilio REST API directly via `fetch` (no SDK dependency).
 *
 * @example
 * const sms = twilioSender({ accountSid, authToken, from: "+14155550123" });
 */
export function twilioSender(options: TwilioSenderOptions = {}): SmsSender {
  const accountSid = options.accountSid ?? process.env.RADON_TWILIO_ACCOUNT_SID ?? "";
  const authToken = options.authToken ?? process.env.RADON_TWILIO_AUTH_TOKEN ?? "";
  const defaultFrom = options.from ?? process.env.RADON_TWILIO_FROM ?? "";
  const fetchImpl = getFetch(options.fetch);
  const baseUrl = options.baseUrl ?? "https://api.twilio.com";

  if (!accountSid || !authToken) {
    throw new SmsSendError(
      "Twilio sender requires accountSid and authToken (or RADON_TWILIO_ACCOUNT_SID / RADON_TWILIO_AUTH_TOKEN).",
    );
  }

  return {
    async send(message: SmsMessage): Promise<SmsSendResult> {
      const from = message.from ?? defaultFrom;
      const body = new URLSearchParams({ To: message.to, Body: message.text });

      const svc = options.messagingServiceSid ?? (from.startsWith("MG") ? from : "");
      if (svc) body.set("MessagingServiceSid", svc);
      else if (from) body.set("From", from);
      else {
        throw new SmsSendError("No Twilio `from` number or Messaging Service SID configured.");
      }

      const url = `${baseUrl}/2010-04-01/Accounts/${accountSid}/Messages.json`;
      const auth = Buffer.from(`${accountSid}:${authToken}`).toString("base64");

      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Basic ${auth}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: body.toString(),
        });
      } catch (err) {
        throw new SmsSendError("Twilio request failed.", err);
      }

      const json = (await res.json().catch(() => ({}))) as {
        sid?: string;
        message?: string;
        code?: number;
      };
      if (!res.ok) {
        throw new SmsSendError(
          `Twilio error ${json.code ?? res.status}: ${json.message ?? "unknown"}`,
        );
      }
      return { id: json.sid, provider: "twilio" };
    },
  };
}
