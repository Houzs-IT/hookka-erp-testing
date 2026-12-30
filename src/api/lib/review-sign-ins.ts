// ---------------------------------------------------------------------------
// review-sign-ins.ts: keeps the two store-review sign-ins working
// (docs/STORE-REVIEW-COPY.md).
//
// Apple and Google share one office account and one worker number. Anything that
// would change, lock or remove either, or end the other reviewer's visit, is
// refused here with a sentence the screen shows. Other invented accounts stay
// editable. Loaded by the review Worker only.
// ---------------------------------------------------------------------------
import { empNoKey } from "../../lib/emp-no";
import { loginAccountKey } from "./login-guard";
import { REVIEW_EMAIL_DOMAIN } from "./review-route";
type Query = (text: string, params?: unknown[]) => Promise<unknown[]>;

export const REVIEWER_EMAIL = `reviewer${REVIEW_EMAIL_DOMAIN}`;
export const REVIEWER_EMP_NO = "REVIEW01";

export const SHARED_SIGN_IN = "This sign-in is shared by the app reviewers, so it cannot be changed here. Everything else works as usual.";

/** Refused whoever is signed in: each one acts on a sign-in that is, or may be, shared. */
const ALWAYS: [string, RegExp][] = [
  ["POST", /^\/api\/auth\/(change-password|reset-password)$/],
  ["POST", /^\/api\/auth\/totp\/(enroll|setup-start|setup-confirm|verify|disable)$/],
  ["POST", /^\/api\/auth\/sessions\/revoke-others$/],
  ["DELETE", /^\/api\/auth\/sessions\/[^/]+$/],
  ["POST", /^\/api\/worker-auth\/reset-pin$/],
  ["POST", /^\/api\/workers\/bulk-generate-pins$/],
  ["PUT", /^\/api\/organisations$/], // the company the shared account looks at
];

/** Refused when the account or employee in the address is a shared one. */
const ON_USER: [string[], RegExp][] = [
  [["PUT", "PATCH", "DELETE"], /^\/api\/(?:users|user-permissions)\/([^/]+)$/],
  [["POST"], /^\/api\/users\/([^/]+)\/(?:reset-password|reset-2fa)$/],
];
const ON_WORKER: [string[], RegExp][] = [
  [["PUT", "PATCH", "DELETE"], /^\/api\/workers\/([^/]+)$/],
  [["POST"], /^\/api\/workers\/([^/]+)\/set-pin$/],
];

const idIn = (rules: [string[], RegExp][], method: string, path: string): string | null => {
  for (const [methods, pattern] of rules) {
    const id = methods.includes(method) ? pattern.exec(path)?.[1] : undefined;
    if (id) return id.includes("%") ? decodeURIComponent(id) : id;
  }
  return null;
};

/** An employee number typed for somebody else must not collide with the shared one.
 *  Only text can be compared, and the database would store a list as its text. */
async function takesReviewerNumber(request: Request, method: string, path: string): Promise<boolean> {
  if (!(method === "POST" && path === "/api/workers") && !(method === "PUT" && /^\/api\/workers\/[^/]+$/.test(path))) return false;
  const body = (await request.clone().json().catch(() => null)) as { empNo?: unknown } | null;
  const empNo = body?.empNo ?? "";
  return typeof empNo !== "string" || empNoKey(empNo) === empNoKey(REVIEWER_EMP_NO);
}

/**
 * The app also counts wrong tries per account, whoever types them. On a shared
 * sign-in that would let one person lock both reviewers out, so that count is
 * dropped before each try. The limit per address stays and slows guessing.
 */
export async function forgetSharedTries(request: Request, path: string, q: Query): Promise<void> {
  if (request.method !== "POST" || (path !== "/api/auth/login" && path !== "/api/worker-auth/login")) return;
  const body = (await request.clone().json().catch(() => null)) as { email?: unknown; empNo?: unknown } | null;
  const keys: string[] = [];
  if (path === "/api/auth/login") {
    if (typeof body?.email === "string" && body.email.trim().toLowerCase() === REVIEWER_EMAIL) keys.push(await loginAccountKey(body.email));
  } else if (typeof body?.empNo === "string" && empNoKey(body.empNo) === empNoKey(REVIEWER_EMP_NO)) {
    const who = empNoKey(body.empNo);
    keys.push(`w1:login:${who}`, `w1:phone:${who}`); // signing in, and first-time PIN setup
  }
  // No count table yet means nothing is counted against the sign-in.
  for (const key of keys) await q("DELETE FROM login_failures WHERE account_key = $1", [key]).catch(() => []);
}

/** The refusal, or null when the request leaves the shared sign-ins alone. */
export async function keepSharedSignIns(request: Request, path: string, q: Query): Promise<Response | null> {
  const method = request.method;
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return null;
  const user = idIn(ON_USER, method, path);
  const worker = idIn(ON_WORKER, method, path);
  const shared =
    ALWAYS.some(([m, pattern]) => m === method && pattern.test(path)) ||
    (user !== null && (await q("SELECT 1 FROM users WHERE id = $1 AND lower(email) = $2", [user, REVIEWER_EMAIL])).length > 0) ||
    (worker !== null && (await q("SELECT 1 FROM workers WHERE id = $1 AND upper(emp_no) = $2", [worker, REVIEWER_EMP_NO])).length > 0) ||
    (await takesReviewerNumber(request, method, path));
  return shared ? Response.json({ success: false, error: SHARED_SIGN_IN }, { status: 409 }) : null;
}
