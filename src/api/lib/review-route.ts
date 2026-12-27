// ---------------------------------------------------------------------------
// review-route.ts: which requests belong to the store-review copy
// (docs/STORE-REVIEW-COPY.md).
//
// Apple and Google reviewers sign in on the live address. Their requests are
// handed to a SECOND Worker (review-worker/) that runs this same app on a
// schema of invented data. This file is the live side's whole part in it, and
// it does nothing unless that Worker is bound as REVIEW_APP.
//
// A second Worker, not a second connection in this one: the app keeps state in
// module variables (run-once schema changes, cached BOM rows, permission sets),
// and one process serving two databases would share all of it.
//
// What decides:
//   signing in        the account typed (an address or employee number that
//                     only the review copy has)
//   a one-time link   the token in it, marked "rv_" by the review side
//   afterwards        the session or worker token, marked the same way
//   no sign-in at all the cookie the review side set at sign-in (QR pages,
//                     picture links). Never for a sign-in address: a cookie
//                     left behind must not take somebody's Google sign-in or
//                     password reset to the copy.
// None of it can move a request INTO the real data: a marked token exists only
// in the review schema, and a real one only in the real one.
// ---------------------------------------------------------------------------
import { empNoKey } from "../../lib/emp-no";
import { REVIEW_BANNER_COOKIE } from "../../lib/review-cookie";

export const REVIEW_PREFIX = "rv_";
export const REVIEW_MARKER = "hk_review";
/** ".invalid" never resolves, so no real mailbox can have it. */
export const REVIEW_EMAIL_DOMAIN = "@store-review.invalid";

/** Kept equal to SESSION_COOKIE in auth-middleware.ts (a test checks). */
export const SESSION_COOKIE_NAME = "hookka_session";

export const isReviewEmail = (v: unknown): boolean =>
  typeof v === "string" && v.trim().toLowerCase().endsWith(REVIEW_EMAIL_DOMAIN);

/** "REVIEW01", "review 1": real numbers are EMP-### and OSC-###. */
export const isReviewEmpNo = (v: unknown): boolean => typeof v === "string" && /^REVIEW\d+$/.test(empNoKey(v));

export const isMarked = (v: unknown): v is string => typeof v === "string" && v.startsWith(REVIEW_PREFIX);

/** Sign-in by an account: the body field that names it. */
export const SIGN_IN_BY_NAME: Record<string, ["email" | "empNo", (v: unknown) => boolean]> = {
  "/api/auth/login": ["email", isReviewEmail],
  "/api/auth/forgot-password": ["email", isReviewEmail],
  "/api/worker-auth/login": ["empNo", isReviewEmpNo],
  "/api/worker-auth/reset-pin": ["empNo", isReviewEmpNo],
};

/** Sign-in steps by a one-time token: the body field that carries it. */
export const SIGN_IN_BY_TOKEN: Record<string, "token" | "pendingToken"> = {
  "/api/auth/accept-invite": "token",
  "/api/auth/reset-password": "token",
  "/api/auth/totp/login-verify": "pendingToken",
};

export const INVITE_PATH = "/api/auth/invite/";

export function cookieValue(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const v = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  return null;
}

/** The request's body as an object, leaving the request itself unread. */
async function peek(request: Request): Promise<Record<string, unknown>> {
  const body = (await request.clone().json().catch(() => null)) as unknown;
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
}

/** The path the router will match (Hono decodes before it routes), or null when
 *  it cannot be decoded. */
export function routedPath(url: string): string | null {
  const { pathname } = new URL(url);
  try {
    return decodeURI(pathname.replace(/%25/g, "%2525"));
  } catch {
    return null;
  }
}

/** The sign-in steps that hand out a session. */
const STARTS_SESSION = ["/api/auth/login", "/api/worker-auth/login", ...Object.keys(SIGN_IN_BY_TOKEN)];

export async function isReviewRequest(request: Request): Promise<boolean> {
  const path = routedPath(request.url);
  if (path === null) return false;
  if (request.method === "POST" && path in SIGN_IN_BY_NAME) {
    const [field, matches] = SIGN_IN_BY_NAME[path];
    return matches((await peek(request))[field]);
  }
  if (request.method === "POST" && path in SIGN_IN_BY_TOKEN) {
    return isMarked((await peek(request))[SIGN_IN_BY_TOKEN[path]]);
  }
  if (path.startsWith(INVITE_PATH)) return isMarked(path.slice(INVITE_PATH.length));

  // The credential the app would use decides, in the order it reads them.
  const workerToken = request.headers.get("x-worker-token");
  if (workerToken) return isMarked(workerToken);
  const cookies = request.headers.get("cookie");
  const session = cookieValue(cookies, SESSION_COOKIE_NAME);
  if (session) return isMarked(session);
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
  if (bearer) return isMarked(bearer);
  if (path.startsWith("/api/auth/") || path.startsWith("/api/worker-auth/")) return false;
  return cookieValue(cookies, REVIEW_MARKER) === "1";
}

export type ReviewBinding = { fetch(request: Request): Promise<Response> };

/**
 * The review copy's answer for this request, or null when the request is not
 * its. A review request the copy cannot answer is refused; it is never served
 * by the real database.
 */
export async function answerFromReview(binding: ReviewBinding | undefined, request: Request): Promise<Response | null> {
  if (!binding) return null;
  const path = routedPath(request.url);
  if (path === null) return Response.json({ success: false, error: "This address cannot be read." }, { status: 400 });
  if (!(await isReviewRequest(request))) return null;
  const session = cookieValue(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  if (request.method === "POST" && STARTS_SESSION.includes(path) && session && !isMarked(session)) {
    const error = "This browser is signed in to the company system. Sign out there first, or use a private window.";
    return Response.json({ success: false, error }, { status: 409 });
  }
  try {
    return await binding.fetch(request);
  } catch (err) {
    console.error("[review] the review copy did not answer:", err instanceof Error ? err.message : String(err));
    return Response.json({ success: false, error: "The review copy is not available right now." }, { status: 503 });
  }
}

/** A real sign-in that succeeded ends what an earlier review visit left behind. */
export function forgetReview(request: Request, response: Response): Response {
  const cookies = request.headers.get("cookie");
  const start = `${SESSION_COOKIE_NAME}=`;
  const office = response.headers.getSetCookie().some((c) => c.startsWith(start) && !c.startsWith(`${start};`));
  const worker = response.status === 200 && request.method === "POST" && routedPath(request.url) === "/api/worker-auth/login";
  if (!office && !worker) return response;
  const left = [REVIEW_MARKER, REVIEW_BANNER_COOKIE].filter((n) => cookieValue(cookies, n) !== null);
  // A worker sign-in does not replace the office cookie, and a review one left
  // there would keep sending pages that need no sign-in to the copy.
  if (!office && isMarked(cookieValue(cookies, SESSION_COOKIE_NAME))) left.push(SESSION_COOKIE_NAME);
  if (!left.length) return response;
  const out = new Response(response.body, response);
  for (const name of left) out.headers.append("set-cookie", `${name}=; Secure; SameSite=Lax; Path=/; Max-Age=0`);
  return out;
}
