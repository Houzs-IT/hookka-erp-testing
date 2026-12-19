// /api/internal/hrms: the clock-record push to Houzs HRMS (lib/hrms-push.ts). Fired every
// 30 minutes by the agent heartbeat, on its own invocation so it gets its own CPU budget.
// Own auth (CRON_SECRET), so it is mounted before the session gate.
import { Hono } from "hono";
import type { Env } from "../worker";
import { constantTimeEqual } from "./delivery-agent";
import { recordAgentRun } from "../lib/agent-console";
import { hrmsPushSummary, runHrmsAttendancePush } from "../lib/hrms-push";

export const hrmsInternal = new Hono<Env>();

hrmsInternal.post("/attendance-push", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) return c.json({ ok: false, error: "service unavailable" }, 503);
  if (!(await constantTimeEqual(c.req.header("x-cron-secret") || "", expected))) return c.json({ ok: false, error: "forbidden" }, 403);
  if ((c.env.HRMS_ATTENDANCE_KEY ?? "").trim().length === 0) return c.json({ ok: true, state: "off" });
  try {
    const r = await recordAgentRun(c.var.DB, "hrms-attendance-push", async (run) => {
      const out = await runHrmsAttendancePush(c.var.DB, c.env, new Date(), fetch);
      run.setSummary(hrmsPushSummary(out));
      return out;
    });
    return c.json({ ok: true, ...r });
  } catch (err) {
    console.error("[hrms/attendance-push] failed:", err);
    return c.json({ ok: false, error: "push failed" }, 502);
  }
});
