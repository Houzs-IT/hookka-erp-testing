// ---------------------------------------------------------------------------
// assistant-confirm.ts — the in-app assistant's commands to the agents wait for
// the person to press a button in the chat.
//
// The model can only ask: a row is stored with the exact arguments, the chat
// shows what will happen, and POST /api/assistant/actions/:id/confirm runs it.
// One person, one press, ten minutes. The tool checks the person's right again
// when it runs.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { deliveryAgentRefusal, runTool } from "./assistant-tools";
import { listAgentFeedback } from "./agent-feedback";
import { hasPermission } from "./rbac";

export const ASSISTANT_ACTION_TTL_MS = 10 * 60 * 1000;

export type AssistantCard = { id: string; title: string; lines: string[]; expiresAt: string };
type Args = Record<string, unknown>;
type Described = { title: string; lines: string[] } | { error: string };

export function needsButton(name: string, args: Args): boolean {
  if (name === "agent_control" || name === "decide_schedule_proposals") return true;
  return name === "teach_agent" && args.action !== "list";
}

const AGENTS: Record<string, string> = { PRODUCTION: "Production", DELIVERY: "Delivery", CS: "Customer Service", PROCUREMENT: "Procurement" };
const RUNS: Record<string, string> = {
  proposals: "Work out new production due-date proposals now.",
  learning: "Run the production learning check now.",
  delivery: "Run the delivery agent now.",
};

const ctx = (c: Context<Env>, key: string) => (c as unknown as { get: (k: string) => string | undefined }).get(key);

async function ensureTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS assistant_pending_actions (
         id         TEXT PRIMARY KEY,
         user_id    TEXT NOT NULL,
         tool       TEXT NOT NULL,
         args_json  TEXT NOT NULL,
         created_at TEXT NOT NULL,
         expires_at TEXT NOT NULL,
         used_at    TEXT
       )`,
    )
    .run();
}

/** Plain words for what the button will do. An error means no card is made. */
async function describe(c: Context<Env>, name: string, args: Args): Promise<Described> {
  const action = String(args.action ?? "");
  const agent = AGENTS[String(args.agent ?? "").toUpperCase()];
  if (name === "agent_control") {
    const refused = deliveryAgentRefusal(c, args);
    if (refused) return { error: refused };
    if (action === "kill_all_on" || action === "kill_all_off") {
      if (ctx(c, "userRole")?.toUpperCase() !== "SUPER_ADMIN") return { error: "Only the owner can use the global kill switch." };
      return { title: "All agents", lines: [action === "kill_all_on" ? "Stop every agent." : "Let the agents work again."] };
    }
    if (action === "run_now") {
      const what = RUNS[String(args.task ?? "")];
      return what ? { title: "Run an agent", lines: [what, "It may apply its own proposals if full auto is on."] } : { error: "task must be proposals | learning | delivery" };
    }
    const words: Record<string, string> = {
      pause: `Pause the ${agent} agent.`,
      resume: `Let the ${agent} agent work again.`,
      auto_on: `Let the ${agent} agent apply its own proposals without asking, from its next run.`,
      auto_off: `Make the ${agent} agent wait for approval again.`,
    };
    if (!words[action]) return { error: "Unknown action." };
    return agent ? { title: "Change an agent", lines: [words[action]] } : { error: "agent must be PRODUCTION | DELIVERY | CS | PROCUREMENT" };
  }
  if (name === "teach_agent") {
    if (action === "add") {
      const rule = typeof args.instruction === "string" ? args.instruction.trim() : "";
      if (!agent || !rule) return { error: "add needs agent + instruction." };
      return { title: `New standing rule for the ${agent} agent`, lines: [rule] };
    }
    if (action === "retire") {
      const rows = await listAgentFeedback(c.var.DB, undefined, "ACTIVE");
      const row = rows.find((r) => r.id === args.id);
      if (!row) return { error: "No active rule has that id (use action=list)." };
      return { title: `Remove a rule from the ${AGENTS[row.agent] ?? row.agent} agent`, lines: [row.instruction] };
    }
    return { error: "action must be add | list | retire" };
  }
  if (action !== "approve" && action !== "reject") return { error: "action must be approve | reject" };
  if (ctx(c, "userRole")?.toUpperCase() !== "SUPER_ADMIN" && !(await hasPermission(c, "production-orders", "update"))) {
    return { error: "You need the production-orders update permission to decide schedule proposals. Ask the boss." };
  }
  const ids = Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 500) : [];
  if (ids.length === 0) return { error: "ids[] required — take them from list_schedule_proposals." };
  const res = await c.var.DB
    .prepare(`SELECT * FROM schedule_proposals WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<Record<string, string | null>>();
  const found = new Map((res.results ?? []).map((r) => [String(r.id), r]));
  const lines = ids.map((id) => {
    const r = found.get(id);
    if (!r) return `${id}: not found`;
    return `${r.soRef ?? r.so_ref ?? ""} ${r.dept ?? ""}: ${r.currentDue ?? r.current_due ?? "no date"} to ${r.proposedDue ?? r.proposed_due ?? ""}`;
  });
  return { title: `${action === "approve" ? "Approve" : "Reject"} ${ids.length} schedule proposal${ids.length === 1 ? "" : "s"}`, lines };
}

/** The chat's tool runner: a command makes a card instead of running. */
export async function runAssistantTool(
  c: Context<Env>,
  name: string,
  args: Args,
): Promise<({ ok: true; result: unknown } | { ok: false; error: string }) & { card?: AssistantCard }> {
  if (!needsButton(name, args)) return runTool(c, name, args);
  const userId = ctx(c, "userId");
  if (!userId) return { ok: false, error: "Please sign in again." };
  // Whatever the model says about consent is dropped; only the button gives it.
  const kept: Args = { ...args };
  delete kept.confirmed;
  const what = await describe(c, name, kept);
  if ("error" in what) return { ok: false, error: what.error };
  await ensureTable(c.var.DB);
  const now = Date.now();
  const card: AssistantCard = { id: `asa_${crypto.randomUUID()}`, ...what, expiresAt: new Date(now + ASSISTANT_ACTION_TTL_MS).toISOString() };
  await c.var.DB
    .prepare("INSERT INTO assistant_pending_actions (id, user_id, tool, args_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(card.id, userId, name, JSON.stringify(kept), new Date(now).toISOString(), card.expiresAt)
    .run();
  return {
    ok: true,
    card,
    result: {
      ok: true,
      waitingForButton: true,
      note: "Nothing has been done. A card with Confirm and Don't do it is now on the person's screen; only their press runs it. Tell them so in one sentence and do not call this tool again for it.",
    },
  };
}

type Pressed = { status: 200 | 403 | 409 | 410; message: string; tool?: string; args?: Args };

export async function pressAction(c: Context<Env>, id: string, decision: "confirm" | "cancel"): Promise<Pressed> {
  const userId = ctx(c, "userId") ?? "";
  await ensureTable(c.var.DB);
  const row = await c.var.DB
    .prepare("SELECT * FROM assistant_pending_actions WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<Record<string, string | null>>();
  if (!row) return { status: 403, message: "This card is not yours, or it no longer exists." };
  if (row.usedAt ?? row.used_at) return { status: 409, message: "This card was already answered." };
  const now = new Date().toISOString();
  const claim = await c.var.DB
    .prepare("UPDATE assistant_pending_actions SET used_at = ? WHERE id = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?")
    .bind(now, id, userId, now)
    .run();
  if (Number((claim as { meta?: { changes?: number } }).meta?.changes ?? 0) !== 1) {
    return String(row.expiresAt ?? row.expires_at) <= now
      ? { status: 410, message: "This card has expired. Ask the assistant again." }
      : { status: 409, message: "This card was already answered." };
  }
  const tool = String(row.tool);
  const args = JSON.parse(String(row.argsJson ?? row.args_json)) as Args;
  if (decision === "cancel") return { status: 200, message: "Not done. Nothing was changed.", tool, args };
  const res = await runTool(c, tool, { ...args, confirmed: true });
  const inner = res.ok ? (res.result as { ok?: boolean; error?: string; decided?: number; skipped?: number }) : null;
  const message = !res.ok
    ? `Not done: ${res.error}`
    : inner?.ok === false
      ? `Not done: ${inner.error ?? "it was refused."}`
      : typeof inner?.decided === "number"
        ? `Done: ${inner.decided} decided${Array.isArray(inner.skipped) ? `, ${inner.skipped.length} skipped` : typeof inner.skipped === "number" ? `, ${inner.skipped} skipped` : ""}.`
        : "Done.";
  return { status: 200, message, tool, args };
}
