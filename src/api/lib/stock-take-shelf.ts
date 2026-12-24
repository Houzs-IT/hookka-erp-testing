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
import { applyDeadStockFg, buildKeyOf, loadDeadStockShelf, type DeadStockBuild, type DeadStockLine } from "./dead-stock-fg";
import { normalizeSizeCode } from "./spare-wip";
import { poWipStanding, type WipJobCardLike, type WipProductionOrderLike } from "./wip-expected";
import { applySpareAdjustments, ensureSpareWipTables, type SpareActor, type SpareAdjustmentLine } from "./spare-wip-store";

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
  /** The BOM makes this piece in pairs. */
  step?: 2;
};
type FgRow = ShelfRow & { build: DeadStockBuild };

const soOf = (poNo: string) => poNo.replace(/-\d+$/, "");

/** Which open orders hold each WIP code right now: the step is done and the
 *  next one has not taken the piece (the rule reconcile uses). */
async function ordersHoldingWip(db: D1Database, orgId: string): Promise<Map<string, string[]>> {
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
  const out = new Map<string, Set<string>>();
  for (const po of posRes.results ?? []) {
    for (const w of poWipStanding(po, cards.get(po.id) ?? [])) {
      out.set(w.label, (out.get(w.label) ?? new Set()).add(po.companySOId || po.companyCOId || soOf(po.poNo)));
    }
  }
  return new Map([...out].map(([code, nos]) => [code, [...nos].sort()]));
}

async function loadWipShelf(db: D1Database, orgId: string): Promise<ShelfRow[]> {
  const [rows, holders] = await Promise.all([loadWipRows(db, orgId), ordersHoldingWip(db, orgId)]);
  return rows.map((r) => ({
    id: r.id,
    code: r.wipCode,
    name: [r.wipType, r.relatedProduct].filter(Boolean).join(", "),
    dept: r.completedBy,
    forOrdersQty: r.ordersQty,
    deadStockQty: r.spareQty,
    systemQty: r.totalQty,
    orders: r.ordersQty === 0 ? [] : holders.get(r.wipCode.trim()) ?? [],
    ...(r.inPairs ? { step: 2 as const } : {}),
  }));
}

/** One row per exact build. The same pieces Inventory calls finished stock,
 *  plus dead stock that has no Upholstery step (Inventory cannot see those). */
async function loadFgShelf(db: D1Database, orgId: string): Promise<FgRow[]> {
  const [{ pos, poStatusByDO }, shelf] = await Promise.all([loadFgStockInputs(db, orgId), loadDeadStockShelf(db, orgId)]);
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
    const uph = po.jobCards.filter((j) => j.departmentCode === "UPHOLSTERY");
    if (uph.length === 0 || !uph.every((j) => j.status === "COMPLETED" || j.status === "TRANSFERRED")) continue;
    const row = rowFor(po);
    row.forOrdersQty += po.quantity;
    const no = po.companySOId || po.companyCOId || soOf(po.poNo);
    if (!row.orders.includes(no)) row.orders.push(no);
  }
  for (const r of out.values()) r.systemQty = r.forOrdersQty + r.deadStockQty;
  return [...out.values()].sort((a, b) => a.code.localeCompare(b.code) || a.name.localeCompare(b.name));
}

export async function loadShelf(db: D1Database, orgId: string, kind: ShelfKind): Promise<ShelfRow[]> {
  if (kind === "WIP") return loadWipShelf(db, orgId);
  return (await loadFgShelf(db, orgId)).map(({ build: _build, ...r }) => r);
}

export type ShelfCountLine = { id: string; counted: number; systemQty: number };
export type ShelfCountError = { id: string; message: string };
export type ShelfCountOutcome =
  | {
      ok: true; replayed: boolean; adjusted: number; adjNos: string[];
      /** WIP codes the count found more of. */
      cameIn?: string[];
    }
  | { ok: false; status: 400 | 409; error: string; errors: ShelfCountError[] };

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
    const saved = JSON.parse(seen.resultJson) as { adjNo: string }[];
    return { ok: true, replayed: true, adjusted: saved.length, adjNos: saved.map((s) => s.adjNo) };
  }

  const wip = kind === "WIP" ? await loadWipShelf(db, orgId) : [];
  const fg = kind === "FG" ? await loadFgShelf(db, orgId) : [];
  const rowOf = new Map<string, ShelfRow>([...wip, ...fg].map((r) => [r.id, r]));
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
    if (!b) wipLines.push({ ...line, wipItemId: l.id });
    else if (diff < 0) fgLines.push({ ...line, shelfKey: l.id });
    else {
      fgLines.push({
        ...line, productCode: b.productCode, fabricCode: b.fabricCode,
        seatSize: b.itemCategory.toUpperCase() === "SOFA" ? normalizeSizeCode(b.sizeCode || b.sizeLabel) : "",
        gapInches: b.gapInches || null, divanHeightInches: b.divanHeightInches || null, legHeightInches: b.legHeightInches || null,
        specials: b.specialOrder.split(";").map((s) => s.trim()).filter(Boolean),
      });
    }
  }
  if (moved.length > 0) return bad("Stock changed since this page was opened. Nothing was saved. Reload and check the count.", moved, 409);
  if (errors.length > 0) return bad(`${errors.length} item${errors.length === 1 ? "" : "s"} cannot be saved. Nothing was saved.`, errors);
  if (idOf.length === 0) return { ok: true, replayed: false, adjusted: 0, adjNos: [] };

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
    cameIn: out.saved.flatMap((s) => (kind === "WIP" && "wipCode" in s && s.direction === "IN" ? [s.wipCode] : [])),
  };
}
