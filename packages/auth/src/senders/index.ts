/**
 * Email sender abstraction and the multi-sender combinator.
 *
 * Concrete transports are separate modules so you only pull in what you use:
 *   - `radon/senders/resend`
 *   - `radon/senders/sendgrid`
 *   - `radon/senders/postmark`
 *   - `radon/senders/ses`
 */
export type {
  EmailSender,
  EmailMessage,
  SendResult,
  BaseSenderOptions,
} from "./types.js";
export { resolveFrom, getFetch } from "./types.js";
export { multiSender, type MultiSenderOptions } from "./multi.js";
