// Invented demo rows for the store-review copy. Nothing here is taken from the
// business: every name, number, price and order is made up.
//
// The tables are whatever the live database has grown into, so each row is cut
// to the columns that exist, and a required column this file does not name gets
// a neutral value. A table that still refuses its rows is reported, not fatal.

const ORG = "hookka";
const DAY = 86400_000;
const day = (offset) => new Date(Date.now() + 8 * 3600_000 + offset * DAY).toISOString().slice(0, 10);
const stamp = (offset) => `${day(offset)}T02:00:00.000Z`;
const n2 = (n) => String(n).padStart(2, "0");

const DEPARTMENTS = [
  ["FAB_CUT", "Fabric Cutting"], ["FAB_SEW", "Fabric Sewing"], ["FOAM", "Foam Bonding"], ["WOOD_CUT", "Wood Cutting"],
  ["FRAMING", "Framing"], ["WEBBING", "Webbing"], ["UPHOLSTERY", "Upholstery"], ["PACKING", "Packing"],
];
const CUSTOMERS = [["Sample Living Gallery", "Johor"], ["Demo Home Centre", "Penang"], ["Example Furnishing House", "Selangor"], ["Placeholder Interiors", "Melaka"]];
const PRODUCTS = [
  ["DEMO-SOFA-3S", "Demo Sofa 3 Seater", "SOFA", 120000], ["DEMO-SOFA-2S", "Demo Sofa 2 Seater", "SOFA", 90000],
  ["DEMO-BED-Q", "Demo Bedframe Queen", "BEDFRAME", 75000], ["DEMO-BED-K", "Demo Bedframe King", "BEDFRAME", 88000],
  ["DEMO-PILLOW", "Demo Cushion", "ACCESSORY", 4500],
];
const WORKERS = ["Aina Demo", "Boon Sample", "Chandra Example", "Devi Placeholder", "Farid Demo", "Gopal Sample"];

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
    for (const row of rows) {
      const full = Object.fromEntries(Object.entries(row).filter(([k]) => cols.some((c) => c.name === k)));
      for (const c of cols) if (c.required && full[c.name] === undefined) full[c.name] = filler(c);
      const names = Object.keys(full);
      try {
        await tx.savepoint((sp) =>
          // As text, typed by the column: a number, a date and a flag all arrive the same way.
          sp.unsafe(
            `INSERT INTO ${table} (${names.map((x) => `"${x}"`).join(", ")}) SELECT ${names.map((x) => `r."${x}"`).join(", ")} FROM jsonb_populate_record(NULL::${table}, $1::text::jsonb) r`,
            [JSON.stringify(full)],
          ),
        );
        counts[table] = (counts[table] ?? 0) + 1;
      } catch (err) {
        problems.push(`${table}: ${err.message}`);
        return;
      }
    }
  }

  await insert("organisations", [{ id: ORG, code: "HOOKKA", name: "Demo Furniture Works (invented data)", address: "1 Example Road, Sample Town", is_active: 1, is_default: true, org_id: ORG }]);
  await insert("departments", DEPARTMENTS.map(([code, name], i) => ({ id: `rv-dept-${i + 1}`, code, name, short_name: name, sequence: i + 1, color: "#4F7CAC", working_hours_per_day: 9, is_production: 1 })));

  const ownerId = "rv-user-office";
  await insert("users", [{ id: ownerId, email: "office@store-review.invalid", password_hash: "!", role: "SUPER_ADMIN", is_active: 0, created_at: stamp(-30), display_name: "Demo Office", org_id: ORG }]);

  const workers = [reviewerEmpNo, ...WORKERS.map((_, i) => `EMP-9${n2(i + 1)}`)].map((empNo, i) => {
    const [code] = DEPARTMENTS[i === 0 ? 6 : i % DEPARTMENTS.length];
    return {
      id: `rv-worker-${n2(i + 1)}`, emp_no: empNo, name: i === 0 ? "Store Reviewer" : WORKERS[i - 1],
      department_code: code, department_id: `rv-dept-${DEPARTMENTS.findIndex((d) => d[0] === code) + 1}`, position: "Operator",
      phone: i === 0 ? reviewerPhone : `+60 00-000 ${1000 + i}`, status: "ACTIVE", basic_salary_sen: 200000,
      working_hours_per_day: 9, working_days_per_month: 26, join_date: day(-400), nationality: "Sample", org_id: ORG, department_codes: JSON.stringify([code]),
    };
  });
  await insert("workers", workers);

  // New customers and suppliers are numbered under these two control accounts.
  await insert("chart_of_accounts", [["300-0000", "Demo Trade Debtors", "ASSET", "SDC", 0], ["400-0000", "Demo Trade Creditors", "LIABILITY", "SCC", 0], ["500-0000", "Demo Sales", "REVENUE", null, 1], ["600-0000", "Demo Cost of Goods", "COST_OF_SALES", null, 1], ["900-0000", "Demo Expenses", "EXPENSE", null, 1]]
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
  await insert("production_orders", made.map((o) => {
    const done = o.status !== "IN_PRODUCTION";
    return {
      id: `rv-po-${o.i + 1}`, po_no: `${o.no}-01`, sales_order_id: o.id, sales_order_no: o.no, company_so_id: o.no, line_no: 1, customer_name: o.c.name, customer_state: CUSTOMERS[o.i % 4][1],
      product_id: o.p.id, product_code: o.p.code, product_name: o.p.name, item_category: o.p.category, size_code: "STD", size_label: "Standard", fabric_code: "DEMO-FAB-01",
      quantity: o.quantity, status: done ? "COMPLETED" : "IN_PROGRESS", current_department: done ? "PACKING" : "UPHOLSTERY", progress: done ? 100 : 60,
      start_date: day(-10), target_end_date: day(2 + o.i), completed_date: done ? day(-2) : null, created_at: stamp(-12), updated_at: stamp(-1), org_id: ORG,
    };
  }));
  await insert("job_cards", made.flatMap((o) => DEPARTMENTS.map(([code, name], d) => {
    // Upholstery is the reviewer's department, so every step before it is done
    // and the first demo job can be completed rather than refused.
    const done = o.status !== "IN_PRODUCTION" || d < DEPARTMENTS.findIndex(([c]) => c === "UPHOLSTERY");
    return {
      id: `rv-jc-${o.i + 1}-${d + 1}`, production_order_id: `rv-po-${o.i + 1}`, department_id: `rv-dept-${d + 1}`, department_code: code, department_name: name, sequence: d + 1,
      status: done ? "COMPLETED" : "WAITING", due_date: day(d - 3), wip_qty: o.quantity, prerequisite_met: 1, est_minutes: 30, category: o.p.category,
      pic1_id: done ? `rv-worker-${n2((d % 6) + 2)}` : null, pic1_name: done ? WORKERS[d % 6] : null, completed_date: done ? day(-3) : null, org_id: ORG, updated_at: stamp(-1),
    };
  })));

  const shipped = orders.filter((o) => ["READY_TO_SHIP", "DELIVERED", "INVOICED"].includes(o.status));
  await insert("delivery_orders", shipped.map((o) => ({
    id: `rv-do-${o.i + 1}`, do_no: `DO-DEMO-${n2(o.i + 1)}`, sales_order_id: o.id, company_so: o.no, company_so_id: o.no, customer_id: o.c.id, customer_name: o.c.name,
    hub_id: `rv-hub-${(o.i % 4) + 1}`, delivery_address: o.c.company_address, delivery_date: day(1), driver_name: "Demo Driver", vehicle_no: "DEMO 1234", total_items: o.quantity,
    status: o.status === "READY_TO_SHIP" ? "DRAFT" : o.status === "DELIVERED" ? "DELIVERED" : "INVOICED", created_at: stamp(-4), updated_at: stamp(-1), org_id: ORG,
  })));
  await insert("delivery_order_items", shipped.map((o) => ({
    id: `rv-doi-${o.i + 1}`, delivery_order_id: `rv-do-${o.i + 1}`, production_order_id: `rv-po-${o.i + 1}`, po_no: `${o.no}-01`, product_code: o.p.code, product_name: o.p.name, size_label: "Standard", quantity: o.quantity, sales_order_no: o.no, org_id: ORG,
  })));
  const billed = orders.filter((o) => o.status === "INVOICED" || o.status === "DELIVERED");
  await insert("invoices", billed.map((o) => ({
    id: `rv-inv-${o.i + 1}`, invoice_no: `INV-DEMO-${n2(o.i + 1)}`, delivery_order_id: `rv-do-${o.i + 1}`, do_no: `DO-DEMO-${n2(o.i + 1)}`, sales_order_id: o.id, company_so_id: o.no,
    customer_id: o.c.id, customer_name: o.c.name, subtotal_sen: o.total, total_sen: o.total, paid_amount: 0, status: "SENT", invoice_date: day(-3), due_date: day(27), created_at: stamp(-3), updated_at: stamp(-1), org_id: ORG,
  })));
  await insert("invoice_items", billed.map((o) => ({
    id: `rv-invi-${o.i + 1}`, invoice_id: `rv-inv-${o.i + 1}`, product_code: o.p.code, product_name: o.p.name, size_label: "Standard", quantity: o.quantity, unit_price_sen: o.p.base_price_sen, total_sen: o.total, org_id: ORG,
  })));

  const suppliers = ["Sample Timber Supply", "Demo Fabric Trading", "Example Foam Industries"].map((name, i) => ({
    id: `rv-sup-${i + 1}`, code: `DEMO-S${i + 1}`, name, contact_person: "Demo Contact", phone: "+60 00-000 0000", email: `supplier${i + 1}@store-review.invalid`, payment_terms: "NET30", status: "ACTIVE", is_active: 1, org_id: ORG,
  }));
  await insert("suppliers", suppliers);
  const materials = [["DEMO-WOOD-01", "Demo Timber 2x2", "WOOD", "PCS"], ["DEMO-FAB-01", "Demo Fabric Grey", "FABRIC", "MTR"], ["DEMO-FOAM-01", "Demo Foam Sheet", "FOAM", "PCS"]];
  await insert("raw_materials", materials.map(([item_code, description, item_group, base_uom], i) => ({
    id: `rv-rm-${i + 1}`, item_code, description, item_group, base_uom, is_active: 1, balance_qty: 100 + i * 50, min_stock: 20, status: "ACTIVE", org_id: ORG, created_at: stamp(-90),
  })));
  await insert("purchase_orders", suppliers.map((s, i) => ({
    id: `rv-pur-${i + 1}`, po_no: `PO-DEMO-${n2(i + 1)}`, supplier_id: s.id, supplier_name: s.name, subtotal_sen: 250000, total_sen: 250000, status: ["SUBMITTED", "CONFIRMED", "RECEIVED"][i],
    order_date: day(-8), expected_date: day(4 + i), created_at: stamp(-8), updated_at: stamp(-1), org_id: ORG,
  })));
  await insert("purchase_order_items", materials.map(([code, name, group, unit], i) => ({
    id: `rv-puri-${i + 1}`, purchase_order_id: `rv-pur-${i + 1}`, material_code: code, material_name: name, material_category: group, quantity: 100, unit_price_sen: 2500, total_sen: 250000, received_qty: i === 2 ? 100 : 0, unit, line_no: 1, org_id: ORG,
  })));

  await insert("rack_locations", Array.from({ length: 6 }, (_, i) => ({
    id: `rv-rack-${i + 1}`, rack: `DEMO-R${i + 1}`, position: "A", status: "EMPTY", reserved: 0, org_id: ORG,
  })));
  await insert("attendance_records", workers.slice(1).flatMap((w, i) => [1, 2, 3].map((back) => ({
    id: `rv-att-${i + 1}-${back}`, employee_id: w.id, employee_name: w.name, department_code: w.department_code, date: day(-back), clock_in: "08:00", clock_out: "18:00", status: "PRESENT", working_minutes: 540, production_time_minutes: 420, efficiency_pct: 78, org_id: ORG,
  }))));
  // The reviewer's payslip, finalised so My Pay shows it and offers Print. Only the month the
  // screen calls "now" has that button, so it is dated the month the copy is built.
  await insert("payslips", [{
    id: "rv-pay-1", employee_id: workers[0].id, employee_name: workers[0].name, employee_no: reviewerEmpNo, department_code: workers[0].department_code,
    period: day(0).slice(0, 7), status: "APPROVED", basic_salary_sen: 200000, working_days: 26, allowances_sen: 15000, gross_pay_sen: 215000,
    epf_employee_sen: 23700, epf_employer_sen: 28000, socso_employee_sen: 1075, socso_employer_sen: 3760, eis_employee_sen: 430, eis_employer_sen: 430,
    total_deductions_sen: 25205, net_pay_sen: 189795, pcb_status: "ZERO_PROVEN", created_at: stamp(0), updated_at: stamp(0), org_id: ORG,
  }]);
  await insert("leave_records", [{ id: "rv-leave-1", worker_id: "rv-worker-02", worker_name: WORKERS[0], type: "ANNUAL", start_date: day(7), end_date: day(8), days: 2, status: "PENDING", reason: "Demo leave request", org_id: ORG }]);
  await insert("announcements", [{ id: "rv-ann-1", org_id: ORG, title: "Welcome to the demo factory", body: "Everything you see here is invented for app review.", is_active: true, created_by: ownerId, created_at: stamp(-1), updated_at: stamp(-1), target_type: "ALL", category: "GENERAL" }]);

  return { ownerId, counts, problems };
}
