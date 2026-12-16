// ---------------------------------------------------------------------------
// mcp-weekly-report.test.mjs — AI Connector PR F: the weekly AI report
// (src/api/lib/mcp-weekly-report.ts). The week window (Malaysia time), the
// workflow's input checked, the Chinese text, Super Admin vs staff (no names,
// no one's question for staff), stored once per week, never sent outside.
// ZZTEST data only, in memory.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const wr = await import("../src/api/lib/mcp-weekly-report.ts");

const MON_9AM = Date.parse("2026-12-21T01:00:00Z"); // Monday 09:00 Malaysia

test("lastWeek: the full Monday–Sunday week before, Malaysia time", () => {
  const w = wr.lastWeek(MON_9AM);
  assert.equal(w.id, "2026-12-14");
  assert.equal(w.fromDay, "2026-12-14");
  assert.equal(w.toDay, "2026-12-20");
  assert.equal(w.from, "2026-12-13T16:00:00.000Z");
  assert.equal(w.to, "2026-12-20T16:00:00.000Z");
  // Sunday 23:59 Malaysia still reports the week before that
  assert.equal(wr.lastWeek(Date.parse("2026-12-20T15:59:00Z")).id, "2026-12-07");
  // a manual run mid-week reports the last full week
  assert.equal(wr.lastWeek(Date.parse("2026-12-17T02:00:00Z")).id, "2026-12-07");
});

test("readInput: a measured exam is used; a bad one falls back to the committed baseline; fixes cleaned and capped", () => {
  const base = JSON.parse(readFileSync(new URL("../mcp/golden/baseline.json", import.meta.url), "utf8"));
  assert.deepEqual(wr.readInput({ exam: { score: 90, total: 96 } }).exam, { score: 90, total: 96, fromBaseline: false });
  for (const exam of [null, { score: 97, total: 96 }, { score: -1, total: 5 }, { score: "9", total: "x" }, { score: 1.5, total: 2 }]) {
    assert.deepEqual(wr.readInput({ exam }).exam, { score: base.score, total: base.total, fromBaseline: true }, JSON.stringify(exam));
  }
  assert.equal(wr.readInput({}).fixes, null, "no list = no record");
  const fixes = wr.readInput({ fixes: [{ number: 12, title: "fix(mcp): a\u0000b" + "x".repeat(300) }, { number: "nope", title: "bad" }, ...Array.from({ length: 40 }, (_, i) => ({ number: i + 100, title: "t" }))] }).fixes;
  assert.equal(fixes[0].number, 12);
  assert.ok(!fixes[0].title.includes("\u0000"));
  assert.ok(fixes[0].title.length <= 120);
  assert.ok(fixes.every((f) => Number.isInteger(f.number)));
  assert.ok(fixes.length <= 30);
});

const STATS = {
  questions: 120,
  people: 7,
  topTools: [{ tool: "sales_summary", n: 30 }],
  wrong: [
    { at: "2026-12-15T03:00:00Z", name: "ZZTEST Ali", question: "ZZTEST sales this month", status: "filed", ticket: "HK-ZZ1" },
    { at: "2026-12-16T03:00:00Z", name: "ZZTEST Mei", question: "ZZTEST stock of fabric X", status: "hub_not_configured", ticket: "" },
  ],
  unansweredTotal: 4,
  unanswered: [{ tool: "how_to", question: "ZZTEST how to split a DO", n: 3 }],
};
const WEEK = { fromDay: "2026-12-14", toDay: "2026-12-20" };

test("composeReport: Chinese, every section; Super Admin sees details, staff counts only", () => {
  const { admin, staff } = wr.composeReport(WEEK, STATS, { exam: { score: 95, total: 96, fromBaseline: false }, fixes: [{ number: 1777, title: "fix(mcp): ZZTEST" }] });
  for (const t of [admin, staff]) {
    assert.match(t, /AI 助手周报（2026-12-14 至 2026-12-20）/);
    assert.match(t, /提问次数：120 次（7 人）/);
    assert.match(t, /回答被报错：2 次（已开 IT 工单 1 张）/);
    assert.match(t, /本周上线的修复：1 项/);
    assert.match(t, /考试分数：95\/96/);
    assert.match(t, /没找到答案的问题：4 次/);
  }
  assert.match(admin, /ZZTEST Ali/);
  assert.match(admin, /ZZTEST sales this month/);
  assert.match(admin, /#1777/);
  assert.match(admin, /how_to「ZZTEST how to split a DO」× 3/);
  // staff: nothing private of others
  for (const secret of ["ZZTEST Ali", "ZZTEST Mei", "ZZTEST sales this month", "ZZTEST stock", "split a DO", "HK-ZZ1"]) assert.ok(!staff.includes(secret), secret);
  assert.match(staff, /只有 Super Admin/);
});

test("composeReport: no fixes list = no record; baseline exam marked", () => {
  const { staff } = wr.composeReport(WEEK, { ...STATS, wrong: [], unanswered: [], unansweredTotal: 0 }, { exam: { score: 96, total: 96, fromBaseline: true }, fixes: null });
  assert.match(staff, /本周上线的修复：无记录/);
  assert.match(staff, /96\/96（基线分数，本周未实测）/);
});

/** In-memory mcp_calls / mcp_feedback / mcp_weekly_reports, enough for the report's own statements. */
function fakeDb(calls, feedback) {
  const reports = new Map();
  const db = {
    reports,
    prepare(sql) {
      const q = sql.replace(/\s+/g, " ").trim();
      let a = [];
      const inWeek = (r) => r.created_at >= a[0] && r.created_at < a[1];
      const st = {
        bind(...x) {
          a = x;
          return st;
        },
        async run() {
          if (q.startsWith("CREATE")) return {};
          throw new Error(`unexpected run ${q}`);
        },
        async first() {
          if (q.startsWith("SELECT COUNT(*) AS n, COUNT(DISTINCT user_id)")) {
            const rows = calls.filter((r) => inWeek(r) && r.client_id !== a[2] && r.status !== 429);
            return { n: rows.length, people: new Set(rows.map((r) => r.user_id)).size };
          }
          if (q.startsWith("SELECT COUNT(*) AS n FROM mcp_calls")) return { n: calls.filter((r) => inWeek(r) && (r.note === a[2] || r.error_class === "no_guide")).length };
          if (q.startsWith("INSERT INTO mcp_weekly_reports")) {
            if (reports.has(a[0])) return null;
            reports.set(a[0], { id: a[0], period_from: a[1], period_to: a[2], created_at: a[3], stats_json: a[4], text_admin: a[5], text_staff: a[6] });
            return { id: a[0] };
          }
          if (q.startsWith("SELECT id, period_from")) return [...reports.values()].sort((x, y) => (x.id < y.id ? 1 : -1))[0] ?? null;
          throw new Error(`unexpected first ${q}`);
        },
        async all() {
          if (q.startsWith("SELECT tool, COUNT(*) AS n FROM mcp_calls")) {
            const m = new Map();
            for (const r of calls.filter((r) => inWeek(r) && r.client_id !== a[2] && r.status !== 429)) m.set(r.tool, (m.get(r.tool) ?? 0) + 1);
            return { results: [...m].map(([tool, n]) => ({ tool, n })).sort((x, y) => y.n - x.n) };
          }
          if (q.startsWith("SELECT f.created_at")) return { results: feedback.filter(inWeek).map((f) => ({ ...f, display_name: f.name })) };
          if (q.startsWith("SELECT tool, target, COUNT(*)")) {
            const m = new Map();
            for (const r of calls.filter((r) => inWeek(r) && (r.note === a[2] || r.error_class === "no_guide") && r.target)) m.set(`${r.tool}|${r.target}`, (m.get(`${r.tool}|${r.target}`) ?? 0) + 1);
            return { results: [...m].map(([k, n]) => ({ tool: k.split("|")[0], target: k.split("|")[1], n })) };
          }
          throw new Error(`unexpected all ${q}`);
        },
      };
      return st;
    },
  };
  return db;
}

test("runWeeklyReport: counts the week only (no leak-check, no rate-limited calls); stored once per week; Super Admin vs staff view", async () => {
  const at = "2026-12-15T02:00:00.000Z";
  const calls = [
    { created_at: at, user_id: "zz1", tool: "sales_summary", status: 200, client_id: "c1" },
    { created_at: at, user_id: "zz2", tool: "sales_summary", status: 200, client_id: "c1" },
    { created_at: at, user_id: "zz2", tool: "how_to", status: 200, client_id: "c1", note: "no-guide", target: "ZZTEST how to X" },
    { created_at: at, user_id: "zz3", tool: "erp_get", status: 429, client_id: "c1" },
    { created_at: at, user_id: "zz4", tool: "erp_get", status: 200, client_id: "mcpc_leak_check" },
    { created_at: "2026-12-10T00:00:00.000Z", user_id: "zz5", tool: "erp_get", status: 200, client_id: "c1" },
  ];
  const feedback = [{ created_at: at, status: "filed", hub_ticket_code: "HK-ZZ9", question_redacted: "ZZTEST wrong total", name: "ZZTEST Ali" }];
  const db = fakeDb(calls, feedback);
  const r = await wr.runWeeklyReport(db, { exam: { score: 96, total: 96 }, fixes: [] }, MON_9AM);
  assert.deepEqual(r, { id: "2026-12-14", created: true, questions: 3, wrong: 1 });
  const again = await wr.runWeeklyReport(db, {}, MON_9AM + 3600_000);
  assert.equal(again.created, false, "idempotent: the first report of the week is kept");
  assert.equal(db.reports.size, 1);
  const latest = await wr.latestReport(db);
  const admin = wr.reportFor(latest, true);
  const staff = wr.reportFor(latest, false);
  assert.equal(admin.full, true);
  assert.match(admin.text, /提问次数：3 次（2 人）/);
  assert.match(admin.text, /ZZTEST wrong total/);
  assert.equal(staff.full, false);
  assert.ok(!staff.text.includes("ZZTEST"), "staff see no one's question or name");
  assert.match(staff.text, /回答被报错：1 次/);
});

test("wiring: cron endpoint is CRON_SECRET-gated and sends nothing; workflow runs Monday 09:00 MYT; staff route never for AI tokens", () => {
  const worker = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  const block = worker.slice(worker.indexOf('app.post("/api/internal/mcp-weekly-report"'), worker.indexOf("// Weekly OCR rule-distill cron entry."));
  assert.match(block, /x-cron-secret/);
  assert.match(block, /constantTimeEqual/);
  const lib = readFileSync(new URL("../src/api/lib/mcp-weekly-report.ts", import.meta.url), "utf8");
  for (const out of [/fetch\(/, /sendEmail|email_outbox|whatsapp/i]) assert.ok(!out.test(lib.replace(/^\/\/.*$/gm, "")), `no outbound: ${out}`);
  const wf = readFileSync(new URL("../.github/workflows/mcp-weekly-report.yml", import.meta.url), "utf8");
  assert.match(wf, /cron: '0 1 \* \* 1'/);
  assert.match(wf, /mcp-exam\.test\.mjs/);
  const admin = readFileSync(new URL("../src/api/routes/mcp-admin.ts", import.meta.url), "utf8");
  const route = admin.slice(admin.indexOf('app.get("/me/weekly-report"'));
  assert.match(route.slice(0, 400), /viaAiToken\(c\)/);
  assert.match(route.slice(0, 400), /role\(c\) === "SUPER_ADMIN"/);
  const ui = readFileSync(new URL("../src/pages/settings/AiConnector.tsx", import.meta.url), "utf8");
  assert.match(ui, /shownSub === "wrong" && <AiWeeklyReportCard \/>/);
});
