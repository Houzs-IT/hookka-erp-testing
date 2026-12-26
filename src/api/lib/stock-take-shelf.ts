// ---------------------------------------------------------------------------
// stock-take-shelf — counting WIP and finished goods on the floor (owner
// 2026-12-24). Every difference is saved as a Stock Adjustment, so a count has
// no stock movement of its own:
//   - more than the system: the extra pieces become dead stock;
//   - fewer: they come off dead stock. Pieces an order owns are never taken off
//     here. For WIP the step on that order must be undone first (one card at a
//     time, in applyPoUpdate): that is not one transaction, and a count saves
//     all lines or none, so such a line is refused and names the orders.
// ---------------------------------------------------------------------------
import { loadFgStockInputs } from "../routes/inventory";
import { loadWipRows } from "../routes/inventory-wip";
import { isFinishedPiece, type FgVariant } from "../../lib/fg-stock";
import { applyDeadStockFg, buildKeyOf, loadDeadStockShelf, type DeadStockBuild, type DeadStockLine } from "./dead-stock-fg";
import { loadDeadStockOrderIds } from "./dead-stock-marks";
import { NO_SEAT_SIZE, normalizeSizeCode, normalizeSpecial } from "./spare-wip";
import { poWipStanding, type WipJobCardLike, type WipProductionOrderLike } from "./wip-expected";
import {
  applySpareAdjustments, ensureSpareWipTables, loadSpareRows, type SpareActor, type SpareAdjustmentLine,
} from "./spare-wip-store";

export type ShelfKind = "WIP" | "FG";
export type ShelfRow = {
  id: string;
  code: string;
  name: string;
  /** WIP: code of the last department that finished the piece. */
  dept: string;
  forOrdersQty: number;
  deadStockQty: number;
  systemQty: number;
  /** Order numbers behind forOrdersQty. */
  orders: string[];
  /** WIP: which part it is, e.g. Base, Cushion, Divan. */
  wipType?: string;
  category?: string;
  /** The BOM makes this piece in pairs. */
  step?: 2;
};
type FgRow = ShelfRow & { build: DeadStockBuild };
/** `special`: the special order of every piece on this line, when known. */
type WipRow = ShelfRow & { wipItemId: string; special?: string; specialOrder?: string };
type Holder = { nos: Set<string>; bySpecial: Map<string, { qty: number; nos: Set<string> }> };

const soOf = (poNo: string) => poNo.replace(/-\d+$/, "");

/** Which open orders hold each WIP code right now, and with which special order:
 *  the step is done and the next one has not taken the piece (the rule reconcile
 *  uses). */
async function ordersHoldingWip(db: D1Database, orgId: string): Promise<Map<string, Holder>> {
  const open = "po.orgId = ? AND po.status NOT IN ('COMPLETED', 'CANCELLED')";
  const [posRes, cardRes] = await Promise.all([
    db
      .prepare(
        `SELECT po.id, po.poNo AS "poNo", po.companySOId AS "companySOId", po.companyCOId AS "companyCOId",
                po.quantity, po.itemCategory AS "itemCategory", po.specialOrder AS "specialOrder"
           FROM production_orders po WHERE ${open}`,
      )
      .bind(orgId)
      .all<WipProductionOrderLike & { poNo: string; companySOId: string | null; companyCOId: string | null }>(),
    db
      .prepare(
        `SELECT jc.id, jc.productionOrderId AS "productionOrderId", jc.departmentCode AS "departmentCode", jc.sequence,
                jc.status, jc.wipKey AS "wipKey", jc.wipLabel AS "wipLabel", jc.wipQty AS "wipQty",
                jc.branchKey AS "branchKey", jc.wipType AS "wipType"
           FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId WHERE ${open}`,
      )
      .bind(orgId)
      .all<WipJobCardLike>(),
  ]);
  const cards = new Map<string, WipJobCardLike[]>();
  for (const j of cardRes.results ?? []) cards.set(j.productionOrderId, [...(cards.get(j.productionOrderId) ?? []), j]);
  const out = new Map<string, Holder>();
  for (const po of posRes.results ?? []) {
    for (const w of poWipStanding(po, cards.get(po.id) ?? [])) {
      const no = po.companySOId || po.companyCOId || soOf(po.poNo);
      const special = normalizeSpecial(po.specialOrder);
      const h = out.get(w.label) ?? { nos: new Set<string>(), bySpecial: new Map() };
      const s = h.bySpecial.get(special) ?? { qty: 0, nos: new Set<string>() };
      s.qty += w.qty;
      s.nos.add(no);
      h.bySpecial.set(special, s);
      h.nos.add(no);
      out.set(w.label, h);
    }
  }
  return out;
}

/** One line per WIP code. The code does not name the special order, so when the
 *  pieces under one code have different specials there is one line for each:
 *  otherwise nobody could say which kind was found or is missing. */
async function loadWipShelf(db: D1Database, orgId: string): Promise<WipRow[]> {
  const [rows, holders, spares] = await Promise.all([
    loadWipRows(db, orgId), ordersHoldingWip(db, orgId), loadSpareRows(db, orgId, { withStockOnly: true }),
  ]);
  const sorted = (s: Iterable<string>) => [...s].sort();
  return rows.flatMap((r): WipRow[] => {
    const holder = holders.get(r.wipCode.trim());
    const dead = new Map<string, number>();
    for (const s of spares) if (s.wipCode === r.wipCode) dead.set(s.special, (dead.get(s.special) ?? 0) + s.qty);
    // The job cards can only say which special the order pieces have when they
    // add up to the stock balance.
    const standing = holder?.bySpecial ?? new Map<string, { qty: number; nos: Set<string> }>();
    const told = [...standing.values()].reduce((n, s) => n + s.qty, 0) === r.ordersQty;
    const specials = new Set([...dead.keys(), ...(told ? standing.keys() : [])]);
    const base = {
      wipItemId: r.id, code: r.wipCode, name: [r.wipType, r.relatedProduct].filter(Boolean).join(", "), dept: r.completedBy, category: r.category, wipType: r.wipType,
      ...(r.inPairs ? { step: 2 as const } : {}),
    };
    if (specials.size < 2) {
      return [{
        ...base, id: r.id, forOrdersQty: r.ordersQty, deadStockQty: r.spareQty, systemQty: r.totalQty,
        orders: r.ordersQty === 0 ? [] : sorted(holder?.nos ?? []),
        ...(specials.size === 1 ? { special: [...specials][0], specialOrder: [...specials][0] } : {}),
      }];
    }
    if (!told && r.ordersQty !== 0) specials.add("");
    return sorted(specials).map((special) => {
      const forOrdersQty = told ? standing.get(special)?.qty ?? 0 : special === "" ? r.ordersQty : 0;
      const deadStockQty = dead.get(special) ?? 0;
      return {
        ...base, id: `${r.id}#${special}`, special, specialOrder: special || (told ? "No special order" : "Not known"), name: [base.name, special || "no special order"].filter(Boolean).join(", "),
        forOrdersQty, deadStockQty, systemQty: forOrdersQty + deadStockQty,
        orders: forOrdersQty === 0 ? [] : sorted((told ? standing.get(special)?.nos : holder?.nos) ?? []),
      };
    });
  });
}

/** One row per exact build: the same pieces Inventory calls finished stock. */
async function loadFgShelf(db: D1Database, orgId: string): Promise<FgRow[]> {
  const [{ pos, poStatusByDO }, shelf, deadStockIds] = await Promise.all([
    loadFgStockInputs(db, orgId), loadDeadStockShelf(db, orgId), loadDeadStockOrderIds(db),
  ]);
  const free = new Set(shelf.flatMap((s) => s.orders.map((o) => o.poId)));
  const out = new Map<string, FgRow>();
  const rowFor = (b: DeadStockBuild): FgRow => {
    const id = buildKeyOf(b);
    let row = out.get(id);
    if (!row) {
      const heights = [
        b.gapInches ? `Gap ${b.gapInches}"` : "", b.divanHeightInches ? `Divan ${b.divanHeightInches}"` : "",
        b.legHeightInches ? `Leg ${b.legHeightInches}"` : "",
      ];
      row = {
        id, code: b.productCode, dept: "", forOrdersQty: 0, deadStockQty: 0, systemQty: 0, orders: [], build: b,
        name: [b.productName, b.sizeLabel, b.fabricCode, ...heights, b.specialOrder].filter(Boolean).join(", "),
      };
      out.set(id, row);
    }
    return row;
  };
  for (const s of shelf) rowFor(s).deadStockQty += s.qty;
  for (const po of pos) {
    if (free.has(po.id) || poStatusByDO.get(po.id) === "DISPATCHED") continue;
    if (!isFinishedPiece(po, deadStockIds)) continue;
    const row = rowFor(po);
    row.forOrdersQty += po.quantity;
    const no = po.companySOId || po.companyCOId || soOf(po.poNo);
    if (!row.orders.includes(no)) row.orders.push(no);
  }
  for (const r of out.values()) r.systemQty = r.forOrdersQty + r.deadStockQty;
  return [...out.values()].sort((a, b) => a.code.localeCompare(b.code) || a.name.localeCompare(b.name));
}

export async function loadShelf(db: D1Database, orgId: string, kind: ShelfKind): Promise<(ShelfRow & Partial<FgVariant>)[]> {
  if (kind === "WIP") return (await loadWipShelf(db, orgId)).map(({ wipItemId: _id, special: _special, ...r }) => r);
  return (await loadFgShelf(db, orgId)).map(({ build: b, ...r }) => ({
    ...r, productName: b.productName, category: b.itemCategory, sizeLabel: b.sizeLabel, fabricCode: b.fabricCode, gapInches: b.gapInches,
    divanHeightInches: b.divanHeightInches, legHeightInches: b.legHeightInches, specialOrder: b.specialOrder,
  }));
}

export type ShelfCountLine = { id: string; counted: number; systemQty: number };
export type ShelfCountError = { id: string; message: string };
export type ShelfCountOutcome =
  | {
      ok: true; replayed: boolean; adjusted: number; adjNos: string[];
      /** What the person must be told, e.g. pieces no order can ever use. */
      notes: string[];
      /** WIP codes the count found more of. */
      cameIn?: string[];
    }
  | { ok: false; status: 400 | 409; error: string; errors: ShelfCountError[] };

type SavedLine = { adjNo: string; wipCode?: string; qty?: number; noMatchReason?: string };
const notesOf = (saved: SavedLine[]): string[] =>
  saved.filter((s) => s.noMatchReason).map((s) =>
    `${s.wipCode}: the ${s.qty} extra went into dead stock, but no order will be given them automatically: ${s.noMatchReason}.`);

export async function applyShelfCount(
  db: D1Database,
  input: { orgId: string; actor: SpareActor; requestId: string; kind: ShelfKind; lines: ShelfCountLine[] },
): Promise<ShelfCountOutcome> {
  const { orgId, actor, kind } = input;
  const bad = (error: string, errors: ShelfCountError[] = [], status: 400 | 409 = 400) =>
    ({ ok: false as const, status, error, errors });
  const given = String(input.requestId ?? "").trim();
  if (!given || given.length > 60) return bad("requestId is required.");
  if (!Array.isArray(input.lines) || input.lines.length === 0) return bad("Nothing was counted.");
  const lines = input.lines.map((l) => ({ id: String(l?.id ?? ""), counted: l?.counted, systemQty: l?.systemQty }));
  if (new Set(lines.map((l) => l.id)).size !== lines.length) return bad("The same item is on the count twice.");

  // A saved count changes the system quantity, so a retry must be recognised
  // before the quantities are compared. The key names the exact count.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(lines)));
  const hash = [...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
  const requestId = `take:${given}:${hash}`;
  await ensureSpareWipTables(db);
  const seen = await db
    .prepare(`SELECT result_json AS "resultJson" FROM spare_wip_posts WHERE org_id = ? AND request_id = ?`)
    .bind(orgId, kind === "FG" ? `fg:${requestId}` : requestId)
    .first<{ resultJson: string }>();
  if (seen) {
    const saved = JSON.parse(seen.resultJson) as SavedLine[];
    return { ok: true, replayed: true, adjusted: saved.length, adjNos: saved.map((s) => s.adjNo), notes: notesOf(saved) };
  }

  const wip = kind === "WIP" ? await loadWipShelf(db, orgId) : [];
  const fg = kind === "FG" ? await loadFgShelf(db, orgId) : [];
  const rowOf = new Map<string, ShelfRow>([...wip, ...fg].map((r) => [r.id, r]));
  const wipOf = new Map(wip.map((r) => [r.id, r]));
  const buildOf = new Map(fg.map((r) => [r.id, r.build]));
  const moved: ShelfCountError[] = [];
  const errors: ShelfCountError[] = [];
  const wipLines: SpareAdjustmentLine[] = [];
  const fgLines: DeadStockLine[] = [];
  /** Which counted item each adjustment line came from. */
  const idOf: string[] = [];
  for (const l of lines) {
    const counted = Number(l.counted);
    const row = rowOf.get(l.id);
    const err = (message: string) => errors.push({ id: l.id, message });
    if (l.counted == null || !Number.isInteger(counted) || counted < 0) { err("Count must be a whole number, 0 or more."); continue; }
    if (!row || row.systemQty !== Number(l.systemQty)) {
      moved.push({ id: l.id, message: row ? `${row.code}: the system now says ${row.systemQty}, not ${l.systemQty}.` : "This item is no longer in stock." });
      continue;
    }
    const diff = counted - row.systemQty;
    if (diff === 0) continue;
    if (row.forOrdersQty < 0) {
      err(`${row.code} is below zero because an earlier step on an order was not completed. Complete that step first, then count again.`);
      continue;
    }
    if (-diff > row.deadStockQty) {
      const owned = -diff - row.deadStockQty;
      const who = row.orders.slice(0, 5).join(", ") + (row.orders.length > 5 ? ` and ${row.orders.length - 5} more` : "");
      err(
        `${row.code}: ${-diff} fewer than the system, but only ${row.deadStockQty} are dead stock. ` +
          (!who
            ? `No open order holds the other ${owned}: check the WIP reconcile list.`
            : `${owned} belong to orders (${who}). ` + (kind === "WIP"
            ? "Clear the completion date of that step on the order first, then count again."
            : "A finished piece an order owns cannot be taken off by a count.")),
      );
      continue;
    }
    const line = {
      direction: diff > 0 ? ("IN" as const) : ("OUT" as const), qty: Math.abs(diff), reason: "COUNT_CORRECTION",
      notes: `Stock take: counted ${counted}, system ${row.systemQty}`,
    };
    idOf.push(l.id);
    const b = buildOf.get(l.id);
    const w = wipOf.get(l.id);
    if (w) wipLines.push({ ...line, wipItemId: w.wipItemId, ...(w.special === undefined ? {} : { onlySpecial: w.special }) });
    else if (b && diff < 0) fgLines.push({ ...line, shelfKey: l.id });
    else if (b) {
      fgLines.push({
        ...line, productCode: b.productCode, fabricCode: b.fabricCode,
        seatSize: b.itemCategory.toUpperCase() === "SOFA" ? normalizeSizeCode(b.sizeCode || b.sizeLabel) || NO_SEAT_SIZE : "",
        gapInches: b.gapInches || null, divanHeightInches: b.divanHeightInches || null, legHeightInches: b.legHeightInches || null,
        specials: b.specialOrder.split(";").map((s) => s.trim()).filter(Boolean),
      });
    }
  }
  if (moved.length > 0) return bad("Stock changed since this page was opened. Nothing was saved. Reload and check the count.", moved, 409);
  if (errors.length > 0) return bad(`${errors.length} item${errors.length === 1 ? "" : "s"} cannot be saved. Nothing was saved.`, errors);
  if (idOf.length === 0) return { ok: true, replayed: false, adjusted: 0, adjNos: [], notes: [] };

  const out = kind === "WIP"
    ? await applySpareAdjustments(db, { orgId, actor, requestId, lines: wipLines, source: { type: "STOCK_TAKE", ref: given } })
    : await applyDeadStockFg(db, { orgId, actor, requestId, lines: fgLines });
  if (!out.ok) {
    return bad(out.error, out.errors.map((e) => ({
      id: idOf[e.line - 1], message: `${rowOf.get(idOf[e.line - 1])?.code ?? ""}: ${e.message}`,
    })), out.status);
  }
  return {
    ok: true, replayed: out.replayed, adjusted: out.saved.length, adjNos: out.saved.map((s) => s.adjNo),
    notes: notesOf(out.saved),
    cameIn: out.saved.flatMap((s) => (kind === "WIP" && "wipCode" in s && s.direction === "IN" ? [s.wipCode] : [])),
  };
}
