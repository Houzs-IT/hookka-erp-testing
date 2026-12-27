// ---------------------------------------------------------------------------
// GET /api/shell/badges — every number the page shell shows (bell, Mail Center,
// Meetings, IT Support, AI approvals) in one reply, instead of five polls.
//
//   ?only=<name>  just that one (after a mark-read, or a hidden tab's bell)
//   ?fresh=1      skip the hub cache (the person just read something)
//
// Each count keeps its own route's permission rule. A count that could not be
// read is null and the screen keeps the number it had; one slow count never
// fails the others. The old per-badge routes stay for tabs already open.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { getOrgId } from "../lib/tenant";
import { waitingCount } from "../lib/mail-reply-guard";
import { mailMaintenanceSoon } from "../lib/mail-delivery-refresh";
import { mailSoon } from "../lib/meeting-mail";
import { waitingApprovalCount } from "../lib/mcp-actions";
import { delegatedWaitingCount } from "../lib/mcp-delegation";
import { unreadCounts } from "./notifications";
import { meetingsUnreadCount } from "./meetings";
import { itUnreadCountForBadges } from "./it-support";
import { hubCount } from "../lib/hub-badge";

async function mailCount(c: Context<Env>, userId: string): Promise<number> {
  if (await requirePermission(c, "mail-center", "read")) return 0;
  // This poll is the Mail Center's clock: queued sends and Delivered / Bounced.
  mailMaintenanceSoon(c);
  return waitingCount(c.var.DB, getOrgId(c), userId);
}

async function meetingsCount(c: Context<Env>, userId: string, fresh: boolean): Promise<number | null> {
  // Waiting meeting emails (reminders too) still ride on this poll, at most once a minute.
  mailSoon(c, true);
  return hubCount(c, `meetings|${userId}`, fresh, () => meetingsUnreadCount(c));
}

async function approvalsCount(c: Context<Env>, userId: string): Promise<number | null> {
  // Only the person, in Hookka itself: never an AI token.
  if ((c as unknown as { get: (k: string) => unknown }).get("mcpTokenId")) return null;
  const forOthers = await delegatedWaitingCount(c.var.DB, userId).catch(() => 0);
  return (await waitingApprovalCount(c.var.DB, userId)) + forOthers;
}

const app = new Hono<Env>();

app.get("/badges", async (c) => {
  const userId = (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? "";
  if (!userId) return c.json({ error: "Unauthorized" }, 401);
  const only = c.req.query("only");
  const fresh = c.req.query("fresh") === "1";
  const reads: Record<string, () => Promise<unknown>> = {
    notifications: () => unreadCounts(c),
    mail: () => mailCount(c, userId),
    meetings: () => meetingsCount(c, userId, fresh),
    it: () => hubCount(c, `it|${userId}`, fresh, () => itUnreadCountForBadges(c)),
    aiApprovals: () => approvalsCount(c, userId),
  };
  const entries = await Promise.all(
    Object.entries(reads)
      .filter(([name]) => !only || name === only)
      .map(async ([name, read]) => {
        try {
          return [name, await read()] as const;
        } catch (e) {
          console.warn(`[shell-badges] ${name}:`, e instanceof Error ? e.message : String(e));
          return [name, null] as const;
        }
      }),
  );
  c.header("Cache-Control", "no-store");
  return c.json(Object.fromEntries(entries));
});

export default app;
