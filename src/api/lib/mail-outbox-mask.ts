// One-time sign-in links in the auto-sent log (src/api/routes/mail-center.ts /outbox).
//
// email_outbox keeps every system email's full body, including member invites
// (/invite/<token>) and password resets (/reset/<token>) — live, one-time links
// that sign the recipient in. The auto-sent log is readable by anyone with a
// mailbox in scope, which is nearly everyone (personal mailboxes), so without
// this a staff member could open a colleague's reset link. Mail Center admins
// still see the bodies unchanged; everyone else sees the email with those links
// replaced. Found by the 2026-11-26 Mail Center parity review. (Same helper as Houzs ERP and Conts.)

/** A sign-in link: /invite/<token>, /reset/<token>, or /reset-password|/accept-invite|/invite?token=<token>. */
const LOGIN_LINK = /(https?:\/\/[^\s"'<>]*)?\/(invite|reset|reset-password|accept-invite)(\/[A-Za-z0-9._~%-]{8,}|\?[^\s"'<>]*?token=[^\s"'<>&]{8,})[^\s"'<>]*/gi;

// Where it is hidden: the outbox log for everyone but a Mail Center admin; a
// thread in the ERP for everyone but the person the mailbox is assigned to;
// list previews and the stored snippet always; the AI connector always.
export const HIDDEN_LINK = "[sign-in link hidden — only the person it was sent to can use it]";

/** Replace every invite / reset sign-in link in a text or HTML body. */
export function maskLoginLinks(body: string | null | undefined): string {
  if (!body) return body ?? "";
  return body.replace(LOGIN_LINK, HIDDEN_LINK);
}

/**
 * Every string in a JSON value, sign-in links masked (#1764 follow-up). The AI
 * connector never sees a password-reset or invite link in any mail it reads —
 * mailbox access through the connector can't become an account takeover.
 */
export function maskLoginLinksDeep(v: unknown, depth = 0): unknown {
  if (depth > 20) return v;
  if (typeof v === "string") return maskLoginLinks(v);
  if (Array.isArray(v)) return v.map((x) => maskLoginLinksDeep(x, depth + 1));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskLoginLinksDeep(x, depth + 1)]));
  return v;
}
