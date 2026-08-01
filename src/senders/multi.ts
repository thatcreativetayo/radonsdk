import { EmailSendError } from "../errors.js";
import type { EmailMessage, EmailSender, SendResult } from "./types.js";

export interface MultiSenderOptions {
  /**
   * Called when a sender fails and the next one is about to be tried. Useful
   * for logging/alerting on transport degradation.
   */
  onError?: (error: unknown, index: number) => void;
}

/**
 * Compose several senders into one with automatic failover.
 *
 * Tries each sender in order and returns the first success. If every sender
 * fails, throws an `EmailSendError` aggregating the failures. Use this to keep
 * auth email flowing when a primary provider has an outage.
 *
 * @example
 * const send = multiSender(
 *   [resendSender({ apiKey }), sendgridSender({ apiKey: sgKey })],
 *   { onError: (e, i) => logger.warn(`sender ${i} failed`, e) },
 * );
 */
export function multiSender(
  senders: EmailSender[],
  options: MultiSenderOptions = {},
): EmailSender {
  if (senders.length === 0) {
    throw new Error("multiSender requires at least one sender.");
  }

  return {
    async send(message: EmailMessage): Promise<SendResult> {
      const errors: unknown[] = [];
      for (let i = 0; i < senders.length; i++) {
        try {
          return await senders[i]!.send(message);
        } catch (err) {
          errors.push(err);
          options.onError?.(err, i);
        }
      }
      throw new EmailSendError(
        `All ${senders.length} email senders failed.`,
        errors,
      );
    },
  };
}
