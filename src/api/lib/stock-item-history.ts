import { likeTest } from "./older-list";

// The picker of "New stock production order": every distinct item ever made, with the
// newest production order that made it. The database picks them; it used to be done here
// over every order, job card and scanned piece. The picker gets the first few that
// match its search and filters: the whole list is 22 MB.
//
// Newest = the highest created_at in plain character order, then the highest id; within
// one order the card with the lowest sequence, then the lowest id.
const ORDERS_NEWEST_FIRST = `orders AS (
         SELECT id, poNo, itemCategory, productCode, productName, sizeCode, sizeLabel, fabricCode, created_at,
                ROW_NUMBER() OVER (ORDER BY COALESCE(created_at, '') COLLATE "C" DESC, id DESC) AS place
           FROM production_orders
          WHERE orgId = ?
       )`;
const ORDER_FIELDS = `o.id AS "sourcePoId", o.poNo AS "sourcePoNo", o.itemCategory AS "itemCategory",
              o.productCode AS "productCode", o.productName AS "productName", o.sizeCode AS "sizeCode",
              o.sizeLabel AS "sizeLabel", o.fabricCode AS "fabricCode", o.created_at AS "lastSeen"`;

type OrderFields = {
  sourcePoId: string;
  sourcePoNo: string;
  itemCategory: string | null;
  productCode: string | null;
  productName: string | null;
  sizeCode: string | null;
  sizeLabel: string | null;
  fabricCode: string | null;
  lastSeen: string | null;
};
type CardFields = { sourceJcId: string; wipLabel: string; wipKey: string | null; wipCode: string | null; wipType: string | null };

const orderPart = (r: OrderFields) => ({
  itemCategory: r.itemCategory ?? "BEDFRAME",
  productCode: r.productCode ?? "",
  productName: r.productName ?? "",
  sizeCode: r.sizeCode ?? "",
  sizeLabel: r.sizeLabel ?? "",
  fabricCode: r.fabricCode ?? "",
  lastSeen: r.lastSeen ?? "",
});

export type StockItemPick = { q?: string; category?: string; wipType?: string; size?: string; fabric?: string; limit?: number };

// Asked after the newest order of every item is known: that order's own values decide.
function pickSql(pick: StockItemPick, words: string, wipType?: string): { where: string; tail: string; binds: unknown[] } {
  const tests: string[] = [];
  const binds: unknown[] = [];
  const same = (column: string, value: string | undefined) => {
    if (!value) return;
    tests.push(`${column} = ?`);
    binds.push(value);
  };
  same("COALESCE(o.itemCategory, 'BEDFRAME')", pick.category);
  same("o.sizeCode", pick.size);
  same("o.fabricCode", pick.fabric);
  if (wipType) same(wipType, pick.wipType);
  const q = (pick.q ?? "").trim();
  if (q) {
    tests.push(likeTest(words));
    binds.push(`%${q.toLowerCase().replace(/[!%_]/g, "!$&")}%`);
  }
  if (pick.limit) binds.push(pick.limit);
  return { where: tests.map((t) => ` AND ${t}`).join(""), tail: pick.limit ? " LIMIT ?" : "", binds };
}
const FABRIC_SHOWN = "COALESCE(NULLIF(o.fabricCode, ''), '—')";

/** The choices of the picker's drop-downs. */
export async function loadStockItemChoices(db: D1Database, orgId: string) {
  const [orders, types] = await Promise.all([
    db
      .prepare("SELECT DISTINCT itemCategory, sizeCode, fabricCode FROM production_orders WHERE orgId = ?")
      .bind(orgId)
      .all<{ itemCategory: string | null; sizeCode: string | null; fabricCode: string | null }>(),
    db
      .prepare("SELECT DISTINCT wipType FROM job_cards WHERE orgId = ? AND wipLabel <> ''")
      .bind(orgId)
      .all<{ wipType: string | null }>(),
  ]);
  const list = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => !!v))].sort();
  const rows = orders.results ?? [];
  return {
    categories: list(rows.map((r) => r.itemCategory ?? "BEDFRAME")),
    sizes: list(rows.map((r) => r.sizeCode)),
    fabrics: list(rows.map((r) => r.fabricCode)),
    wipTypes: list((types.results ?? []).map((r) => r.wipType)),
  };
}

const newestFirst = <T extends { lastSeen: string }>(list: T[], label: (r: T) => string): T[] =>
  list.sort((a, b) => {
    if (a.lastSeen !== b.lastSeen) return a.lastSeen > b.lastSeen ? -1 : 1;
    return label(a).localeCompare(label(b));
  });

/** Distinct WIPs (label + key + size + fabric) of every job card to date. */
export async function loadHistoricalWips(db: D1Database, orgId: string, pick: StockItemPick = {}) {
  const want = pickSql(
    pick,
    `p.wipLabel || ' ' || COALESCE(o.productName, '') || ' · ' || COALESCE(o.sizeLabel, '') || ' · ' || ${FABRIC_SHOWN}`,
    "p.wipType",
  );
  // Grouped first, so that only the winning orders' cards are sorted.
  const res = await db
    .prepare(
      `WITH ${ORDERS_NEWEST_FIRST},
       cards AS (
         SELECT jc.id, jc.sequence, jc.wipLabel, jc.wipKey, jc.wipCode, jc.wipType, ord.place,
                jc.wipLabel || '::' || COALESCE(jc.wipKey, '') || '::' || COALESCE(ord.sizeCode, '') || '::' || COALESCE(ord.fabricCode, '') AS item
           FROM job_cards jc
           JOIN orders ord ON ord.id = jc.productionOrderId
          WHERE jc.orgId = ? AND jc.wipLabel <> ''
       ),
       newest AS (SELECT item, MIN(place) AS place FROM cards GROUP BY item),
       picked AS (
         SELECT ca.*, ROW_NUMBER() OVER (PARTITION BY ca.item ORDER BY ca.sequence, ca.id) AS nth
           FROM cards ca
           JOIN newest n ON n.item = ca.item AND n.place = ca.place
       )
       SELECT p.id AS "sourceJcId", p.wipLabel AS "wipLabel", p.wipKey AS "wipKey", p.wipCode AS "wipCode", p.wipType AS "wipType",
              ${ORDER_FIELDS}, COUNT(*) OVER () AS "matches"
         FROM picked p
         JOIN orders o ON o.place = p.place
        WHERE p.nth = 1${want.where}
        ORDER BY p.place, p.wipLabel, p.sequence, p.id${want.tail}`,
    )
    .bind(orgId, orgId, ...want.binds)
    .all<CardFields & OrderFields & { matches: number }>();
  const list = (res.results ?? []).map((r) => ({
    wipLabel: r.wipLabel,
    wipKey: r.wipKey ?? undefined,
    wipCode: r.wipCode ?? undefined,
    wipType: r.wipType ?? undefined,
    sourcePoId: r.sourcePoId,
    sourceJcId: r.sourceJcId,
    sourcePoNo: r.sourcePoNo,
    ...orderPart(r),
  }));
  return { rows: newestFirst(list, (r) => r.wipLabel), total: Number(res.results?.[0]?.matches ?? 0) };
}

/** Distinct finished goods (product + size + fabric) of every production order to date. */
export async function loadHistoricalFgs(db: D1Database, orgId: string, pick: StockItemPick = {}) {
  const want = pickSql(
    pick,
    `COALESCE(o.productCode, '') || ' — ' || COALESCE(o.productName, '') || ' ' || COALESCE(o.sizeLabel, '') || ' · ' || ${FABRIC_SHOWN}`,
  );
  const res = await db
    .prepare(
      `WITH ${ORDERS_NEWEST_FIRST},
       newest AS (
         SELECT MIN(ord.place) AS place
           FROM orders ord
          GROUP BY COALESCE(ord.productCode, '') || '::' || COALESCE(ord.sizeCode, '') || '::' || COALESCE(ord.fabricCode, '')
       )
       SELECT ${ORDER_FIELDS}, COUNT(*) OVER () AS "matches"
         FROM newest n
         JOIN orders o ON o.place = n.place
        WHERE o.place > 0${want.where}
        ORDER BY o.place${want.tail}`,
    )
    .bind(orgId, ...want.binds)
    .all<OrderFields & { matches: number }>();
  const list = (res.results ?? []).map((r) => ({ sourcePoId: r.sourcePoId, sourcePoNo: r.sourcePoNo, ...orderPart(r) }));
  return { rows: newestFirst(list, (r) => r.productName), total: Number(res.results?.[0]?.matches ?? 0) };
}
