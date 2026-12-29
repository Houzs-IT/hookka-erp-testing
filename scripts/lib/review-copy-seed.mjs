// Invented demo rows for the store-review copy. Nothing here is taken from the
// business: every name, number, price and order is made up.
//
// The tables are whatever the live database has grown into, so each row is cut
// to the columns that exist, and a required column this file does not name gets
// a neutral value. A table that still refuses its rows is reported, not fatal.

import { seedReviewLists } from "./review-copy-seed-lists.mjs";

const ORG = "hookka";
const DAY = 86400_000;
const day = (offset) => new Date(Date.now() + 8 * 3600_000 + offset * DAY).toISOString().slice(0, 10);
const stamp = (offset) => `${day(offset)}T02:00:00.000Z`;
const n2 = (n) => String(n).padStart(2, "0");

/** The review window: this many days from the day of the build have a quality check and the team's work.
 *  Kept short, so that nothing on the office screens is dated months ahead. */
export const REVIEW_DAYS = 21;
/** Departments that only the open floor jobs have a card for. */
const FLOOR_DEPARTMENTS = [["FOAM_CUTTING", "Foam Cutting"], ["FIBRE", "Fibre"]];
/** Days of work before the build, so the month the copy is built in has its days. */
const PAST_DAYS = 31;
/** Open jobs for the reviewer to scan, none with an outsource paper. A scanned one stays done until a rebuild. */
export const SCAN_JOBS = 20;
/** Pending quality checks on each day of the window: a submitted one is gone for everyone on that sign-in. */
export const CHECKS_PER_DAY = 3;
/** The reviewer leads this department; the screens of a leader show only its people. */
const TEAM_DEPT = "UPHOLSTERY";

const DEPARTMENTS = [
  ["FAB_CUT", "Fabric Cutting"], ["FAB_SEW", "Fabric Sewing"], ["FOAM", "Foam Bonding"], ["WOOD_CUT", "Wood Cutting"],
  ["FRAMING", "Framing"], ["WEBBING", "Webbing"], ["UPHOLSTERY", "Upholstery"], ["PACKING", "Packing"],
];
/** Where time away from production is booked: the Me tab asks for one of these. */
const OTHER_DEPARTMENTS = [["R_AND_D", "Research and Development"], ["REPAIR", "Repair"]];
const CUSTOMERS = [["Sample Living Gallery", "Johor"], ["Demo Home Centre", "Penang"], ["Example Furnishing House", "Selangor"], ["Placeholder Interiors", "Melaka"]];
const PRODUCTS = [
  ["DEMO-SOFA-3S", "Demo Sofa 3 Seater", "SOFA", 120000], ["DEMO-SOFA-2S", "Demo Sofa 2 Seater", "SOFA", 90000],
  ["DEMO-BED-Q", "Demo Bedframe Queen", "BEDFRAME", 75000], ["DEMO-BED-K", "Demo Bedframe King", "BEDFRAME", 88000],
  ["DEMO-PILLOW", "Demo Cushion", "ACCESSORY", 4500],
];
const WORKERS = ["Aina Demo", "Boon Sample", "Chandra Example", "Devi Placeholder", "Farid Demo", "Gopal Sample", "Hana Demo", "Ivan Sample", "Jaya Example"];

export async function seedReviewData(tx, { reviewerEmpNo, reviewerPhone }) {
  const columns = Map.groupBy(
    await tx.unsafe(`
      SELECT c.relname AS "table", a.attname AS name, y.typcategory AS kind, a.atttypid::regtype::text AS type,
             (a.attnotnull AND NOT a.atthasdef AND a.attidentity = '') AS required
        FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        JOIN pg_type y ON y.oid = a.atttypid
       WHERE c.relnamespace = 'review'::regnamespace AND c.relkind = 'r'`),
    (r) => r.table,
  );
  const counts = {};
  const problems = [];

  const filler = (c) =>
    c.kind === "N" ? 0 : c.kind === "B" ? false : c.kind === "D" ? stamp(0) : c.type.startsWith("json") ? "{}" : c.kind === "S" ? "" : null;

  async function insert(table, rows) {
    const cols = columns.get(table);
    if (!cols) {
      problems.push(`${table}: no such table`);
      return;
    }
    // Rows with the same columns go in one statement: the window below is many rows.
    const shapes = new Map();
    for (const row of rows) {
      const full = Object.fromEntries(Object.entries(row).filter(([k]) => cols.some((c) => c.name === k)));
      for (const c of cols) if (c.required && full[c.name] === undefined) full[c.name] = filler(c);
      const key = Object.keys(full).join(",");
      shapes.set(key, [...(shapes.get(key) ?? []), full]);
    }
    for (const [key, batch] of shapes) {
      const names = key.split(",");
      try {
        await tx.savepoint((sp) =>
          // As text, typed by the column: a number, a date and a flag all arrive the same way.
          sp.unsafe(
            `INSERT INTO ${table} (${names.map((x) => `"${x}"`).join(", ")}) SELECT ${names.map((x) => `r."${x}"`).join(", ")} FROM jsonb_populate_recordset(NULL::${table}, $1::text::jsonb) r`,
            [JSON.stringify(batch)],
          ),
        );
        // A row that names its own number leaves the table's counter behind it: the reviewer's next one would clash.
        if (typeof batch[0].id === "number") await tx.unsafe(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), max(id)) FROM ${table}`);
        counts[table] = (counts[table] ?? 0) + batch.length;
      } catch (err) {
        problems.push(`${table}: ${err.message}`);
        return;
      }
    }
  }

  await insert("organisations", [{ id: ORG, code: "HOOKKA", name: "Demo Furniture Works (invented data)", address: "1 Example Road, Sample Town", is_active: 1, is_default: true, org_id: ORG }]);
  await insert("departments", DEPARTMENTS.map(([code, name], i) => ({ id: `rv-dept-${i + 1}`, code, name, short_name: name, sequence: i + 1, color: "#4F7CAC", working_hours_per_day: 9, is_production: 1 })));
  await insert("departments", OTHER_DEPARTMENTS.map(([code, name], i) => ({ id: `rv-dept-other-${i + 1}`, code, name, short_name: name, sequence: DEPARTMENTS.length + i + 1, color: "#8A8680", working_hours_per_day: 9, is_production: 0 })));

  await insert("departments", FLOOR_DEPARTMENTS.map(([code, name], i) => ({ id: `rv-dept-floor-${i + 1}`, code, name, short_name: name, sequence: DEPARTMENTS.length + OTHER_DEPARTMENTS.length + i + 1, color: "#4F7CAC", working_hours_per_day: 9, is_production: 1 })));

  const ownerId = "rv-user-office";
  await insert("users", [{ id: ownerId, email: "office@store-review.invalid", password_hash: "!", role: "SUPER_ADMIN", is_active: 0, created_at: stamp(-30), display_name: "Demo Office", org_id: ORG }]);

  const workers = [reviewerEmpNo, ...WORKERS.map((_, i) => `EMP-9${n2(i + 1)}`)].map((empNo, i) => {
    // The reviewer and the last three are the team of the leader's department.
    const code = i === 0 || i > 6 ? TEAM_DEPT : DEPARTMENTS[i % DEPARTMENTS.length][0];
    return {
      id: `rv-worker-${n2(i + 1)}`, emp_no: empNo, name: i === 0 ? "Store Reviewer" : WORKERS[i - 1],
      department_code: code, department_id: `rv-dept-${DEPARTMENTS.findIndex((d) => d[0] === code) + 1}`, position: i === 0 ? "Operator Leader" : "Operator",
      // Outsource papers (the Home tile and /worker/tasks) are answered for an outsourced worker only.
      is_outsource: i === 0,
      phone: i === 0 ? reviewerPhone : `+60 00-000 ${1000 + i}`, status: "ACTIVE", basic_salary_sen: 200000,
      working_hours_per_day: 9, working_days_per_month: 26, join_date: day(-400), nationality: "Sample", org_id: ORG, department_codes: JSON.stringify([code]),
    };
  });
  await insert("workers", workers);

  // New customers and suppliers are numbered under these two control accounts.
  await insert("chart_of_accounts", [["150-0000", "Demo Capital", "EQUITY", null, 1], ["200-0000", "Demo Machinery", "ASSET", "SFA", 0], ["200-1000", "Demo Machinery Depreciation", "ASSET", "SAD", 0], ["300-0000", "Demo Trade Debtors", "ASSET", "SDC", 0], ["310-0000", "Demo Bank", "ASSET", "SBK", 1], ["530-0000", "Demo Exchange Difference", "EXPENSE", null, 1], ["400-0000", "Demo Trade Creditors", "LIABILITY", "SCC", 0], ["500-0000", "Demo Sales", "REVENUE", null, 1], ["600-0000", "Demo Cost of Goods", "COST", null, 1], ["900-0000", "Demo Expenses", "EXPENSE", null, 1]]
    .map(([code, name, type, special, postable]) => ({ code, name, type, special_account_type: special, is_postable: postable, is_active: 1, balance_sen: 0, created_at: stamp(-100), org_id: ORG })));
  const customers = CUSTOMERS.map(([name, state], i) => ({
    id: `rv-cust-${i + 1}`, code: `DEMO-C${i + 1}`, name, company_address: `${i + 1} Example Road, ${state}`, contact_name: "Demo Contact",
    phone: "+60 00-000 0000", email: `buyer${i + 1}@store-review.invalid`, credit_terms: "NET30", credit_limit_sen: 5000000, outstanding_sen: 0, is_active: 1, org_id: ORG,
  }));
  await insert("customers", customers);
  await insert("delivery_hubs", customers.map((c, i) => ({ id: `rv-hub-${i + 1}`, customer_id: c.id, code: c.code, short_name: `${c.name} Main`, state: CUSTOMERS[i][1], address: c.company_address, contact_name: "Demo Contact", phone: "+60 00-000 0000", is_default: 1, org_id: ORG })));
  const products = PRODUCTS.map(([code, name, category, price], i) => ({
    id: `rv-prod-${i + 1}`, code, name, category, base_model: code, size_code: "STD", size_label: "Standard", status: "ACTIVE",
    cost_price_sen: Math.round(price * 0.6), base_price_sen: price, price1_sen: price, production_time_minutes: 90, unit_m3: 0.8, org_id: ORG, created_at: stamp(-100),
  }));
  await insert("products", products);

  const soStatus = ["CONFIRMED", "IN_PRODUCTION", "IN_PRODUCTION", "READY_TO_SHIP", "DELIVERED", "INVOICED", "DRAFT", "CONFIRMED"];
  const orders = soStatus.map((status, i) => {
    const c = customers[i % customers.length];
    const p = products[i % products.length];
    const quantity = 1 + (i % 3);
    return { i, c, p, quantity, total: quantity * p.base_price_sen, status, id: `rv-so-${i + 1}`, no: `SO-DEMO-${n2(i + 1)}` };
  });
  await insert("sales_orders", orders.map((o) => ({
    id: o.id, company_so: o.no, company_so_id: o.no, company_so_date: day(-20 + o.i), customer_id: o.c.id, customer_name: o.c.name, customer_state: CUSTOMERS[o.i % 4][1],
    hub_id: `rv-hub-${(o.i % 4) + 1}`, hub_name: `${o.c.name} Main`, customer_po: `DEMO-PO-${n2(o.i + 1)}`, customer_po_id: `DEMO-PO-${n2(o.i + 1)}`,
    customer_delivery_date: day(5 + o.i), hookka_expected_dd: day(3 + o.i), subtotal_sen: o.total, total_sen: o.total, status: o.status, created_at: stamp(-20 + o.i), updated_at: stamp(-1), org_id: ORG,
  })));
  await insert("sales_order_items", orders.map((o) => ({
    id: `rv-soi-${o.i + 1}`, sales_order_id: o.id, line_no: 1, product_id: o.p.id, product_code: o.p.code, product_name: o.p.name, item_category: o.p.category,
    size_code: "STD", size_label: "Standard", fabric_code: "DEMO-FAB-01", quantity: o.quantity, base_price_sen: o.p.base_price_sen, unit_price_sen: o.p.base_price_sen, line_total_sen: o.total, org_id: ORG,
  })));

  const made = orders.filter((o) => !["DRAFT", "CONFIRMED"].includes(o.status));
  // Jobs with no sales order behind them: the outsource papers have their own,
  // because a scan of a job with a paper only sends it for approval.
  const loose = (key, poNo, i, done) => ({ i, key, poNo, soNo: poNo.slice(0, -3), c: customers[i % customers.length], p: products[i % 4], quantity: 1, done });
  const paperOpen = [1, 2].map((n) => loose(`p${n}`, `SO-DEMO-P${n}-01`, n - 1, false));
  const paperDone = loose("p3", "SO-DEMO-P3-01", 2, true);
  const jobs = [
    ...made.map((o) => ({ ...o, key: o.i + 1, poNo: `${o.no}-01`, soId: o.id, soNo: o.no, done: o.status !== "IN_PRODUCTION" })),
    ...paperOpen,
    paperDone,
    ...Array.from({ length: SCAN_JOBS }, (_, i) => loose(`j${n2(i + 1)}`, `SO-DEMO-J${n2(i + 1)}-01`, i, false)),
  ];
  await insert("production_orders", jobs.map((o) => ({
    id: `rv-po-${o.key}`, po_no: o.poNo, sales_order_id: o.soId ?? null, sales_order_no: o.soNo, company_so_id: o.soNo, line_no: 1, customer_name: o.c.name, customer_state: CUSTOMERS[o.i % 4][1],
    product_id: o.p.id, product_code: o.p.code, product_name: o.p.name, item_category: o.p.category, size_code: "STD", size_label: "Standard", fabric_code: "DEMO-FAB-01",
    quantity: o.quantity, status: o.done ? "COMPLETED" : "IN_PROGRESS", current_department: o.done ? "PACKING" : "UPHOLSTERY", progress: o.done ? 100 : 60,
    start_date: day(-10), target_end_date: day(2 + (o.i % 8)), completed_date: o.done ? day(-2) : null, created_at: stamp(-12), updated_at: stamp(-1), org_id: ORG,
  })));
  await insert("job_cards", jobs.flatMap((o) => DEPARTMENTS.map(([code, name], d) => {
    // Upholstery is the reviewer's department, so every step before it is done
    // and an open job can be completed rather than refused.
    const done = o.done || d < DEPARTMENTS.findIndex(([c]) => c === TEAM_DEPT);
    return {
      id: `rv-jc-${o.key}-${d + 1}`, production_order_id: `rv-po-${o.key}`, department_id: `rv-dept-${d + 1}`, department_code: code, department_name: name, sequence: d + 1,
      status: done ? "COMPLETED" : "WAITING", wip_label: `${o.p.name} frame cover`, due_date: day(d - 3), wip_qty: o.quantity, prerequisite_met: 1, est_minutes: 30, category: o.p.category,
      pic1_id: done ? `rv-worker-${n2((d % 6) + 2)}` : null, pic1_name: done ? WORKERS[d % 6] : null, completed_date: done ? day(-3) : null, org_id: ORG, updated_at: stamp(-1),
    };
  })));

  // Jobs nobody has started, so that the board of each department and the day's plan show work.
  const fresh = [0, 1, 2].map((i) => loose(`f${i + 1}`, `SO-DEMO-F0${i + 1}-01`, i, false));
  await insert("production_orders", fresh.map((o) => ({
    id: `rv-po-${o.key}`, po_no: o.poNo, sales_order_no: o.soNo, company_so_id: o.soNo, line_no: 1, customer_name: o.c.name, customer_state: CUSTOMERS[o.i % 4][1],
    product_id: o.p.id, product_code: o.p.code, product_name: o.p.name, item_category: o.p.category, size_code: "STD", size_label: "Standard", fabric_code: "DEMO-FAB-01",
    quantity: 1, status: "PENDING", current_department: "FAB_CUT", progress: 0, start_date: day(0), target_end_date: day(7 + o.i), created_at: stamp(-1), updated_at: stamp(-1), org_id: ORG,
  })));
  const floor = [...DEPARTMENTS.map(([code, name], d) => [code, name, `rv-dept-${d + 1}`]), ...FLOOR_DEPARTMENTS.map(([code, name], d) => [code, name, `rv-dept-floor-${d + 1}`])];
  await insert("job_cards", fresh.flatMap((o) => floor.map(([code, name, departmentId], d) => ({
    id: `rv-jc-${o.key}-${d + 1}`, production_order_id: `rv-po-${o.key}`, department_id: departmentId, department_code: code, department_name: name, sequence: d + 1,
    status: "WAITING", wip_label: `${o.p.name} frame cover`, due_date: day(o.i), wip_qty: 1, prerequisite_met: 1, est_minutes: 30, category: o.p.category, org_id: ORG, updated_at: stamp(-1),
  }))));

  const shipped = orders.filter((o) => ["READY_TO_SHIP", "DELIVERED", "INVOICED"].includes(o.status));
  await insert("delivery_orders", shipped.map((o) => ({
    id: `rv-do-${o.i + 1}`, do_no: `DO-DEMO-${n2(o.i + 1)}`, sales_order_id: o.id, company_so: o.no, company_so_id: o.no, customer_id: o.c.id, customer_name: o.c.name,
    hub_id: `rv-hub-${(o.i % 4) + 1}`, delivery_address: o.c.company_address, delivery_date: day(1), driver_name: "Demo Driver", vehicle_no: "DEMO 1234", total_items: o.quantity,
    status: o.status === "READY_TO_SHIP" ? "DRAFT" : o.status === "DELIVERED" ? "DELIVERED" : "INVOICED", created_at: stamp(-4), updated_at: stamp(-1), org_id: ORG,
  })));
  await insert("delivery_order_items", shipped.map((o) => ({
    id: `rv-doi-${o.i + 1}`, delivery_order_id: `rv-do-${o.i + 1}`, production_order_id: `rv-po-${o.i + 1}`, po_no: `${o.no}-01`, product_code: o.p.code, product_name: o.p.name, size_label: "Standard", quantity: o.quantity, sales_order_no: o.no, org_id: ORG,
  })));
  // The delivered order is left unbilled, so that "New Invoice" has a delivery order to bill.
  const billed = orders.filter((o) => o.status === "INVOICED");
  await insert("invoices", billed.map((o) => ({
    id: `inv-rv-${o.i + 1}`, invoice_no: `INV-DEMO-${n2(o.i + 1)}`, delivery_order_id: `rv-do-${o.i + 1}`, do_no: `DO-DEMO-${n2(o.i + 1)}`, sales_order_id: o.id, company_so_id: o.no,
    customer_id: o.c.id, customer_name: o.c.name, subtotal_sen: o.total, total_sen: o.total, paid_amount: 0, status: "SENT", invoice_date: day(-3), due_date: day(27), created_at: stamp(-3), updated_at: stamp(-1), org_id: ORG,
  })));
  await insert("invoice_items", billed.map((o) => ({
    id: `rv-invi-${o.i + 1}`, invoice_id: `inv-rv-${o.i + 1}`, product_code: o.p.code, product_name: o.p.name, size_label: "Standard", quantity: o.quantity, unit_price_sen: o.p.base_price_sen, total_sen: o.total, org_id: ORG,
  })));

  const suppliers = ["Sample Timber Supply", "Demo Fabric Trading", "Example Foam Industries"].map((name, i) => ({
    id: `rv-sup-${i + 1}`, code: `DEMO-S${i + 1}`, name, contact_person: "Demo Contact", phone: "+60 00-000 0000", email: `supplier${i + 1}@store-review.invalid`, payment_terms: "NET30", status: "ACTIVE", is_active: 1, org_id: ORG,
  }));
  await insert("suppliers", suppliers);
  const materials = [["DEMO-WOOD-01", "Demo Timber 2x2", "WOOD", "PCS"], ["DEMO-FAB-01", "Demo Fabric Grey", "S-FABR", "MTR"], ["DEMO-FOAM-01", "Demo Foam Sheet", "FOAM", "PCS"]];
  await insert("raw_materials", materials.map(([item_code, description, item_group, base_uom], i) => ({
    id: `rv-rm-${i + 1}`, item_code, description, item_group, base_uom, is_active: 1, balance_qty: 100 + i * 50, min_stock: 20, status: "ACTIVE", org_id: ORG, created_at: stamp(-90),
  })));
  await insert("purchase_orders", suppliers.map((s, i) => ({
    id: `po-rv-${i + 1}`, po_no: `PO-DEMO-${n2(i + 1)}`, supplier_id: s.id, supplier_name: s.name, subtotal_sen: 250000, total_sen: 250000, status: ["SUBMITTED", "CONFIRMED", "RECEIVED"][i],
    order_date: day(-8), expected_date: day(4 + i), created_at: stamp(-8), updated_at: stamp(-1), org_id: ORG,
  })));
  await insert("purchase_order_items", materials.map(([code, name, group, unit], i) => ({
    id: `rv-puri-${i + 1}`, purchase_order_id: `po-rv-${i + 1}`, material_code: code, material_name: name, material_category: group, quantity: 100, unit_price_sen: 2500, total_sen: 250000, received_qty: i === 2 ? 100 : 0, unit, line_no: 1, org_id: ORG,
  })));

  await insert("rack_locations", Array.from({ length: 6 }, (_, i) => ({
    id: `rv-rack-${i + 1}`, rack: `DEMO-R${i + 1}`, position: "A", status: i < 2 ? "OCCUPIED" : "EMPTY", reserved: 0, org_id: ORG,
  })));
  // The team of the leader gets its days from the review window below.
  await insert("attendance_records", workers.slice(1).filter((w) => w.department_code !== TEAM_DEPT).flatMap((w, i) => [1, 2, 3].map((back) => ({
    id: `rv-att-${i + 1}-${back}`, employee_id: w.id, employee_name: w.name, department_code: w.department_code, date: day(-back), clock_in: "08:00", clock_out: "18:00", status: "PRESENT", working_minutes: 540, production_time_minutes: 420, efficiency_pct: 78, org_id: ORG,
  }))));
  // The reviewer's payslips, finalised so My Pay shows them: the month of the build, which the
  // screen calls "now" and offers Print for, and the month before, so there is one to read
  // when the copy was built just before a new month.
  const [year, month] = day(0).split("-").map(Number);
  const lastMonth = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
  await insert("payslips", [day(0).slice(0, 7), lastMonth].map((period, i) => ({
    id: `rv-pay-${i + 1}`, employee_id: workers[0].id, employee_name: workers[0].name, employee_no: reviewerEmpNo, department_code: workers[0].department_code,
    period, status: "APPROVED", basic_salary_sen: 200000, working_days: 26, allowances_sen: 15000, gross_pay_sen: 215000,
    epf_employee_sen: 23700, epf_employer_sen: 28000, socso_employee_sen: 1075, socso_employer_sen: 3760, eis_employee_sen: 430, eis_employer_sen: 430,
    total_deductions_sen: 25205, net_pay_sen: 189795, pcb_status: "ZERO_PROVEN", created_at: stamp(0), updated_at: stamp(0), org_id: ORG,
  })));
  await insert("leave_records", [{ id: "rv-leave-1", worker_id: "rv-worker-02", worker_name: WORKERS[0], type: "ANNUAL", start_date: day(7), end_date: day(8), days: 2, status: "PENDING", reason: "Demo leave request", org_id: ORG }]);
  await insert("announcements", [{ id: "rv-ann-1", org_id: ORG, title: "Welcome to the demo factory", body: "Everything you see here is invented for app review.", is_active: true, created_by: ownerId, created_at: stamp(-1), updated_at: stamp(-1), target_type: "ALL", category: "GENERAL" }]);

  // ---- The review window: what the screens read for "today" is there on each of its days. ----
  const sunday = (offset) => new Date(`${day(offset)}T00:00:00Z`).getUTCDay() === 0;
  const offsets = Array.from({ length: PAST_DAYS + REVIEW_DAYS }, (_, i) => i - PAST_DAYS);
  // Sundays off, except the 1st of a month, so a month never opens empty.
  const workDays = offsets.filter((o) => !sunday(o) || day(o).endsWith("-01"));
  const team = workers.filter((w) => w.department_code === TEAM_DEPT);
  const teamDept = `rv-dept-${DEPARTMENTS.findIndex(([c]) => c === TEAM_DEPT) + 1}`;
  const madeOn = workDays.map((offset, i) => ({ offset, key: offset + PAST_DAYS, p: products[i % 2 ? 2 : 0] }));
  await insert("production_orders", madeOn.map(({ offset, key, p }) => ({
    id: `rv-wpo-${key}`, po_no: `SO-DEMO-W${n2(key + 1)}-01`, line_no: 1, customer_name: customers[key % customers.length].name, product_id: p.id, product_code: p.code, product_name: p.name,
    item_category: p.category, size_code: "STD", size_label: "Standard", quantity: 1, status: "COMPLETED", current_department: "PACKING", progress: 100, is_stock: false,
    start_date: day(offset - 2), target_end_date: day(offset), completed_date: day(offset), created_at: stamp(Math.min(offset, 0)), updated_at: stamp(Math.min(offset, 0)), org_id: ORG,
  })));
  // The reviewer's own figures stop the day before the build: from then on they
  // come from what the reviewer does, and no day counts before it has happened.
  const onRecord = (w, offset) => w.id !== workers[0].id || offset < 0;
  await insert("job_cards", madeOn.flatMap(({ offset, key, p }) => team.map((w, t) => ({
    id: `rv-wjc-${key}-${t + 1}`, production_order_id: `rv-wpo-${key}`, department_id: teamDept, department_code: TEAM_DEPT, department_name: "Upholstery", sequence: t + 1,
    wip_key: `DEMO-PART-${t + 1}`, wip_label: `Demo part ${t + 1}`, status: "COMPLETED", due_date: day(offset), completed_date: day(offset), wip_qty: 1, prerequisite_met: 1,
    est_minutes: 390 + ((key + t * 7) % 9) * 10, category: p.category, pic1_id: w.id, pic1_name: w.name, org_id: ORG, updated_at: stamp(Math.min(offset, 0)),
  })).filter((_, t) => onRecord(team[t], offset))));
  // Hour entries hang off an attendance row. Punches stop before the build day: a row
  // without a clock-in counts as not in.
  const teamDays = madeOn.flatMap(({ offset, key, p }) => team.map((w, t) => ({ offset, p, w, attendance: `rv-watt-${key}-${t + 1}`, hours: `rv-whe-${key}-${t + 1}` })))
    .filter(({ w, offset }) => onRecord(w, offset));
  await insert("attendance_records", teamDays.map(({ offset, w, attendance }) => ({
    id: attendance, employee_id: w.id, employee_name: w.name, department_code: TEAM_DEPT, date: day(offset), status: "PRESENT",
    ...(offset < 0 ? { clock_in: "08:00", clock_out: "18:00", working_minutes: 540 } : {}), org_id: ORG,
  })));
  await insert("working_hour_entries", teamDays.map(({ offset, p, w, attendance, hours }) => ({
    id: hours, attendance_id: attendance, worker_id: w.id, date: day(offset), department_code: TEAM_DEPT, category: p.category, hours: 9, org_id: ORG,
    created_at: stamp(Math.min(offset, 0)), updated_at: stamp(Math.min(offset, 0)),
  })));

  // The phone asks for the checks of its own department dated today, so each day of the window has some.
  const checks = Array.from({ length: REVIEW_DAYS * CHECKS_PER_DAY }, (_, i) => ({ offset: Math.floor(i / CHECKS_PER_DAY), id: `rv-qc-${i + 1}`, no: `QC-DEMO-${n2(i + 1)}`, slot: i % CHECKS_PER_DAY }));
  await insert("qc_inspections", checks.map(({ offset, id, no, slot }) => ({
    id, inspection_no: no, stage: "WIP", department: TEAM_DEPT, item_category: "SOFA", status: "PENDING", inspection_date: day(offset),
    scheduled_slot_at: `${day(offset)}T${n2(3 + slot * 2)}:00:00.000Z`, trigger_type: "SCHEDULED", created_at: stamp(0), org_id: ORG,
  })));
  await insert("qc_inspection_items", checks.flatMap(({ id }) => [["Demo: seams are straight", "No loose thread along the seam", "MINOR"], ["Demo: cover is tight", "No crease on the seat", "MAJOR"], ["Demo: legs are fixed", "No movement when pushed", "CRITICAL"]]
    .map(([item_name, criteria, severity], n) => ({ id: `${id}-${n + 1}`, inspection_id: id, sequence: n + 1, item_name, criteria, severity, is_mandatory: 1, org_id: ORG }))));

  // Outsource papers: two still to do on open jobs, one finished.
  const paper = (n, order, status, issued) => ({
    id: `rv-issue-${n}`, org_id: ORG, worker_id: workers[0].id, emp_no: reviewerEmpNo, worker_name: workers[0].name, item_key: `rv-item-${n}`, qr_raw: `rv-item-${n}`,
    production_order_id: `rv-po-${order.key}`, po_no: order.poNo, product_code: order.p.code, product_name: order.p.name, item_label: order.p.name, department_code: TEAM_DEPT,
    status, issued_at: stamp(issued), issued_by: "Demo Office", completed_at: status === "COMPLETED" ? stamp(-1) : null,
  });
  const papers = [paper(1, paperOpen[0], "INCOMPLETE", -2), paper(2, paperOpen[1], "INCOMPLETE", -1), paper(3, paperDone, "COMPLETED", -6)];
  await insert("outsource_issues", papers);
  const card = DEPARTMENTS.findIndex(([c]) => c === TEAM_DEPT) + 1;
  await insert("outsource_issue_cards", papers.map((x) => ({ issue_id: x.id, job_card_id: `rv-jc-${x.production_order_id.slice("rv-po-".length)}-${card}`, org_id: ORG })));

  // Standard Times on the Me tab and material planning (MRP) are read from the active bills of materials.
  await insert("bom_templates", products.slice(0, 4).map((p, i) => ({
    id: `rv-bom-${i + 1}`, product_code: p.code, base_model: p.code, category: p.category, version: "1", version_status: "ACTIVE", effective_from: day(-100), org_id: ORG,
    wip_components: JSON.stringify([{ wipCode: `DEMO-WIP-${i + 1}`, wipLabel: `${p.name} frame cover`, quantity: 1, processes: [{ deptCode: TEAM_DEPT, minutes: 40 + i * 5 }], materials: materials.slice(0, 2).map(([code, name, , unit], n) => ({ code, name, unit, qty: 4 + n * 2 })) }]),
  })));

  await seedReviewLists({ insert, day, stamp, ORG, ownerId, customers, products, suppliers, orders });

  return { ownerId, counts, problems };
}
