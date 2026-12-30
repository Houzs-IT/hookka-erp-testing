// ---------------------------------------------------------------------------
// wip-finished-orders — what the WIP list needs from orders that are finished.
//
// The list used to read every finished order and all its job cards on each open
// and add them up in JavaScript, so it grew with every order ever made. Here the
// database adds them up (one row per WIP code), and whole job cards are read
// only for the codes with negative stock, whose "which order caused this" needs
// the chain of the order.
//
// The figures are the ones routes/inventory-wip.ts computes for open orders. If
// a rule changes there (`cumulativeMinsForCard`, `inPairs`) or in
// `inBranchOrder`, change it here too: tests/wip-finished-orders.test.mjs.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { mytWallClock } from "../../lib/utils";
import { SIDE_START_SQL } from "./branch-upstream";
import { cached } from "./kv-cache";

const DONE = "('COMPLETED', 'TRANSFERRED')";

// Finished dead stock was never made here: it is nobody's source and no cost.
const FINISHED_ORDER = `po.status IN ('COMPLETED', 'TRANSFERRED')
     AND NOT EXISTS (SELECT 1 FROM dead_stock_orders ds WHERE ds.po_id = po.id AND ds.out_adjustment_id IS NULL)`;

export type FinishedWipSum = {
  /** Cards of finished orders with this code, whatever their status. */
  cards: number;
  doneCards: number;
  doneSofaCards: number;
  /** Over the done cards: minutes of the branch up to the card x pieces. */
  doneMinutes: number;
  /** Cards that are not a divan made two at a time. */
  notInPairs: number;
  /** The card with the lowest id and its order, for a code no open order has. */
  seed: { cardId: string; productCode: string | null; itemCategory: string | null; wipType: string | null };
  /** The done card finished longest ago ("" = no date at all). Only for a code
   *  whose own department (wip_items.dept_status) is empty. */
  oldestDone: { day: string; departmentCode: string | null } | null;
};

type SumRow = {
  code: string;
  cards: number | string;
  doneCards: number | string;
  doneSofaCards: number | string;
  doneMinutes: number | string;
  notInPairs: number | string;
  seedId: string;
  seedProductCode: string | null;
  seedItemCategory: string | null;
  seedWipType: string | null;
  oldestDay: string | null;
  oldestDepartmentCode: string | null;
};

// `steps` numbers in tenths, so Foam Cutting and Foam Bonding can stand just
// after the Webbing of their own branch (inBranchOrder). `oldest` is only for
// the codes whose own department is empty: nobody reads it for the others.
// A window, not a join, finds the webbing: Postgres has no figures about a WITH
// table and could pick a loop over all of it for every card.
// Written for real Postgres: MATERIALIZED makes it ask about dead stock once per
// order, not once per card, and only orders with a code of the list are sorted.
const LISTED_CODES = `stock_qty != 0
        OR code IN (SELECT wip_code FROM spare_wip WHERE org_id = ? AND qty > 0)`;

const sumsSql = (whichCodes: string, whichOrders: string) => `
  WITH codes AS (
    SELECT code, dept_status FROM wip_items
     WHERE ${whichCodes}
  ),
  orders AS MATERIALIZED (
    SELECT po.id, po.item_category, po.quantity, po.start_date
      FROM production_orders po
     WHERE ${FINISHED_ORDER}${whichOrders}
       AND po.id IN (SELECT production_order_id FROM job_cards WHERE wip_label IN (SELECT code FROM codes))
  ),
  steps AS (
    SELECT jc.id, jc.production_order_id, jc.wip_label, jc.wip_type, jc.wip_qty, jc.department_code, jc.completed_date,
           o.item_category, o.quantity, o.start_date,
           COALESCE(NULLIF(jc.wip_key, ''), 'FG') AS part,
           COALESCE(jc.branch_key, '') AS branch,
           UPPER(COALESCE(jc.department_code, '')) AS dept,
           COALESCE(jc.sequence, 0) * 10 AS place,
           CASE WHEN jc.status IN ${DONE} THEN 1 ELSE 0 END AS done,
           CASE WHEN jc.status IN ${DONE} THEN COALESCE(jc.production_time_minutes, 0) ELSE 0 END AS mins,
           MAX(CASE WHEN UPPER(COALESCE(jc.department_code, '')) = 'WEBBING' AND COALESCE(jc.branch_key, '') <> ''
                    THEN CASE WHEN jc.sequence > 0 THEN jc.sequence * 10 ELSE 0 END END)
             OVER (PARTITION BY jc.production_order_id, COALESCE(jc.wip_key, ''), COALESCE(jc.branch_key, '')) AS webbing
      FROM job_cards jc
      JOIN orders o ON o.id = jc.production_order_id
  ),
  minutes AS (
    SELECT id, wip_label, wip_type, wip_qty, department_code, completed_date, item_category, quantity, start_date, done,
           CASE WHEN dept IN (${SIDE_START_SQL}) THEN mins
                ELSE SUM(mins) OVER (
                  PARTITION BY production_order_id, part, branch
                  ORDER BY CASE WHEN dept = 'FOAM_CUTTING' AND place < webbing THEN webbing + 4
                                WHEN dept = 'FOAM' AND place < webbing THEN webbing + 5
                                ELSE place END, id
                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
           END AS mins
      FROM steps
  ),
  made AS (
    SELECT id, wip_label, department_code, item_category, done, mins,
           COALESCE(NULLIF(wip_qty, 0), NULLIF(quantity, 0), 0) AS pieces,
           COALESCE(NULLIF(completed_date, ''), NULLIF(start_date, ''), '') AS done_day,
           CASE WHEN UPPER(COALESCE(wip_type, '')) = 'DIVAN'
                 AND COALESCE(wip_qty, 0) = 2 * COALESCE(NULLIF(quantity, 0), 1)
                THEN 0 ELSE 1 END AS not_in_pairs
      FROM minutes
     WHERE wip_label <> ''
       AND wip_label IN (SELECT code FROM codes)
  ),
  sums AS (
    SELECT wip_label,
           COUNT(*) AS cards,
           SUM(done) AS done_cards,
           SUM(CASE WHEN done = 1 AND item_category = 'SOFA' THEN 1 ELSE 0 END) AS done_sofa,
           SUM(CASE WHEN done = 1 THEN mins * pieces ELSE 0 END) AS done_minutes,
           SUM(not_in_pairs) AS not_in_pairs,
           MIN(id) AS seed_id
      FROM made
     GROUP BY wip_label
  ),
  oldest AS (
    SELECT wip_label, done_day, department_code,
           ROW_NUMBER() OVER (PARTITION BY wip_label
             ORDER BY CASE WHEN done_day = '' THEN 1 ELSE 0 END, done_day, id) AS age_no
      FROM made
     WHERE done = 1
       AND wip_label IN (SELECT code FROM codes WHERE COALESCE(dept_status, '') = '')
  )
  SELECT t.wip_label AS "code", t.cards AS "cards", t.done_cards AS "doneCards", t.done_sofa AS "doneSofaCards",
         t.done_minutes AS "doneMinutes", t.not_in_pairs AS "notInPairs", t.seed_id AS "seedId",
         po.product_code AS "seedProductCode", po.item_category AS "seedItemCategory", seed.wip_type AS "seedWipType",
         o.done_day AS "oldestDay", o.department_code AS "oldestDepartmentCode"
    FROM sums t
    JOIN job_cards seed ON seed.id = t.seed_id
    JOIN production_orders po ON po.id = seed.production_order_id
    LEFT JOIN oldest o ON o.wip_label = t.wip_label AND o.age_no = 1`;

/** Which finished orders: all of them, or those finished before / since a day
 *  ("YYYY-MM-DD"). An order without a finishing day counts as finished before. */
type Finished = { before: string } | { since: string };

/** Per WIP code of the list (or only `onlyCodes`), the finished orders' cards
 *  added up. Needs ensureSpareWipTables and ensureDeadStockTable first. */
export async function loadFinishedWipSums(
  db: D1Database, orgId: string, finished?: Finished, onlyCodes?: string[],
): Promise<Map<string, FinishedWipSum>> {
  const sql = sumsSql(
    onlyCodes ? `code IN (${onlyCodes.map(() => "?").join(", ")})` : LISTED_CODES,
    !finished ? "" : "since" in finished ? " AND po.completed_date >= ?" : " AND COALESCE(po.completed_date, '') < ?",
  );
  const day = !finished ? [] : ["since" in finished ? finished.since : finished.before];
  const res = await db.prepare(sql).bind(...(onlyCodes ?? [orgId]), ...day).all<SumRow>();
  return new Map(
    (res.results ?? []).map((r) => [
      r.code,
      {
        cards: Number(r.cards) || 0,
        doneCards: Number(r.doneCards) || 0,
        doneSofaCards: Number(r.doneSofaCards) || 0,
        doneMinutes: Number(r.doneMinutes) || 0,
        notInPairs: Number(r.notInPairs) || 0,
        seed: { cardId: r.seedId, productCode: r.seedProductCode, itemCategory: r.seedItemCategory, wipType: r.seedWipType },
        oldestDone: r.oldestDay === null ? null : { day: r.oldestDay, departmentCode: r.oldestDepartmentCode },
      },
    ]),
  );
}

/** The sums of two different sets of orders as one. */
function together(a: FinishedWipSum | undefined, b: FinishedWipSum): FinishedWipSum {
  if (!a) return b;
  const age = (s: FinishedWipSum) => (s.oldestDone ? s.oldestDone.day || "9999" : "none");
  return {
    cards: a.cards + b.cards,
    doneCards: a.doneCards + b.doneCards,
    doneSofaCards: a.doneSofaCards + b.doneSofaCards,
    doneMinutes: a.doneMinutes + b.doneMinutes,
    notInPairs: a.notInPairs + b.notInPairs,
    seed: b.seed.cardId < a.seed.cardId ? b.seed : a.seed,
    oldestDone: age(b) < age(a) ? b.oldestDone : a.oldestDone,
  };
}

const KEPT_FOR_SECONDS = 300;
const KEPT_AT_MOST_SECONDS = 12 * 3600;
const DAYS_ADDED_UP_LIVE = 3;

/**
 * The same sums for the list people open all day. The orders finished up to a
 * few days ago hardly change any more, so their part is kept: a copy older than
 * five minutes is still answered and worked out again behind. The orders
 * finished since, and codes that came into stock after the copy, are added up
 * on every open, so an order that finishes now counts at once. Only a change to
 * an order finished days ago can take these few minutes to show.
 */
export async function keptFinishedWipSums(
  c: Context<Env>, db: D1Database, orgId: string, codes: string[],
): Promise<Map<string, FinishedWipSum>> {
  const kept = await cached(c, `wip:finished-sums:${orgId}`, KEPT_FOR_SECONDS, async () => {
    const first = mytWallClock();
    first.setUTCDate(first.getUTCDate() - DAYS_ADDED_UP_LIVE);
    const until = first.toISOString().slice(0, 10);
    return { until, codes, sums: [...(await loadFinishedWipSums(db, orgId, { before: until }))] };
  }, { staleSeconds: KEPT_AT_MOST_SECONDS });
  const has = new Set(kept.codes);
  const newCodes = codes.filter((code) => !has.has(code));
  const [recent, added] = await Promise.all([
    loadFinishedWipSums(db, orgId, { since: kept.until }),
    newCodes.length > 0 ? loadFinishedWipSums(db, orgId, { before: kept.until }, newCodes) : [],
  ]);
  const out = new Map([...kept.sums, ...added]);
  for (const [code, sum] of recent) out.set(code, together(out.get(code), sum));
  return out;
}

/** A job card of a finished order, with what the list needs of that order. */
export type FinishedChainCard = {
  id: string;
  productionOrderId: string;
  departmentCode: string | null;
  sequence: number;
  status: string;
  completedDate: string | null;
  wipKey: string | null;
  wipLabel: string | null;
  wipQty: number | null;
  branchKey: string | null;
  poNo: string;
  productCode: string | null;
  itemCategory: string | null;
  fabricCode: string | null;
  quantity: number;
  startDate: string | null;
  companySOId: string | null;
};

// Of an order that has such a code, only the cards of the parts (wip_key) that
// have it, and the Fab Sew cards: the list looks at no others.
// `sets`: a merged sofa Fab Cut is used up by the Fab Sew of any order with the
// same sales order and fabric. An empty one matches an empty one, and the caller
// compares again, so '' and NULL may meet here.
const NEGATIVE_CHAINS_SQL = `
  WITH codes AS (SELECT code FROM wip_items WHERE stock_qty < 0),
  parts AS (
    SELECT jc.production_order_id AS po_id, COALESCE(jc.wip_key, '') AS part,
           MAX(CASE WHEN jc.department_code = 'FAB_CUT' AND jc.wip_label LIKE '%(FC)' THEN 1 ELSE 0 END) AS merged_cut
      FROM job_cards jc
     WHERE jc.wip_label <> '' AND jc.wip_label IN (SELECT code FROM codes)
     GROUP BY jc.production_order_id, COALESCE(jc.wip_key, '')
  ),
  holders AS (
    SELECT po_id, MAX(merged_cut) AS merged_cut FROM parts GROUP BY po_id
  ),
  sets AS (
    SELECT DISTINCT COALESCE(po.company_so_id, '') AS so, COALESCE(po.fabric_code, '') AS fabric
      FROM holders h JOIN production_orders po ON po.id = h.po_id
     WHERE h.merged_cut = 1 AND po.item_category = 'SOFA'
  ),
  wanted AS (
    SELECT po_id, 1 AS whole FROM holders
    UNION ALL
    SELECT po.id AS po_id, 0 AS whole
      FROM production_orders po
      JOIN sets s ON s.so = COALESCE(po.company_so_id, '') AND s.fabric = COALESCE(po.fabric_code, '')
     WHERE po.id NOT IN (SELECT po_id FROM holders)
  )
  SELECT jc.id, jc.production_order_id AS "productionOrderId", jc.department_code AS "departmentCode",
         jc.sequence, jc.status, jc.completed_date AS "completedDate", jc.wip_key AS "wipKey",
         jc.wip_label AS "wipLabel", jc.wip_qty AS "wipQty", jc.branch_key AS "branchKey",
         po.po_no AS "poNo", po.product_code AS "productCode", po.item_category AS "itemCategory",
         po.fabric_code AS "fabricCode", po.quantity, po.start_date AS "startDate",
         po.company_so_id AS "companySOId"
    FROM wanted w
    JOIN production_orders po ON po.id = w.po_id
    JOIN job_cards jc ON jc.production_order_id = po.id
   WHERE ${FINISHED_ORDER}
     AND (jc.department_code = 'FAB_SEW'
          OR (w.whole = 1 AND (jc.production_order_id, COALESCE(jc.wip_key, '')) IN (SELECT po_id, part FROM parts)))
   ORDER BY jc.id`;

/** The finished orders behind the codes with negative stock: the cards of the
 *  parts that have such a code, and the Fab Sew cards of the order and of its
 *  sofa set. Needs
 *  ensureDeadStockTable first. */
export async function loadNegativeWipChains(db: D1Database): Promise<FinishedChainCard[]> {
  return (await db.prepare(NEGATIVE_CHAINS_SQL).all<FinishedChainCard>()).results ?? [];
}
