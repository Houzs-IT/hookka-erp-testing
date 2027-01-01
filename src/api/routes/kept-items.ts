// What arrived during maintenance and could not be put back by itself (docs/MAINTENANCE-SWITCH.md).
//   GET  /api/kept-items              → the list, without the content
//   POST /api/kept-items/:id/again    → put it back into the queue, the next 5-minute tick tries it
//   POST /api/kept-items/:id/settled  → somebody dealt with it by hand: take it off the list
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requireSuperAdmin } from "../lib/rbac";
import { upgradeCode } from "../lib/system-upgrade";
import { failedItems, settleFailed } from "../lib/system-upgrade-held";

const app = new Hono<Env>();

app.get("/", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const code = upgradeCode(c.env, c.req.url);
  return c.json({ success: true, data: code ? await failedItems(c.env, code) : [] });
});

async function settle(c: Context<Env>, again: boolean): Promise<Response> {
  const code = upgradeCode(c.env, c.req.url);
  const found = code !== null && (await settleFailed(c.env, code, c.req.param("id") ?? "", again));
  return found ? c.json({ success: true }) : c.json({ success: false, error: "This item is no longer on the list." }, 404);
}

app.post("/:id/again", async (c) => requireSuperAdmin(c) ?? settle(c, true));
app.post("/:id/settled", async (c) => requireSuperAdmin(c) ?? settle(c, false));

export default app;
