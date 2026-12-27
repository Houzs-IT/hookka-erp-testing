// ---------------------------------------------------------------------------
// mcp-approval-oversight.ts — Super Admin "Everyone" view in Settings › AI
// Connector › Approvals (owner 2026-12-17, design Main.dc.html whoSegs /
// otherShown).
//
//   everyoneApprovals  every person's AI changes from the last 7 days: person,
//                      tier, title, before → after, state, and who decided:
//                      the person, their stand-in (mcp_delegated_decisions),
//                      or the Super Admin who stopped it.
//   stopOthers         a Super Admin stops (rejects) SOMEONE ELSE's waiting
//                      change: nothing runs, the row is kept, it is audited
//                      with both the owner and the Super Admin, and the owner
//                      gets an in-app notification.
//
// A Super Admin can never APPROVE another person's change. The in-app Approve
// claims only rows whose user_id is the caller (mcp-actions claimApproval), and
// the delegated route needs an active delegation (mcp-delegation.ts). Nothing
// here runs a change. AI tokens are refused at every entry point.
// ---------------------------------------------------------------------------
import { ensureActionTables } from "./mcp-actions";
import { ensureDelegationTables } from "./mcp-delegation";
import { changePairs, type ChangePayload } from "./mcp-change";
import { neverShownPairs } from "./mcp-delegation";
import { BULK_CLOSED_STATUS, bulkResultsFor, bulkRunState } from "./mcp-bulk";
import { JOB_CARD_TOOL, plainJobCard } from "./mcp-job-card-plain";

type Db = D1Database;
type Obj = Record<string, unknown>;

const str = (r: Obj | null | undefined, ...k: string[]): string => {
  if (!r) return "";
  for (const key of k) if (r[key] !== undefined && r[key] !== null && r[key] !== "") return String(r[key]);
  return "";
};

export const SUPER_ADMIN_ONLY = "Only a Super Admin can see or stop other people's AI changes.";
export const AI_TOKEN_REFUSED = "Only you can do this, in Hookka itself — never through an AI app.";
export const STOP_NOTE_PREFIX = "stopped by Super Admin";

export type Overseer = { userId: string; role: string; viaAiToken: boolean };

export type EveryoneRow = {
  id: string;
  ownerId: string;
  ownerName: string;
  /** The requester's sign-in (email), so the same name twice is never ambiguous. */
  ownerLogin: string;
  /** The Super Admin's own change: approved in Mine, never stopped here. */
  mine: boolean;
  state: "waiting" | "approved" | "failed" | "rejected" | "expired" | "running" | "interrupted";
  /** A bulk change with no result yet: how many rows, and how many are done. */
  bulkRows?: number;
  rowsDone?: number;
  tier: "high" | "normal";
  module: string;
  title: string;
  pairs: { doc: string; field: string; before: string; after: string }[];
  waitingSince: string;
  expiresAt: string;
  /** Who decided: "" while waiting or expired. */
  decidedBy: string;
  /** "person" | "stand-in" | "super-admin" | "". */
  decidedAs: string;
  /** Why it was not saved, or how far it came; "" otherwise. */
  result: string;
  /** A job card this change could not complete and that has been completed since. */
  doneSince?: boolean;
};

/** The approvals (failed job card completions) whose card is completed by now: "not saved" alone would send people looking. */
export async function cardsDoneSince(db: Db, failed: readonly { id: string; payload: Partial<ChangePayload> }[]): Promise<Set<string>> {
  const cardOf = new Map<string, string>();
  for (const f of failed) {
    const card = f.payload.name === JOB_CARD_TOOL ? (f.payload.requests?.[0]?.body as Obj | null | undefined)?.jobCardId : "";
    if (typeof card === "string" && card) cardOf.set(f.id, card);
  }
  const cards = [...new Set(cardOf.values())];
  if (!cards.length) return new Set();
  try {
    const res = await db
      .prepare(`SELECT id FROM job_cards WHERE status IN ('COMPLETED','TRANSFERRED') AND id IN (${cards.map(() => "?").join(",")})`)
      .bind(...cards)
      .all<Obj>();
    const done = new Set((res.results ?? []).map((r) => str(r, "id")));
    return new Set([...cardOf].filter(([, card]) => done.has(card)).map(([id]) => id));
  } catch (e) {
    console.warn("[mcp-oversight] cards done since:", e instanceof Error ? e.message : String(e));
    return new Set();
  }
}

function refuse(o: Overseer): { status: number; error: string } | null {
  if (o.viaAiToken) return { status: 403, error: AI_TOKEN_REFUSED };
  if (o.role !== "SUPER_ADMIN") return { status: 403, error: SUPER_ADMIN_ONLY };
  return null;
}

/** Changes whose summary is a plain sentence. Without these the saved ones counted under no module, and only the failed ones under theirs. */
const SENTENCES: readonly (readonly [RegExp, string])[] = [
  [/^(?:Mark|Change) the .+ job card of /m, "production-orders"],
  [/^Change line prices on sales order /m, "sales-orders"],
  [/^Adjust WIP stock\./m, "stock-adjustments"],
];

/** The module of a decided change whose details are gone, from its summary ("Change in x: …", "… in x (40 rows)"). */
export const moduleOfSummary = (t: string): string => /^(?:Change|Create) in ([a-z][a-z-]*):/m.exec(t)?.[1] ?? /^Bulk change: .* in ([a-z][a-z-]*) \(\d+ rows\)/m.exec(t)?.[1] ?? SENTENCES.find(([re]) => re.test(t))?.[1] ?? "";

/** Every person's high-risk AI changes of the last 7 days. Super Admin only. */
export async function everyoneApprovals(
  deps: { db: Db; nameOf: (id: string) => Promise<string>; loginOf?: (id: string) => Promise<string>; now?: () => number },
  o: Overseer,
): Promise<{ ok: true; rows: EveryoneRow[] } | { ok: false; status: number; error: string }> {
  const no = refuse(o);
  if (no) return { ok: false, ...no };
  await ensureActionTables(deps.db);
  await ensureDelegationTables(deps.db);
  const now = deps.now?.() ?? Date.now();
  const since = new Date(now - 7 * 86_400_000).toISOString();
  const res = await deps.db
    .prepare(
      `SELECT id, user_id, summary, payload_json, awaiting_since, expires_at, used_at, cancelled_at, result_status, result_note FROM mcp_pending_actions
        WHERE awaiting_since IS NOT NULL AND awaiting_since >= ? ORDER BY awaiting_since DESC LIMIT 300`,
    )
    .bind(since)
    .all<Obj>();
  const dec = await deps.db
    .prepare(`SELECT action_id, delegate_id, decision, ok FROM mcp_delegated_decisions WHERE at >= ?`)
    .bind(since)
    .all<Obj>();
  const byStandIn = new Map((dec.results ?? []).map((r) => [str(r, "action_id", "actionId"), str(r, "delegate_id", "delegateId")]));
  const names = new Map<string, string>();
  const name = async (id: string) => {
    if (!names.has(id)) names.set(id, (await deps.nameOf(id)) || id);
    return names.get(id)!;
  };
  const logins = new Map<string, string>();
  const login = async (id: string) => {
    if (!logins.has(id)) logins.set(id, (await deps.loginOf?.(id)) || "");
    return logins.get(id)!;
  };
  const rows: EveryoneRow[] = [];
  const failed: { id: string; payload: Partial<ChangePayload> }[] = [];
  for (const r of res.results ?? []) {
    let p: Partial<ChangePayload> = {};
    try {
      p = JSON.parse(str(r, "payload_json", "payloadJson") || "{}") as Partial<ChangePayload>;
    } catch {
      p = {};
    }
    const id = str(r, "id");
    const owner = str(r, "user_id", "userId");
    const used = str(r, "used_at", "usedAt");
    const cancelled = str(r, "cancelled_at", "cancelledAt");
    const rs = Number(str(r, "result_status", "resultStatus"));
    const note = str(r, "result_note", "resultNote");
    // Approved with no result yet: a bulk change still running, or stopped part way (worked out from its rows below).
    const open = !!used && !str(r, "result_status", "resultStatus") && Array.isArray(p.bulkRows);
    let state: EveryoneRow["state"] = cancelled ? "rejected" : used ? (open ? "running" : rs >= 200 && rs < 300 ? "approved" : rs === BULK_CLOSED_STATUS ? "interrupted" : "failed") : Date.parse(str(r, "expires_at", "expiresAt")) <= now ? "expired" : "waiting";
    let rowsDone: number | undefined;
    if (open) {
      const done = (await bulkResultsFor(deps.db, owner, [id]).catch(() => ({}) as Awaited<ReturnType<typeof bulkResultsFor>>))[id] ?? [];
      state = bulkRunState(used, done, now);
      rowsDone = done.filter((x) => x.ok).length;
    }
    let decidedBy = "";
    let decidedAs = "";
    if (state !== "waiting" && state !== "expired") {
      const standIn = byStandIn.get(id);
      const stopper = note.startsWith(STOP_NOTE_PREFIX) ? note.slice(STOP_NOTE_PREFIX.length).trim() : "";
      if (standIn) [decidedBy, decidedAs] = [await name(standIn), "stand-in"];
      else if (stopper) [decidedBy, decidedAs] = [await name(stopper), "super-admin"];
      else [decidedBy, decidedAs] = [await name(owner), "person"];
    }
    rows.push({
      id,
      ownerId: owner,
      ownerName: await name(owner),
      ownerLogin: deps.loginOf ? await login(owner) : "",
      mine: owner === o.userId,
      state,
      tier: p.tier === "high" ? "high" : "normal",
      module: typeof p.module === "string" ? p.module : moduleOfSummary(str(r, "summary")),
      ...(open ? { bulkRows: p.bulkRows!.length, rowsDone } : {}),
      title: plainJobCard(p as Partial<ChangePayload>)?.sentence ?? (typeof p.title === "string" && p.title ? p.title : (str(r, "summary").split("\n").find((l) => l && !/^HIGH-RISK (bulk )?change/.test(l)) ?? "")),
      // The payload is blanked once decided; before → after is shown while it waits.
      // Never bank account / IC / passport numbers or secrets (audit-modules NEVER_SHOWN_KEY).
      pairs: Array.isArray(p.docs) ? neverShownPairs(changePairs(p as ChangePayload)) : [],
      waitingSince: str(r, "awaiting_since", "awaitingSince"),
      expiresAt: str(r, "expires_at", "expiresAt"),
      decidedBy,
      decidedAs,
      result: state === "failed" || state === "interrupted" ? note : "",
    });
    if (state === "failed") failed.push({ id, payload: p });
  }
  const doneSince = await cardsDoneSince(deps.db, failed);
  for (const r of rows) if (doneSince.has(r.id)) r.doneSince = true;
  return { ok: true, rows };
}

/**
 * A Super Admin's Stop of another person's waiting change: rejected, nothing
 * runs. Their own change is decided in "Mine" (Reject), not here.
 */
export async function stopOthers(
  deps: {
    db: Db;
    audit: (e: { resource: string; resourceId: string; action: string; before: Obj | null; after: Obj }) => Promise<void>;
    notify: (ownerId: string, title: string, message: string) => Promise<void>;
    now?: () => number;
  },
  o: Overseer,
  id: string,
): Promise<{ ok: true; ownerId: string } | { ok: false; status: number; error: string }> {
  const no = refuse(o);
  if (no) return { ok: false, ...no };
  if (!/^mcpa_[a-f0-9]{24}$/.test(id)) return { ok: false, status: 400, error: "Unknown approval." };
  await ensureActionTables(deps.db);
  const iso = new Date(deps.now?.() ?? Date.now()).toISOString();
  const r = await deps.db
    .prepare(
      `UPDATE mcp_pending_actions SET cancelled_at = ?, payload_json = '{}', result_note = ?
        WHERE id = ? AND user_id <> ? AND awaiting_since IS NOT NULL AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > ?
        RETURNING user_id, summary`,
    )
    .bind(iso, `${STOP_NOTE_PREFIX} ${o.userId}`, id, o.userId, iso)
    .first<Obj>();
  if (!r) return { ok: false, status: 404, error: "Nothing to stop: it is no longer waiting, or it is your own (reject it in Mine)." };
  const ownerId = str(r, "user_id", "userId");
  const title = str(r, "summary").split("\n")[0].slice(0, 200);
  await deps.audit({ resource: "ai-connector", resourceId: `approval:${id}`, action: "reject", before: { state: "waiting" }, after: { state: "stopped", ownerId, stoppedBy: o.userId, title } });
  try {
    await deps.notify(ownerId, "Your AI change was stopped", `A Super Admin stopped it before it ran. Nothing was changed. ${title}`.slice(0, 300));
  } catch (e) {
    console.warn("[mcp-oversight] notify failed:", e instanceof Error ? e.message : String(e));
  }
  return { ok: true, ownerId };
}
