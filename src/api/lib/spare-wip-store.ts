// ---------------------------------------------------------------------------
// spare-wip-store — the SPARE WIP ledger (owner 2026-12-23).
//
//   WIP stock (wip_items)  =  what the job-card completions say  +  spare
//
// `spare_wip` holds the second half as its own record, so a reconcile or a
// reset can rebuild the first half from the job cards without wiping it.
//
//   spare_wip            one row per distinct piece, quantity never below zero
//   spare_wip_moves      every in, out, use and return: who, when, which order
//   spare_wip_uses       one row per piece-set given to an order part
//   spare_wip_use_cards  the job cards that use finished ("From spare")
//   spare_wip_posts      one row per saved adjustment form, so a retry or a
//                        double click returns the first result instead of
//                        posting again
//
// Every write below is ONE db.batch (one transaction). The quantity guard is
// the CHECK on spare_wip.qty: two saves can both read "1 left", only one can
// commit.
// ---------------------------------------------------------------------------
import { memoizeSelfApply, runSelfApply } from "./self-apply";
import {
  resolveSpareLine,
  buildModelOptions,
  cardsCoveredBy,
  partFromWipKey,
  spareDeptName,
  spareFits,
  spareTotalHeights,
  spareKey,
  spareModelOf,
  isSoloBedModel,
  normalizeSizeCode,
  normalizeSpecial,
  neverMatchesReason,
  type OrderPart,
  type SpareBom,
  type SpareLineError,
  type SpareLinePick,
  type SpareModelOptions,
  type SpareProduct,
  type SpareSpec,
} from "./spare-wip";
import { isWipActive, isWipDone, wipCardQty, wipCascadeCards, wipDownstreamCards } from "./wip-expected";
import { wipItemType } from "./wip-reset";
import { ensureLaborPostMarksTable, ensureRmConsumeMarksTable } from "./po-cost-cascade";
import { ensureJobCardCompletedAt } from "./job-card-completed-at";
import { ensureWorkOrderTables, loadHeldCards } from "./work-order-tables";
import { orderPartOf } from "./order-part";
import { freshReads } from "./db-reads";
import { marks, tuples } from "./sql-values";
import { docNoGuardStatements, withDocNoRetry } from "./doc-no-guard";
import { mytYymm } from "../../lib/doc-number";
import { todayYmdMY } from "../../lib/utils";

export const SPARE_WIP_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS spare_wip (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     spare_key TEXT NOT NULL,
     wip_code TEXT NOT NULL,
     wip_type TEXT NOT NULL DEFAULT '',
     category TEXT NOT NULL DEFAULT '',
     model TEXT NOT NULL DEFAULT '',
     product_code TEXT NOT NULL DEFAULT '',
     product_specific INTEGER NOT NULL DEFAULT 0,
     part_name TEXT NOT NULL DEFAULT '',
     dept_code TEXT NOT NULL DEFAULT '',
     size_code TEXT NOT NULL DEFAULT '',
     size_label TEXT NOT NULL DEFAULT '',
     any_size INTEGER NOT NULL DEFAULT 0,
     special TEXT NOT NULL DEFAULT '',
     fabric_code TEXT NOT NULL DEFAULT '',
     divan_height_inches DOUBLE PRECISION,
     total_height_inches DOUBLE PRECISION,
     auto_match INTEGER NOT NULL DEFAULT 0,
     qty INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (org_id, spare_key)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_spare_wip_code ON spare_wip (org_id, wip_code)`,
  `CREATE TABLE IF NOT EXISTS spare_wip_moves (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     spare_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     qty INTEGER NOT NULL,
     adjustment_id TEXT,
     use_id TEXT,
     sales_order_id TEXT,
     sales_order_no TEXT,
     po_id TEXT,
     po_no TEXT,
     reason TEXT,
     notes TEXT,
     source_type TEXT,
     source_ref TEXT,
     created_at TEXT NOT NULL,
     created_by TEXT,
     created_by_name TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_spare_wip_moves_spare ON spare_wip_moves (spare_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS spare_wip_uses (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     spare_id TEXT NOT NULL,
     wip_code TEXT NOT NULL,
     dept_code TEXT NOT NULL,
     qty INTEGER NOT NULL,
     sales_order_id TEXT NOT NULL,
     sales_order_no TEXT,
     po_id TEXT NOT NULL,
     po_no TEXT,
     wip_key TEXT NOT NULL DEFAULT '',
     target_card_id TEXT NOT NULL,
     target_label TEXT NOT NULL,
     active INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     closed_at TEXT,
     closed_reason TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_spare_wip_uses_po ON spare_wip_uses (po_id, active)`,
  `CREATE INDEX IF NOT EXISTS idx_spare_wip_uses_so ON spare_wip_uses (sales_order_id, active)`,
  `CREATE TABLE IF NOT EXISTS spare_wip_use_cards (
     use_id TEXT NOT NULL,
     job_card_id TEXT NOT NULL,
     active INTEGER NOT NULL DEFAULT 1,
     prior_status TEXT NOT NULL CHECK (prior_status = 'WAITING'),
     PRIMARY KEY (use_id, job_card_id)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uniq_spare_wip_active_card
     ON spare_wip_use_cards (job_card_id) WHERE active = 1`,
  `CREATE TABLE IF NOT EXISTS spare_wip_posts (
     org_id TEXT NOT NULL,
     request_id TEXT NOT NULL,
     lines_json TEXT NOT NULL,
     result_json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (org_id, request_id)
   )`,
];

let spareTablesMemo: Promise<void> | null = null;
/** Migrations do not run on deploy: await this before touching the tables. */
export function ensureSpareWipTables(db: D1Database): Promise<void> {
  return memoizeSelfApply(
    () => spareTablesMemo,
    (p) => { spareTablesMemo = p; },
    () => runSelfApply(db as Parameters<typeof runSelfApply>[0], "spare-wip", SPARE_WIP_DDL),
  );
}
/** Tests use a fresh database each time. */
export function resetSpareWipMemoForTests(): void {
  spareTablesMemo = null;
}

/** SQL that is true when job card `jc` was finished by a spare piece. Nobody
 *  worked on it for this order, so it does not count as production started. */
export const NOT_FROM_SPARE_SQL =
  "NOT EXISTS (SELECT 1 FROM spare_wip_use_cards suc WHERE suc.job_card_id = jc.id AND suc.active = 1)";

export type SpareActor = { id: string | null; name: string | null };

const newId = (prefix: string): string => `${prefix}-${crypto.randomUUID().slice(0, 12)}`;
const num = (v: unknown): number => Number(v ?? 0) || 0;
const str = (v: unknown): string => (v == null ? "" : String(v));
type Row = Record<string, unknown>;
/** Rows come back snake_case or camelCase depending on the adapter. */
const pick = (r: Row, snake: string): unknown => {
  if (r[snake] !== undefined) return r[snake];
  return r[snake.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())];
};

export type SpareRow = SpareSpec & { id: string; qty: number; createdAt: string };

function toSpareRow(r: Row): SpareRow {
  const g = (k: string) => pick(r, k);
  return {
    id: str(g("id")),
    category: str(g("category")),
    model: str(g("model")),
    productCode: str(g("product_code")),
    productSpecific: num(g("product_specific")) === 1,
    wipType: str(g("wip_type")),
    partName: str(g("part_name")),
    deptCode: str(g("dept_code")),
    sizeCode: str(g("size_code")),
    sizeLabel: str(g("size_label")),
    anySize: num(g("any_size")) === 1,
    special: str(g("special")),
    fabricCode: str(g("fabric_code")),
    divanHeightInches: g("divan_height_inches") == null ? null : Number(g("divan_height_inches")),
    totalHeightInches: g("total_height_inches") == null ? null : Number(g("total_height_inches")),
    autoMatch: num(g("auto_match")) === 1,
    wipCode: str(g("wip_code")),
    qty: num(g("qty")),
    createdAt: str(g("created_at")),
  };
}

export async function loadSpareRows(
  db: D1Database,
  orgId: string,
  opts: { withStockOnly?: boolean } = {},
): Promise<SpareRow[]> {
  await ensureSpareWipTables(db);
  const res = await db
    .prepare(
      `SELECT * FROM spare_wip WHERE org_id = ?${opts.withStockOnly ? " AND qty > 0" : ""}
        ORDER BY created_at, id`,
    )
    .bind(orgId)
    .all<Row>();
  return (res.results ?? []).map(toSpareRow);
}

/** Spare stock as the Stock Adjustments form names it. `partId` is the id
 *  `modelOptions` gives today, null when the BOM no longer has the part. */
export async function loadSpareOnHand(db: D1Database, orgId: string) {
  const rows = await loadSpareRows(db, orgId, { withStockOnly: true });
  if (rows.length === 0) return [];
  const [catalog, config] = await Promise.all([loadSpareCatalog(db, orgId), loadSpareVariantConfig(db)]);
  const options = new Map<string, SpareModelOptions>();
  return rows.map((r) => {
    const k = groupKey(r.category, r.model);
    let o = options.get(k);
    if (!o) options.set(k, (o = modelOptions(catalog, r.category, r.model, config.sofaSizes)));
    const part = o.parts.find(
      (p) => p.wipType === r.wipType && p.partName === r.partName &&
        (!r.productSpecific || p.products.some((x) => x.code === r.productCode)),
    );
    return {
      category: r.category, model: r.model, productCode: r.productCode, wipType: r.wipType, partName: r.partName,
      partId: part?.id ?? null, deptCode: r.deptCode, sizeCode: r.sizeCode, anySize: r.anySize, special: r.special,
      fabricCode: r.fabricCode, divanHeightInches: r.divanHeightInches, totalHeightInches: r.totalHeightInches,
      wipCode: r.wipCode, qty: r.qty,
    };
  });
}

/** Spare pieces per WIP code. */
export function spareByCode(rows: SpareRow[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) if (r.qty) out.set(r.wipCode, (out.get(r.wipCode) ?? 0) + r.qty);
  return out;
}

// ---------------------------------------------------------------------------
// Picker data
// ---------------------------------------------------------------------------
export type SpareCatalog = { products: SpareProduct[]; boms: Map<string, SpareBom> };

/** Active products with their ACTIVE BOM (newest first, as the builder reads). */
export async function loadSpareCatalog(
  db: D1Database,
  orgId: string,
  only?: { productCodes?: string[] },
): Promise<SpareCatalog> {
  const codes = only?.productCodes;
  if (codes && codes.length === 0) return { products: [], boms: new Map() };
  const inCodes = (col: string) => (codes ? ` AND ${col} IN (${codes.map(() => "?").join(",")})` : "");
  const [prodRes, bomRes] = await Promise.all([
    db
      .prepare(
        `SELECT code, category, baseModel AS "baseModel", sizeCode AS "sizeCode", sizeLabel AS "sizeLabel"
           FROM products
          WHERE orgId = ?${codes ? "" : " AND status = 'ACTIVE'"}${inCodes("code")}`,
      )
      .bind(orgId, ...(codes ?? []))
      .all<SpareProduct>(),
    db
      .prepare(
        `SELECT productCode AS "productCode", baseModel AS "baseModel",
                wipComponents AS "wipComponents", l1Processes AS "l1Processes"
           FROM bom_templates
          WHERE versionStatus = 'ACTIVE'${inCodes("productCode")}
          ORDER BY effectiveFrom DESC`,
      )
      .bind(...(codes ?? []))
      .all<SpareBom>(),
  ]);
  const boms = new Map<string, SpareBom>();
  for (const b of bomRes.results ?? []) if (!boms.has(b.productCode)) boms.set(b.productCode, b);
  return { products: (prodRes.results ?? []).filter((p) => p.code), boms };
}

const groupKey = (category: string, model: string): string => `${category.toUpperCase()}|${model.toUpperCase()}`;

export function spareModels(catalog: SpareCatalog): { category: string; model: string }[] {
  const out = new Map<string, { category: string; model: string }>();
  for (const p of catalog.products) {
    const bom = catalog.boms.get(p.code);
    if (!bom) continue;
    const m = { category: str(p.category).toUpperCase(), model: spareModelOf(p, bom) };
    out.set(groupKey(m.category, m.model), m);
  }
  return [...out.values()].sort(
    (a, b) => a.category.localeCompare(b.category) || a.model.localeCompare(b.model),
  );
}

export function modelOptions(
  catalog: SpareCatalog,
  category: string,
  model: string,
  sofaSizes: string[],
): SpareModelOptions {
  const products = catalog.products.filter(
    (p) =>
      groupKey(str(p.category), spareModelOf(p, catalog.boms.get(p.code))) === groupKey(category, model),
  );
  const first = products[0];
  return buildModelOptions(
    category.toUpperCase(),
    first ? spareModelOf(first, catalog.boms.get(first.code)) : model,
    products,
    catalog.boms,
    sofaSizes,
  );
}

export type SpareVariantConfig = {
  sofaSizes: string[];
  divanHeights: number[];
  totalHeights: number[];
  gaps: number[];
  legHeights: number[];
  sofaLegHeights: number[];
  specials: string[];
  sofaSpecials: string[];
};

const configValues = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? raw
        .map((e) => str(typeof e === "object" && e ? (e as { value?: unknown }).value : e).trim())
        .filter(Boolean)
    : [];
const inches = (raw: unknown): number[] => [
  ...new Set(configValues(raw).map((v) => parseFloat(v)).filter((n) => Number.isFinite(n) && n > 0)),
];

/** The lists the owner keeps under Settings > Variants. */
export async function loadSpareVariantConfig(db: D1Database): Promise<SpareVariantConfig> {
  const row = await db
    .prepare("SELECT value FROM kv_config WHERE key = 'variants-config'")
    .first<{ value: unknown }>();
  let cfg: Record<string, unknown> = {};
  try {
    cfg = (typeof row?.value === "string" ? JSON.parse(row.value) : row?.value ?? {}) as Record<string, unknown>;
  } catch {
    cfg = {};
  }
  return {
    sofaSizes: configValues(cfg.sofaSizes).map(normalizeSizeCode),
    divanHeights: inches(cfg.divanHeights),
    totalHeights: spareTotalHeights(inches(cfg.totalHeights)),
    gaps: inches(cfg.gaps),
    legHeights: inches(cfg.legHeights),
    sofaLegHeights: inches(cfg.sofaLegHeights),
    specials: configValues(cfg.specials),
    sofaSpecials: configValues(cfg.sofaSpecials),
  };
}

// ---------------------------------------------------------------------------
// Adjustment: many lines, all or none
// ---------------------------------------------------------------------------
export const SPARE_REASONS = [
  "FOUND", "DAMAGED", "COUNT_CORRECTION", "WRITE_OFF", "SERVICE_REPLACEMENT", "OTHER",
] as const;
export const MAX_SPARE_LINES = 300;

export type SpareAdjustmentLine = Partial<SpareLinePick> & {
  /** Either a picked piece (category + model + partId + deptCode + ...) or a
   *  row already in the WIP list. */
  wipItemId?: string;
  /** A finished piece of an order that is taken out: the whole job card goes
   *  (order-pieces.ts). */
  jobCardId?: string;
  /** With `wipItemId`: only the pieces with this special ("" = none). */
  onlySpecial?: string;
  category?: string;
  model?: string;
  /** Read only together with `specs`: where this one line came from. */
  ref?: string;
  direction: "IN" | "OUT";
  qty: number;
  reason: string;
  notes?: string;
};
export type SpareBatchError = SpareLineError & { line: number };
export type SpareAdjustmentSaved = {
  line: number; id: string; adjNo: string; wipCode: string; direction: "IN" | "OUT"; qty: number; autoMatch: boolean;
  /** Pieces put in that no order will ever get by itself: why. */
  noMatchReason?: string;
};
export type SpareAdjustmentInput = {
  orgId: string;
  actor: SpareActor;
  /** Chosen by the caller, the same for every retry of one save. */
  requestId: string;
  lines: SpareAdjustmentLine[];
  /** Where the lines came from when it is not the form, e.g. a stock take. */
  source?: { type: string; ref: string } | null;
  /** Server only, never from a request: the piece behind each line, already
   *  checked when it was ordered (an extra piece of a production order). */
  specs?: SpareSpec[];
  /** Server only: the pieces behind the lines with a `jobCardId`, by index. */
  pieces?: ReadonlyMap<number, DamagedPiece>;
  /** Server only: look, save nothing. Called for every OUT line that asks for
   *  more than the stock without an order has. */
  onShort?: (s: ShortLine) => void;
  /** More writes for the same transaction. Not run on a replay. */
  also?: (saved: SpareAdjustmentSaved[]) => D1PreparedStatement[];
};
export type SpareAdjustmentOutcome =
  | { ok: true; replayed: boolean; saved: SpareAdjustmentSaved[] }
  | { ok: false; status: 400 | 409; error: string; errors: SpareBatchError[] };

/** `line`: from 1. `have`: pieces without an order, `need`: from orders. */
export type ShortLine = { line: number; spec: SpareSpec; have: number; need: number };

/** The piece of an order a line names, or why it is refused. */
export type DamagedPiece = { error: string } | { spec: SpareSpec; qty: number; poNo: string; cardId: string };

type WipItem = { id: string; code: string; type: string; dept: string; stock: number };

/** An existing WIP row → the structured piece behind it, or null when it cannot
 *  be told for certain. */
async function specOfExistingCode(
  db: D1Database,
  catalog: SpareCatalog,
  item: WipItem,
  specials: string[],
  sofaSizes: string[],
): Promise<SpareSpec | null> {
  const res = await db
    .prepare(
      `SELECT DISTINCT jc.wipKey AS "wipKey", jc.departmentCode AS "departmentCode",
              po.productCode AS "productCode", po.sizeCode AS "sizeCode", po.fabricCode AS "fabricCode",
              po.gapInches AS "gapInches", po.divanHeightInches AS "divanHeightInches",
              po.legHeightInches AS "legHeightInches"
         FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId
        WHERE jc.wipLabel = ? LIMIT 2000`,
    )
    .bind(item.code)
    .all<Row>();
  const cards = res.results ?? [];
  if (cards.length === 0 || cards.length === 2000) return null;
  const optionsOf = new Map<string, SpareModelOptions>();
  const found = new Map<string, SpareSpec>();
  for (const r of cards) {
    const product = catalog.products.find((p) => p.code === str(r.productCode));
    const bom = product && catalog.boms.get(product.code);
    if (!product || !bom) return null;
    const model = spareModelOf(product, bom);
    const part = partFromWipKey(str(r.wipKey), model);
    if (!part) return null;
    const k = groupKey(str(product.category), model);
    const options = optionsOf.get(k) ?? modelOptions(catalog, str(product.category), model, sofaSizes);
    optionsOf.set(k, options);
    const option = options.parts.find(
      (p) => p.wipType === part.wipType && p.partName === part.partName && p.products.some((x) => x.code === product.code),
    );
    if (!option) return null;
    const divan = num(r.divanHeightInches);
    const resolved = resolveSpareLine(options, catalog.boms, {
      partId: option.id,
      deptCode: str(r.departmentCode),
      sizeCode: str(r.sizeCode),
      specials,
      fabricCode: str(r.fabricCode),
      divanHeightInches: divan,
      totalHeightInches: num(r.gapInches) + divan + num(r.legHeightInches),
    });
    if (!("spec" in resolved) || resolved.spec.wipCode !== item.code) return null;
    // The same code can come from two departments (a sandback's cover and the
    // finished sandback): then nobody can say which one this row is.
    const s = resolved.spec;
    found.set([s.category, s.wipType, s.partName, s.deptCode, isSoloBedModel(s.model) ? s.model : ""].join("|"), s);
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

const unmatchedSpec = (item: WipItem, special: string): SpareSpec => ({
  category: "", model: "", productCode: "", productSpecific: false,
  wipType: item.type, partName: "", deptCode: item.dept, sizeCode: "", sizeLabel: "",
  anySize: false, special, fabricCode: "", divanHeightInches: null, totalHeightInches: null,
  autoMatch: false, wipCode: item.code,
});

export async function nextAdjSeq(db: D1Database): Promise<{ prefix: string; seq: number }> {
  const prefix = `ADJ-${mytYymm()}-`;
  const res = await db
    .prepare("SELECT adjNo FROM stock_adjustments WHERE adjNo LIKE ? ORDER BY LENGTH(adjNo) DESC, adjNo DESC LIMIT 1")
    .bind(`${prefix}%`)
    .first<Row>();
  const seq = parseInt(str(res ? res.adjNo ?? res.adj_no : "").replace(prefix, ""), 10);
  return { prefix, seq: Number.isFinite(seq) ? seq + 1 : 1 };
}

const isQtyRace = (e: unknown): boolean =>
  /CHECK constraint|check constraint/i.test(e instanceof Error ? e.message : String(e));

type WipBalance = { code: string; type: string; dept: string; product: string };

/** Add to / take from a WIP balance, creating the row when there is none. */
export function wipDelta(db: D1Database, orgId: string, w: WipBalance, delta: number): D1PreparedStatement {
  return wipDeltas(db, orgId, [{ ...w, delta }]);
}

/** The same for several balances at once. One statement may touch a row once, so each code is summed first. */
export function wipDeltas(db: D1Database, orgId: string, changes: (WipBalance & { delta: number })[]): D1PreparedStatement {
  const byCode = new Map<string, WipBalance & { delta: number }>();
  for (const w of changes) byCode.set(w.code, { ...(byCode.get(w.code) ?? w), delta: (byCode.get(w.code)?.delta ?? 0) + w.delta });
  const rows = [...byCode.values()].map((w) => [
    `wip-dyn-${crypto.randomUUID().slice(0, 8)}`, orgId, w.code, wipItemType(w.type), w.product, w.dept, w.delta, "COMPLETED",
  ]);
  return db
    .prepare(
      `INSERT INTO wip_items (id, org_id, code, type, related_product, dept_status, stock_qty, status)
       VALUES ${tuples(rows)}
       ON CONFLICT (org_id, code) DO UPDATE SET stock_qty = wip_items.stock_qty + EXCLUDED.stock_qty`,
    )
    .bind(...rows.flat());
}

/**
 * THE shared way to put spare WIP in or take it off. Validates every line
 * first; if one is wrong nothing is saved and each bad line says why.
 * Job-card completions are never touched.
 *
 * Called by the Stock Adjustments form. A stock take can call it later with
 * its own `source`; it needs no other entry point.
 */
export async function applySpareAdjustments(
  rawDb: D1Database,
  input: SpareAdjustmentInput,
): Promise<SpareAdjustmentOutcome> {
  const db = freshReads(rawDb);
  const { orgId, actor, lines } = input;
  const bad = (error: string, errors: SpareBatchError[] = [], status: 400 | 409 = 400) =>
    ({ ok: false as const, status, error, errors });
  const requestId = str(input.requestId).trim();
  if (!requestId || requestId.length > 100) return bad("requestId is required.");
  if (!Array.isArray(lines) || lines.length === 0) return bad("Add at least one line.");
  if (lines.length > MAX_SPARE_LINES) return bad(`Save at most ${MAX_SPARE_LINES} lines at once.`);
  await ensureSpareWipTables(db);

  const linesJson = JSON.stringify({ lines, source: input.source ?? null });
  const replay = async (): Promise<SpareAdjustmentOutcome | null> => {
    const seen = await db
      .prepare("SELECT lines_json, result_json FROM spare_wip_posts WHERE org_id = ? AND request_id = ?")
      .bind(orgId, requestId)
      .first<Row>();
    if (!seen) return null;
    if (str(pick(seen, "lines_json")) !== linesJson) {
      return bad(
        "These lines were changed after they had already been saved once. Reload the page and check the history before saving again.",
        [], 409,
      );
    }
    return { ok: true, replayed: true, saved: JSON.parse(str(pick(seen, "result_json"))) as SpareAdjustmentSaved[] };
  };
  const before = await replay();
  if (before) return before;

  // --- load once, then validate every line -----------------------------------
  const errors: SpareBatchError[] = [];
  const itemIds = [...new Set(lines.map((l) => str(l.wipItemId)).filter(Boolean))];
  const items = new Map<string, WipItem>();
  if (itemIds.length > 0) {
    const res = await db
      .prepare(
        `SELECT id, code, type, deptStatus AS "deptStatus", stockQty AS "stockQty"
           FROM wip_items WHERE org_id = ? AND id IN (${itemIds.map(() => "?").join(",")})`,
      )
      .bind(orgId, ...itemIds)
      .all<Row>();
    for (const r of res.results ?? []) {
      items.set(str(r.id), {
        id: str(r.id), code: str(r.code), type: str(r.type),
        dept: str(r.deptStatus), stock: num(r.stockQty),
      });
    }
  }
  const [config, catalog, spareRows] = await Promise.all([
    loadSpareVariantConfig(db),
    loadSpareCatalog(db, orgId, input.specs ? { productCodes: [] } : undefined),
    loadSpareRows(db, orgId),
  ]);
  const optionCache = new Map<string, SpareModelOptions>();
  const specCache = new Map<string, SpareSpec | null>();
  /** What is left after the lines above this one. */
  const left = new Map(spareRows.map((r) => [r.id, r.qty]));
  const rowByKey = new Map(spareRows.map((r) => [spareKey(r), r]));

  type Move = { spareId: string; delta: number };
  type Planned = { line: number; spec: SpareSpec; direction: "IN" | "OUT"; qty: number; reason: string; notes: string; moves: Move[]; piece?: { poNo: string; cardId: string } };
  const planned: Planned[] = [];
  const newRows: SpareRow[] = [];

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const line = i + 1;
    const err = (field: string, message: string) => errors.push({ line, field, message });
    if (l.jobCardId) {
      const p = input.pieces?.get(i);
      if (l.direction !== "OUT") err("direction", "A piece of an order can only be taken out.");
      else if (!(SPARE_REASONS as readonly string[]).includes(str(l.reason))) err("reason", "Pick a reason.");
      else if (!p || "error" in p) err("jobCardId", p?.error ?? "This piece cannot be written off here.");
      else if (l.qty != null && Number(l.qty) !== p.qty) err("qty", `${p.poNo} has ${p.qty} together. They are taken out together.`);
      else planned.push({ line, spec: p.spec, direction: "OUT", qty: p.qty, reason: l.reason, notes: str(l.notes).slice(0, 500), moves: [], piece: p });
      continue;
    }
    const qty = Number(l.qty);
    const okQty = Number.isInteger(qty) && qty > 0 && qty <= 100000;
    if (!okQty) err("qty", "Quantity must be a whole number above 0.");
    const okDir = l.direction === "IN" || l.direction === "OUT";
    if (!okDir) err("direction", "Pick In or Out.");
    if (!(SPARE_REASONS as readonly string[]).includes(str(l.reason))) err("reason", "Pick a reason.");

    let spec: SpareSpec | null = null;
    let matchByCode = false;
    /** Set when the line says which special it is about. */
    let special: string | undefined;
    if (input.specs) {
      spec = input.specs[i];
    } else if (l.wipItemId) {
      const item = items.get(l.wipItemId);
      if (!item) { err("item", "This WIP item no longer exists."); continue; }
      if (l.onlySpecial !== undefined) special = normalizeSpecial(str(l.onlySpecial));
      else if ((l.specials ?? []).length > 0) special = normalizeSpecial((l.specials ?? []).join(";"));
      // The pieces already in stock under this code say what it is. Only when
      // there are none is it worked out from the orders that made it.
      const same = [...rowByKey.values()].filter(
        (r) => r.wipCode === item.code && r.category && (special === undefined || r.special === special),
      );
      const held = same.filter((r) => (left.get(r.id) ?? 0) > 0);
      const known = held.length > 0 ? held : same;
      if (l.direction === "IN" && new Set(known.map((r) => r.special)).size > 1) {
        err("special", `${item.code} is in dead stock with different special orders. Say which one these pieces have.`);
        continue;
      }
      spec = known.reduce<SpareRow | null>(
        (a, b) => (a && (left.get(a.id) ?? 0) >= (left.get(b.id) ?? 0) ? a : b), null,
      );
      if (!spec) {
        const cacheKey = `${item.id}|${special ?? ""}`;
        if (!specCache.has(cacheKey)) {
          specCache.set(cacheKey, await specOfExistingCode(db, catalog, item, special ? [special] : [], config.sofaSizes));
        }
        spec = specCache.get(cacheKey) ?? unmatchedSpec(item, special ?? "");
      }
      matchByCode = true;
    } else {
      if (!l.category || !l.model) { err("model", "Pick a product model."); continue; }
      const k = groupKey(l.category, l.model);
      let options = optionCache.get(k);
      if (!options) {
        options = modelOptions(catalog, l.category, l.model, config.sofaSizes);
        optionCache.set(k, options);
      }
      if (options.parts.length === 0) { err("model", `${l.model} has no active BOM to pick a part from.`); continue; }
      const r = resolveSpareLine(options, catalog.boms, {
        partId: str(l.partId), deptCode: str(l.deptCode), sizeCode: l.sizeCode, anySize: l.anySize,
        specials: l.specials, fabricCode: l.fabricCode,
        divanHeightInches: l.divanHeightInches, totalHeightInches: l.totalHeightInches,
      });
      if ("error" in r) { err(r.error.field, r.error.message); continue; }
      const known = options.category === "SOFA" ? config.sofaSpecials : config.specials;
      const knownKeys = new Set(known.map((s) => normalizeSpecial(s)));
      const strange = (l.specials ?? []).find((s) => normalizeSpecial(s) && !knownKeys.has(normalizeSpecial(s)));
      if (strange) { err("special", `"${strange}" is not on the special order list.`); continue; }
      spec = r.spec;
    }
    if (!okQty || !okDir) continue;

    const key = spareKey(spec);
    const moves: Move[] = [];
    if (l.direction === "IN") {
      let row = rowByKey.get(key);
      if (!row) {
        row = { ...spec, id: newId("spw"), qty: 0, createdAt: "" };
        rowByKey.set(key, row);
        newRows.push(row);
        left.set(row.id, 0);
      }
      moves.push({ spareId: row.id, delta: qty });
    } else {
      // A row picked from the WIP list stands for the code, so any spare with
      // that code may go; a built-up line stands for that exact piece.
      const pool = matchByCode
        ? [...rowByKey.values()].filter((r) => r.wipCode === spec!.wipCode && (special === undefined || r.special === special))
        : [rowByKey.get(key)].filter((r): r is SpareRow => !!r);
      const have = pool.reduce((n, r) => n + (left.get(r.id) ?? 0), 0);
      if (have < qty && input.onShort) input.onShort({ line, spec, have, need: qty - have });
      else if (have < qty) {
        const wip = [...items.values()].find((w) => w.code === spec!.wipCode);
        const forOrders = wip ? Math.max(0, wip.stock - spareRows.filter((r) => r.wipCode === wip.code).reduce((n, r) => n + r.qty, 0)) : 0;
        err("qty", `Only ${have} spare ${spec.wipCode} can be taken off. ` +
          (forOrders > 0 ? `The other ${forOrders} belong to open orders: pick which orders they come from.` : "For a piece of an open order, pick which orders they come from."));
        continue;
      }
      let need = qty;
      for (const r of pool) {
        const take = Math.min(need, left.get(r.id) ?? 0);
        if (take > 0) moves.push({ spareId: r.id, delta: -take });
        need -= take;
      }
    }
    for (const m of moves) left.set(m.spareId, (left.get(m.spareId) ?? 0) + m.delta);
    planned.push({ line, spec, direction: l.direction, qty, reason: l.reason, notes: str(l.notes).slice(0, 500), moves });
  }
  if (errors.length > 0) {
    const n = new Set(errors.map((e) => e.line)).size;
    return bad(`${n} line${n === 1 ? "" : "s"} need fixing. Nothing was saved.`, errors);
  }

  if (input.onShort) return { ok: true, replayed: false, saved: [] };

  // --- one batch --------------------------------------------------------------
  const nowIso = new Date().toISOString();
  const chunk = <T,>(a: T[], n: number): T[][] =>
    Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
  const multi = (head: string, cols: number | string, rows: unknown[][], tail = ""): D1PreparedStatement[] =>
    chunk(rows, 50).map((part) =>
      db
        .prepare(`${head} VALUES ${part.map(() => (typeof cols === "string" ? cols : `(${Array(cols).fill("?").join(", ")})`)).join(", ")}${tail}`)
        .bind(...part.flat()),
    );

  let saved: SpareAdjustmentSaved[] = [];
  const run = async (): Promise<void> => {
    const { prefix, seq } = await nextAdjSeq(db);
    const adj = planned.map((p, i) => ({
      ...p, id: `adj-${crypto.randomUUID().slice(0, 12)}`, adjNo: `${prefix}${String(seq + i).padStart(3, "0")}`,
    }));
    saved = adj.map((a) => ({
      line: a.line, id: a.id, adjNo: a.adjNo, wipCode: a.spec.wipCode,
      direction: a.direction, qty: a.qty, autoMatch: a.spec.autoMatch,
      ...(a.direction === "IN" && neverMatchesReason(a.spec) ? { noMatchReason: neverMatchesReason(a.spec)! } : {}),
    }));
    const byCode = new Map<string, { spec: SpareSpec; delta: number }>();
    const bySpare = new Map<string, number>();
    for (const a of adj) {
      const d = a.direction === "IN" ? a.qty : -a.qty;
      const c = byCode.get(a.spec.wipCode);
      if (c) c.delta += d;
      else byCode.set(a.spec.wipCode, { spec: a.spec, delta: d });
      for (const m of a.moves) bySpare.set(m.spareId, (bySpare.get(m.spareId) ?? 0) + m.delta);
    }
    // Rows are named by key, not by the id made up here: another save may have
    // created the same piece a moment ago.
    const keyOf = new Map([...rowByKey.entries()].map(([k, r]) => [r.id, k]));
    const spareChanges = [...bySpare.entries()].filter(([, d]) => d !== 0).map(([id, d]) => [keyOf.get(id) ?? "", d]);
    const adjWip = new Map([...items.values()].map((w) => [w.code, w.id]));

    await db.batch([
      ...docNoGuardStatements(db, "stock_adjustments", adj[0].adjNo),
      db
        .prepare("INSERT INTO spare_wip_posts (org_id, request_id, lines_json, result_json, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(orgId, requestId, linesJson, JSON.stringify(saved), nowIso),
      ...multi(
        `INSERT INTO spare_wip (id, org_id, spare_key, wip_code, wip_type, category, model, product_code,
           product_specific, part_name, dept_code, size_code, size_label, any_size, special, fabric_code,
           divan_height_inches, total_height_inches, auto_match, qty, created_at, updated_at)`,
        22,
        newRows.map((r) => [
          r.id, orgId, spareKey(r), r.wipCode, r.wipType, r.category, r.model, r.productCode,
          r.productSpecific ? 1 : 0, r.partName, r.deptCode, r.sizeCode, r.sizeLabel, r.anySize ? 1 : 0,
          r.special, r.fabricCode, r.divanHeightInches, r.totalHeightInches, r.autoMatch ? 1 : 0, 0, nowIso, nowIso,
        ]),
        " ON CONFLICT (org_id, spare_key) DO NOTHING",
      ),
      ...(spareChanges.length > 0
        ? [db
            .prepare(
              `UPDATE spare_wip SET qty = spare_wip.qty + CAST(v.column2 AS INTEGER), updated_at = ?
                 FROM (VALUES ${tuples(spareChanges)}) AS v
                WHERE spare_wip.org_id = ? AND spare_wip.spare_key = v.column1`,
            )
            .bind(nowIso, ...spareChanges.flat(), orgId)]
        : []),
      wipDeltas(db, orgId, [...byCode.values()].map(({ spec, delta }) => (
        { code: spec.wipCode, type: spec.wipType, dept: spec.deptCode, product: spec.productCode, delta }))),
      ...multi(
        `INSERT INTO stock_adjustments (id, org_id, adjNo, type, itemId, itemCode, itemName, qtyDelta, unitCostSen,
           totalCostSen, direction, reason, notes, adjustedBy, adjustedByName, adjustedAt, created_at)`,
        17,
        adj.map((a) => [
          a.id, orgId, a.adjNo, "WIP", adjWip.get(a.spec.wipCode) ?? a.piece?.cardId ?? a.moves[0].spareId, a.spec.wipCode,
          `${a.piece?.poNo ?? "Dead stock"}, ${spareDeptName(a.spec.deptCode) || "WIP"} done`,
          a.direction === "IN" ? a.qty : -a.qty, 0, 0, a.direction, a.reason, a.notes || null,
          actor.id, actor.name, nowIso, nowIso,
        ]),
      ),
      ...multi(
        "INSERT INTO stock_movements (id, type, productCode, productName, quantity, reason, performedBy, created_at)",
        8,
        adj.map((a) => [
          `mv-${a.id}`, a.direction === "IN" ? "STOCK_IN" : "STOCK_OUT", a.spec.wipCode, a.spec.wipType, a.qty,
          `${a.reason}: ${a.piece ? `piece of ${a.piece.poNo}` : "spare WIP"} adjustment ${a.adjNo}${a.notes ? ` - ${a.notes}` : ""}`, actor.name, nowIso,
        ]),
      ),
      ...multi(
        `INSERT INTO spare_wip_moves (id, org_id, spare_id, kind, qty, adjustment_id, reason, notes,
           source_type, source_ref, created_at, created_by, created_by_name)`,
        `(?, ?, (SELECT id FROM spare_wip WHERE org_id = ? AND spare_key = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        adj.flatMap((a) => a.moves.map((m) => [
          newId("spm"), orgId, orgId, keyOf.get(m.spareId) ?? "", a.direction, Math.abs(m.delta), a.id, a.reason,
          a.notes || null, input.source?.type ?? "STOCK_ADJUSTMENT", (input.specs && lines[a.line - 1].ref) || input.source?.ref || a.adjNo,
          nowIso, actor.id, actor.name,
        ])),
      ),
      ...(input.also?.(saved) ?? []),
    ]);
  };
  try {
    await withDocNoRetry(run);
  } catch (e) {
    // The same save arriving twice at once: the second hits the request key.
    const done = await replay();
    if (done) return done;
    if (input.pieces?.size && /not[ -]null|unique|duplicate|foreign key|deadlock/i.test(e instanceof Error ? e.message : String(e))) {
      return bad("Somebody just changed one of these pieces. Nothing was saved. Reload and try again.", [], 409);
    }
    if (isQtyRace(e)) {
      return bad("Another save just took some of this spare stock. Nothing was saved. Reload and try again.", [], 409);
    }
    throw e;
  }
  return { ok: true, replayed: false, saved };
}

// ---------------------------------------------------------------------------
// Use: give spare pieces to a new order
// ---------------------------------------------------------------------------
export type SpareUse = {
  useId: string; wipCode: string; deptCode: string; deptName: string; qty: number;
  poId: string; poNo: string; salesOrderNo: string;
};
export type SpareAllocation = { used: SpareUse[]; failures: string[] };

type Card = {
  id: string; productionOrderId: string; departmentCode: string; sequence: number; status: string;
  wipKey: string; wipLabel: string; wipType: string; wipQty: number; branchKey: string;
  /** Sent to the floor: somebody is making it. */
  sent: boolean;
};
const toCard = (r: Row): Card => ({
  id: str(r.id), productionOrderId: str(r.productionOrderId), departmentCode: str(r.departmentCode).toUpperCase(),
  sequence: num(r.sequence), status: str(r.status), wipKey: str(r.wipKey), wipLabel: str(r.wipLabel).trim(),
  wipType: str(r.wipType).toUpperCase(), wipQty: num(r.wipQty), branchKey: str(r.branchKey),
  sent: str(r.distributedAt) !== "",
});
const CARD_COLUMNS = `id, productionOrderId AS "productionOrderId", departmentCode AS "departmentCode", sequence, status,
  wipKey AS "wipKey", wipLabel AS "wipLabel", wipType AS "wipType", wipQty AS "wipQty", branchKey AS "branchKey",
  distributed_at AS "distributedAt"`;

async function loadCards(db: D1Database, poIds: string[]): Promise<Card[]> {
  if (poIds.length === 0) return [];
  const res = await db
    .prepare(`SELECT ${CARD_COLUMNS} FROM job_cards WHERE productionOrderId IN (${poIds.map(() => "?").join(",")})`)
    .bind(...poIds)
    .all<Row>();
  return (res.results ?? []).map(toCard);
}

/** The merged Fab Cut card to finish together with a fabric-branch piece, null
 *  when none is needed, or "SHARED" when it also cuts for another part. */
export function fabCutFor<
  C extends Pick<Card, "departmentCode">,
>(covered: C[], poCards: C[], setCards: C[]): C | null | "SHARED" {
  if (!covered.some((c) => c.departmentCode === "FAB_SEW")) return null;
  if (covered.some((c) => c.departmentCode === "FAB_CUT")) return null;
  const cuts = setCards.filter((c) => c.departmentCode === "FAB_CUT");
  if (cuts.length === 0) return null;
  const sews = setCards.filter((c) => c.departmentCode === "FAB_SEW");
  const own = poCards.filter((c) => c.departmentCode === "FAB_CUT");
  return cuts.length === 1 && own.length === 1 && sews.length === 1 ? own[0] : "SHARED";
}

/**
 * Give this sales order every spare piece that fits. Called right after its
 * production orders are saved. Each part is its own transaction, so a lost race
 * on one part leaves the others standing.
 *
 * Never throws: an order must confirm even when this fails. The failure text
 * comes back in `failures` and the caller puts it on the order.
 */
export async function allocateSpareToOrder(
  rawDb: D1Database,
  input: {
    orgId: string; salesOrderId: string; actor: SpareActor; afterPo?: (poId: string) => Promise<void>;
    /** Give to these production orders of it only. */
    onlyPoIds?: string[];
  },
): Promise<SpareAllocation> {
  const db = freshReads(rawDb);
  const out: SpareAllocation = { used: [], failures: [] };
  try {
    const [stock, so, poRes] = await Promise.all([
      loadSpareRows(db, input.orgId, { withStockOnly: true }),
      db.prepare(`SELECT * FROM sales_orders WHERE id = ?`).bind(input.salesOrderId).first<Row>(),
      db
        .prepare("SELECT * FROM production_orders WHERE salesOrderId = ? ORDER BY id")
        .bind(input.salesOrderId)
        .all<Row>(),
    ]);
    let spares = stock.filter((s) => s.autoMatch);
    if (spares.length === 0) return out;
    const soFlag = so ? so.isServiceOrder ?? pick(so, "is_service_order") : null;
    if (!so || ["CANCELLED", "ON_HOLD"].includes(str(so.status)) || soFlag === true || soFlag === 1) return out;
    const soNo = str(so.companySOId ?? pick(so, "company_so_id"));

    const pos = (poRes.results ?? []).filter(
      (p) =>
        ["PENDING", "IN_PROGRESS"].includes(str(p.status)) &&
        !str(p.consignmentOrderId ?? pick(p, "consignment_order_id")) &&
        !str(p.repairScope ?? p.repairscope),
    );
    if (pos.length === 0) return out;
    const field = (p: Row, camel: string): unknown =>
      p[camel] ?? p[camel.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`)];
    await ensureWorkOrderTables(db);
    const [cards, held, catalog] = await Promise.all([
      loadCards(db, pos.map((p) => str(p.id))),
      loadHeldCards(db, pos.map((p) => str(p.id))),
      loadSpareCatalog(db, input.orgId, {
        productCodes: [...new Set(pos.map((p) => str(field(p, "productCode"))).filter(Boolean))],
      }),
    ]);
    /** Sent, or on an open production order: the floor is making it. */
    const onFloor = (c: Card): boolean => c.sent || held.has(c.id);

    for (const po of pos) {
      const poId = str(po.id);
      if (input.onlyPoIds && !input.onlyPoIds.includes(poId)) continue;
      const poNo = str(field(po, "poNo"));
      const productCode = str(field(po, "productCode"));
      const product = catalog.products.find((p) => p.code === productCode);
      const bom = catalog.boms.get(productCode);
      if (!product || !bom) continue;
      const model = spareModelOf(product, bom);
      const category = str(field(po, "itemCategory") ?? product.category).toUpperCase();
      const poCards = cards.filter((c) => c.productionOrderId === poId);
      const setCards =
        category === "SOFA"
          ? cards.filter((c) => {
              const other = pos.find((p) => str(p.id) === c.productionOrderId);
              return !!other && str(field(other, "fabricCode")) === str(field(po, "fabricCode"));
            })
          : poCards;
      let touched = false;

      for (const wipKey of new Set(poCards.map((c) => c.wipKey))) {
        const part = partFromWipKey(wipKey, model);
        const partCards = poCards.filter((c) => c.wipKey === wipKey);
        // One step already started, Upholstery included: the bench has its own
        // piece, leave the part alone.
        if (!part || partCards.some((c) => c.status !== "WAITING")) continue;

        // Furthest finished first: a card that covers more cards is further on.
        const targets = partCards
          .map((card) => ({ card, covered: cardsCoveredBy(card, partCards) }))
          .sort((a, b) => b.covered.length - a.covered.length || b.card.sequence - a.card.sequence);
        const taken = new Set<string>();
        for (const { card, covered } of targets) {
          if (covered.some((c) => taken.has(c.id))) continue;
          const want: OrderPart = { ...orderPartOf(po, part, model, card.departmentCode), category };
          const qty = wipCardQty(card, { id: poId, quantity: num(po.quantity) });
          const fits = (rows: SpareRow[]) =>
            rows
              .map((s) => ({ s, fit: s.qty >= qty ? spareFits(s, want) : null }))
              .filter((x) => x.fit)
              .sort((a, b) => Number(b.fit!.sameModel) - Number(a.fit!.sameModel)); // stable: oldest first
          let candidates = fits(spares);
          if (candidates.length === 0) continue;
          const cut = fabCutFor(covered, poCards, setCards);
          if (cut === "SHARED") continue;
          if (cut && cut.status !== "WAITING") continue;
          const finish = cut ? [...covered, cut] : covered;
          if (finish.some(onFloor)) continue;

          for (let attempt = 0; candidates.length > 0 && attempt < 3; attempt++) {
            const spare = candidates[0].s;
            try {
              const useId = await writeUse(db, input, { spare, qty, card, finish, poId, poNo, soNo, productCode });
              spares = spares.map((s) => (s.id === spare.id ? { ...s, qty: s.qty - qty } : s));
              for (const c of finish) taken.add(c.id);
              out.used.push({
                useId, wipCode: spare.wipCode, deptCode: card.departmentCode,
                deptName: spareDeptName(card.departmentCode), qty, poId, poNo, salesOrderNo: soNo,
              });
              touched = true;
              break;
            } catch (e) {
              // Another order took it, or the card moved: look again.
              if (!isQtyRace(e) && !/unique|duplicate/i.test(e instanceof Error ? e.message : String(e))) throw e;
              spares = (await loadSpareRows(db, input.orgId, { withStockOnly: true })).filter((s) => s.autoMatch);
              const fresh = (await loadCards(db, [poId])).filter((c) => finish.some((f) => f.id === c.id));
              for (const id of await loadHeldCards(db, [poId])) held.add(id);
              if (fresh.some((c) => c.status !== "WAITING" || onFloor(c))) break;
              candidates = fits(spares);
              if (attempt === 2 && candidates.length > 0) {
                out.failures.push(`Spare ${spare.wipCode} could not be used on ${poNo}: other orders kept taking it.`);
              }
            }
          }
        }
      }
      if (touched && input.afterPo) await input.afterPo(poId);
    }
  } catch (e) {
    console.error(`[spare-wip] allocation failed for SO ${input.salesOrderId}`, e);
    out.failures.push(
      "Spare WIP could not be checked for this order. The order itself is confirmed. Check the WIP list for spare pieces by hand.",
    );
  }
  return out;
}

async function writeUse(
  db: D1Database,
  input: { orgId: string; salesOrderId: string; actor: SpareActor },
  u: { spare: SpareRow; qty: number; card: Card; finish: Card[]; poId: string; poNo: string; soNo: string; productCode: string },
): Promise<string> {
  await ensureJobCardCompletedAt(db as Parameters<typeof ensureJobCardCompletedAt>[0]);
  await ensureRmConsumeMarksTable(db);
  await ensureLaborPostMarksTable(db);
  const { orgId, salesOrderId, actor } = input;
  const useId = newId("spu");
  const nowIso = new Date().toISOString();
  const ids = u.finish.map((c) => c.id);
  const ph = ids.map(() => "?").join(",");
  await db.batch([
    db.prepare("UPDATE spare_wip SET qty = qty - ?, updated_at = ? WHERE id = ?").bind(u.qty, nowIso, u.spare.id),
    // Hold the cards, then record each one's status. The CHECK on prior_status
    // refuses the whole batch if somebody started one, sent it, or put it on a
    // production order in between, or the order was held or cancelled.
    db.prepare(`UPDATE job_cards SET sequence = sequence WHERE id IN (${ph})`).bind(...ids),
    db
      .prepare(
        `INSERT INTO spare_wip_uses (id, org_id, spare_id, wip_code, dept_code, qty, sales_order_id, sales_order_no,
           po_id, po_no, wip_key, target_card_id, target_label, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .bind(useId, orgId, u.spare.id, u.spare.wipCode, u.card.departmentCode, u.qty, salesOrderId, u.soNo,
        u.poId, u.poNo, u.card.wipKey, u.card.id, u.card.wipLabel, nowIso),
    db
      .prepare(
        `INSERT INTO spare_wip_use_cards (use_id, job_card_id, active, prior_status)
         SELECT ?, id, 1,
                CASE WHEN COALESCE(distributed_at, '') <> ''
                       OR EXISTS (SELECT 1 FROM work_order_cards w WHERE w.active = 1 AND w.job_card_id = job_cards.id)
                       OR EXISTS (SELECT 1 FROM production_orders p
                                   WHERE p.id = job_cards.production_order_id AND p.status IN ('ON_HOLD', 'CANCELLED'))
                     THEN 'HELD' ELSE status END
           FROM job_cards WHERE id IN (${ph})`,
      )
      .bind(useId, ...ids),
    // No worker name: nobody on the floor did this work for this order. A name
    // the office had already picked for the waiting step comes off too, or that
    // worker would earn its minutes without a scan.
    // actualMinutes = 0 keeps the card's planned minutes out of every report
    // that counts minutes produced (they all read actualMinutes ?? estMinutes).
    db
      .prepare(
        `UPDATE job_cards SET status = 'COMPLETED', completedDate = ?, completedAt = ?, actualMinutes = 0,
                pic1Id = NULL, pic1Name = '', pic2Id = NULL, pic2Name = '',
                overdue = 'COMPLETED', updated_at = ?
          WHERE id IN (${ph})`,
      )
      .bind(todayYmdMY(), nowIso, nowIso, ...ids),
    // The material and labour of these steps were spent when the spare piece
    // was made. The marks stop a later save of the card from charging them.
    ...u.finish.flatMap((c) => [
      db
        .prepare(
          `INSERT INTO rm_consume_marks (id, po_id, wip_key, dept_code, job_card_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (po_id, wip_key, dept_code) DO NOTHING`,
        )
        .bind(newId("rmk"), u.poId, c.wipKey, c.departmentCode, c.id, nowIso),
      db
        .prepare("INSERT INTO labor_post_marks (job_card_id, created_at) VALUES (?, ?) ON CONFLICT (job_card_id) DO NOTHING")
        .bind(c.id, nowIso),
    ]),
    // The piece leaves spare and stands on the order instead. The earlier steps
    // of the branch add and take the same quantity, so only the last one shows.
    wipDelta(db, orgId, { code: u.spare.wipCode, type: u.spare.wipType, dept: u.spare.deptCode, product: u.spare.productCode }, -u.qty),
    wipDelta(db, orgId, { code: u.card.wipLabel, type: u.card.wipType, dept: u.card.departmentCode, product: u.productCode }, u.qty),
    db
      .prepare(
        `INSERT INTO spare_wip_moves (id, org_id, spare_id, kind, qty, use_id, sales_order_id, sales_order_no,
           po_id, po_no, reason, created_at, created_by, created_by_name)
         VALUES (?, ?, ?, 'USE', ?, ?, ?, ?, ?, ?, 'Used on a new order', ?, ?, ?)`,
      )
      .bind(newId("spm"), orgId, u.spare.id, u.qty, useId, salesOrderId, u.soNo, u.poId, u.poNo, nowIso, actor.id, actor.name),
  ]);
  return useId;
}

/** One line per piece used, for the order's history and the on-screen notice. */
export function describeAllocation(a: SpareAllocation): string[] {
  return [
    ...a.used.map((u) => `Used spare ${u.wipCode} x${u.qty} on ${u.poNo}: done up to ${u.deptName}.`),
    ...a.failures,
  ];
}

// ---------------------------------------------------------------------------
// Return
// ---------------------------------------------------------------------------
export type SpareReturnPlan = {
  statements: D1PreparedStatement[];
  /** Job cards that go back to WAITING. */
  cardIds: string[];
  returned: { useId: string; poId: string; wipCode: string; qty: number }[];
  notReturned: { useId: string; poId: string; wipCode: string; qty: number }[];
  /** Undo of one step only: why it cannot be undone yet. Then nothing is planned. */
  refusal?: string;
};

// Ends the reason of a use closed with its cards still finished. A piece taken
// out as damaged is also NOT_RETURNED, but its cards are reopened and remade.
const PIECE_USED = "A later step had already used the piece";

/**
 * Undo the use of spare pieces: the cards go back to WAITING and the piece back
 * to spare. Returns statements so the caller runs them in the SAME batch as the
 * cancel, rebuild or undo that caused it.
 *
 * A piece a later step has already taken is not on the shelf any more, so it is
 * not returned; that is recorded instead of guessed. The return row's id is the
 * use's id, so a second return of one use fails on the primary key.
 *
 * Undoing ONE step (`jobCardId`) is refused instead (`refusal`): the later step
 * can be undone first, and then the piece comes back. The caller must check it.
 */
export async function planSpareReturn(
  db: D1Database,
  orgId: string,
  where: { salesOrderId: string } | { poIds: string[] } | { jobCardId: string },
  reason: string,
  actor: SpareActor,
): Promise<SpareReturnPlan> {
  const plan: SpareReturnPlan = { statements: [], cardIds: [], returned: [], notReturned: [] };
  if ("poIds" in where && where.poIds.length === 0) return plan;
  await ensureSpareWipTables(db);
  // The statements go into the caller's batch, so only the reads are wrapped.
  const reads = freshReads(db);
  const [cond, binds]: [string, string[]] =
    "salesOrderId" in where
      ? ["u.sales_order_id = ?", [where.salesOrderId]]
      : "poIds" in where
        ? [`u.po_id IN (${where.poIds.map(() => "?").join(",")})`, where.poIds]
        : ["u.id IN (SELECT use_id FROM spare_wip_use_cards WHERE active = 1 AND job_card_id = ?)", [where.jobCardId]];
  const uses = (
    await reads
      .prepare(`SELECT u.* FROM spare_wip_uses u WHERE u.org_id = ? AND u.active = 1 AND ${cond}`)
      .bind(orgId, ...binds)
      .all<Row>()
  ).results ?? [];
  if (uses.length === 0) return plan;

  const useIds = uses.map((u) => str(u.id));
  const links = (
    await reads
      .prepare(`SELECT use_id, job_card_id FROM spare_wip_use_cards WHERE active = 1 AND use_id IN (${useIds.map(() => "?").join(",")})`)
      .bind(...useIds)
      .all<Row>()
  ).results ?? [];
  const cards = await loadCards(reads, [...new Set(uses.map((u) => str(pick(u, "po_id"))))]);
  const nowIso = new Date().toISOString();
  const moves: unknown[][] = [];
  const balances: Parameters<typeof wipDeltas>[2] = [];

  for (const u of uses) {
    const useId = str(u.id);
    const g = (k: string) => str(pick(u, k));
    const qty = num(u.qty);
    const own = new Set(links.filter((l) => str(pick(l, "use_id")) === useId).map((l) => str(pick(l, "job_card_id"))));
    const poCards = cards.filter((c) => c.productionOrderId === g("po_id"));
    const target = poCards.find((c) => c.id === g("target_card_id"));
    const cascade = wipCascadeCards({ id: g("po_id") }, poCards);
    const later = target
      ? wipDownstreamCards(target, cascade).filter((c) => !own.has(c.id) && isWipActive(c.status))
      : [];
    if ("jobCardId" in where && later.length > 0) {
      const depts = [...new Set(later.map((c) => spareDeptName(str(c.departmentCode))))].join(", ");
      plan.refusal = `This step was filled from dead stock and ${depts} has already used the piece. Undo the later step (${depts}) first.`;
      return plan;
    }
    const takenOn = !target || !isWipDone(target.status) || later.length > 0;
    const entry = { useId, poId: g("po_id"), wipCode: g("wip_code"), qty };
    moves.push([
      `spr-${useId}`, orgId, g("spare_id"), takenOn ? "NOT_RETURNED" : "RETURN", qty, useId, g("sales_order_id"), g("sales_order_no"),
      g("po_id"), g("po_no"), takenOn ? `${reason}. ${PIECE_USED}` : reason, nowIso, actor.id, actor.name,
    ]);
    if (takenOn) {
      plan.notReturned.push(entry);
      continue;
    }
    plan.returned.push(entry);
    plan.cardIds.push(...own);
    balances.push(
      { code: g("target_label"), type: target.wipType, dept: target.departmentCode, product: "", delta: -qty },
      { code: g("wip_code"), type: target.wipType, dept: g("dept_code"), product: "", delta: qty },
    );
  }

  plan.statements.push(
    db
      .prepare(
        `INSERT INTO spare_wip_moves (id, org_id, spare_id, kind, qty, use_id, sales_order_id, sales_order_no,
           po_id, po_no, reason, created_at, created_by, created_by_name)
         VALUES ${tuples(moves)}`,
      )
      .bind(...moves.flat()),
  );
  if (plan.returned.length > 0) {
    const backIds = plan.returned.map((r) => r.useId);
    const spareIds = [...new Set(uses.filter((u) => backIds.includes(str(u.id))).map((u) => str(pick(u, "spare_id"))))];
    plan.statements.push(
      db
        .prepare(
          `UPDATE spare_wip
              SET qty = qty + (SELECT SUM(u.qty) FROM spare_wip_uses u WHERE u.spare_id = spare_wip.id AND u.id IN (${marks(backIds)})),
                  updated_at = ?
            WHERE id IN (${marks(spareIds)})`,
        )
        .bind(...backIds, nowIso, ...spareIds),
      wipDeltas(db, orgId, balances),
      // Retire the cost marks, so the steps are charged when they are really
      // made. Renamed, not removed: the trail of what the spare covered stays.
      db
        .prepare(
          `UPDATE rm_consume_marks SET po_id = 'returned:' || u.id || ':' || rm_consume_marks.po_id
             FROM spare_wip_use_cards c JOIN spare_wip_uses u ON u.id = c.use_id
            WHERE c.active = 1 AND u.id IN (${marks(backIds)})
              AND rm_consume_marks.job_card_id = c.job_card_id AND rm_consume_marks.po_id = u.po_id`,
        )
        .bind(...backIds),
      db
        .prepare(
          `UPDATE labor_post_marks SET job_card_id = 'returned:' || c.use_id || ':' || labor_post_marks.job_card_id
             FROM spare_wip_use_cards c
            WHERE c.active = 1 AND c.use_id IN (${marks(backIds)}) AND labor_post_marks.job_card_id = c.job_card_id`,
        )
        .bind(...backIds),
    );
    if (plan.cardIds.length > 0) {
      plan.statements.push(
        db
          .prepare(
            `UPDATE job_cards SET status = 'WAITING', completedDate = NULL, completedAt = NULL, actualMinutes = NULL,
                    overdue = 'PENDING', updated_at = ?
              WHERE id IN (${marks(plan.cardIds)})`,
          )
          .bind(nowIso, ...plan.cardIds),
      );
    }
  }
  plan.statements.push(
    db.prepare(`UPDATE spare_wip_uses SET active = 0, closed_at = ?, closed_reason = ? WHERE id IN (${marks(useIds)})`).bind(nowIso, reason, ...useIds),
    db.prepare(`UPDATE spare_wip_use_cards SET active = 0 WHERE use_id IN (${marks(useIds)})`).bind(...useIds),
  );
  return plan;
}

export function describeReturn(p: SpareReturnPlan): string[] {
  return [
    ...p.returned.map((r) => `Returned to spare: ${r.wipCode} x${r.qty}.`),
    ...p.notReturned.map((r) => `Not returned to spare: ${r.wipCode} x${r.qty}. A later step had already used it.`),
  ];
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
/** Which of these job cards were filled from WIP stock and still hold the piece. */
export async function cardsFilledFromSpare(db: D1Database, jobCardIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(jobCardIds)];
  if (ids.length === 0) return new Set();
  await ensureSpareWipTables(db);
  const res = await freshReads(db)
    .prepare(`SELECT job_card_id AS "id" FROM spare_wip_use_cards WHERE active = 1 AND job_card_id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<{ id: string }>();
  return new Set((res.results ?? []).map((r) => r.id));
}

export const STEP_FROM_STOCK = {
  success: false,
  code: "STEP_FROM_STOCK",
  error: "This step was filled from stock. There is nothing to scan here. Go on with the next step.",
} as const;

/** The cards a scan must leave alone: still marked, or closed without the piece going back. Only a finished card with nobody on it is looked up, so a normal scan reads nothing. */
export async function stockFilledAmong(
  db: D1Database,
  cards: { id: string; status?: string | null; pic1Id?: string | null }[],
): Promise<Set<string>> {
  const ids = cards.filter((c) => c.status === "COMPLETED" && !c.pic1Id).map((c) => c.id);
  if (ids.length === 0) return new Set();
  await ensureSpareWipTables(db);
  // The return move of a use has the id `spr-<use id>`.
  const res = await freshReads(db)
    .prepare(
      `SELECT c.job_card_id AS "id" FROM spare_wip_use_cards c
        WHERE c.job_card_id IN (${ids.map(() => "?").join(",")})
          AND (c.active = 1 OR EXISTS (SELECT 1 FROM spare_wip_moves m
                WHERE m.id = 'spr-' || c.use_id AND m.kind = 'NOT_RETURNED' AND m.reason LIKE ?))`,
    )
    .bind(...ids, `%${PIECE_USED}`)
    .all<{ id: string }>();
  return new Set((res.results ?? []).map((r) => r.id));
}

/** The same rule for the office: a name on such a step would earn the minutes. */
export const NO_WORKER_ON_STOCK_STEP = {
  success: false,
  code: "NO_WORKER_ON_STOCK_STEP",
  error: "This step was filled from stock: nobody worked on it for this order, so it cannot carry a worker's name. To have it made, untick the step first.",
} as const;

export type SpareMark = { useId: string; spareId: string; jobCardId: string; poId: string; wipKey: string; wipCode: string; deptCode: string; deptName: string; qty: number };

/** Which cards of these orders were finished from spare, and by which piece. */
export async function loadSpareMarks(
  db: D1Database,
  /** null when the caller only looks up cards it has already scoped. */
  orgId: string | null,
  where: { salesOrderId: string } | { poId: string } | "ALL",
): Promise<Map<string, SpareMark>> {
  await ensureSpareWipTables(db);
  const [cond, binds] =
    where === "ALL" ? ["", []] :
    "salesOrderId" in where ? [" AND u.sales_order_id = ?", [where.salesOrderId]] : [" AND u.po_id = ?", [where.poId]];
  const res = await db
    .prepare(
      `SELECT c.job_card_id, u.id AS use_id, u.spare_id, u.po_id, u.wip_key, u.wip_code, u.dept_code, u.qty
         FROM spare_wip_use_cards c JOIN spare_wip_uses u ON u.id = c.use_id
        WHERE c.active = 1${orgId === null ? "" : " AND u.org_id = ?"}${cond}`,
    )
    .bind(...(orgId === null ? [] : [orgId]), ...binds)
    .all<Row>();
  const out = new Map<string, SpareMark>();
  for (const r of res.results ?? []) {
    const g = (k: string) => str(pick(r, k));
    out.set(g("job_card_id"), {
      useId: g("use_id"), spareId: g("spare_id"),
      jobCardId: g("job_card_id"), poId: g("po_id"), wipKey: g("wip_key"), wipCode: g("wip_code"),
      deptCode: g("dept_code"), deptName: spareDeptName(g("dept_code")), qty: num(r.qty),
    });
  }
  return out;
}

export type SpareMove = {
  id: string; kind: string; qty: number; reason: string; notes: string; salesOrderNo: string; poNo: string;
  source: string; at: string; by: string; special: string;
};
/** Every in, out, use and return of one WIP code, newest first. */
export async function loadSpareHistory(db: D1Database, orgId: string, wipCode: string): Promise<SpareMove[]> {
  await ensureSpareWipTables(db);
  const res = await db
    .prepare(
      `SELECT m.*, s.special AS spare_special FROM spare_wip_moves m JOIN spare_wip s ON s.id = m.spare_id
        WHERE m.org_id = ? AND s.wip_code = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 500`,
    )
    .bind(orgId, wipCode)
    .all<Row>();
  return (res.results ?? []).map((r) => {
    const g = (k: string) => str(pick(r, k));
    return {
      id: g("id"), kind: g("kind"), qty: num(r.qty), reason: g("reason"), notes: g("notes"),
      salesOrderNo: g("sales_order_no"), poNo: g("po_no"), source: g("source_ref"),
      at: g("created_at"), by: g("created_by_name"), special: g("spare_special"),
    };
  });
}
