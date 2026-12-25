// ---------------------------------------------------------------------------
// worker-request-notice.ts — who hears about a request a worker sends from the
// phone (leave, time adjustment), and about the office's answer.
//
//   asked     an in-app notice to the worker's manager on the org chart, when
//             that manager has a login that may decide; else to everybody who
//             holds the deciding permission by name; Admins only when nobody
//             holds it.
//   decided   a push to that worker's own devices.
//
// Both are best-effort: the save they belong to has already succeeded.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { personKey } from "../../lib/org-people";
import { sendPushToSubscribers } from "../routes/push";
import { addNotice, type NoticeUser } from "./app-notice";
import { getRolePermissions } from "./rbac";
import { DEFAULT_ORG_ID } from "./tenant";
import { getUserOverride } from "./user-permissions";

const MASTER_ROLES = new Set(["SUPER_ADMIN", "ADMIN"]);

type UserRow = { id: string; email?: string | null; role?: string | null; orgId?: string | null; orgid?: string | null };

/** The people to ask for a decision on this worker's request. Workers belong to the default company. */
export async function requestDeciders(c: Context<Env>, workerId: string, resource: string, action: string): Promise<NoticeUser[]> {
  const res = await c.var.DB
    .prepare("SELECT id, email, role, orgId FROM users WHERE isActive = 1 AND (orgId = ? OR orgId IS NULL)")
    .bind(DEFAULT_ORG_ID)
    .all<UserRow>();
  const users = res.results ?? [];
  const asNotice = (u: UserRow): NoticeUser => ({ id: u.id, email: u.email ?? "", orgId: u.orgId ?? u.orgid ?? null });
  const roleOf = (u: UserRow) => (u.role ?? "").toUpperCase();

  const roles = new Map<string, Set<string>>();
  const holds = async (u: UserRow): Promise<boolean> => {
    let set = await getUserOverride(c, u.id).catch(() => null);
    if (!set) {
      const role = roleOf(u);
      if (!roles.has(role)) roles.set(role, await getRolePermissions(c, role).catch(() => new Set<string>()));
      set = roles.get(role)!;
    }
    return set.has(`${resource}:${action}`) || set.has(`${resource}:*`);
  };

  const edge = await c.var.DB
    .prepare("SELECT manager_key FROM org_reporting WHERE person_key = ?")
    .bind(personKey("worker", workerId))
    .first<{ managerKey?: string | null; manager_key?: string | null }>()
    .catch(() => null); // no chart saved yet
  const managerKey = edge?.managerKey ?? edge?.manager_key;
  const manager = users.find((u) => personKey("user", u.id) === managerKey);
  if (manager && (MASTER_ROLES.has(roleOf(manager)) || (await holds(manager)))) return [asNotice(manager)];

  const desk: UserRow[] = [];
  for (const u of users) if (!MASTER_ROLES.has(roleOf(u)) && (await holds(u))) desk.push(u);
  return (desk.length ? desk : users.filter((u) => MASTER_ROLES.has(roleOf(u)))).map(asNotice);
}

export async function tellDeciders(
  c: Context<Env>,
  req: { workerId: string; resource: string; action: string; title: string; message: string; link: string | null },
): Promise<void> {
  try {
    const users = await requestDeciders(c, req.workerId, req.resource, req.action);
    await addNotice(c.var.DB, users, { type: "SYSTEM", title: req.title, message: req.message, link: req.link });
  } catch (e) {
    console.error("[worker-request-notice] could not tell the office:", e);
  }
}

export async function tellWorker(c: Context<Env>, workerId: string, title: string, body: string): Promise<void> {
  try {
    await sendPushToSubscribers(c.var.DB, c.env, { title, body, url: "/worker/me", tag: "request-decision", targetWorkerIds: [workerId] });
  } catch (e) {
    console.error("[worker-request-notice] could not tell the worker:", e);
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayParts = (ymd: string) => ({ d: Number(ymd.slice(8, 10)), m: MONTHS[Number(ymd.slice(5, 7)) - 1] });

/** "5 Jan", "5 to 7 Jan", "30 Jan to 2 Feb". */
export function dayRange(start: string, end: string): string {
  const a = dayParts(start);
  const b = dayParts(end || start);
  if (!a.m || !b.m) return start === end ? start : `${start} to ${end}`;
  if (a.m !== b.m) return `${a.d} ${a.m} to ${b.d} ${b.m}`;
  return a.d === b.d ? `${a.d} ${a.m}` : `${a.d} to ${b.d} ${b.m}`;
}

/** "ANNUAL" -> "annual leave". */
export function leaveWords(type: string): string {
  const t = type.toLowerCase().replace(/_/g, " ").trim();
  return t.endsWith("leave") ? t : `${t} leave`;
}

/** The answer, in one sentence. */
export function decisionWords(what: string, approved: boolean, reason?: string): string {
  if (approved) return `Your ${what} was approved.`;
  const why = (reason ?? "").trim().replace(/\.+$/, "");
  return why ? `Your ${what} was not approved: ${why}.` : `Your ${what} was not approved.`;
}

type LeaveState = { status: string; type: string; startDate: string; endDate: string; reason?: string | null };

/** What to push to the worker after the office saved their leave, or null when it was not decided just now. */
export function leaveDecisionMessage(before: LeaveState, after: LeaveState): string | null {
  if (after.status === before.status || (after.status !== "APPROVED" && after.status !== "REJECTED")) return null;
  // `reason` holds the worker's own words; only a changed one is the office's.
  const why = after.reason !== before.reason ? after.reason ?? "" : "";
  return decisionWords(`${leaveWords(after.type)} ${dayRange(after.startDate, after.endDate)}`, after.status === "APPROVED", why);
}
