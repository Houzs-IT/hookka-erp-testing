// Cards a scan completed whose stock, labour or material never followed. Until
// BUG-2026-12-29-115406 a scan saved the card first and the rest behind it, so a save that broke
// in between left the card half posted. Reads only; nothing here repairs a card.
// A card also posts no labour or material when its BOM had no minutes or no such material on that day, and BOMs keep
// no change date. So these two are "missing" only when other orders of the same product posted them both before and
// after this card; all others are `unsure`.
type Kind = "stock" | "labour" | "material";
export type HalfSaved = {
  month: string;
  scanned: number;
  found: number;
  /** Nothing posted, and it may be right: the BOM may have been filled in later, or a repair needed no material. */
  unsure: number;
  byDept: { dept: string; cards: number; stock: number; labour: number; material: number }[];
  /** The newest 50. */
  cards: { order: string; dept: string; day: string; missing: Kind[] }[];
};

const SCANNED = `
  SELECT jc.id, jc.production_order_id AS po_id, jc.department_code AS dept, jc.wip_key, jc.completed_date AS day,
         po.po_no, po.product_code, LEFT(jc.completed_date, 10) AS on_day,
         COALESCE(NULLIF(jc.actual_minutes, 0), NULLIF(jc.production_time_minutes, 0), jc.est_minutes, 0) AS minutes
    FROM job_cards jc JOIN production_orders po ON po.id = jc.production_order_id
   WHERE jc.status IN ('COMPLETED', 'TRANSFERRED') AND po.status <> 'CANCELLED'
     AND jc.completed_date >= ? AND jc.completed_date < ?
     AND EXISTS (SELECT 1 FROM job_card_events e
                  WHERE e.job_card_id = jc.id AND e.source = 'scan' AND e.event_type = 'STATUS_CHANGED'
                    AND e.payload LIKE '%"to":"COMPLETED"%')
     AND NOT EXISTS (SELECT 1 FROM dead_stock_orders d WHERE d.po_id = po.id)`;

const FOUND = `
  WITH scanned AS (${SCANNED}),
  users AS (SELECT p.product_code, m.wip_key, m.dept_code, MIN(LEFT(m.created_at, 10)) AS first_day, MAX(LEFT(m.created_at, 10)) AS last_day
              FROM rm_consume_marks m JOIN production_orders p ON p.id = m.po_id GROUP BY 1, 2, 3),
  paid AS (SELECT p.product_code, j.wip_key, j.department_code AS dept_code, MIN(LEFT(l.date, 10)) AS first_day, MAX(LEFT(l.date, 10)) AS last_day
             FROM cost_ledger l JOIN job_cards j ON j.id = l.ref_id JOIN production_orders p ON p.id = j.production_order_id
            WHERE l.ref_type = 'JOB_CARD' AND l.type = 'LABOR_POSTED' GROUP BY 1, 2, 3)
  SELECT s.po_no AS po, s.dept, s.day,
         CASE WHEN s.dept <> 'PACKING' AND NOT EXISTS (
           SELECT 1 FROM wip_cascade_log w WHERE w.job_card_id = s.id AND w.to_status IN ('COMPLETED', 'TRANSFERRED')) THEN 1 ELSE 0 END AS stock,
         CASE WHEN s.minutes > 0 AND s.dept <> 'PACKING' AND NOT EXISTS (
           SELECT 1 FROM cost_ledger l WHERE l.ref_type = 'JOB_CARD' AND l.ref_id = s.id AND l.type = 'LABOR_POSTED')
           THEN CASE WHEN s.on_day > p.first_day AND s.on_day < p.last_day THEN 1 ELSE 2 END ELSE 0 END AS labour,
         CASE WHEN u.product_code IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM rm_consume_marks m
            WHERE m.po_id = s.po_id AND m.wip_key = s.wip_key AND m.dept_code = s.dept)
           THEN CASE WHEN s.on_day > u.first_day AND s.on_day < u.last_day AND s.po_no NOT LIKE 'SV-%'
             AND NOT EXISTS (SELECT 1 FROM cost_ledger l WHERE l.ref_type = 'PRODUCTION_ORDER' AND l.ref_id = s.po_id AND l.type = 'RM_ISSUE'
                               AND NOT EXISTS (SELECT 1 FROM rm_consume_marks o WHERE o.po_id = s.po_id))
             THEN 1 ELSE 2 END ELSE 0 END AS material
    FROM scanned s
    LEFT JOIN users u ON u.product_code = s.product_code AND u.wip_key = s.wip_key AND u.dept_code = s.dept
    LEFT JOIN paid p ON p.product_code = s.product_code AND p.wip_key = s.wip_key AND p.dept_code = s.dept`;

/** 1 = missing, 2 = not there, but it may be right. */
type Row = { po: string; dept: string; day: string } & Record<Kind, number>;
const KINDS: Kind[] = ["stock", "labour", "material"];

/** `month` = YYYY-MM. */
export async function halfSavedCards(db: D1Database, month: string): Promise<HalfSaved> {
  const [y, m] = month.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  const rows = (await db.prepare(`${FOUND} ORDER BY s.day DESC, s.po_no`).bind(`${month}-01`, `${next}-01`).all<Row>()).results ?? [];
  const byDept = new Map<string, HalfSaved["byDept"][number]>();
  const cards: HalfSaved["cards"] = [];
  let unsure = 0;
  for (const r of rows) {
    const missing = KINDS.filter((k) => Number(r[k]) === 1);
    if (!missing.length) {
      if (KINDS.some((k) => Number(r[k]) === 2)) unsure++;
      continue;
    }
    const d = byDept.get(r.dept) ?? { dept: r.dept, cards: 0, stock: 0, labour: 0, material: 0 };
    d.cards++;
    for (const k of missing) d[k]++;
    byDept.set(r.dept, d);
    cards.push({ order: r.po, dept: r.dept, day: String(r.day).slice(0, 10), missing });
  }
  return { month, scanned: rows.length, found: cards.length, unsure, byDept: [...byDept.values()].sort((a, b) => b.cards - a.cards), cards: cards.slice(0, 50) };
}
