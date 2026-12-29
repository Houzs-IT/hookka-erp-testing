// Invented rows for the office lists and the accounting reports of the
// store-review copy, so that no menu entry opens on an empty screen. Called by
// review-copy-seed.mjs, which explains how rows are cut to the live columns.
import { computeRowHash } from "../../src/api/lib/journal-hash.ts";

// Month `back` months before this one, as a date: its 5th, or today when that is still ahead.
const monthDay = (today, back) => {
  const [y, m] = today.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1 - back, 5)).toISOString().slice(0, 10);
  return date < today ? date : today;
};

export async function seedReviewLists({ insert, day, stamp, ORG, ownerId, customers, products, suppliers, orders }) {
  const [c1, c2] = customers;
  const [sofa] = products;
  const [s1, , s3] = suppliers;
  const base = { org_id: ORG };
  const at = { created_at: stamp(-3), updated_at: stamp(-1) };

  await insert("email_addresses", [{ id: "rv-mailbox-1", address: "store.reviewer@hookka.com", label: "Demo mailbox", assigned_user_name: "Store Reviewer", active: 1, created_at: stamp(-30), ...base }]);

  // A new purchase order or invoice offers only what a supplier has a price for.
  await insert("supplier_material_bindings", [["DEMO-WOOD-01", "Demo Timber 2x2"], ["DEMO-FAB-01", "Demo Fabric Grey"], ["DEMO-FOAM-01", "Demo Foam Sheet"]].map(([material_code, material_name], i) => ({
    id: `rv-bind-${i + 1}`, supplier_id: suppliers[i].id, material_code, material_name, supplier_sku: material_code, unit_price: 2500, currency: "MYR", lead_time_days: 7, moq: 1, price_valid_from: day(-90), is_main_supplier: 1, ...base,
  })));
  await insert("service_cases", [["1", "OPEN", "Demo: one leg is loose"], ["2", "IN_PROGRESS", "Demo: fabric has a pull"]].map(([n, status, issue_description], i) => ({
    id: `rv-case-${n}`, case_no: `SC-DEMO-0${n}`, source_type: "SO", source_id: orders[4 + i].id, source_no: orders[4 + i].no, customer_id: orders[4 + i].c.id, customer_name: orders[4 + i].c.name,
    issue_description, issue_photos: "[]", root_cause_category: "PRODUCTION", prevention_status: "PENDING", status, action_log: "[]", affected_product_ids: "[]", created_by: ownerId, created_by_name: "Demo Office", ...at, ...base,
  })));
  await insert("service_orders", [{ id: "rv-svo-1", service_order_no: "SV-DEMO-01", source_type: "SO", source_id: orders[4].id, source_no: orders[4].no, customer_id: orders[4].c.id, customer_name: orders[4].c.name, mode: "REPAIR", status: "OPEN", case_id: "rv-case-1", created_by: ownerId, created_by_name: "Demo Office", created_at: stamp(-2), notes: "Invented repair order.", hub_id: "rv-hub-1", ...base }]);
  await insert("service_order_lines", [{ id: "rv-svol-1", service_order_id: "rv-svo-1", product_id: orders[4].p.id, product_code: orders[4].p.code, product_name: orders[4].p.name, qty: 1, issue_summary: "Demo: one leg is loose", ...base }]);

  // The phone's Service Orders list opens on SV orders, which are sales orders marked as service.
  await insert("sales_orders", [{ id: "rv-sv-1", company_so: "SV-DEMO-01", company_so_id: "SV-DEMO-01", company_so_date: day(-2), customer_id: c2.id, customer_name: c2.name, customer_state: "Penang", hub_id: "rv-hub-2", hub_name: `${c2.name} Main`, customer_delivery_date: day(6), hookka_expected_dd: day(4), subtotal_sen: 0, total_sen: 0, status: "CONFIRMED", is_service_order: true, created_at: stamp(-2), updated_at: stamp(-1), ...base }]);
  await insert("sales_order_items", [{ id: "rv-svi-1", sales_order_id: "rv-sv-1", line_no: 1, product_id: sofa.id, product_code: sofa.code, product_name: sofa.name, item_category: sofa.category, size_code: "STD", size_label: "Standard", fabric_code: "DEMO-FAB-01", quantity: 1, base_price_sen: 0, unit_price_sen: 0, line_total_sen: 0, ...base }]);

  // Two racks hold something, so that the warehouse is not a wall of empty ones.
  await insert("rack_items", [1, 2].map((n) => ({ id: n, rack_location_id: `rv-rack-${n}`, production_order_id: `rv-po-${n === 1 ? 4 : 5}`, product_code: orders[n + 2].p.code, product_name: orders[n + 2].p.name, size_label: "Standard", customer_name: orders[n + 2].c.name, qty: 1, stocked_in_date: day(-2), ...base })));

  // Stock Value makes a month's rows from these accounts, and carries each closing value into the next month.
  const stockAccounts = [["330-1000", "Demo Raw Materials", "RAW_MATERIAL", 1800000], ["330-2000", "Demo Work in Progress", "WIP", 650000], ["330-3000", "Demo Finished Goods", "FG", 1200000]];
  await insert("stock_accounts", stockAccounts.map(([code, description, category]) => ({ code, description, category, ...base })));
  const thisMonth = day(0).slice(0, 7);
  const before = monthDay(day(0), 1).slice(0, 7);
  await insert("monthly_stock_values", [[before, "POSTED", 0], [thisMonth, "DRAFT", 1]].flatMap(([period, status, m]) => stockAccounts.map(([code, description, , value], i) => {
    const opening = value + m * 50000;
    return { id: `rv-msv-${period}-${i + 1}`, period, account_code: code, account_description: description, opening_value: opening, purchases_value: 300000, consumption_value: 250000, closing_value: opening + 50000, status, posted_date: status === "POSTED" ? day(-1) : null, posted_by: status === "POSTED" ? "Demo Office" : null, ...base };
  })));

  await insert("sales_leads", [["1", "NEW", "Demo Studio Lee"], ["2", "QUOTED", "Sample Hotel Fitout"], ["3", "NEGOTIATING", "Example Cafe Chain"]].map(([n, stage, name]) => ({
    id: `rv-lead-${n}`, name, company: name, phone: "+60 00-000 0000", source: "Demo walk-in", stage, est_value_sen: Number(n) * 500000, notes: "Invented enquiry.", created_by: ownerId, ...at, ...base,
  })));

  // The phone tells a goods receipt and a purchase invoice from a purchase order by the start of the id.
  await insert("grns", [{ id: "grn-rv-1", grn_number: "GRN-DEMO-01", po_id: "po-rv-3", po_number: "PO-DEMO-03", supplier_id: s3.id, supplier_name: s3.name, receive_date: day(-2), received_by: "Demo Office", total_amount: 250000, qc_status: "PASSED", status: "POSTED", currency: "MYR", exchange_rate: 1, ...base }]);
  await insert("grn_items", [{ id: 1, grn_id: "grn-rv-1", po_item_index: 0, material_code: "DEMO-FOAM-01", material_name: "Demo Foam Sheet", ordered_qty: 100, received_qty: 100, accepted_qty: 100, rejected_qty: 0, unit_price: 2500, invoiced_qty: 100, po_id: "po-rv-3", po_item_id: "rv-puri-3", ...base }]);
  await insert("purchase_invoices", [{ id: "pi-rv-1", pi_no: "PI-DEMO-01", purchase_order_id: "po-rv-3", po_ref: "PO-DEMO-03", grn_id: "grn-rv-1", supplier_id: s3.id, supplier_name: s3.name, invoice_date: day(-1), due_date: day(29), amount_sen: 250000, subtotal_sen: 250000, paid_amount_sen: 0, status: "CONFIRMED", currency: "MYR", fx_rate: 1, ...at, ...base }]);
  await insert("purchase_invoice_items", [{ id: "rv-pii-1", pi_id: "pi-rv-1", material_code: "DEMO-FOAM-01", material_name: "Demo Foam Sheet", qty: 100, unit_price_sen: 2500, line_total_sen: 250000, line_type: "STOCKED", grn_item_id: 1, po_item_id: "rv-puri-3", po_id: "po-rv-3", uom: "PCS", ...at }]);
  await insert("purchase_returns", [{ id: "rv-pret-1", return_no: "PRT-DEMO-01", purchase_invoice_id: "pi-rv-1", pi_no: "PI-DEMO-01", supplier_id: s3.id, supplier_name: s3.name, status: "OPEN", reason: "Demo: one torn sheet", returned_at: stamp(-1), created_by: "Demo Office", ...at, ...base }]);
  await insert("purchase_return_items", [{ id: "rv-preti-1", purchase_return_id: "rv-pret-1", purchase_invoice_item_id: "rv-pii-1", material_code: "DEMO-FOAM-01", material_name: "Demo Foam Sheet", quantity: 1, unit_cost_sen: 2500, line_total_sen: 2500, problem: "Torn" }]);
  await insert("delivery_returns", [{ id: "rv-dret-1", return_no: "DR-DEMO-01", delivery_order_id: "rv-do-5", do_no: "DO-DEMO-05", sales_order_id: orders[4].id, company_so_id: orders[4].no, customer_id: orders[4].c.id, customer_name: orders[4].c.name, status: "OPEN", reason: "Demo: wrong colour", returned_at: stamp(-1), ...at, ...base }]);
  await insert("delivery_return_items", [{ id: "rv-dreti-1", delivery_return_id: "rv-dret-1", po_no: `${orders[4].no}-01`, product_code: orders[4].p.code, product_name: orders[4].p.name, quantity: 1, problem: "Wrong colour", size_label: "Standard", sales_order_no: orders[4].no, item_category: orders[4].p.category }]);

  await insert("consignment_orders", [{ id: "rv-co-1", customer_id: c1.id, customer_name: c1.name, customer_state: "Johor", hub_id: "rv-hub-1", hub_name: `${c1.name} Main`, company_co: "CO-DEMO-01", company_co_id: "CO-DEMO-01", company_co_date: day(-5), customer_delivery_date: day(9), hookka_expected_dd: day(7), subtotal_sen: sofa.base_price_sen, total_sen: sofa.base_price_sen, status: "CONFIRMED", ...at, ...base }]);
  await insert("consignment_order_items", [{ id: "rv-coi-1", consignment_order_id: "rv-co-1", line_no: 1, product_id: sofa.id, product_code: sofa.code, product_name: sofa.name, item_category: sofa.category, size_code: "STD", size_label: "Standard", quantity: 1, base_price_sen: sofa.base_price_sen, unit_price_sen: sofa.base_price_sen, line_total_sen: sofa.base_price_sen, ...base }]);
  await insert("consignment_notes", [{ id: "rv-cn-1", note_number: "CN-DEMO-01", type: "OUT", customer_id: c1.id, customer_name: c1.name, hub_id: "rv-hub-1", branch_name: `${c1.name} Main`, sent_date: day(-20), status: "PARTIALLY_SOLD", total_value: sofa.base_price_sen * 2, consignment_order_id: "rv-co-1", ...base }]);
  await insert("consignment_items", [["1", "AT_BRANCH", null], ["2", "RETURNED", day(-2)]].map(([n, status, returned_date]) => ({ id: `rv-cni-${n}`, consignment_note_id: "rv-cn-1", product_id: sofa.id, product_name: sofa.name, product_code: sofa.code, quantity: 1, unit_price: sofa.base_price_sen, status, returned_date, ...base })));

  await insert("drivers", [{ id: "rv-3pl-1", name: "Demo Transport Co", phone: "+60 00-000 0000", contact_person: "Demo Contact", vehicle_no: "DEMO 1234", vehicle_type: "3 ton lorry", capacity_m3: 15, rate_per_trip_sen: 45000, rate_per_extra_drop_sen: 5000, status: "ACTIVE", ...at, ...base }]);
  await insert("rd_team_members", [{ id: "rv-rdm-1", name: "Demo Designer", employment_type: "FULL_TIME", hourly_rate_sen: 1500, monthly_fixed_cost_sen: 0, active: true, ...at, ...base }]);
  await insert("rd_projects", [{ id: "rv-rd-1", code: "RD-DEMO-01", name: "Demo sofa arm redesign", description: "Invented project.", project_type: "DEVELOPMENT", product_category: "SOFA", current_stage: "DESIGN", status: "ACTIVE", target_launch_date: day(20), assigned_team: '["Demo Designer"]', milestones: "[]", production_bom: "[]", material_issuances: "[]", labour_logs: "[]", total_budget: 500000, actual_cost: 0, created_date: day(-20), ...base }]);
  await insert("fabric_trackings", [{ id: "rv-fab-1", fabric_code: "DEMO-FAB-01", fabric_description: "Demo Fabric Grey", fabric_category: "S-FABR", price_tier: "PRICE_1", sofa_price_tier: "PRICE_1", bedframe_price_tier: "PRICE_1", price: 1200, soh: 150, po_outstanding: 100, reorder_point: 20, supplier: "Demo Fabric Trading", lead_time_days: 7, ...base }]);
  await insert("sofa_combo_rules", [{ id: "rv-combo-1", base_model: "DEMO-SOFA", component_sizes: '["2S","3S"]', fabric_tier: "ANY", prices_by_height: '{"24":190000}', effective_from: day(-30), notes: "Invented combo.", created_at: stamp(-30) }]);
  await insert("component_bom_lines", [{ id: "rv-kit-1", parent_code: "DEMO-WOOD-01", parent_name: "Demo Timber 2x2", child_code: "DEMO-FOAM-01", child_name: "Demo Foam Sheet", qty_per: 2, waste_pct: 0, created_at: stamp(-30), ...base }]);
  await insert("equipment", [{ id: "rv-eq-1", code: "EQ-DEMO-01", name: "Demo staple gun", department: "UPHOLSTERY", type: "TOOL", status: "OPERATIONAL", last_maintenance_date: day(-20), next_maintenance_date: day(14), maintenance_cycle_days: 34, ...at, ...base }]);

  await insert("credit_notes", [{ id: "rv-crn-1", note_number: "CRN-DEMO-01", invoice_id: "inv-rv-6", invoice_number: "INV-DEMO-06", customer_id: orders[5].c.id, customer_name: orders[5].c.name, date: day(-1), reason: "DAMAGE", reason_detail: "Demo scratch", total_amount: 5000, status: "DRAFT", items: "[]", ...base }]);
  await insert("debit_notes", [{ id: "rv-dbn-1", note_number: "DBN-DEMO-01", invoice_id: "inv-rv-6", invoice_number: "INV-DEMO-06", customer_id: c2.id, customer_name: c2.name, date: day(-1), reason: "ADDITIONAL_CHARGE", reason_detail: "Demo delivery fee", total_amount: 5000, status: "DRAFT", items: "[]", ...base }]);
  await insert("fixed_assets", [{ id: "rv-asset-1", name: "Demo sewing machine", asset_account: "200-0000", accum_account: "200-1000", expense_account: "900-0000", purchase_date: monthDay(day(0), 3), cost_sen: 600000, residual_sen: 0, useful_life_months: 60, opening_accum_sen: 0, ...at }]);
  await insert("official_receipts", [{ id: "rv-or-1", or_no: "OR-DEMO-01", date: day(0), received_from: "Demo scrap buyer", description: "Demo offcuts sold", pay_to: "310-0000", total_sen: 20000, status: "POSTED", created_by: ownerId, ...at }]);
  await insert("payment_vouchers", [{ id: "rv-pv-1", pv_no: "PV-DEMO-01", date: day(0), payee: s1.name, description: "Demo deposit", pay_from: "310-0000", total_sen: 30000, status: "DRAFT", approval_state: "DRAFT", created_by: ownerId, ...at }]);
  await insert("payment_voucher_lines", [{ id: "rv-pvl-1", voucher_id: "rv-pv-1", account_code: "900-0000", description: "Demo deposit", amount_sen: 30000, line_order: 1 }]);
  await insert("journal_entries", [{ id: "rv-je-1", entry_no: "JE-DEMO-01", date: day(0), description: "Demo accrual", status: "POSTED", created_by: ownerId, created_at: stamp(0), ...base }]);
  await insert("journal_lines", [["900-0000", 15000, 0], ["150-0000", 0, 15000]].map(([account_code, debit_sen, credit_sen], i) => ({ id: i + 1, journal_entry_id: "rv-je-1", line_order: i + 1, account_code, debit_sen, credit_sen, description: "Demo accrual", ...base })));

  // ---- The ledger the reports read: three closed months and this one, in balance. ----
  const today = day(0);
  const events = [["opening", "rv-open", monthDay(today, 3), [["310-0000", "150-0000", 8000000], ["200-0000", "310-0000", 600000]]]];
  for (const back of [3, 2, 1]) {
    const date = monthDay(today, back);
    const sales = 3600000 + (3 - back) * 300000;
    events.push(
      ["invoice", `rv-hist-sale-${back}`, date, [["300-0000", "500-0000", sales]]],
      ["payment", `rv-hist-rcpt-${back}`, date, [["310-0000", "300-0000", sales]]],
      ["purchase_invoice", `rv-hist-buy-${back}`, date, [["600-0000", "400-0000", Math.round(sales * 0.55)]]],
      ["supplier_payment", `rv-hist-paid-${back}`, date, [["400-0000", "310-0000", Math.round(sales * 0.55)]]],
      ["manual", `rv-hist-exp-${back}`, date, [["900-0000", "310-0000", 850000]]],
    );
  }
  for (const o of orders.filter((x) => x.status === "INVOICED")) events.push(["invoice", `inv-rv-${o.i + 1}`, day(-3), [["300-0000", "500-0000", o.total]]]);
  events.push(
    ["purchase_invoice", "pi-rv-1", day(-1), [["600-0000", "400-0000", 250000]]],
    ["official_receipt", "rv-or-1", today, [["310-0000", "500-0000", 20000]]],
    ["manual", "rv-je-1", today, [["900-0000", "150-0000", 15000]]],
  );
  events.sort((a, b) => a[2].localeCompare(b[2]));
  const ledger = [];
  let prev = "";
  for (const [sourceType, sourceId, date, pairs] of events) {
    const legs = pairs.flatMap(([debit, credit, sen]) => [[debit, sen, 0], [credit, 0, sen]]);
    for (const [i, [accountCode, debitSen, creditSen]] of legs.entries()) {
      const row_hash = await computeRowHash(prev, { legNo: i + 1, accountCode, debitSen, creditSen, sourceType, sourceId });
      ledger.push({
        id: `rv-gl-${String(ledger.length + 1).padStart(3, "0")}`, posted_at: `${date}T02:00:00.000Z`, source_type: sourceType, source_id: sourceId, leg_no: i + 1,
        account_code: accountCode, debit_sen: debitSen, credit_sen: creditSen, description: "Invented demo posting", prev_hash: prev, row_hash, actor_user_id: ownerId, hidden: 0, ...base,
      });
      prev = row_hash;
    }
  }
  await insert("ledger_journal_entries", ledger);
}
