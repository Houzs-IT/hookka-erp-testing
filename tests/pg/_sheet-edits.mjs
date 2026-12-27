// Every change a department sheet shows, one statement or a few each, with invented values.
// `within` narrows which orders are picked (a large factory has mostly finished ones).
let seedNo = 11;
export const startAt = (seed) => void (seedNo = seed);
export const rnd = (n) => (seedNo = (seedNo * 48271) % 2147483647) % n;
export const pick = (list) => list[rnd(list.length)];

export function sheetEdits(within = "") {
  const orders = within && ` AND ${within}`;
  const cards = within && ` AND production_order_id IN (SELECT id FROM production_orders WHERE ${within})`;
  const card = (where = "TRUE") => `(SELECT id FROM job_cards WHERE ${where}${cards} ORDER BY md5(id || '${rnd(1e6)}') LIMIT 1)`;
  const order = (where = "TRUE") => `(SELECT id FROM production_orders WHERE ${where}${orders} ORDER BY md5(id || '${rnd(1e6)}') LIMIT 1)`;
  const SOFA = "item_category = 'SOFA'";
  const n = () => rnd(1e6);
  return {
    "a scan finishes a card": () => `UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-12-2${rnd(9)}', pic1_name = 'W${n()}' WHERE id = ${card()}`,
    "a card is opened again": () => `UPDATE job_cards SET status = 'WAITING', completed_date = NULL, pic1_name = NULL WHERE id = ${card("status = 'COMPLETED'")}`,
    "one piece is scanned": () => `INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name, completed_at, org_id) VALUES (${card()}, ${1000 + n()}, 'w1', 'W', '2026-12-20T05:00:00.000Z', 'hookka')`,
    "a piece is taken back": () => "DELETE FROM piece_pics WHERE id = (SELECT MAX(id) FROM piece_pics)",
    "a card gets another date": () => `UPDATE job_cards SET due_date = '2026-12-${10 + rnd(20)}' WHERE id = ${card()}`,
    "a card is marked Sent": () => `UPDATE job_cards SET distributed_at = '2026-12-20 10:00:${10 + rnd(49)}' WHERE id = ${card()}`,
    "an order gets another date": () => `UPDATE production_orders SET target_end_date = '2026-12-${10 + rnd(20)}' WHERE id = ${order()}`,
    "a sofa of a set gets another special": () => `UPDATE production_orders SET special_order = 'Special ${n()}' WHERE id = ${order(SOFA)}`,
    "a sofa of a set gets another fabric": () => `UPDATE production_orders SET fabric_code = 'PC${n()}' WHERE id = ${order(SOFA)}`,
    "a sofa of a set gets another size": () => `UPDATE production_orders SET size_label = '${pick(["24", "30"])}', quantity = ${1 + rnd(3)} WHERE id = ${order(SOFA)}`,
    "the customer's dates and numbers change": () => `UPDATE sales_orders SET customer_delivery_date = '2027-01-${10 + rnd(20)}', customer_so_id = 'CS${n()}', reference = 'R${n()}' WHERE id = (SELECT sales_order_id FROM production_orders WHERE id = ${order("sales_order_id <> ''")})`,
    "a sales order is put on hold": () => `UPDATE sales_orders SET hold_reason = 'Wait ${n()}', held_by = 'Office', held_at = '2026-12-20T05:00' WHERE id = (SELECT sales_order_id FROM production_orders WHERE id = ${order("sales_order_id <> ''")})`,
    "a consignment order changes": () => `UPDATE consignment_orders SET hold_reason = 'Wait ${n()}', customer_co_id = 'CO${n()}' WHERE id = (SELECT MIN(id) FROM consignment_orders)`,
    "an order is finished": () => `UPDATE production_orders SET status = 'COMPLETED', completed_date = '2026-12-20' WHERE id = ${order("status = 'PENDING'")}`,
    "an order is opened again": () => `UPDATE production_orders SET status = 'IN_PROGRESS' WHERE id = ${order("status <> 'PENDING'")}`,
    "an order is cancelled": () => `UPDATE production_orders SET status = 'CANCELLED' WHERE id = ${order()}`,
    "a card is removed": () => `DELETE FROM job_cards WHERE id = ${card()}`,
    "an order is removed": () => `WITH gone AS (DELETE FROM production_orders WHERE id = ${order()} RETURNING id) DELETE FROM job_cards WHERE production_order_id IN (SELECT id FROM gone)`,
    "a sofa moves to another set": () => `UPDATE production_orders SET (sales_order_id, consignment_order_id, company_so_id, company_co_id) = (SELECT sales_order_id, consignment_order_id, company_so_id, company_co_id FROM production_orders WHERE id = ${order(SOFA)}) WHERE id = ${order(SOFA)}`,
    "a BOM changes": () => `UPDATE bom_templates SET wip_components = regexp_replace(wip_components, '"qty":[0-9.]+', '"qty":${1 + rnd(4)}.${100 + rnd(900)}', 'g') WHERE product_code IN (SELECT product_code FROM production_orders WHERE ${SOFA})`,
    "a lead time changes": () => `INSERT INTO production_lead_times_history (id, category, dept_code, days, effective_from, created_at) VALUES ('l${n()}-${n()}', '${pick(["SOFA", "BEDFRAME"])}', '${pick(["FAB_CUT", "FAB_SEW", "PACKING"])}', ${1 + rnd(9)}, '2026-12-2${rnd(6)}', '2026-12-2${rnd(6)}')`,
    "a piece of dead stock finishes a card": () => {
      const id = `u${n()}`;
      return `INSERT INTO spare_wip (id, org_id, spare_key, wip_code, created_at, updated_at) VALUES ('s${id}', 'hookka', 'k${id}', 'Dead ${id}', '2026-12-20', '2026-12-20');
        INSERT INTO spare_wip_uses (id, org_id, spare_id, wip_code, dept_code, qty, sales_order_id, po_id, target_card_id, target_label, active, created_at)
          SELECT '${id}', 'hookka', 's${id}', 'Dead ${id}', department_code, 1, 'x', production_order_id, id, 'x', 1, '2026-12-20' FROM job_cards WHERE id = ${card()};
        INSERT INTO spare_wip_use_cards (use_id, job_card_id, active, prior_status) SELECT id, target_card_id, 1, 'WAITING' FROM spare_wip_uses WHERE id = '${id}'`;
    },
    "a piece of dead stock is taken back": () => "UPDATE spare_wip_use_cards SET active = 0 WHERE use_id = (SELECT MIN(use_id) FROM spare_wip_use_cards WHERE active = 1)",
    "the maker of a dead stock piece becomes known": () => `INSERT INTO spare_wip_moves (id, org_id, spare_id, kind, qty, adjustment_id, created_at) SELECT 'in' || id || '${n()}', 'hookka', spare_id, 'IN', 1, 'adj1', '2026-12-19' FROM spare_wip_uses;
        INSERT INTO spare_wip_moves (id, org_id, spare_id, kind, qty, use_id, created_at) SELECT 'out' || id || '${n()}', 'hookka', spare_id, 'USE', -1, id, '2026-12-20' FROM spare_wip_uses;
        INSERT INTO work_order_cards (work_order_id, job_card_id, line_no, production_order_id, is_stock, qty, added_status, adjustment_id) VALUES ('wo${n()}', ${card("status = 'COMPLETED'")}, 1, 'x', 1, 1, 'WAITING', 'adj1')`,
    "a finished order becomes dead stock": () => `INSERT INTO dead_stock_orders (po_id, org_id, product_code, in_adjustment_id, created_at) SELECT id, 'hookka', product_code, 'a', '2026-12-2${rnd(9)}' FROM production_orders WHERE id = ${order()} ON CONFLICT DO NOTHING`,
    "dead stock is given out": () => `INSERT INTO stock_allocations (id, action, direction, quantity, product_code, sales_order_id, source_po_id, occurred_at, created_at) SELECT 'al${n()}', 'ALLOCATE', -1, 1, product_code, 'x', po_id, '2026-12-1${rnd(9)}', '2026-12-10' FROM dead_stock_orders LIMIT 1;
        UPDATE dead_stock_orders SET in_use = 1`,
    "a card gets a rack": () => `UPDATE job_cards SET racking_number = 'R${n()}' WHERE id = ${card()}`,
    "a finished order is put on a rack": () => `UPDATE production_orders SET racking_number = 'R${n()}', stocked_in = 1 WHERE id = ${order()}`,
    "a card goes to an outside sewer": () => `UPDATE job_cards SET pic1_id = 'out${n()}', pic1_name = 'Outside ${n()}', status = 'IN_PROGRESS' WHERE id = ${card()}`,
    "a second person joins a card": () => `UPDATE job_cards SET pic2_id = 'w${n()}', pic2_name = 'Second ${n()}' WHERE id = ${card()}`,
    "a customer is renamed": () => `WITH c AS (SELECT customer_name AS old FROM production_orders WHERE id = ${order()}) UPDATE production_orders SET customer_name = 'Renamed ${n()}' WHERE customer_name = (SELECT old FROM c)`,
    "an order gets another product": () => `UPDATE production_orders p SET product_id = o.product_id, product_code = o.product_code, product_name = o.product_name, size_code = o.size_code, size_label = o.size_label
        FROM production_orders o WHERE o.id = ${order(SOFA)} AND p.id = ${order(SOFA)}`,
    "a whole order goes on hold": () => `UPDATE production_orders SET status = 'ON_HOLD' WHERE sales_order_id = (SELECT sales_order_id FROM production_orders WHERE id = ${order("sales_order_id <> ''")})`,
    "an order on hold goes on": () => "UPDATE production_orders SET status = 'IN_PROGRESS' WHERE status = 'ON_HOLD'",
    "a new order": () => {
      const id = `new${n()}`;
      const copy = (table, change) => `SELECT (jsonb_populate_record(NULL::${table}, to_jsonb(t) || jsonb_build_object(${change}))).*`;
      return `WITH o AS MATERIALIZED (SELECT * FROM production_orders WHERE id = ${order()}),
          c AS (INSERT INTO job_cards ${copy("job_cards", `'id', '${id}' || t.id, 'production_order_id', '${id}', 'qr_token', NULL`)} FROM job_cards t WHERE t.production_order_id IN (SELECT id FROM o))
        INSERT INTO production_orders ${copy("production_orders", `'id', '${id}', 'po_no', '${id}', 'status', 'PENDING'`)} FROM o t`;
    },
    "a finished order is archived": () => `WITH gone AS (DELETE FROM production_orders WHERE id = ${order("status = 'COMPLETED'")} RETURNING id, po_no) INSERT INTO production_orders_archive (id, po_no) SELECT id, po_no FROM gone`,
    "fabric is received": () => "UPDATE raw_materials SET balance_qty = COALESCE(balance_qty, 0) + 10",
  };
}
