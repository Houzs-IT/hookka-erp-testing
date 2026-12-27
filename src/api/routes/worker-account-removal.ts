// "Request account removal" from the worker app (/api/worker/account-removal).
// Who is asking is the worker behind X-Worker-Token, never anything in the request.
// The request itself is an IT ticket: see routes/it-support.ts.
import { Hono, type Context } from "hono";
import type { Env } from "../worker";
import { canUseWorkerApp } from "../../lib/employment";
import { todayYmdMY } from "../../lib/utils";
import { accountRemovalStatus, fileAccountRemoval, hubFor, WORKER_REPORTER } from "./it-support";
import { resolveWorkerToken } from "./worker-auth";

const app = new Hono<Env>();

type Row = { empNo?: string | null; name?: string | null; status?: string | null; resignedAt?: string | null };

async function signedInWorker(c: Context<Env>): Promise<{ id: string; row: Row } | Response> {
  const id = await resolveWorkerToken(c.var.DB, c.req.header("x-worker-token"));
  if (!id) return c.json({ success: false, error: "Not authenticated" }, 401);
  const row = await c.var.DB.prepare("SELECT empNo, name, status, resignedAt FROM workers WHERE id = ?").bind(id).first<Row>();
  if (!row || !canUseWorkerApp(row as Parameters<typeof canUseWorkerApp>[0], todayYmdMY())) {
    return c.json({ success: false, error: "Employee account inactive" }, 403);
  }
  return { id, row };
}

app.get("/", async (c) => {
  const w = await signedInWorker(c);
  if (w instanceof Response) return w;
  const hub = hubFor(c, WORKER_REPORTER + w.id);
  return hub instanceof Response ? hub : accountRemovalStatus(c, hub);
});

app.post("/", async (c) => {
  const w = await signedInWorker(c);
  if (w instanceof Response) return w;
  const hub = hubFor(c, WORKER_REPORTER + w.id);
  if (hub instanceof Response) return hub;
  const ref = `worker ${w.row.empNo ?? w.id}`;
  return fileAccountRemoval(c, hub, { name: String(w.row.name ?? "") || ref, email: "", department: "", ref });
});

export default app;
