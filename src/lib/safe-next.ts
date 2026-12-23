// safe-next — which post-login destinations the login page will follow (Phase 12 B12-8).
//
// `?next=` is user-controllable (anyone can send a link to /login?next=...), and `location.state.from` is set by
// <RequireAuth>. Both used to be followed as given. The result was handed to the in-app router, which will not leave
// the origin, so this was a broken-redirect risk rather than an open redirect; the rule is still tightened to the
// same shape the rest of the app already uses for stored paths:
//   • src/lib/return-to.ts   samePath        /^\/(?!\/)/
//   • auth-oauth.ts          safeNext        starts with "/" and not "//"
//   • notification-links.ts  SAFE_PATH       no "//", no backslash, no "."/".." segments
// plus: no control characters (header/URL splitting), no backslash anywhere (browsers read "\" as "/"), and never the
// login page itself (a redirect loop). Pure, so the node tests load it directly.
const MAX_LEN = 2048;
const OAUTH_AUTHORIZE = "/api/mcp/oauth/authorize?";

/** The path to follow, or null when the value is not an in-app absolute path. */
export function safeNextPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v || v.length > MAX_LEN) return null;
  if (!/^\/(?![/\\])/.test(v)) return null; // one leading "/", never "//x" or "/\x"
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(v)) return null; // control characters and backslashes anywhere
  const path = v.split(/[?#]/)[0];
  if (path === "/login" || path.startsWith("/login/")) return null;
  for (const seg of path.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === "..") return null; // must not walk out of the page it names
  }
  // A SERVER page is not an app route: only the AI Connector's authorize step may be followed with a full load.
  if (path.startsWith("/api/")) return v.startsWith(OAUTH_AUTHORIZE) ? v : null;
  return v;
}

/** Does `to` need a full page load (a server route) instead of the in-app router? */
export function needsFullLoad(to: string): boolean {
  return to.startsWith(OAUTH_AUTHORIZE);
}

/**
 * The explicit post-login target, in the login page's original order: the page <RequireAuth> bounced from, then `?next=`.
 * A value that fails the check is skipped (the next source is tried); "" means "use the server's landing page".
 */
export function explicitLoginTarget(stateFrom: unknown, search: string): string {
  const fromState = safeNextPath(stateFrom);
  if (fromState) return fromState;
  const next = safeNextPath(new URLSearchParams(search).get("next"));
  return next ?? "";
}
