import type { EmailMessage } from "../senders/types.js";

/**
 * Default email templates for the built-in flows. Every template is a function
 * of the dynamic value(s) and returns `{ subject, html, text }`. Consumers can
 * override any of these per-provider to match their brand.
 */

export interface CodeEmailData {
  code: string;
  /** Minutes until the code expires (for copy). */
  expiresInMinutes: number;
  appName?: string;
}

export interface LinkEmailData {
  url: string;
  expiresInMinutes: number;
  appName?: string;
}

export type CodeTemplate = (
  data: CodeEmailData,
) => Pick<EmailMessage, "subject" | "html" | "text">;

export type LinkTemplate = (
  data: LinkEmailData,
) => Pick<EmailMessage, "subject" | "html" | "text">;

const shell = (heading: string, body: string): string =>
  `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111">
  <h2 style="margin:0 0 16px">${heading}</h2>
  ${body}
  <p style="color:#888;font-size:12px;margin-top:24px">If you didn't request this, you can safely ignore this email.</p>
</div>`;

/** Default one-time-code email. */
export const defaultCodeTemplate: CodeTemplate = ({ code, expiresInMinutes, appName }) => {
  const who = appName ? ` to ${appName}` : "";
  return {
    subject: `Your verification code: ${code}`,
    html: shell(
      `Sign in${who}`,
      `<p>Your verification code is:</p>
       <p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:16px 0">${code}</p>
       <p style="color:#555">This code expires in ${expiresInMinutes} minutes.</p>`,
    ),
    text: `Your verification code is ${code}. It expires in ${expiresInMinutes} minutes.`,
  };
};

/** Default magic-link email. */
export const defaultLinkTemplate: LinkTemplate = ({ url, expiresInMinutes, appName }) => {
  const who = appName ? ` to ${appName}` : "";
  return {
    subject: `Your sign-in link`,
    html: shell(
      `Sign in${who}`,
      `<p>Click the button below to sign in:</p>
       <p style="margin:20px 0">
         <a href="${url}" style="background:#111;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block">Sign in</a>
       </p>
       <p style="color:#555">Or paste this URL into your browser:<br><span style="word-break:break-all">${url}</span></p>
       <p style="color:#555">This link expires in ${expiresInMinutes} minutes.</p>`,
    ),
    text: `Sign in using this link (expires in ${expiresInMinutes} minutes):\n${url}`,
  };
};

/** Default password-reset email (reuses the link template with reset wording). */
export const defaultResetTemplate: LinkTemplate = ({ url, expiresInMinutes, appName }) => {
  const who = appName ? ` your ${appName} password` : " your password";
  return {
    subject: `Reset your password`,
    html: shell(
      `Reset${who}`,
      `<p>We received a request to reset your password. Click below to choose a new one:</p>
       <p style="margin:20px 0">
         <a href="${url}" style="background:#111;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block">Reset password</a>
       </p>
       <p style="color:#555">Or paste this URL into your browser:<br><span style="word-break:break-all">${url}</span></p>
       <p style="color:#555">This link expires in ${expiresInMinutes} minutes.</p>`,
    ),
    text: `Reset your password using this link (expires in ${expiresInMinutes} minutes):\n${url}`,
  };
};
