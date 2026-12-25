// ---------------------------------------------------------------------------
// work-orders — the Production Order document (PRD-YYMM-NNN): open, read, send,
// cancel. Rules: docs/PRODUCTION-ORDER-MODULE.md. What to make comes from
// work-order-need.ts, what happens to finished extras from work-order-stock.ts.
//
// Two people cannot put one job card on two orders: the database's unique index
// on the active card refuses the second save. Nothing is stored about progress;
// every quantity below is counted from the job cards.
// ---------------------------------------------------------------------------
import { mytYymm } from "../../lib/doc-number";
import { todayYmdMY } from "../../lib/utils";
import {
  canMakeStock, formatWorkOrderCode, MAX_REQUEST_LINES, MAX_WORK_ORDER_CARDS, MAX_WORK_ORDER_LINES, newWorkOrderToken,
} from "../../lib/work-order-code";
import type {
  WorkOrderCard, WorkOrderCounts, WorkOrderCreateBody, WorkOrderCreateLine, WorkOrderCreateResult, WorkOrderDetail, WorkOrderHeader,
  WorkOrderLine, WorkOrderLineError, WorkOrderMaterial, WorkOrderNumbers, WorkOrderPrint, WorkOrderSkipped,
  WorkOrderMaterialsBody, WorkOrderMaterialsResult, WorkOrderSource, WorkOrderStatus,
} from "../../lib/work-order-types";
import { archiveUnionSource } from "./archive-union";
import { breakBomIntoJobCardWips } from "./bom-wip-breakdown";
import { freshReads } from "./db-reads";
import { docNoGuardStatements, withDocNoRetry } from "./doc-no-guard";
import { parseL1Processes } from "./expected-job-cards";
import { loadLeadTimeSettings } from "./lead-times";
import { buildMrpPlan, type MrpExtraOrder, type MrpOrderState, type MrpPlan } from "./mrp-plan";
import { loadProductModels, orderPartOf } from "./order-part";
import {
  cardsCoveredBy, normalizeSpecial, partFromWipKey, resolveSpareLine, SPARE_DEPT_NAMES, spareDeptName, spareFits,
  type SpareSpec,
} from "./spare-wip";
import {
  loadSpareCatalog, loadSpareVariantConfig, modelOptions, type SpareActor, type SpareCatalog, type SpareVariantConfig,
} from "./spare-wip-store";
import {
  ensureStockOrderSchema, stockPieceStatements, stockSalesOrderStatements, type StockCard, type StockPiece,
} from "./stock-orders";
import { specOfCard } from "./work-order-stock";
import {
  kindOfCard, lineKind, loadNeed, NEED_CARD_COLUMNS, toNeedCard, toNeedOrder,
  type LineKind, type NeedCard, type NeedGroup, type NeedOrder, type OpenCard,
} from "./work-order-need";
import { col, ensureWorkOrderTables, num, str, type Row } from "./work-order-tables";

export const MAX_STOCK_PIECES = 100;
/** A check saves nothing, so it may ask about a whole department at once. */
const MAX_CHECK_LINES = 5000;
export const isWorkOrderDept = (d: string): boolean => d in SPARE_DEPT_NAMES;

const chunks = <T,>(list: T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
const isDate = (v: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
const marks = (list: unknown[]): string => list.map(() => "?").join(",");
const isClash = (e: unknown): boolean =>
  /unique|duplicate|check constraint/i.test(e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Open a production order
// ---------------------------------------------------------------------------
export type CreateOutcome =
  | {
      ok: true; replayed: boolean; result: WorkOrderCreateResult; stockSoIds: string[]; cardIds: string[];
      /** Orders sent because skipped cards are on them. */
      sentOrders: OrderRow[];
    }
  | { ok: false; status: 400 | 409; error: string; errors: WorkOrderLineError[] };

type Stock = { spec: SpareSpec; piece: StockPiece; label: string; cards: Omit<StockCard, "id" | "dueDate">[]; setQty: number; pos: number };
type Line = {
  kind: LineKind; orderCards: NeedCard[]; dues: string[]; stock: Stock | null;
  /** The request's line (from 1) each card, and the extras, came from. */
  from: Map<string, number>;
};

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

export async function createWorkOrder(
  rawDb: D1Database,
  input: { orgId: string; actor: SpareActor; body: WorkOrderCreateBody },
): Promise<CreateOutcome> {
  const db = freshReads(rawDb);
  const { orgId, actor, body } = input;
  const bad = (error: string, errors: WorkOrderLineError[] = [], status: 400 | 409 = 400): CreateOutcome =>
    ({ ok: false, status, error, errors });
  const requestId = str(body.requestId).trim();
  const dept = str(body.dept).toUpperCase();
  const lines = body.lines;
  if (!requestId || requestId.length > 100) return bad("requestId is required.");
  if (!isWorkOrderDept(dept)) return bad("Pick a department.");
  if (!["MRP", "SCHEDULE", "MANUAL"].includes(body.source)) return bad("source must be MRP, SCHEDULE or MANUAL.");
  if (!Array.isArray(lines) || lines.length === 0) return bad("Add at least one line.");
  if (lines.length > MAX_REQUEST_LINES) return bad(`Order at most ${MAX_REQUEST_LINES} lines at once.`);
  if (body.dueDate && !isDate(body.dueDate)) return bad("The production date is not a real date. Pick it again.");
  await ensureStockOrderSchema(db as unknown as Parameters<typeof ensureStockOrderSchema>[0]);
  await ensureWorkOrderTables(db);

  // stockQty follows what the screen showed last, so a retry may carry another one.
  const requestJson = JSON.stringify({ dept, source: body.source, markSent: !!body.markSent, dueDate: body.dueDate ?? null, lines: lines.map((l) => l && { ...l, stockQty: undefined }) });
  const replay = async (): Promise<CreateOutcome | null> => {
    const seen = await db
      .prepare("SELECT request_json, result_json FROM work_orders WHERE org_id = ? AND request_id = ?")
      .bind(orgId, requestId)
      .first<Row>();
    if (!seen) return null;
    if (str(col(seen, "request_json")) !== requestJson) {
      return bad("This production order was changed after it had already been saved. Reload the page before saving again.", [], 409);
    }
    return { ok: true, replayed: true, result: { alsoSent: [], ...JSON.parse(str(col(seen, "result_json"))) } as WorkOrderCreateResult, stockSoIds: [], cardIds: [], sentOrders: [] };
  };

  const picksByNeed = lines.some((l) => !l?.jobCardIds);
  for (let attempt = 0; ; attempt++) {
    const before = await replay();
    if (before) return before;
    const plan = await planLines(db, orgId, dept, lines);
    if (plan.errors.length > 0) {
      const n = new Set(plan.errors.map((e) => e.line)).size;
      return bad(`${plural(n, "line")} need${n === 1 ? "s" : ""} fixing. Nothing was saved.`, plan.errors);
    }
    // "Sent" is about every piece picked, also one an unsent order already has.
    const toSend = body.markSent ? await loadUnsent(db, orgId, plan.skipped.map((s) => s.jobCardId)) : [];
    const alsoSent = toSend.map((o) => o.orderNo);
    if (plan.lines.length === 0) {
      // Nothing is stored for the request. Sending twice changes nothing, so a
      // retry only finds the order sent already and says so by an empty list.
      if (toSend.length > 0) {
        const { ensurePendingMigrations } = await import("../routes/production-orders/_helpers");
        await ensurePendingMigrations(db);
        const nowIso = new Date().toISOString();
        await db.batch(toSend.flatMap((o) => sendStatements(db, o.id, actor, nowIso)));
      }
      return {
        ok: true, replayed: false, stockSoIds: [], cardIds: [], sentOrders: toSend,
        result: { id: null, orderNo: null, barcode: null, skipped: plan.skipped, alsoSent },
      };
    }
    try {
      return await withDocNoRetry(() => writeOrder(db, { orgId, actor, dept, requestId, requestJson, body, toSend, ...plan }));
    } catch (e) {
      if (!isClash(e)) throw e;
      const done = await replay();
      if (done) return done;
      // Somebody took one of these cards a moment ago. Exact cards are looked at
      // again and skipped. A quantity is not: the cards it meant are gone, and
      // trying again would quietly make extra pieces instead.
      if (picksByNeed || attempt >= 3) {
        // Planned again only to say why: the other order can be named now.
        const now = await planLines(db, orgId, dept, lines);
        if (now.errors.length > 0) {
          const n = new Set(now.errors.map((e) => e.line)).size;
          return bad(`${plural(n, "line")} need${n === 1 ? "s" : ""} fixing. Nothing was saved.`, now.errors, 409);
        }
        return bad("Some of these pieces were just put on another production order or changed. Nothing was saved. Reload and try again.", [], 409);
      }
    }
  }
}

async function planLines(
  db: D1Database, orgId: string, dept: string, input: WorkOrderCreateLine[], oneOrder = true,
): Promise<{ lines: Line[]; skipped: WorkOrderSkipped[]; errors: WorkOrderLineError[]; departments: Map<string, { id: string; name: string }> }> {
  const errors: WorkOrderLineError[] = [];
  const skipped: WorkOrderSkipped[] = [];
  const out = new Map<string, Line>();
  const taken = new Set<string>();
  const lineOf = (kind: LineKind): Line => {
    let line = out.get(kind.key);
    if (!line) {
      line = { kind, orderCards: [], dues: [], stock: null, from: new Map() };
      out.set(kind.key, line);
    }
    return line;
  };
  const put = (card: NeedCard, order: NeedOrder, from: number): void => {
    taken.add(card.id);
    const line = lineOf(kindOfCard(card, order));
    line.orderCards.push(card);
    line.from.set(card.id, from);
    if (order.due) line.dues.push(order.due);
  };

  // --- exactly these cards ---------------------------------------------------
  const ids = [...new Set(input.flatMap((l) => (Array.isArray(l?.jobCardIds) ? l.jobCardIds.map(String) : [])))];
  const exact = ids.length > 0 ? await loadExactCards(db, orgId, ids) : new Map<string, ExactCard>();

  let need: Map<string, NeedGroup> | null = null;
  let catalog: SpareCatalog | null = null;
  let config: SpareVariantConfig | null = null;
  let stockTotal = 0;
  const deptRes = await db.prepare("SELECT id, code, name FROM departments").all<Row>();
  const departments = new Map((deptRes.results ?? []).map((r) => [str(r.code), { id: str(r.id), name: str(r.name) }]));

  for (let i = 0; i < input.length; i++) {
    const l = input[i];
    const err = (field: string, message: string) => errors.push({ line: i + 1, field, message });
    const kinds = [l?.jobCardIds, l?.pick, l?.needKey].filter(Boolean).length;
    if (kinds !== 1) { err("line", "A line needs job cards, a line of the need list, or a picked piece."); continue; }

    if (l.jobCardIds) {
      if (!Array.isArray(l.jobCardIds) || l.jobCardIds.length === 0) { err("jobCardIds", "Pick at least one job card."); continue; }
      for (const id of new Set(l.jobCardIds.map(String))) {
        if (taken.has(id) || skipped.some((s) => s.jobCardId === id)) continue;
        const x = exact.get(id);
        if (!x) err("jobCardIds", "A job card no longer exists. Reload the page.");
        else if (x.card.departmentCode !== dept) {
          err("jobCardIds", `${x.order.poNo} is a ${spareDeptName(x.card.departmentCode)} card. One production order is for one department.`);
        } else if (x.orderNo !== null) skipped.push({ jobCardId: id, orderNo: x.orderNo });
        else if (["COMPLETED", "TRANSFERRED", "CANCELLED"].includes(x.card.status)) skipped.push({ jobCardId: id, orderNo: "" });
        else put(x.card, x.order, i + 1);
      }
      continue;
    }

    const qty = Number(l.qty);
    if (!Number.isInteger(qty) || qty <= 0 || qty > 100000) { err("qty", "Quantity must be a whole number above 0."); continue; }
    need ??= await loadNeed(db, orgId);
    const groups = [...need.values()].filter((g) => g.kind.key.startsWith(`${dept}|`));

    let spec: SpareSpec | null = null;
    let open: OpenCard[];
    let sample: NeedGroup["sample"] | null = null;
    let specials = "";
    if (l.needKey) {
      const g = need.get(l.needKey);
      if (!g || !groups.includes(g)) { err("needKey", "This line is no longer on the need list. Reload the page."); continue; }
      open = g.open;
      sample = g.sample;
    } else {
      const p = l.pick!;
      if (str(p.deptCode).toUpperCase() !== dept) { err("department", `Pick a piece finished at ${spareDeptName(dept)}.`); continue; }
      catalog ??= await loadSpareCatalog(db, orgId);
      config ??= await loadSpareVariantConfig(db);
      const options = modelOptions(catalog, str(p.category), str(p.model), config.sofaSizes);
      if (options.parts.length === 0) { err("model", `${p.model || "This model"} has no active BOM to pick a part from.`); continue; }
      const r = resolveSpareLine(options, catalog.boms, { ...p, partId: str(p.partId), deptCode: dept });
      if ("error" in r) { err(r.error.field, r.error.message); continue; }
      const known = new Set((options.category === "SOFA" ? config.sofaSpecials : config.specials).map((s) => normalizeSpecial(s)));
      const strange = (p.specials ?? []).find((s) => normalizeSpecial(s) && !known.has(normalizeSpecial(s)));
      if (strange) { err("special", `"${strange}" is not on the special order list.`); continue; }
      const found = r.spec;
      spec = found;
      specials = (p.specials ?? []).join("; ");
      open = groups.flatMap((g) => g.open).filter(({ card, order }) => {
        const part = partFromWipKey(card.wipKey, order.model);
        return !!part && !!spareFits(found, orderPartOf(order.row, part, order.model, dept));
      });
      open.sort((a, b) => Number(a.covered) - Number(b.covered));
    }

    // The orders' own pieces first. A card is never split, so one that needs
    // more than what is left is passed over for a later one that fits.
    let left = qty;
    let blocked = 0;
    const mine: OpenCard[] = [];
    for (const o of open) {
      if (left === 0) break;
      if (taken.has(o.card.id)) continue;
      if (o.card.qty > left) { blocked = blocked ? Math.min(blocked, o.card.qty) : o.card.qty; continue; }
      mine.push(o);
      left -= o.card.qty;
    }
    if (blocked > 0 && left > 0) {
      const less = qty - left;
      err("qty", `The next order needs ${blocked} together. Enter ${less > 0 ? `${less} or ` : ""}${less + blocked}.`);
      continue;
    }

    // The rest is extra.
    let stock: Stock | null = null;
    if (left > 0) {
      if (!canMakeStock(dept)) {
        const n = qty - left;
        err("qty", `${spareDeptName(dept)} belongs to the customer order, so no extra pieces can be made. ` +
          (n > 0 ? `Orders are waiting for ${n} only.` : "No order is waiting for this piece."));
        continue;
      }
      if (l.needKey && left > (Number(l.stockQty) || 0)) {
        // Read again here, not from the screen: another planner may have been first.
        const first = await orderHolding(db, orgId, l.needKey);
        const n = qty - left;
        const still = n > 0 ? `only ${n} ${n === 1 ? "is" : "are"} still to make for orders` : "no order is waiting for more";
        err("qty", `${first ? `${first} already has some of these pieces` : "The orders changed"}: ${still}. Check the quantity and create again.`);
        continue;
      }
      catalog ??= await loadSpareCatalog(db, orgId);
      config ??= await loadSpareVariantConfig(db);
      const built = await buildStock(db, { dept, qty: left, spec, sample, specials, catalog, config, departments });
      if ("error" in built) { err(built.field, built.error); continue; }
      stock = built;
      stockTotal += left;
      if (stockTotal > MAX_STOCK_PIECES) {
        err("qty", `At most ${MAX_STOCK_PIECES} extra pieces can be ordered at once.`);
        continue;
      }
    }
    for (const o of mine) put(o.card, o.order, i + 1);
    if (stock) {
      const s = stock.spec;
      const line = lineOf(lineKind({
        dept, label: s.wipCode, category: s.category, model: s.model, wipType: s.wipType,
        part: { wipType: s.wipType, partName: s.partName, productCode: s.productCode },
        special: s.special, fabric: s.fabricCode, sizeLabel: s.sizeLabel, productCode: s.productCode,
      }));
      if (line.stock) line.stock.pos += stock.pos;
      else line.stock = stock;
      line.from.set("", i + 1);
      line.dues.push(...mine.map((o) => o.order.due).filter(Boolean));
    }
  }
  const all = [...out.values()];
  if (oneOrder && all.length > MAX_WORK_ORDER_LINES) errors.push({ line: 1, field: "line", message: `One production order holds at most ${MAX_WORK_ORDER_LINES} lines.` });
  if (oneOrder && all.reduce((n, l) => n + l.orderCards.length + (l.stock?.pos ?? 0), 0) > MAX_WORK_ORDER_CARDS) {
    errors.push({ line: 1, field: "line", message: `One production order holds at most ${MAX_WORK_ORDER_CARDS} job cards. Split it.` });
  }
  return { lines: all, skipped, errors, departments };
}

/** The newest production order with unfinished pieces of this need line. */
async function orderHolding(db: D1Database, orgId: string, needKey: string): Promise<string> {
  const row = await db
    .prepare(
      `SELECT o.order_no FROM work_order_lines l
         JOIN work_orders o ON o.id = l.work_order_id
         JOIN work_order_cards w ON w.work_order_id = l.work_order_id AND w.line_no = l.line_no AND w.active = 1
         JOIN job_cards jc ON jc.id = w.job_card_id
        WHERE o.org_id = ? AND l.line_key = ? AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED')
        ORDER BY o.created_at DESC LIMIT 1`,
    )
    .bind(orgId, needKey)
    .first<Row>();
  return row ? str(col(row, "order_no")) : "";
}

type ExactCard = { card: NeedCard; order: NeedOrder; orderNo: string | null };
async function loadExactCards(db: D1Database, orgId: string, ids: string[]): Promise<Map<string, ExactCard>> {
  const models = await loadProductModels(db, orgId);
  const out = new Map<string, ExactCard>();
  for (const part of chunks(ids, 200)) {
    const [cards, pos, on] = await Promise.all([
      db.prepare(`SELECT ${NEED_CARD_COLUMNS} FROM job_cards jc WHERE jc.id IN (${marks(part)})`).bind(...part).all<Row>(),
      db
        .prepare(`SELECT * FROM production_orders WHERE id IN (SELECT jc.production_order_id FROM job_cards jc WHERE jc.id IN (${marks(part)}))`)
        .bind(...part)
        .all<Row>(),
      db
        .prepare(
          `SELECT w.job_card_id, o.order_no FROM work_order_cards w JOIN work_orders o ON o.id = w.work_order_id
            WHERE w.active = 1 AND w.job_card_id IN (${marks(part)})`,
        )
        .bind(...part)
        .all<Row>(),
    ]);
    const orders = new Map((pos.results ?? []).map((p) => [str(p.id), toNeedOrder(p, models, false, false)]));
    const held = new Map((on.results ?? []).map((r) => [str(col(r, "job_card_id")), str(col(r, "order_no"))]));
    for (const r of cards.results ?? []) {
      const order = orders.get(str(col(r, "production_order_id")));
      if (order) out.set(str(r.id), { card: toNeedCard(r, order.row.quantity), order, orderNo: held.get(str(r.id)) ?? null });
    }
  }
  return out;
}

/** The extra pieces of one line: the piece, and the job cards of ONE set, built
 *  from the BOM exactly as a customer order's, up to the ordered department. */
async function buildStock(
  db: D1Database,
  p: {
    dept: string; qty: number; spec: SpareSpec | null; sample: NeedGroup["sample"] | null; specials: string;
    catalog: SpareCatalog; config: SpareVariantConfig; departments: Map<string, { id: string; name: string }>;
  },
): Promise<Stock | { field: string; error: string }> {
  const { dept, catalog, sample } = p;
  let spec = p.spec;
  let source: Omit<StockPiece, "productId" | "productName">;
  if (sample) {
    // Copy of a piece the orders need: same product, size, heights, specials.
    const { card, order } = sample;
    const f = (k: string) => col(order.row, k);
    const cannot = { field: "qty", error: `No extra pieces of ${card.wipLabel} can be made: the system could not match them to an order later. Order only what is waiting.` };
    spec = specOfCard(catalog, p.config, order.row, card);
    if (!spec) return cannot;
    source = {
      productCode: str(f("product_code")), itemCategory: order.category, sizeCode: str(f("size_code")),
      sizeLabel: str(f("size_label")), fabricCode: str(f("fabric_code")), gapInches: num(f("gap_inches")),
      divanHeightInches: num(f("divan_height_inches")), legHeightInches: num(f("leg_height_inches")),
      specialOrder: str(f("special_order")),
    };
  } else {
    const divan = spec!.divanHeightInches ?? 0;
    source = {
      productCode: spec!.productCode, itemCategory: spec!.category, sizeCode: spec!.sizeCode, sizeLabel: spec!.sizeLabel,
      fabricCode: spec!.fabricCode, gapInches: spec!.totalHeightInches != null ? spec!.totalHeightInches - divan : 0,
      divanHeightInches: divan, legHeightInches: 0, specialOrder: p.specials,
    };
  }
  const s = spec!;
  const code = str(source.productCode);
  const bom = catalog.boms.get(code);
  const wip = bom && breakBomIntoJobCardWips(bom.wipComponents, parseL1Processes(bom.l1Processes), code, {
    productCode: code, model: bom.baseModel ?? code, sizeLabel: str(source.sizeLabel), sizeCode: str(source.sizeCode),
    fabricCode: str(source.fabricCode), divanHeightInches: source.divanHeightInches ?? null,
    legHeightInches: source.legHeightInches ?? null, gapInches: source.gapInches ?? null,
  }).find((w) => {
    const part = partFromWipKey(w.wipKey, s.model);
    return part?.wipType === s.wipType && part.partName === s.partName;
  });
  const setQty = wip ? Math.max(1, Math.floor(wip.quantityMultiplier)) : 1;
  const cards = (wip?.processes ?? []).flatMap((step, sequence) => {
    const d = p.departments.get(step.deptCode);
    return d
      ? [{
          id: String(sequence), departmentId: d.id, departmentCode: step.deptCode, departmentName: d.name, sequence,
          wipKey: wip!.wipKey, wipCode: step.wipCode || wip!.wipCode, wipType: wip!.wipType,
          wipLabel: step.wipLabel || wip!.wipLabel, wipQty: setQty, estMinutes: step.minutes, category: step.category,
          productionTimeMinutes: step.minutes, branchKey: step.branchKey ?? "",
        }]
      : [];
  });
  const target = cards.find((c) => c.departmentCode === dept);
  if (!target || target.wipLabel !== s.wipCode) {
    return { field: "pick", error: `The BOM of ${code} does not make ${s.wipCode} at ${spareDeptName(dept)}.` };
  }
  if (p.qty % setQty !== 0) return { field: "qty", error: `These are made in sets of ${setQty}. Enter a multiple of ${setQty}.` };
  const product = await db.prepare("SELECT id, name FROM products WHERE code = ? LIMIT 1").bind(code).first<Row>();
  const steps = cardsCoveredBy(target, cards).sort((a, b) => a.sequence - b.sequence);
  const first = steps[0].sequence;
  return {
    spec: s, label: s.wipCode, setQty, pos: p.qty / setQty,
    piece: { ...source, productId: str(product?.id), productName: str(product?.name) || code },
    cards: steps.map(({ id: _id, ...c }) => ({ ...c, prerequisiteMet: c.sequence === first ? 1 : 0 })),
  };
}

async function writeOrder(
  db: D1Database,
  p: {
    orgId: string; actor: SpareActor; dept: string; requestId: string; requestJson: string; body: WorkOrderCreateBody;
    lines: Line[]; skipped: WorkOrderSkipped[]; toSend: OrderRow[];
  },
): Promise<CreateOutcome> {
  // Loaded here because production-orders/_helpers.ts uses the stock half.
  const { ensurePendingMigrations, genItemId, genJcId, genPoId, genSoId, nextSOHNumber } =
    await import("../routes/production-orders/_helpers");
  await ensurePendingMigrations(db); // job_cards.distributed_by
  const nowIso = new Date().toISOString();
  const today = todayYmdMY();
  const prefix = `PRD-${mytYymm()}-`;
  const last = await db
    .prepare("SELECT order_no FROM work_orders WHERE order_no LIKE ? ORDER BY LENGTH(order_no) DESC, order_no DESC LIMIT 1")
    .bind(`${prefix}%`)
    .first<Row>();
  const seq = last ? parseInt(str(col(last, "order_no")).slice(prefix.length), 10) || 0 : 0;
  const orderNo = `${prefix}${String(seq + 1).padStart(3, "0")}`;
  const id = `wo-${crypto.randomUUID()}`;
  const token = newWorkOrderToken();
  const result: WorkOrderCreateResult = { id, orderNo, barcode: formatWorkOrderCode(token), skipped: p.skipped, alsoSent: p.toSend.map((o) => o.orderNo) };
  const sentAt = p.body.markSent ? nowIso : null;

  const orderCardIds = p.lines.flatMap((l) => l.orderCards.map((c) => c.id));
  const allDues = p.lines.flatMap((l) => l.dues).sort();
  const stockSoIds: string[] = [];
  const cardIds = [...orderCardIds];
  const stockRows: D1PreparedStatement[] = [];
  const stockCards: unknown[][] = [];
  if (p.lines.some((l) => l.stock)) {
    const blankDueDates = !(await loadLeadTimeSettings(db)).autoScheduleEnabled;
    let sohNo = await nextSOHNumber(db);
    for (const [i, l] of p.lines.entries()) {
      const s = l.stock;
      if (!s) continue;
      // Not asked for a date: no earlier than the last order they are made with.
      const due = p.body.dueDate || [...l.dues].sort().at(-1) || allDues.at(-1) || today;
      const soId = genSoId();
      const reference = `Extra pieces (${s.label})`;
      stockSoIds.push(soId);
      stockRows.push(...stockSalesOrderStatements(db as never, {
        soId, itemId: genItemId(), sohNo, today, nowIso, dueDate: due, quantity: s.pos, piece: s.piece, reference,
        itemNotes: `${reference} on ${orderNo}`,
      }) as unknown as D1PreparedStatement[]);
      for (let n = 1; n <= s.pos; n++) {
        const poId = genPoId();
        const cards = s.cards.map((c) => ({ ...c, id: genJcId(), dueDate: blankDueDates ? "" : due }));
        const own = cards.find((c) => c.departmentCode === p.dept && c.wipLabel === s.spec.wipCode)!;
        stockRows.push(...stockPieceStatements(db as never, {
          poId, poNo: `${sohNo}-${String(n).padStart(2, "0")}`, soId, sohNo, lineNo: n, quantity: 1, piece: s.piece, reference,
          notes: `Extra piece for stock, up to ${spareDeptName(p.dept)}. Made for ${orderNo}.`,
          firstDept: str(cards[0].departmentCode), today, nowIso, targetEndDate: due, cards,
        }) as unknown as D1PreparedStatement[]);
        stockCards.push([id, own.id, i + 1, poId, 1, s.setQty, "WAITING", sentAt ? 1 : 0]);
        cardIds.push(own.id);
      }
      const [, head, no] = /^(.*-)(\d+)$/.exec(sohNo)!;
      sohNo = `${head}${String(Number(no) + 1).padStart(3, "0")}`;
    }
  }

  await db.batch([
    ...docNoGuardStatements(db, "work_orders", orderNo),
    db
      .prepare(
        `INSERT INTO work_orders (id, org_id, order_no, barcode_token, dept_code, source, request_id, request_json,
           result_json, due_date, created_at, created_by, created_by_name, sent_at, sent_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, p.orgId, orderNo, token, p.dept, p.body.source, p.requestId, p.requestJson, JSON.stringify(result),
        p.body.dueDate || null, nowIso, p.actor.id, p.actor.name, sentAt, sentAt ? p.actor.name : null),
    ...p.lines.map((l, i) =>
      db
        .prepare(
          `INSERT INTO work_order_lines (work_order_id, line_no, line_key, wip_code, category, model, part_name,
             size_label, fabric_code, special, spec_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, i + 1, l.kind.key, l.kind.wipCode, l.kind.category, l.kind.model, l.kind.partName, l.kind.sizeLabel,
          l.kind.fabricCode, l.kind.special, l.stock ? JSON.stringify(l.stock.spec) : null)),
    // Hold the cards, then read each one's status inside this transaction: the
    // CHECK on added_status refuses the save if one was finished meanwhile, the
    // unique index if one went on another order.
    ...chunks([...orderCardIds].sort(), 200).map((part) =>
      db.prepare(`UPDATE job_cards SET sequence = sequence WHERE id IN (${marks(part)})`).bind(...part)),
    ...p.lines.flatMap((l, i) =>
      chunks(l.orderCards.map((c) => c.id), 200).map((part) =>
        db
          .prepare(
            `INSERT INTO work_order_cards (work_order_id, job_card_id, line_no, production_order_id, is_stock, qty, added_status, stamped_sent)
             SELECT o.id, jc.id, l.line_no, jc.production_order_id, 0, COALESCE(NULLIF(jc.wip_qty, 0), NULLIF(po.quantity, 0), 1), jc.status,
                    CASE WHEN o.sent_at IS NOT NULL AND COALESCE(jc.distributed_at, '') = '' THEN 1 ELSE 0 END
               FROM work_orders o
               JOIN work_order_lines l ON l.work_order_id = o.id
               JOIN job_cards jc ON jc.id IN (${marks(part)})
               JOIN production_orders po ON po.id = jc.production_order_id
              WHERE o.id = ? AND l.line_no = ?`,
          )
          .bind(...part, id, i + 1))),
    ...stockRows,
    ...chunks(stockCards, 50).map((part) =>
      db
        .prepare(
          `INSERT INTO work_order_cards (work_order_id, job_card_id, line_no, production_order_id, is_stock, qty, added_status, stamped_sent)
           VALUES ${part.map((r) => `(${marks(r)})`).join(", ")}`,
        )
        .bind(...part.flat())),
    ...(sentAt ? stampSent(db, id, p.actor, nowIso) : []),
    ...p.toSend.flatMap((o) => sendStatements(db, o.id, p.actor, nowIso)),
  ]);
  return { ok: true, replayed: false, result, stockSoIds, cardIds, sentOrders: p.toSend };
}

/** Tick Sent on the order's open cards. A card already sent keeps its stamp. */
function stampSent(db: D1Database, id: string, actor: SpareActor, nowIso: string): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE job_cards SET distributed_by = ?, distributed_at = ?, updated_at = ?
          WHERE COALESCE(distributed_at, '') = ''
            AND id IN (SELECT w.job_card_id FROM work_order_cards w WHERE w.work_order_id = ? AND w.active = 1 AND w.stamped_sent = 1)`,
      )
      .bind(actor.name, nowIso, nowIso, id),
  ];
}

// ---------------------------------------------------------------------------
// Send, cancel
// ---------------------------------------------------------------------------
export type OrderRow = { id: string; orderNo: string; token: string; dept: string; cancelled: boolean; sentAt: string };
const ORDER_COLUMNS = "o.id, o.order_no, o.barcode_token, o.dept_code, o.cancelled_at, o.sent_at";
const toOrder = (r: Row): OrderRow => ({
  id: str(r.id), orderNo: str(col(r, "order_no")), token: str(col(r, "barcode_token")), dept: str(col(r, "dept_code")),
  cancelled: !!col(r, "cancelled_at"), sentAt: str(col(r, "sent_at")),
});

/** The open orders, not sent yet, that these cards are on. */
async function loadUnsent(db: D1Database, orgId: string, jobCardIds: string[]): Promise<OrderRow[]> {
  const out = new Map<string, OrderRow>();
  for (const part of chunks(jobCardIds, 500)) {
    const res = await db
      .prepare(
        `SELECT DISTINCT ${ORDER_COLUMNS} FROM work_orders o JOIN work_order_cards w ON w.work_order_id = o.id
          WHERE o.org_id = ? AND o.cancelled_at IS NULL AND o.sent_at IS NULL AND w.active = 1 AND w.job_card_id IN (${marks(part)})`,
      )
      .bind(orgId, ...part)
      .all<Row>();
    for (const r of res.results ?? []) out.set(str(r.id), toOrder(r));
  }
  return [...out.values()].sort((a, b) => a.orderNo.localeCompare(b.orderNo));
}

export async function findWorkOrders(rawDb: D1Database, orgId: string, ids: string[]): Promise<Map<string, OrderRow>> {
  const db = freshReads(rawDb);
  await ensureWorkOrderTables(db);
  const res = await db
    .prepare(`SELECT ${ORDER_COLUMNS} FROM work_orders o WHERE o.org_id = ? AND o.id IN (${marks(ids)})`)
    .bind(orgId, ...ids)
    .all<Row>();
  return new Map((res.results ?? []).map((r) => [str(r.id), toOrder(r)]));
}

export async function findWorkOrder(rawDb: D1Database, orgId: string, by: { id: string } | { token: string }): Promise<OrderRow | null> {
  const db = freshReads(rawDb);
  await ensureWorkOrderTables(db);
  const [field, value] = "id" in by ? ["id", by.id] : ["barcode_token", by.token];
  const r = await db
    .prepare(`SELECT ${ORDER_COLUMNS} FROM work_orders o WHERE o.org_id = ? AND o.${field} = ?`)
    .bind(orgId, value)
    .first<Row>();
  return r ? toOrder(r) : null;
}

/** Marks the orders and their open cards Sent, all in one transaction. */
export async function sendWorkOrders(db: D1Database, orders: OrderRow[], actor: SpareActor): Promise<void> {
  const { ensurePendingMigrations } = await import("../routes/production-orders/_helpers");
  await ensurePendingMigrations(db);
  const nowIso = new Date().toISOString();
  await db.batch(orders.flatMap((o) => sendStatements(db, o.id, actor, nowIso)));
}

/** The production orders' own finish-by date. The job cards keep theirs. */
export async function setDueDate(db: D1Database, ids: string[], dueDate: string | null): Promise<void> {
  await db
    .prepare(`UPDATE work_orders SET due_date = ? WHERE id IN (${marks(ids)}) AND cancelled_at IS NULL`)
    .bind(dueDate, ...ids)
    .run();
}

function sendStatements(db: D1Database, id: string, actor: SpareActor, nowIso: string): D1PreparedStatement[] {
  return [
    db
      .prepare("UPDATE work_orders SET sent_by_name = COALESCE(sent_by_name, ?), sent_at = COALESCE(sent_at, ?) WHERE id = ? AND cancelled_at IS NULL")
      .bind(actor.name, nowIso, id),
    db
      .prepare(
        `UPDATE work_order_cards SET stamped_sent = 1
          WHERE work_order_id = ? AND active = 1
            AND job_card_id IN (SELECT jc.id FROM job_cards jc
                                 WHERE COALESCE(jc.distributed_at, '') = '' AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED'))`,
      )
      .bind(id),
    ...stampSent(db, id, actor, nowIso),
  ];
}

/** Does it still have a piece to make? A finished order cannot be cancelled. */
export async function hasOpenCards(rawDb: D1Database, workOrderId: string): Promise<boolean> {
  const r = await freshReads(rawDb)
    .prepare(
      `SELECT COUNT(*) AS n FROM work_order_cards w JOIN job_cards jc ON jc.id = w.job_card_id
        WHERE w.work_order_id = ? AND w.active = 1 AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED')`,
    )
    .bind(workOrderId)
    .first<Row>();
  return num(r?.n) > 0;
}

/** The customers' production orders whose unfinished cards it holds. */
export async function openCustomerOrders(rawDb: D1Database, workOrderId: string): Promise<string[]> {
  const res = await freshReads(rawDb)
    .prepare(
      `SELECT DISTINCT w.production_order_id FROM work_order_cards w JOIN job_cards jc ON jc.id = w.job_card_id
        WHERE w.work_order_id = ? AND w.active = 1 AND w.is_stock = 0 AND jc.status = 'WAITING'`,
    )
    .bind(workOrderId)
    .all<Row>();
  return (res.results ?? []).map((r) => str(col(r, "production_order_id")));
}

/** The unfinished production orders of its extra pieces. */
export async function openStockOrders(rawDb: D1Database, workOrderId: string): Promise<string[]> {
  const res = await freshReads(rawDb)
    .prepare(
      `SELECT w.production_order_id FROM work_order_cards w
         JOIN job_cards jc ON jc.id = w.job_card_id
         JOIN production_orders po ON po.id = w.production_order_id
        WHERE w.work_order_id = ? AND w.is_stock = 1
          AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED') AND po.status NOT IN ('COMPLETED', 'CANCELLED')
        ORDER BY po.po_no`,
    )
    .bind(workOrderId)
    .all<Row>();
  return (res.results ?? []).map((r) => str(col(r, "production_order_id")));
}

/** Close the order: every card is let go. A Sent tick this order set comes off
 *  an unfinished card, or nobody would see that it has to be made again. */
export async function closeWorkOrder(db: D1Database, order: OrderRow, actor: SpareActor): Promise<void> {
  const nowIso = new Date().toISOString();
  await db.batch([
    db
      .prepare("UPDATE work_orders SET cancelled_at = ?, cancelled_by_name = ? WHERE id = ? AND cancelled_at IS NULL")
      .bind(nowIso, actor.name, order.id),
    db
      .prepare(
        `UPDATE job_cards SET distributed_at = NULL, distributed_by = NULL, updated_at = ?
          WHERE status NOT IN ('COMPLETED', 'TRANSFERRED')
            AND id IN (SELECT w.job_card_id FROM work_order_cards w WHERE w.work_order_id = ? AND w.active = 1 AND w.stamped_sent = 1)`,
      )
      .bind(nowIso, order.id),
    db
      .prepare(
        `UPDATE work_order_cards SET active = 0,
                closed_reason = CASE WHEN EXISTS (SELECT 1 FROM job_cards jc WHERE jc.id = work_order_cards.job_card_id
                                                     AND jc.status IN ('COMPLETED', 'TRANSFERRED'))
                                     THEN 'DONE' ELSE 'FREED' END
          WHERE work_order_id = ? AND active = 1`,
      )
      .bind(order.id),
  ]);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
/** Finished orders are archived after 90 days, so read both. */
export async function sources(db: D1Database): Promise<{ cards: string; pos: string }> {
  const [cards, pos] = await Promise.all([
    archiveUnionSource(db, "job_cards", "job_cards_archive"),
    archiveUnionSource(db, "production_orders", "production_orders_archive"),
  ]);
  return { cards: cards ?? "job_cards", pos: pos ?? "production_orders" };
}

const DONE_SQL = "(w.closed_reason = 'DONE' OR (w.closed_reason IS NULL AND jc.status IN ('COMPLETED', 'TRANSFERRED')))";
/** A cancelled or deleted job card no longer counts, unless the whole order is
 *  cancelled: then it still shows what it was for. */
const COUNTS_SQL = "(w.closed_reason IS NOT NULL OR (jc.id IS NOT NULL AND jc.status <> 'CANCELLED'))";
/** A piece taken off (work-order-reduce.ts) is no longer part of the order. */
const ON_ORDER_SQL = "COALESCE(w.closed_reason, '') <> 'REMOVED'";
/** Unfinished, and its order is on hold: nobody can finish it now. */
const HELD_SQL = `(w.active = 1 AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED')
   AND (po.status = 'ON_HOLD' OR so.status = 'ON_HOLD'))`;

/** One row per order with its quantities and status, counted from the cards. */
async function headerSql(db: D1Database): Promise<string> {
  const { cards, pos } = await sources(db);
  return `SELECT o.id, o.org_id, o.order_no, o.barcode_token, o.dept_code, o.source, o.created_at, o.created_by_name, o.sent_at,
                 o.sent_by_name, o.cancelled_at, o.cancelled_by_name, o.due_date,
                 COALESCE(a.qty, 0) AS qty, COALESCE(a.done_qty, 0) AS done_qty, COALESCE(a.stock_qty, 0) AS stock_qty, a.first_due,
                 COALESCE(a.held_qty, 0) AS held_qty,
                 CASE WHEN o.cancelled_at IS NOT NULL OR COALESCE(a.qty, 0) = 0 THEN 'CANCELLED'
                      WHEN a.done_qty >= a.qty THEN 'DONE'
                      WHEN a.done_qty > 0 OR a.started > 0 THEN 'IN_PROGRESS'
                      WHEN o.sent_at IS NOT NULL THEN 'SENT'
                      ELSE 'OPEN' END AS live_status
            FROM work_orders o
            LEFT JOIN (
              SELECT w.work_order_id,
                     SUM(CASE WHEN ${COUNTS_SQL} THEN w.qty ELSE 0 END) AS qty,
                     SUM(CASE WHEN ${DONE_SQL} THEN w.qty ELSE 0 END) AS done_qty,
                     SUM(CASE WHEN w.is_stock = 1 AND ${COUNTS_SQL} THEN w.qty ELSE 0 END) AS stock_qty,
                     SUM(CASE WHEN ${HELD_SQL} THEN w.qty ELSE 0 END) AS held_qty,
                     SUM(CASE WHEN jc.status IN ('IN_PROGRESS', 'PAUSED') THEN 1 ELSE 0 END) AS started,
                     MIN(CASE WHEN ${COUNTS_SQL} THEN NULLIF(po.target_end_date, '') END) AS first_due
                FROM work_order_cards w
                LEFT JOIN ${cards} jc ON jc.id = w.job_card_id
                LEFT JOIN ${pos} po ON po.id = w.production_order_id
                LEFT JOIN sales_orders so ON so.id = po.sales_order_id
               WHERE ${ON_ORDER_SQL}
               GROUP BY w.work_order_id
            ) a ON a.work_order_id = o.id`;
}

const toHeader = (r: Row): WorkOrderHeader => ({
  id: str(r.id),
  orderNo: str(col(r, "order_no")),
  barcode: formatWorkOrderCode(str(col(r, "barcode_token"))),
  dept: str(col(r, "dept_code")),
  deptName: spareDeptName(str(col(r, "dept_code"))),
  source: str(r.source) as WorkOrderSource,
  status: str(col(r, "live_status")) as WorkOrderStatus,
  qty: num(r.qty),
  doneQty: num(col(r, "done_qty")),
  stockQty: num(col(r, "stock_qty")),
  heldQty: num(col(r, "held_qty")),
  createdAt: str(col(r, "created_at")),
  createdByName: str(col(r, "created_by_name")),
  sentAt: str(col(r, "sent_at")) || null,
  sentByName: str(col(r, "sent_by_name")),
  cancelledAt: str(col(r, "cancelled_at")) || null,
  cancelledByName: str(col(r, "cancelled_by_name")),
  dueDate: str(col(r, "due_date")).slice(0, 10) || null,
  firstDue: str(col(r, "first_due")).slice(0, 10) || null,
});

export async function listWorkOrders(
  rawDb: D1Database, orgId: string,
  f: { status: string; dept: string; q: string; page: number; limit: number },
): Promise<{ data: WorkOrderHeader[]; total: number; counts: WorkOrderCounts }> {
  const db = freshReads(rawDb);
  await ensureWorkOrderTables(db);
  const { cards: _cards, pos } = await sources(db);
  const where = ["t.org_id = ?"];
  const binds: unknown[] = [orgId];
  const open = "t.live_status IN ('OPEN', 'SENT', 'IN_PROGRESS')";
  // Not finished, and past its finish-by date; without one, the first delivery.
  const overdue = `(${open} AND SUBSTR(COALESCE(NULLIF(t.due_date, ''), t.first_due), 1, 10) < ?)`;
  const today = todayYmdMY();
  const [only, onlyBinds]: [string, string[]] =
    f.status === "open" ? [open, []]
    : f.status === "overdue" ? [overdue, [today]]
    : f.status === "done" ? ["t.live_status = 'DONE'", []]
    : f.status === "cancelled" ? ["t.live_status = 'CANCELLED'", []]
    : ["1 = 1", []];
  if (f.dept) { where.push("t.dept_code = ?"); binds.push(f.dept); }
  if (f.q) {
    const like = `%${f.q.toLowerCase()}%`;
    where.push(
      `(LOWER(t.order_no) LIKE ?
        OR EXISTS (SELECT 1 FROM work_order_lines l WHERE l.work_order_id = t.id AND LOWER(l.wip_code) LIKE ?)
        OR EXISTS (SELECT 1 FROM work_order_cards wc JOIN ${pos} p ON p.id = wc.production_order_id
                    WHERE wc.work_order_id = t.id AND COALESCE(wc.closed_reason, '') <> 'REMOVED' AND (LOWER(p.po_no) LIKE ? OR LOWER(p.customer_name) LIKE ?)))`,
    );
    binds.push(like, like, like, like);
  }
  const from = `FROM (${await headerSql(db)}) t WHERE ${where.join(" AND ")}`;
  const [rows, count] = await Promise.all([
    db
      .prepare(`SELECT t.* ${from} AND ${only} ORDER BY t.created_at DESC, t.order_no DESC, id DESC LIMIT ? OFFSET ?`)
      .bind(...binds, ...onlyBinds, f.limit, (f.page - 1) * f.limit)
      .all<Row>(),
    db
      .prepare(
        `SELECT SUM(CASE WHEN ${only} THEN 1 ELSE 0 END) AS n, SUM(CASE WHEN ${open} THEN 1 ELSE 0 END) AS open_n,
                SUM(CASE WHEN ${overdue} THEN 1 ELSE 0 END) AS overdue_n ${from}`,
      )
      .bind(...onlyBinds, today, ...binds)
      .first<Row>(),
  ]);
  return {
    data: (rows.results ?? []).map(toHeader), total: num(count?.n),
    counts: { open: num(count && col(count, "open_n")), overdue: num(count && col(count, "overdue_n")) },
  };
}

/** Many orders with their lines and cards, in the order asked for. */
export async function loadWorkOrders(rawDb: D1Database, orgId: string, ids: string[]): Promise<WorkOrderPrint[]> {
  const db = freshReads(rawDb);
  await ensureWorkOrderTables(db);
  if (ids.length === 0) return [];
  const src = await sources(db);
  const inIds = marks(ids);
  const [heads, lines, cards] = await Promise.all([
    db.prepare(`SELECT t.* FROM (${await headerSql(db)}) t WHERE t.org_id = ? AND t.id IN (${inIds})`).bind(orgId, ...ids).all<Row>(),
    db.prepare(`SELECT * FROM work_order_lines WHERE work_order_id IN (${inIds}) ORDER BY work_order_id, line_no`).bind(...ids).all<Row>(),
    db
      .prepare(
        `SELECT w.work_order_id, w.line_no, w.job_card_id, w.is_stock, w.qty, w.closed_reason,
                CASE WHEN w.closed_reason = 'FREED' THEN 'CANCELLED'
                     WHEN w.closed_reason = 'DONE' AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED') THEN 'DONE_BEFORE'
                     ELSE jc.status END AS card_status,
                CASE WHEN ${HELD_SQL} THEN 1 ELSE 0 END AS held,
                jc.completed_date, jc.pic1_name, jc.pic2_name, po.po_no, po.customer_name, po.target_end_date,
                po.sales_order_id, po.consignment_order_id
           FROM work_order_cards w
           LEFT JOIN ${src.cards} jc ON jc.id = w.job_card_id
           LEFT JOIN ${src.pos} po ON po.id = w.production_order_id
           LEFT JOIN sales_orders so ON so.id = po.sales_order_id
          WHERE w.work_order_id IN (${inIds}) AND ${COUNTS_SQL} AND ${ON_ORDER_SQL}
          ORDER BY w.is_stock, COALESCE(NULLIF(po.target_end_date, ''), '9999'), po.po_no`,
      )
      .bind(...ids)
      .all<Row>(),
  ]);
  const cardsOf = new Map<string, Row[]>();
  for (const r of cards.results ?? []) {
    const k = `${str(col(r, "work_order_id"))}|${num(col(r, "line_no"))}`;
    cardsOf.set(k, [...(cardsOf.get(k) ?? []), r]);
  }
  const headOf = new Map((heads.results ?? []).map((r) => [str(r.id), r]));
  return ids.flatMap((id) => {
    const head = headOf.get(id);
    if (!head) return [];
    const token = str(col(head, "barcode_token"));
    const own = (lines.results ?? []).filter((l) => str(col(l, "work_order_id")) === id);
    return [{
      ...toHeader(head),
      lines: own.flatMap((l): WorkOrderLine[] => {
        const lineNo = num(col(l, "line_no"));
        const rows = cardsOf.get(`${id}|${lineNo}`) ?? [];
        if (rows.length === 0) return []; // every piece was taken off or cancelled
        const sum = (pick: (r: Row) => boolean) => rows.filter(pick).reduce((n, r) => n + num(r.qty), 0);
        const isStock = (r: Row) => num(col(r, "is_stock")) === 1;
        const isDone = (r: Row) => ["COMPLETED", "TRANSFERRED", "DONE_BEFORE"].includes(str(col(r, "card_status")));
        return [{
          lineNo, wipCode: str(col(l, "wip_code")), partName: str(col(l, "part_name")), sizeLabel: str(col(l, "size_label")),
          fabricCode: str(col(l, "fabric_code")), special: str(l.special), qty: sum(() => true), doneQty: sum(isDone),
          forOrdersQty: sum((r) => !isStock(r)), stockQty: sum(isStock), barcode: formatWorkOrderCode(token, lineNo),
          cards: rows.map((r): WorkOrderCard => {
            const freed = str(col(r, "closed_reason")) === "FREED";
            return {
              jobCardId: str(col(r, "job_card_id")), poNo: str(col(r, "po_no")), customer: str(col(r, "customer_name")),
              salesOrderId: str(col(r, "sales_order_id")), consignmentOrderId: str(col(r, "consignment_order_id")),
              isStock: isStock(r), due: str(col(r, "target_end_date")).slice(0, 10) || null, status: str(col(r, "card_status")),
              completedDate: freed ? null : str(col(r, "completed_date")).slice(0, 10) || null,
              workerName: freed ? "" : [str(col(r, "pic1_name")), str(col(r, "pic2_name"))].filter(Boolean).join(" / "),
              blocked: num(r.held) === 1 ? "ON_HOLD" : "",
            };
          }),
        }];
      }),
    }];
  });
}

/** `withMaterials` false: at once, without the MRP plan (over a second). */
export async function loadWorkOrderDetail(db: D1Database, orgId: string, id: string, withMaterials = true): Promise<WorkOrderDetail | null> {
  const [order] = await loadWorkOrders(db, orgId, [id]);
  if (!order) return null;
  if (!withMaterials || order.status === "DONE" || order.status === "CANCELLED") return { ...order, materials: [] };
  try {
    return { ...order, materials: await orderMaterials(db, order.dept, id) };
  } catch (e) {
    console.error(`[work-order] materials of ${order.orderNo} could not be read`, e);
    return { ...order, materials: [], materialsError: "The materials could not be checked. Reload to try again." };
  }
}

/** What the unfinished cards still need, as the MRP page plans it. */
async function orderMaterials(db: D1Database, dept: string, workOrderId: string): Promise<WorkOrderMaterial[]> {
  const res = await db
    .prepare(
      `SELECT ${WANTED_COLUMNS} FROM work_order_cards w
         JOIN job_cards jc ON jc.id = w.job_card_id
         JOIN production_orders po ON po.id = w.production_order_id
        WHERE w.work_order_id = ? AND w.active = 1 AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED')`,
    )
    .bind(workOrderId)
    .all<Row>();
  const wanted = (await loadWanted(db, dept, res.results ?? [])).flatMap((x) => x.keys);
  return wanted.length > 0 ? pickMaterials(await buildMrpPlan(db), dept, new Set(wanted)) : [];
}

const WANTED_COLUMNS =
  "jc.id, jc.wip_key, po.id AS production_order_id, po.sales_order_id, po.consignment_order_id, po.fabric_code, po.item_category";

/** The part of the plan each card is about: `order|wip`, or `order|*`. */
async function loadWanted(db: D1Database, dept: string, rows: Row[]): Promise<{ cardId: string; poId: string; keys: string[] }[]> {
  const out = [];
  for (const r of rows) {
    const poId = str(col(r, "production_order_id"));
    const wipKey = str(col(r, "wip_key"));
    const merged = dept === "FAB_CUT" && wipKey.endsWith("::FAB_CUT");
    const keys = [`${poId}|${merged ? "*" : wipKey}`];
    out.push({ cardId: str(r.id), poId, keys });
    if (!merged || str(col(r, "item_category")).toUpperCase() !== "SOFA") continue;
    // A sofa set has one Fab Cut card for all its orders of that fabric.
    const set = await db
      .prepare(
        `SELECT p.id FROM production_orders p
          WHERE COALESCE(p.sales_order_id, p.consignment_order_id) = ? AND p.fabric_code = ? AND p.item_category = 'SOFA'
            AND NOT EXISTS (SELECT 1 FROM job_cards j WHERE j.production_order_id = p.id AND j.department_code = 'FAB_CUT')`,
      )
      .bind(str(col(r, "sales_order_id")) || str(col(r, "consignment_order_id")), str(col(r, "fabric_code")))
      .all<Row>();
    keys.push(...(set.results ?? []).map((s) => `${str(s.id)}|*`));
  }
  return out;
}

function pickMaterials(plan: MrpPlan, dept: string, wanted: Set<string>): WorkOrderMaterial[] {
  const rank = { READY: 0, WAITING_PO: 1, SHORT: 2 } as const;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return plan.materials.flatMap((m): WorkOrderMaterial[] => {
    const mine = m.orders.filter(
      (o) => o.dept === dept && (wanted.has(`${o.productionOrderId}|*`) || wanted.has(`${o.productionOrderId}|${o.wipKey}`)),
    );
    if (mine.length === 0) return [];
    return [{
      code: m.code, description: m.description, uom: m.uom,
      needed: round(mine.reduce((n, o) => n + o.required, 0)), stock: m.stock, onPurchaseOrder: m.poOutstanding,
      short: round(mine.reduce((n, o) => n + o.shortQty, 0)),
      status: mine.reduce<WorkOrderMaterial["status"]>((s, o) => (rank[o.status] > rank[s] ? o.status : s), "READY"),
    }];
  });
}

/** What lines that are not saved yet would need. The orders' own cards are in
 *  the plan already; the extra pieces are added to it as if they were open. */
export async function previewMaterials(
  rawDb: D1Database, orgId: string, body: WorkOrderMaterialsBody,
): Promise<{ ok: true; result: WorkOrderMaterialsResult } | { ok: false; error: string; errors: WorkOrderLineError[] }> {
  const db = freshReads(rawDb);
  const dept = str(body.dept).toUpperCase();
  const { lines } = body;
  const bad = (error: string, errors: WorkOrderLineError[] = []) => ({ ok: false as const, error, errors });
  if (!isWorkOrderDept(dept)) return bad("Pick a department.");
  if (!Array.isArray(lines) || lines.length === 0) return bad("Add at least one line.");
  if (lines.length > MAX_CHECK_LINES) return bad(`Check at most ${MAX_CHECK_LINES} lines at once.`);
  await ensureWorkOrderTables(db);
  const plan = await planLines(db, orgId, dept, lines, false);
  if (plan.errors.length > 0) return bad("Some lines need fixing before their materials can be checked.", plan.errors);

  const notIncluded = new Map<string, { line: number; reason: string }>();
  const leaveOut = (line: number, reason: string) => notIncluded.set(`${line}|${reason}`, { line, reason });
  for (const s of plan.skipped) {
    const line = lines.findIndex((l) => l.jobCardIds?.map(String).includes(s.jobCardId)) + 1;
    leaveOut(line, s.orderNo ? `Already on ${s.orderNo}.` : "Already finished.");
  }

  const lineOfCard = new Map(plan.lines.flatMap((l) => l.orderCards.map((c) => [c.id, l.from.get(c.id)!] as const)));
  const ids = [...lineOfCard.keys()];
  const rows: Row[] = [];
  for (const part of chunks(ids, 500)) {
    const res = await db
      .prepare(`SELECT ${WANTED_COLUMNS} FROM job_cards jc JOIN production_orders po ON po.id = jc.production_order_id WHERE jc.id IN (${marks(part)})`)
      .bind(...part)
      .all<Row>();
    rows.push(...(res.results ?? []));
  }
  const wanted = (await loadWanted(db, dept, rows)).map((x) => ({ line: lineOfCard.get(x.cardId)!, poId: x.poId, keys: x.keys }));

  const today = todayYmdMY();
  const extras: MrpExtraOrder[] = plan.lines.flatMap((l, i) => {
    if (!l.stock) return [];
    const { piece, cards, pos } = l.stock;
    const id = `preview-${i}`;
    wanted.push({ line: l.from.get("")!, poId: id, keys: [...new Set(cards.map((c) => `${id}|${str(c.wipKey)}`))] });
    return [{
      order: {
        id, poNo: "New", productId: str(piece.productId) || null, productCode: str(piece.productCode), quantity: pos, completedDate: null,
        itemCategory: str(piece.itemCategory), gapInches: num(piece.gapInches), divanHeightInches: num(piece.divanHeightInches),
        legHeightInches: num(piece.legHeightInches), sizeCode: str(piece.sizeCode), sizeLabel: str(piece.sizeLabel), fabricCode: str(piece.fabricCode),
      },
      steps: cards.map((c) => ({ departmentCode: str(c.departmentCode), wipKey: str(c.wipKey), dueDate: [...l.dues].sort().at(-1) || today })),
    }];
  });
  if (wanted.length === 0) return { ok: true, result: { materials: [], notIncluded: [...notIncluded.values()] } };

  const orderState: MrpOrderState = new Map();
  const mrp = await buildMrpPlan(db, extras, orderState);
  for (const w of wanted) {
    const state = orderState.get(w.poId);
    if (state === "NO_BOM") leaveOut(w.line, "Some pieces have no materials on their BOM.");
    else if (state === undefined) leaveOut(w.line, "Some pieces belong to an order that is not in production now.");
  }
  return {
    ok: true,
    result: {
      materials: pickMaterials(mrp, dept, new Set(wanted.flatMap((w) => w.keys))),
      notIncluded: [...notIncluded.values()].sort((a, b) => a.line - b.line),
    },
  };
}

export async function loadWorkOrderNumbers(rawDb: D1Database, orgId: string, jobCardIds: string[]): Promise<WorkOrderNumbers> {
  const db = freshReads(rawDb);
  await ensureWorkOrderTables(db);
  const out: WorkOrderNumbers = {};
  for (const part of chunks([...new Set(jobCardIds)], 500)) {
    const res = await db
      .prepare(
        `SELECT w.job_card_id, o.id, o.order_no, o.barcode_token FROM work_order_cards w JOIN work_orders o ON o.id = w.work_order_id
          WHERE o.org_id = ? AND o.cancelled_at IS NULL AND w.active = 1 AND w.job_card_id IN (${marks(part)})`,
      )
      .bind(orgId, ...part)
      .all<Row>();
    for (const r of res.results ?? []) {
      out[str(col(r, "job_card_id"))] = {
        id: str(r.id), orderNo: str(col(r, "order_no")), barcode: formatWorkOrderCode(str(col(r, "barcode_token"))),
      };
    }
  }
  return out;
}
