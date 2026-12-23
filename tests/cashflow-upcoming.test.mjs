// This month as Actual / Upcoming / Total (owner 2026-12-21 「我当月应该还多少，
// 我实际付多少，还有多少」, 「加预估」): what is still open as at today, plus
// estimates where there is no document, less what is really paid.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }
const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const cf = await load("src/lib/cashflow-engine.ts");
const fc = await load("src/lib/cashflow-forecast.ts");
const board = await load("src/lib/board-report.ts");
const fx = await load("tests/fixtures/cashflow-golden-input.mjs");

const YM = "2026-11"; // the fixture's newest month
const columns = [
  { ym: "2026-12", future: true, blank: false }, { ym: YM, future: false, blank: false }, { ym: "2026-10", future: false, blank: false },
  { ym: "2027-01", future: true, blank: false, kind: "pnl" }, { ym: "2026-12", future: true, blank: false, kind: "pnl" }, { ym: YM, future: false, blank: false, kind: "pnl" },
];
const doc = (sen, accountCode, ref, col = `up:${YM}`) => ({ col, sen, accountCode, item: { kind: "invoice", party: "C", ref } });
const est = (sen, accountCode, extra = {}) => ({ sen, accountCode, item: { kind: "pnl", party: "E", ref: accountCode }, ...extra });
const build = (current, legs = []) => cf.buildStatement(fx.statementOpts({ forecast: { columns, legs, rmSplit: {}, current: { ym: YM, legs: [], estimates: [], ...current } } }));
const at = (st, key) => st.columns.findIndex((c) => c.key === key);
const val = (st, pred, key) => st.rows.find(pred)?.values[at(st, key)];
const kind = (k) => (r) => r.kind === k;
const line = (k) => (r) => r.lineKey === k;

test("the month reads Actual, Upcoming, Total, then P&L forecast", () => {
  const st = build({});
  assert.deepEqual(st.columns.filter((c) => c.ym === YM).map((c) => c.key), [YM, `up:${YM}`, `fc:${YM}`, `fp:${YM}`]);
  assert.equal(st.columns[at(st, `up:${YM}`)].forecastKind, "upcoming");
  assert.equal(st.columns[at(st, `fc:${YM}`)].total, true);
});

test("Total = Actual + Upcoming on every row; the Docs legs as at the 1st are out of it", () => {
  const st = build({ legs: [doc(500, "300-0000", "NEW")] }, [doc(999_999, "300-0000", "AS-AT-1ST", `fc:${YM}`)]);
  const [a, u, t] = [YM, `up:${YM}`, `fc:${YM}`].map((k) => at(st, k));
  for (const r of st.rows) {
    if (r.kind === "bf" || r.kind === "cf" || r.values[t] === null) continue;
    assert.equal(r.values[t], r.values[a] + r.values[u], r.label);
  }
  assert.equal(val(st, line("REVENUE_COLLECTION|TRADE DEBTORS"), `up:${YM}`), 500);
  assert.equal(JSON.stringify(st.forecastSources).includes("AS-AT-1ST"), false);
});

test("bank: Upcoming runs on from the bank now to the Total's c/f; both forecasts start next month from it", () => {
  const st = build({ legs: [doc(500, "300-0000", "A")] }, [
    doc(9_000, "300-0000", "P", `fp:${YM}`), doc(-100, "900-0010", "D", "fc:2026-12"), doc(-300, "900-0010", "Q", "fp:2026-12"),
  ]);
  const v = (k, key) => val(st, kind(k), key);
  assert.equal(v("bf", `up:${YM}`), v("cf", YM));
  assert.equal(v("bf", `fc:${YM}`), v("bf", YM));
  assert.equal(v("cf", `fc:${YM}`), v("cf", YM) + 500);
  assert.equal(v("cf", `up:${YM}`), v("cf", `fc:${YM}`));
  assert.equal(v("bf", "fc:2026-12"), v("cf", `fc:${YM}`));
  assert.equal(v("bf", "fp:2026-12"), v("cf", `fc:${YM}`), "not the P&L forecast's own c/f");
  assert.equal(v("bf", "fp:2027-01"), v("cf", "fp:2026-12"), "then its own chain");
});

test("an estimate is lowered by what the line has paid and by the bills in Upcoming, never past zero", () => {
  const paid = -val(build({}), line("DIRECT_LABOUR|PROD-A"), YM);
  assert.equal(paid, 60_000);
  const labour = (sen) => val(build({ estimates: [est(-sen, "410-0010", { label: "PROD-A", salary: true })] }), line("DIRECT_LABOUR|PROD-A"), `up:${YM}`);
  const labourPaid = -build({}).rows.find((r) => r.groupId === "DIRECT_LABOUR" && r.kind === "group").values[at(build({}), YM)];
  assert.equal(labour(labourPaid + 700), -700);
  assert.equal(labour(labourPaid - 1), 0, "salaries paid: nothing comes back in");
  // An expense line nothing was paid on, with a bill of 300 already in Upcoming.
  const st = build({ legs: [doc(-300, "900-0999", "BILL")], estimates: [est(-1_000, "900-0999")] });
  const up = st.rows.filter((r) => r.kind === "line" && r.accountCode === "900-0999");
  assert.equal(up[0].values[at(st, `up:${YM}`)], -1_000, "300 billed + 700 estimated");
  assert.equal(val(st, kind("total"), `up:${YM}`), -1_000);
});

test("salaries are weighed as one: a department paid more covers one paid less", () => {
  const total = -build({}).rows.find((r) => r.groupId === "DIRECT_LABOUR" && r.kind === "group").values[at(build({}), YM)];
  const st = build({ estimates: [est(-(total - 10), "410-0010", { label: "NEW-DEPT", salary: true })] });
  assert.equal(val(st, kind("total"), `up:${YM}`), 0);
});

const base = {
  today: "2026-12-21", period: "2026-12", months: ["2026-12", "2026-11"], openingYm: "2026-05", baselines: new Map(), pnl: new Map(), plans: [], isCreditorControl: () => false,
};
const pi = (no, expectedYm, dueSen) => ({ kind: "pi", partyId: "s", partyName: "S", no, date: "2026-12-05", sen: dueSen, dueSen, accountCode: "400-0000", expectedYm, termFlagged: false });

test("Upcoming's documents are today's: a bill dated after the 1st counts, a paid one is gone, a later one waits", () => {
  const out = fc.buildForecastLegs({ ...base, baselines: new Map([["2026-12", [pi("PAID", "2026-12", 5)]]]), live: [pi("NEW", "2026-12", 10), pi("OLD", "2026-11", 3), pi("JAN", "2027-01", 7)] });
  assert.deepEqual(out.upcoming.legs.map((l) => [l.col, l.item.ref, l.sen, l.label]), [["up:2026-12", "NEW", -10, undefined], ["up:2026-12", "OLD", -3, cf.OVERDUE_LABEL]]);
  assert.equal(fc.buildForecastLegs({ ...base, period: "2026-11", live: null }).upcoming, undefined, "another month's statement has none");
});

test("trade finance: only the part not drawn yet, naming the bills it is to pay; a paid plan leaves", () => {
  const out = fc.buildForecastLegs({
    ...base, live: [],
    plans: [{ id: "1", party: "BANK", ref: null, expectedDate: "2026-12-28", amountSen: 40, doneAt: null }, { id: "2", party: "BANK", ref: null, expectedDate: "2026-12-02", amountSen: 9, doneAt: "2026-12-03" }],
    tfPlans: [{ accountCode: "310-0020", lender: "L", tenorDays: 90, rateBp: 0, months: { "2026-12": 1_000 }, pays: { "2026-12": "MEDITEX 10.00" } }],
    tfDrawnThisMonth: { "310-0020": 400 },
  });
  assert.deepEqual(out.upcoming.legs.map((l) => l.sen), [-40, 600]);
  assert.match(out.upcoming.legs[1].item.note, /to pay MEDITEX 10\.00/);
});

test("the board report reads the month's Total, never Upcoming, as its Docs balance", () => {
  const st = build({ legs: [doc(500, "300-0000", "A")] });
  const r = board.shapeCashForecast({ columns: st.columns, rows: st.rows }, YM);
  assert.equal(r.data.months.find((m) => m.ym === YM).docs, val(st, kind("cf"), `fc:${YM}`));
});
