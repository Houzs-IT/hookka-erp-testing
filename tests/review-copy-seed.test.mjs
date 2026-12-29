// The invented rows of the store-review copy, without a database: what the
// reviewer's phone reads for "today" is there on each day of the review window.
import test from "node:test";
import assert from "node:assert/strict";

const { CHECKS_PER_DAY, REVIEW_DAYS, SCAN_JOBS, seedReviewData } = await import("../scripts/lib/review-copy-seed.mjs");

/** A transaction that takes every column and keeps what was inserted. */
async function seeded() {
  const rows = {};
  const counters = [];
  const tables = ["organisations", "departments", "users", "workers", "chart_of_accounts", "customers", "delivery_hubs", "products", "sales_orders", "sales_order_items", "production_orders", "job_cards", "delivery_orders", "delivery_order_items", "invoices", "invoice_items", "suppliers", "raw_materials", "purchase_orders", "purchase_order_items", "rack_locations", "attendance_records", "payslips", "stock_accounts", "monthly_stock_values", "service_orders", "service_order_lines", "rack_items", "leave_records", "announcements", "working_hour_entries", "qc_inspections", "qc_inspection_items", "outsource_issues", "outsource_issue_cards", "bom_templates", "email_addresses", "service_cases", "sales_leads", "grns", "grn_items", "purchase_invoices", "purchase_invoice_items", "purchase_returns", "purchase_return_items", "delivery_returns", "delivery_return_items", "consignment_orders", "consignment_order_items", "consignment_notes", "consignment_items", "drivers", "rd_team_members", "rd_projects", "fabric_trackings", "sofa_combo_rules", "component_bom_lines", "equipment", "credit_notes", "debit_notes", "fixed_assets", "official_receipts", "payment_vouchers", "payment_voucher_lines", "journal_entries", "journal_lines", "ledger_journal_entries", "supplier_material_bindings"];
  const names = ["id", "inspection_no", "org_id", "code", "name", "emp_no", "department_code", "position", "is_outsource", "status", "date", "worker_id", "attendance_id", "employee_id", "clock_in", "hours", "category", "stage", "department", "inspection_date", "inspection_id", "production_order_id", "pic1_id", "completed_date", "item_category", "period", "job_card_id", "issue_id", "version_status", "wip_components", "address", "assigned_user_id", "is_production", "type", "debit_sen", "credit_sen", "due_date", "start_date", "target_end_date", "next_maintenance_date", "target_launch_date", "delivery_date", "expected_date", "customer_delivery_date"];
  const tx = {
    unsafe: async (text, params) => {
      if (!params && text.startsWith("SELECT setval")) return (counters.push(/FROM (\w+)$/.exec(text)[1]), []);
      if (!params) return tables.flatMap((table) => names.map((name) => ({ table, name, kind: "S", type: "text", required: false })));
      const table = /INSERT INTO (\w+)/.exec(text)[1];
      (rows[table] ??= []).push(...JSON.parse(params[0]));
    },
    savepoint: (work) => work(tx),
  };
  const out = await seedReviewData(tx, { reviewerEmpNo: "REVIEW01", reviewerPhone: "+60 00-000 0000" });
  return { rows, counters, problems: out.problems };
}

const day = (offset) => new Date(Date.now() + 8 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);

test("the office lists and reports open on something", async () => {
  const { rows, counters } = await seeded();
  assert.deepEqual(counters.sort(), ["grn_items", "journal_lines", "rack_items"]);
  // The reviewer's user is made after the seed, so the demo mailbox is left for it to claim.
  assert.equal(rows.email_addresses[0].id, "rv-mailbox-1");
  assert.equal(rows.email_addresses[0].assigned_user_id, undefined);
  // The Me tab books time away from production against one of these.
  assert.ok(rows.departments.some((d) => d.is_production === 0));
  // /m/procurement/:id opens anything without these as a purchase order, and finds none.
  assert.ok(rows.grns.every((g) => g.id.startsWith("grn-")) && rows.purchase_invoices.every((p) => p.id.startsWith("pi-")));
  // Live ids start this way, and the phone only links an invoice or a purchase order that does.
  assert.ok(rows.invoices.every((i) => i.id.startsWith("inv-")) && rows.purchase_orders.every((p) => p.id.startsWith("po-")));
  // Something is delivered and not yet billed, or New Invoice can only be refused.
  const billedOrders = new Set(rows.invoices.map((i) => i.delivery_order_id));
  assert.ok(rows.delivery_orders.some((d) => d.status === "DELIVERED" && !billedOrders.has(d.id)));
  // The balance sheet only carries a cost account of the type the chart uses.
  assert.ok(rows.chart_of_accounts.every((a) => ["ASSET", "LIABILITY", "EQUITY", "REVENUE", "COST", "EXPENSE"].includes(a.type)));
  const debit = rows.ledger_journal_entries.reduce((sum, e) => sum + e.debit_sen - e.credit_sen, 0);
  assert.equal(debit, 0);
});

test("payslips for this month and the last, stock value rows, and no date months ahead", async () => {
  const { rows } = await seeded();
  const [y, m] = day(0).split("-").map(Number);
  const periods = [day(0).slice(0, 7), new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7)];
  assert.deepEqual(rows.payslips.map((p) => p.period), periods);
  assert.deepEqual([...new Set(rows.monthly_stock_values.map((v) => v.period))].sort(), [...periods].sort());
  assert.ok(rows.stock_accounts.length >= 3);
  const latest = day(45);
  for (const [table, list] of Object.entries(rows)) {
    for (const row of list) {
      for (const [column, value] of Object.entries(row)) {
        if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) assert.ok(value.slice(0, 10) <= latest, `${table}.${column} ${value}`);
      }
    }
  }
});

test("the reviewer is an outsourced Operator Leader with a team in the same department", async () => {
  const { rows, problems } = await seeded();
  assert.deepEqual(problems, []);
  const [me, ...others] = rows.workers;
  assert.equal(me.position, "Operator Leader");
  assert.equal(me.is_outsource, true);
  assert.ok(others.every((w) => w.position === "Operator" && w.is_outsource === false));
  assert.ok(rows.workers.filter((w) => w.department_code === me.department_code).length >= 4);
  assert.ok(rows.outsource_issues.filter((x) => x.worker_id === me.id && x.status === "INCOMPLETE").length >= 1);
});

test("each day of the window has its quality checks and a week of the team's work behind it", async () => {
  const { rows } = await seeded();
  const me = rows.workers[0];
  const others = new Set(rows.workers.slice(1).filter((w) => w.department_code === me.department_code).map((w) => w.id));
  const worked = rows.working_hour_entries.filter((h) => others.has(h.worker_id)).map((h) => h.date);
  const made = rows.job_cards.filter((j) => others.has(j.pic1_id)).map((j) => j.completed_date);
  const attendance = new Map(rows.attendance_records.map((a) => [a.id, a]));
  assert.equal(REVIEW_DAYS, 21);
  assert.equal(CHECKS_PER_DAY, 3);
  for (let offset = 0; offset < REVIEW_DAYS; offset++) {
    const date = day(offset);
    const due = rows.qc_inspections.filter((q) => q.inspection_date === date && q.department === me.department_code && q.stage === "WIP" && q.status === "PENDING");
    assert.equal(due.length, CHECKS_PER_DAY, `quality checks on ${date}`);
    assert.ok(due.every((q) => rows.qc_inspection_items.some((i) => i.inspection_id === q.id)));
    const week = Array.from({ length: 7 }, (_, back) => day(offset - back));
    assert.ok(week.some((d) => worked.includes(d)) && week.some((d) => made.includes(d)), `team work in the week to ${date}`);
    assert.ok(worked.some((d) => d.slice(0, 7) === date.slice(0, 7) && d <= date), `hours in the month of ${date}`);
  }
  assert.equal(new Set(rows.qc_inspections.map((q) => q.inspection_no)).size, rows.qc_inspections.length);
  // Clock In stays there to try: no punch on the day of the build or after it.
  assert.ok(rows.attendance_records.filter((a) => a.employee_id === me.id).every((a) => a.date < day(0)));
  assert.ok(rows.working_hour_entries.every((h) => attendance.get(h.attendance_id)?.employee_id === h.worker_id));
  assert.equal(rows.payslips[0].period, day(0).slice(0, 7));
});

test("the reviewer's own hours and finished jobs stop before the build day", async () => {
  const { rows } = await seeded();
  const me = rows.workers[0].id;
  const hours = rows.working_hour_entries.filter((h) => h.worker_id === me);
  const cards = rows.job_cards.filter((j) => j.pic1_id === me);
  assert.ok(hours.length > 0 && cards.length > 0, "the days before the build are there");
  assert.ok(hours.every((h) => h.date < day(0)) && cards.every((j) => j.completed_date < day(0)));
});

test("there are open jobs to scan that no outsource paper covers", async () => {
  const { rows } = await seeded();
  const me = rows.workers[0];
  const covered = new Set(rows.outsource_issue_cards.map((x) => x.job_card_id));
  const free = rows.job_cards.filter((j) => j.department_code === me.department_code && j.status === "WAITING" && !covered.has(j.id));
  assert.ok(SCAN_JOBS >= 20 && free.length >= SCAN_JOBS, `${free.length} free jobs`);
});
