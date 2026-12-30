// Who may change the warehouse from a scanned page (rack QR /r/, packing
// sticker /p/): a worker app session, else an office session that may add to
// the warehouse. A worker token that is sent must be good.
import type { Context } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "./rbac";
import { resolveWorkerToken } from "../routes/worker-auth";

type Actor = {
  name: string | null;
  noPermission: boolean;
  /** The rights could not be read: answer this (503, try again), never "no permission". */
  busy?: Response;
};

export async function scanPageActor(c: Context<Env>): Promise<Actor> {
  const nobody = { name: null, noPermission: false };
  const token = c.req.header("x-worker-token");
  if (token) {
    const workerId = await resolveWorkerToken(c.var.DB, token);
    if (!workerId) return nobody;
    const w = await c.var.DB.prepare("SELECT name, empNo FROM workers WHERE id = ?")
      .bind(workerId)
      .first<{ name: string | null; empNo: string | null }>();
    return { name: w?.name || w?.empNo || workerId, noPermission: false };
  }
  const userId = (c as unknown as { get: (k: string) => string | undefined }).get("userId");
  if (!userId) return nobody;
  const denied = await requirePermission(c, "warehouse", "create");
  if (denied?.status === 503) return { ...nobody, busy: denied };
  if (denied) return { name: null, noPermission: true };
  const u = await c.var.DB.prepare("SELECT displayName, email FROM users WHERE id = ?")
    .bind(userId)
    .first<{ displayName: string | null; email: string | null }>();
  return { name: u?.displayName || u?.email || userId, noPermission: false };
}
