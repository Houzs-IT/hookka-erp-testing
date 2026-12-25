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

test("readInput: a measured exam is required (none or bad = null, nothing stored); fixes cleaned and capped", () => {
  const E = { exam: { score: 90, total: 96 } };
  assert.deepEqual(wr.readInput(E).exam, { score: 90, total: 96, fromBaseline: false });
  for (const exam of [undefined, null, { score: 97, total: 96 }, { score: -1, total: 5 }, { score: "9", total: "x" }, { score: 1.5, total: 2 }]) {
    assert.equal(wr.readInput({ exam }), null, JSON.stringify(exam));
  }
  assert.equal(wr.readInput(E).fixes, null, "no list = no record");
  const fixes = wr.readInput({ ...E, fixes: [{ number: 12, title: "fix(mcp): a\u0000b" + "x".repeat(300) }, { number: "nope", title: "bad" }, ...Array.from({ length: 40 }, (_, i) => ({ number: i + 100, title: "t" }))] }).fixes;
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
    { at: "2026-12-15T03:00:00Z", name: "ZZTEST Ali", topic: "sales.month_total", status: "filed", ticket: "HK-ZZ1" },
    { at: "2026-12-16T03:00:00Z", name: "ZZTEST Mei", topic: "wrong_number", status: "hub_not_configured", ticket: "" },
  ],
  unansweredTotal: 4,
  unanswered: [{ tool: "how_to", n: 3 }],
};
const WEEK = { fromDay: "2026-12-14", toDay: "2026-12-20" };

test("composeReport: English, every section; Super Admin sees details, staff counts only", () => {
  const { admin, staff } = wr.composeReport(WEEK, STATS, { exam: { score: 95, total: 96, fromBaseline: false }, fixes: [{ number: 1777, title: "fix(mcp): ZZTEST" }] });
  for (const t of [admin, staff]) {
    assert.match(t, /Weekly AI report \(2026-12-14 to 2026-12-20\)/);
    assert.match(t, /Questions asked: 120 \(7 people\)/);
    assert.match(t, /Answers reported as wrong: 2 \(IT tickets opened: 1\)/);
    assert.match(t, /Fixes that went live this week: 1$/m);
    assert.match(t, /Test score: 95\/96/);
    assert.match(t, /Questions without an answer: 4/);
  }
  assert.match(admin, /ZZTEST Ali/);
  assert.match(admin, /ZZTEST Ali · sales\.month_total · ticket HK-ZZ1/);
  assert.match(admin, /#1777/);
  assert.match(admin, /- how_to × 3/);
  // staff: nothing private of others
  for (const secret of ["ZZTEST Ali", "ZZTEST Mei", "sales.month_total", "HK-ZZ1", "how_to × 3"]) assert.ok(!staff.includes(secret), secret);
  assert.match(staff, /for Super Admin only/);
});

test("composeReport: no fixes list = no record", () => {
  const { staff } = wr.composeReport(WEEK, { ...STATS, wrong: [], unanswered: [], unansweredTotal: 0 }, { exam: { score: 96, total: 96, fromBaseline: false }, fixes: null });
  assert.match(staff, /Fixes that went live this week: no record/);
  assert.match(staff, /Test score: 96\/96/);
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
          if (q.startsWith("SELECT tool, COUNT(*) AS n FROM mcp_calls WHERE created_at >= ? AND created_at < ? AND (note = ?")) {
            assert.ok(!/target|question/.test(q), "unanswered topics: tool + count only");
            const m = new Map();
            for (const r of calls.filter((r) => inWeek(r) && (r.note === a[2] || r.error_class === "no_guide"))) m.set(r.tool, (m.get(r.tool) ?? 0) + 1);
            return { results: [...m].map(([tool, n]) => ({ tool, n })) };
          }
          if (q.startsWith("SELECT tool, COUNT(*) AS n FROM mcp_calls")) {
            const m = new Map();
            for (const r of calls.filter((r) => inWeek(r) && r.client_id !== a[2] && r.status !== 429)) m.set(r.tool, (m.get(r.tool) ?? 0) + 1);
            return { results: [...m].map(([tool, n]) => ({ tool, n })).sort((x, y) => y.n - x.n) };
          }
          if (q.startsWith("SELECT f.created_at")) return { results: feedback.filter(inWeek).map((f) => ({ ...f, display_name: f.name })) };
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
  const feedback = [{ created_at: at, status: "filed", hub_ticket_code: "HK-ZZ9", question_redacted: "ZZTEST wrong total", metric_id: "sales.total", name: "ZZTEST Ali" }];
  const db = fakeDb(calls, feedback);
  const r = await wr.runWeeklyReport(db, { exam: { score: 96, total: 96 }, fixes: [] }, MON_9AM);
  assert.deepEqual(r, { ok: true, id: "2026-12-14", created: true, questions: 3, wrong: 1 });
  const again = await wr.runWeeklyReport(db, { exam: { score: 90, total: 96 } }, MON_9AM + 3600_000);
  assert.equal(again.created, false, "idempotent: the first report of the week is kept");
  assert.equal(db.reports.size, 1);
  // kept for good, so no question text at all: not the unanswered ones, not the reported ones
  const stored = [...db.reports.values()][0];
  for (const col of [stored.stats_json, stored.text_admin, stored.text_staff]) {
    assert.ok(!col.includes("ZZTEST how to X"), "no unanswered question text");
    assert.ok(!col.includes("ZZTEST wrong total"), "no reported question text");
  }
  assert.deepEqual(JSON.parse(stored.stats_json).unanswered, [{ tool: "how_to", n: 1 }]);
  const latest = await wr.latestReport(db);
  const admin = wr.reportFor(latest, true);
  const staff = wr.reportFor(latest, false);
  assert.equal(admin.full, true);
  assert.match(admin.text, /Questions asked: 3 \(2 people\)/);
  assert.match(admin.text, /ZZTEST Ali · sales\.total · ticket HK-ZZ9/);
  assert.equal(staff.full, false);
  assert.ok(!staff.text.includes("ZZTEST"), "staff see no one's question or name");
  assert.match(staff.text, /Answers reported as wrong: 1/);
});

test("a week stored in other words is read in today's words, from its numbers", async () => {
  const db = fakeDb([], []);
  await wr.runWeeklyReport(db, { exam: { score: 96, total: 96 } }, MON_9AM);
  const row = db.reports.get("2026-12-14");
  row.text_admin = row.text_staff = "old words";
  const { textAdmin, textStaff } = await wr.latestReport(db);
  assert.match(textAdmin, /^Weekly AI report \(2026-12-14 to 2026-12-20\)/);
  assert.match(textStaff, /for Super Admin only/);
  row.stats_json = "not json";
  assert.equal((await wr.latestReport(db)).textAdmin, "old words", "numbers that cannot be read keep the stored text");
});

test("runWeeklyReport: no measured exam (exam failed) = nothing stored for the week; a later run with a score fills it", async () => {
  const db = fakeDb([], []);
  for (const body of [{}, { exam: null }, { exam: { score: 5, total: 4 } }]) {
    const r = await wr.runWeeklyReport(db, body, MON_9AM);
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.match(r.error, /nothing stored/);
  }
  assert.equal(db.reports.size, 0);
  const later = await wr.runWeeklyReport(db, { exam: { score: 96, total: 96 } }, MON_9AM + 2 * 86400_000);
  assert.equal(later.ok && later.created, true);
  assert.equal(later.id, "2026-12-14");
});

test("weekOf / runWeeklyReport week: a missed week can be filled; only a real Monday of a finished week", async () => {
  // MON_9AM is Monday 2026-12-21 09:00 MYT, so the last finished week starts 2026-12-14
  assert.deepEqual(wr.weekOf("2026-12-07", MON_9AM), { id: "2026-12-07", from: "2026-12-06T16:00:00.000Z", to: "2026-12-13T16:00:00.000Z", fromDay: "2026-12-07", toDay: "2026-12-13" });
  assert.equal(wr.weekOf("2026-12-14", MON_9AM)?.id, "2026-12-14");
  for (const bad of ["2026-12-21", "2026-12-28", "2026-12-08", "2026-02-30", "2026-12-7", "x", 20261207, null]) assert.equal(wr.weekOf(bad, MON_9AM), null, String(bad));
  const db = fakeDb([{ created_at: "2026-12-08T02:00:00.000Z", user_id: "zz1", tool: "sales_summary", status: 200, client_id: "c1" }], []);
  const bad = await wr.runWeeklyReport(db, { week: "2026-12-21", exam: { score: 96, total: 96 } }, MON_9AM);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Monday/);
  const r = await wr.runWeeklyReport(db, { week: "2026-12-07", exam: { score: 96, total: 96 } }, MON_9AM);
  assert.deepEqual(r, { ok: true, id: "2026-12-07", created: true, questions: 1, wrong: 0 });
  assert.match(db.reports.get("2026-12-07").text_staff, /2026-12-07 to 2026-12-13/);
});

test("wiring: cron endpoint is CRON_SECRET-gated and sends nothing; workflow runs Monday 09:00 MYT; staff route never for AI tokens", () => {
  const worker = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  const block = worker.slice(worker.indexOf('app.post("/api/internal/mcp-weekly-report"'), worker.indexOf("// Weekly OCR rule-distill cron entry."));
  assert.match(block, /x-cron-secret/);
  assert.match(block, /if \(!r\.ok\) return c\.json\(\{ ok: false, error: r\.error \}, 422\)/, "no measured exam = nothing stored, non-2xx");
  assert.match(block, /constantTimeEqual/);
  const lib = readFileSync(new URL("../src/api/lib/mcp-weekly-report.ts", import.meta.url), "utf8");
  for (const out of [/fetch\(/, /sendEmail|email_outbox|whatsapp/i]) assert.ok(!out.test(lib.replace(/^\/\/.*$/gm, "")), `no outbound: ${out}`);
  const wf = readFileSync(new URL("../.github/workflows/mcp-weekly-report.yml", import.meta.url), "utf8");
  assert.match(wf, /cron: '0 1 \* \* 1'/);
  assert.match(wf, /mcp-exam\.test\.mjs/);
  // optional `week` for a missed week, passed through env (never ${{ }} inside the script)
  assert.match(wf, /workflow_dispatch:\n    inputs:\n      week:/);
  assert.match(wf, /WEEK: \$\{\{ inputs\.week \}\}/);
  assert.ok(!/run: \|[^]*\$\{\{ inputs\./.test(wf.replace(/^\s*WEEK: \$\{\{ inputs\.week \}\}$/m, "")), "inputs only via env");
  // the secret never goes on curl's argv (visible in the process list): header read from stdin
  assert.ok(!/--header "x-cron-secret|-H "x-cron-secret/.test(wf), "x-cron-secret not in argv");
  assert.match(wf, /printf 'x-cron-secret: %s\\n' "\$CRON_SECRET" \| curl[^\n]*\n?[^]*?--header @-/);
  // a failed exam stops the job before the POST: the week stays empty, a later run fills it
  const examStep = wf.slice(wf.indexOf("- name: Golden exam score"), wf.indexOf("- name: AI-connector fixes"));
  assert.match(examStep, /exit 1/);
  assert.ok(wf.indexOf("exit 1", wf.indexOf("- name: Golden exam score")) < wf.indexOf("- name: POST /api/internal/mcp-weekly-report"));
  const admin = readFileSync(new URL("../src/api/routes/mcp-admin.ts", import.meta.url), "utf8");
  const route = admin.slice(admin.indexOf('app.get("/me/weekly-report"'));
  assert.match(route.slice(0, 400), /viaAiToken\(c\)/);
  assert.match(route.slice(0, 400), /role\(c\) === "SUPER_ADMIN"/);
  const ui = readFileSync(new URL("../src/pages/settings/AiConnector.tsx", import.meta.url), "utf8");
  assert.match(ui, /shownSub === "wrong" && <AiWeeklyReportCard \/>/);
});
