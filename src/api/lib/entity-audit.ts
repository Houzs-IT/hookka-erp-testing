// ---------------------------------------------------------------------------
// entity-audit.ts — one generic "who changed what" recorder (owner 2026-12-13:
// every action shows WHO, WHEN and WHAT changed, old -> new).
//
// A watch reads the rows a write is about to touch, the route runs, the watch
// reads them again, and the changed fields only are written to audit_events
// (one row per document), so the History panel, /api/audit-events and the AI
// connector's change_history all read the same journal. Capture is server-side:
// the actor is the session user, else the worker behind X-Worker-Token, else the
// label the hook gives a public route (the driver QR link). Never the client.
//
// Failure model, same as audit.ts: a broken audit never blocks or fails the
// business write. Reads that throw leave that watch out; the insert is
// best-effort and logged.
// ---------------------------------------------------------------------------
import { viaConnector } from "./audit";
import { deadLetterAudit, type FailedAudit } from "./audit-dead-letter";
import { emitCounter } from "./observability";
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../worker";
import { resolveWorkerToken } from "../routes/worker-auth";
import { tryGetOrgId } from "./tenant";
import { diffTracked, type Change, type Tracked, type Watch, type WatchPlan } from "./audit-diff";

export type { Change, Tracked, Watch, WatchPlan } from "./audit-diff";
export { auditValue, changedFields, diffTracked } from "./audit-diff";

export type Actor = { id: string | null; name: string | null; role: string | null; fromUsers: boolean };

const get = (c: Context<Env>, k: string): unknown => (c as unknown as { get: (k: string) => unknown }).get(k);

export const workerActor = (id: string, workerName: string | null | undefined, empNo: string | null | undefined): Actor => {
  const name = [workerName, empNo ? `(${empNo})` : ""].filter(Boolean).join(" ") || id;
  return { id: `worker:${id}`, name: `${name}, worker app`, role: "WORKER", fromUsers: false };
};

/** Who did it: the session user, else the worker behind X-Worker-Token, else the hook's public label. */
export async function resolveActor(c: Context<Env>, publicActor?: string): Promise<Actor> {
  const userId = get(c, "userId");
  if (typeof userId === "string" && userId) {
    const role = get(c, "userRole");
    return { id: userId, name: null, role: typeof role === "string" ? role : null, fromUsers: true };
  }
  const token = c.req.header("x-worker-token");
  if (token) {
    try {
      const workerId = await resolveWorkerToken(c.var.DB, token);
      if (workerId) {
        const w = await c.var.DB.prepare("SELECT name, empNo FROM workers WHERE id = ?")
          .bind(workerId)
          .first<{ name: string | null; empNo: string | null }>();
        return workerActor(workerId, w?.name, w?.empNo);
      }
    } catch (e) {
      console.warn("[entity-audit] worker lookup failed:", e);
    }
  }
  return { id: null, name: publicActor ?? null, role: publicActor ? "PUBLIC" : null, fromUsers: false };
}

/** Write the changes to audit_events. Never throws. */
export async function writeChanges(c: Context<Env>, changes: Change[], actor: Actor, source: string): Promise<number> {
  if (!changes.length) return 0;
  const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  const ua = (c.req.header("user-agent") ?? "").slice(0, 256) || null;
  const orgId = tryGetOrgId(c) ?? "hookka";
  let n = 0;
  for (const ch of changes) {
    let row: FailedAudit | null = null;
    try {
      const id = `aud-${crypto.randomUUID().slice(0, 12)}`;
      const beforeJson = ch.action === "create" ? null : JSON.stringify(ch.before);
      const afterJson = ch.action === "delete" ? null : JSON.stringify(ch.after);
      // Kept aside so a failed INSERT can be replayed later.
      row = {
        id, actorUserId: actor.id, actorUserName: actor.fromUsers ? null : actor.name, actorRole: actor.role,
        resource: ch.resource, resourceId: ch.resourceId, action: ch.action,
        beforeJson, afterJson, source, ipAddress: ip, userAgent: ua, orgId,
        ts: new Date().toISOString(),
      };
      const nameSql = actor.fromUsers ? "(SELECT displayName FROM users WHERE id = ? LIMIT 1)" : "?";
      await c.var.DB.prepare(
        `INSERT INTO audit_events (
           id, actorUserId, actorUserName, actorRole,
           resource, resourceId, action,
           beforeJson, afterJson, source, ipAddress, userAgent, orgId
         ) VALUES (?, ?, ${nameSql}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          id,
          actor.id,
          actor.fromUsers ? actor.id : actor.name,
          actor.role,
          ch.resource,
          ch.resourceId,
          ch.action,
          beforeJson,
          afterJson,
          source,
          ip,
          ua,
          orgId,
        )
        .run();
      n++;
    } catch (e) {
      console.warn(`[entity-audit] insert failed resource=${ch.resource} id=${ch.resourceId}:`, e);
      if (row) await deadLetterAudit(c.var.DB, row, e);
      emitCounter(c as unknown as Context, "audit_events.failed", { resource: ch.resource, action: String(ch.action) });
    }
  }
  return n;
}

async function loadAll(watches: Watch[]): Promise<(Tracked[] | null)[]> {
  return Promise.all(
    watches.map((w) =>
      w.load().catch((e) => {
        console.warn(`[entity-audit] read failed resource=${w.resource}:`, e);
        return null;
      }),
    ),
  );
}

/** Snapshot the planned rows, run the route, snapshot again, and journal the difference. */
export async function runWatched(c: Context<Env>, plan: WatchPlan, next: () => Promise<void>): Promise<Change[]> {
  const before = await loadAll(plan.watches);
  await next();
  const after = await loadAll(plan.watches);
  const changes: Change[] = [];
  plan.watches.forEach((w, i) => {
    const b = before[i];
    const a = after[i];
    if (!b || !a) return;
    changes.push(...diffTracked(w.resource, b, a, plan.action ?? "update"));
  });
  if (!changes.length) return changes;
  const work = resolveActor(c, plan.publicActor).then((actor) => writeChanges(c, changes, actor, plan.source ?? (viaConnector(c) ? "ai-connector" : "ui")));
  let ctx: { waitUntil(p: Promise<unknown>): void } | null = null;
  try {
    ctx = c.executionCtx as unknown as { waitUntil(p: Promise<unknown>): void };
  } catch {
    ctx = null;
  }
  if (ctx) ctx.waitUntil(work);
  else await work;
  return changes;
}

/** Middleware: for the listed methods, plan the watches (null = nothing to watch) and journal the write. */
export function watchWrites(
  methods: readonly string[],
  plan: (c: Context<Env>) => Promise<WatchPlan | null>,
): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (!methods.includes(c.req.method)) return next();
    let p: WatchPlan | null = null;
    try {
      p = await plan(c);
    } catch (e) {
      console.warn("[entity-audit] plan failed:", e);
    }
    if (!p || !p.watches.length) return next();
    await runWatched(c, p, next);
  };
}
