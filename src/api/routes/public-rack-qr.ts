// ---------------------------------------------------------------------------
// public-rack-qr.ts — rack STOCK-IN flow for the warehouse, opened by a rack QR.
//
// A worker scans a printed rack QR (HKRACK:<rack_locations.id>) with a normal
// phone camera. Anyone may see what is in the rack; stocking in needs a worker
// app session or an office session with warehouse:create, and the movement
// records who did it.
//
//   GET  /api/public/rack-qr/:rackId             → { rackId, rackLabel, itemCount }
//   GET  /api/public/rack-qr/:rackId/item?code=… → resolve a scanned sticker to a PO
//   POST /api/public/rack-qr/:rackId/stock-in    → write the batch (move-aware, idempotent)
//
// Security model:
//   • The token is the plain rack_locations.id and opens the READS only.
//   • Exposure is limited to the rack LABEL + a current item COUNT, and (for a
//     resolved item) the production order's number + product name. No prices,
//     no customers, no addresses.
//   • Auth bypass is via PUBLIC_PREFIXES ("/api/public/rack-qr/") in
//     lib/auth-middleware.ts (reads; a change without a worker token meets the
//     office session gate); the shared apiRateLimit middleware still applies.
//
// Write reuse: stockInToRack (lib/rack-stock-in.ts) writes for this page and for the
// worker's Scan page, so the two can never drift. performedBy is the signed-in person.
//
// Racks are read and written without a company, like everywhere else in the warehouse.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { parseItemQr, parseStickerData } from "../../lib/qr-utils";
import { PO_COLS, resolvePo } from "../lib/sticker-resolve";
import type { PoMatch, PoRow } from "../lib/sticker-resolve";
import { pickPackingCard } from "../lib/packing-card-resolve";
import { packingPieceIdentity } from "../lib/packing-piece-identity";
import { ROW_OF_BOX } from "../lib/packing-rack-write";
import { stockInToRack, type ScannedBox } from "../lib/rack-stock-in";
import { resolveCard as resolvePackingCardByToken } from "./public-rack-write";
import { scanPageActor } from "../lib/scan-page-actor";

const app = new Hono<Env>();

type RackRow = { id: string; rack: string };

// Resolve a rack by its id (the scanned token). Returns null → caller 404s.
async function findRack(
  db: D1Database,
  rackId: string,
): Promise<RackRow | null> {
  return db
    .prepare("SELECT id, rack FROM rack_locations WHERE id = ? LIMIT 1")
    .bind(rackId)
    .first<RackRow>();
}

// Resolve a PACKING-sentinel sticker (op=FG-PACKING&po=<poNo>&pn=<label>) to the
// ONE PACKING job_card it belongs to — so the rack reads that card's WIP label
// (what the Packing sheet prints, e.g. '8" Divan- 6FT') and stock-in can stamp
// that exact card's rackingNumber, NOT the whole FG.
//
// A bedframe PO has MULTIPLE PACKING cards (one per compartment: Divan,
// Headboard, …), each with its own wipLabel; only po + pieceLabel identifies the
// right one. This mirrors the worker scanner's narrowing EXACTLY (pages/worker/
// scan.tsx ~L946: `matches.filter(m => m.wipLabel.toUpperCase().includes(
// pieceLabel.trim().toUpperCase()))`, kept only if it lands on exactly one). The
// `pn` value is the SHORT box label ("HB" / "Divan" / a fabric name — production/
// index.tsx ~L8189 sets pn=<pieceName>), a SUBSTRING of the longer wipLabel, so
// the match is `includes`, never equality. Falls back to the sole PACKING card
// when the PO has exactly one (single-compartment), and to null otherwise (the
// caller then drops through to resolvePo's PO-level match — safe + unchanged).
async function resolvePackingCard(
  db: D1Database,
  poNo: string,
  pieceLabel: string | undefined,
  jobCardId: string | undefined,
): Promise<PoMatch | null> {
  // The card the sticker names itself comes first: no guessing by the label, and
  // the order is the card's own. Gone (made again since) = by order and label.
  const own = jobCardId
    ? await db
        .prepare(
          `SELECT id, wipLabel, status, productionOrderId FROM job_cards
            WHERE id = ? AND departmentCode = 'PACKING'`,
        )
        .bind(jobCardId)
        .first<{ id: string; wipLabel: string | null; status: string | null; productionOrderId: string }>()
    : null;
  // PO header (for SO + product fallback) plus its PACKING cards (id + wipLabel).
  const key = own?.productionOrderId || poNo;
  const po = await db
    .prepare(
      `SELECT ${PO_COLS} FROM production_orders WHERE poNo = ? OR id = ? LIMIT 1`,
    )
    .bind(key, key)
    .first<PoRow>();
  if (!po) return null;

  const cards = own
    ? [own]
    : ((
        await db
          .prepare(
            `SELECT id, wipLabel, status FROM job_cards
              WHERE productionOrderId = ? AND departmentCode = 'PACKING'`,
          )
          .bind(po.id)
          .all<{ id: string; wipLabel: string | null; status: string | null }>()
      ).results ?? []);
  if (cards.length === 0) return null;

  // Narrow to the ONE PACKING card the box label refers to via the SHARED
  // tolerant resolver (exact → word-token → substring; single-compartment PO
  // returns its sole card unchanged). No unique pick → null (the caller then
  // drops through to resolvePo's PO-level match — safe + unchanged).
  const pick = pickPackingCard(cards, pieceLabel || "");
  if (!pick) return null;

  const name = (po.productName || po.productCode || po.poNo || "").trim();
  const size = (po.sizeLabel || "").trim();
  const wip = (pick.wipLabel || "").trim();
  // description = the resolved PACKING card's WIP label (what the Packing sheet
  // prints); fall back to productName + size only when the card has no wipLabel.
  const description = wip || (size ? `${name} ${size}`.trim() : name);
  return {
    productionOrderId: po.id,
    productName: name,
    poNo: po.poNo ?? null,
    salesOrderNo: (po.salesOrderNo || "").trim() || null,
    description,
    jobCardId: pick.id,
  };
}

type CurrentRack = { currentRackId: string | null; currentRackLabel: string | null };

// Pull the ?p=<pieceNo> off a scanned /p/<token>?p=N URL (the per-piece marker
// the packing sticker encodes). Returns a positive integer or null (no ?p=, junk,
// or a non-URL string → single-piece / card-level behaviour). Mirrors
// public-rack-write.ts readPieceNo so the two public scan paths read it the same.
function parsePieceNoFromUrl(code: string): number | null {
  try {
    const raw = (new URL(code).searchParams.get("p") || "").trim();
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  } catch {
    return null;
  }
}

// How many physical pieces a PACKING card has = its piece_pics row count
// (mirrors applyPackingRack's per-piece resolution EXACTLY). A multi-piece WIP
// (a DIVAN of 2) has 2 rows → totalPieces 2; a single-piece card has 1 (or 0 if
// piece_pics was never seeded) → 1. Best-effort: a missing table / failed count
// reads as 1 (single-piece, legacy behaviour). This is the SAME count
// applyPackingRack uses to decide per-piece vs card-level, so the two paths
// converge on the identical rack_items identity (no duplicate warehouse rows).
async function pieceCountOf(
  db: D1Database,
  jobCardId: string | null,
): Promise<number> {
  if (!jobCardId) return 1;
  try {
    const cnt = await db
      .prepare("SELECT COUNT(*) AS n FROM piece_pics WHERE jobCardId = ?")
      .bind(jobCardId)
      .first<{ n: number }>();
    return Math.max(1, Number(cnt?.n ?? 0));
  } catch {
    return 1;
  }
}

// The per-piece signature stock-in writes: rack_items.productName holds the human
// description (the WIP label, e.g. '8" Divan- 6FT'), and notes holds "SO <no>" (or
// "" when there's no SO). Stock-OUT matches on this same signature, so move-
// detection MUST too — see the rack memory.
//
// PER-PIECE (mig 0192): when a pieceNo is supplied AND the WIP genuinely has >1
// piece, packingPieceIdentity appends "· pc N of M" so the notes signature is
// DISTINCT per physical piece (the 2nd DIVAN piece no longer collides with the
// 1st). When pieceNo is absent / 0, or totalPieces ≤ 1, the notes are
// byte-identical to the legacy "SO <no>" / "" — so old single-piece rows still
// match + move/clear.
function pieceNotes(
  soNo: string | null,
  pieceNo?: number | null,
  totalPieces?: number | null,
): string {
  // Delegate to the shared identity helper so the "SO <no>" tag (and the per-
  // piece "· pc N of M" suffix) can never drift from the office / applyPackingRack
  // path.
  return packingPieceIdentity({ salesOrderNo: soNo, pieceNo, totalPieces }).notes;
}

// Where (if anywhere) THIS piece currently sits: the row stock-in wrote for it. By
// name and notes first (a bedframe order has many pieces on many racks, so the order
// alone found a SIBLING's rack, owner 2026-06-17), then by its own order, because two
// equal beds of one sales order share name and notes.
async function currentRackOfPiece(
  db: D1Database,
  description: string,
  soNo: string | null,
  productionOrderId: string | null,
  // Per-piece (mig 0192): when present + the WIP has >1 piece, the lookup keys on
  // the piece-distinct notes ("SO <no> · pc N of M") so the 2nd DIVAN piece is
  // found independently of the 1st. Omitted / single-piece → legacy notes, so an
  // existing card-level row still matches (back-compat).
  pieceNo?: number | null,
  totalPieces?: number | null,
): Promise<CurrentRack> {
  const name = (description || "").trim();
  if (!name) return { currentRackId: null, currentRackLabel: null };
  const row = await db
    .prepare(
      `SELECT rackLocationId,
              (SELECT rl.rack FROM rack_locations rl WHERE rl.id = rack_items.rackLocationId) AS rack
         FROM rack_items WHERE ${ROW_OF_BOX}`,
    )
    .bind(name, pieceNotes(soNo, pieceNo, totalPieces), productionOrderId, productionOrderId)
    .first<{ rackLocationId: string | null; rack: string | null }>();
  // A row of a rack that was deleted is not a place to move from.
  if (!row?.rack) return { currentRackId: null, currentRackLabel: null };
  return { currentRackId: row.rackLocationId, currentRackLabel: row.rack };
}

// A fault here says nothing about the rack or the box: it must not read as "not in
// the system", or somebody sticks a new label on a good rack.
const BUSY = "The system did not answer. Please try again.";

// GET /api/public/rack-qr/:rackId — minimal rack summary for the scan page.
app.get("/:rackId", async (c: Context<Env>) => {
  const rackId = (c.req.param("rackId") || "").trim();
  if (!rackId) return c.json({ error: "rack not found" }, 404);
  try {
    const rack = await findRack(c.var.DB, rackId);
    if (!rack) return c.json({ error: "rack not found" }, 404);
    const countRow = await c.var.DB.prepare(
      "SELECT COUNT(*) AS n FROM rack_items WHERE rackLocationId = ?",
    )
      .bind(rackId)
      .first<{ n: number }>();
    // Contents of THIS rack — so the scan page shows WHAT is inside, not just a
    // count (owner 2026-06-25). description = the stored item name; SO from the
    // joined production order (fallback: the "SO …" stashed in notes);
    // stockedInDate as recorded at stock-in. Newest first. Best-effort: a query
    // failure leaves `items` empty and the page still works off itemCount.
    let items: Array<{
      description: string;
      salesOrderNo: string;
      customerName: string;
      customerPO: string;
      stockedInDate: string;
    }> = [];
    try {
      // Owner 2026-06-25: each item must identify WHAT (description + our SO),
      // WHOSE (customer name), and the customer's PO. customerName / customerPOId
      // are snapshot columns on production_orders (set at create), so a plain
      // join surfaces them with no extra lookup.
      const itemsRes = await c.var.DB.prepare(
        `SELECT ri.productName AS description, ri.notes AS notes,
                ri.stockedInDate AS stockedInDate, po.salesOrderNo AS salesOrderNo,
                po.customerName AS customerName, po.customerPOId AS customerPO
           FROM rack_items ri
           LEFT JOIN production_orders po ON po.id = ri.productionOrderId
          WHERE ri.rackLocationId = ?
          ORDER BY ri.stockedInDate DESC`,
      )
        .bind(rackId)
        .all<{
          description: string | null;
          notes: string | null;
          stockedInDate: string | null;
          salesOrderNo: string | null;
          customerName: string | null;
          customerPO: string | null;
        }>();
      items = (itemsRes.results ?? []).map((r) => ({
        description: (r.description || "").trim() || "Item",
        salesOrderNo:
          (r.salesOrderNo || "").trim() ||
          (r.notes || "").replace(/^SO\s+/i, "").trim(),
        customerName: (r.customerName || "").trim(),
        customerPO: (r.customerPO || "").trim(),
        stockedInDate: (r.stockedInDate || "").trim(),
      }));
    } catch (e) {
      console.warn("[rack-qr summary] contents query failed:", e);
    }
    const actor = await scanPageActor(c);
    if (actor.busy) return actor.busy;
    return c.json({
      signedInAs: actor.name,
      noPermission: actor.noPermission,
      rackId: rack.id,
      rackLabel: rack.rack,
      itemCount: Number(countRow?.n) || 0,
      items,
    });
  } catch (err) {
    console.error("[GET /api/public/rack-qr/:rackId] failed:", err);
    return c.json({ error: BUSY }, 503);
  }
});

// GET /api/public/rack-qr/:rackId/item?code=<encoded raw scanned string>
// Resolves a scanned sticker (manual HKITEM, FG/production QR URL, bare poNo /
// PO id / job-card id, or a Code 128 schedule token) to its production order +
// where it currently sits, so the page can show the item and warn on a move.
app.get("/:rackId/item", async (c: Context<Env>) => {
  const rackId = (c.req.param("rackId") || "").trim();
  const notFound = {
    found: false,
    productionOrderId: null,
    productName: "",
    poNo: null,
    salesOrderNo: null,
    description: "",
    jobCardId: null,
    pieceNo: null,
    totalPieces: null,
    currentRackId: null,
    currentRackLabel: null,
  };
  try {
    const rack = await findRack(c.var.DB, rackId);
    if (!rack) return c.json({ error: "rack not found" }, 404);

    const code = (c.req.query("code") || "").trim();
    if (!code) return c.json(notFound);

    // Packing-sticker public token (/p/<64hex>): a storekeeper on the /r/ rack
    // page taps "Scan items" and points at a Packing sticker — whose QR is the
    // public /p/<token> rack-assign URL. Resolve it to the EXACT card the token
    // was minted on (archive-aware, via the SHARED resolver) so stock-in stamps
    // that precise card. Path-based, domain-agnostic: old pages.dev + new
    // erp.hookka.com stickers both resolve. Mirrors the worker/scan.tsx /p/
    // intercept; the raw /p/ URL stays the per-piece de-dup key on the client.
    const pToken = code.match(/\/p\/([0-9a-f]{64})(?:[/?#]|$)/i);
    if (pToken) {
      const card = await resolvePackingCardByToken(c.var.DB, pToken[1]);
      if (!card || (card.departmentCode || "").toUpperCase() !== "PACKING") {
        return c.json(notFound);
      }
      // The packing sticker QR is /p/<token>?p=<pieceNo> — each physical piece of
      // a multi-piece WIP (a DIVAN of 2) carries its own piece number, so two
      // pieces resolve to DISTINCT warehouse identities (no "already in this
      // rack" collapse). The link only carries ?p=, not &t=, so derive
      // totalPieces from the card's piece_pics count — the SAME count
      // applyPackingRack uses, so the office-dropdown row and this rack-scan row
      // converge on one identity. No ?p= (old single-piece prints) → pieceNo null
      // → byte-identical card-level identity.
      const scanPieceNo = parsePieceNoFromUrl(code);
      const totalPieces =
        scanPieceNo != null ? await pieceCountOf(c.var.DB, card.id) : null;
      // Shared formula with applyPackingRack so a piece assigned via the office
      // dropdown and the same piece stocked-in via this rack scan resolve to the
      // identical rack_items identity (no duplicate warehouse rows).
      const { description } = packingPieceIdentity(card);
      const cur = await currentRackOfPiece(
        c.var.DB,
        description,
        card.salesOrderNo,
        card.productionOrderId,
        scanPieceNo,
        totalPieces,
      );
      return c.json({
        found: true,
        productionOrderId: card.productionOrderId,
        productName: card.productName || "",
        poNo: card.poNo,
        salesOrderNo: (card.salesOrderNo || "").trim(),
        description,
        jobCardId: card.id,
        // Per-piece markers threaded back so stock-in writes the SAME
        // piece-distinct identity (null when single-piece / no ?p=).
        pieceNo: scanPieceNo,
        totalPieces: totalPieces && totalPieces > 1 ? totalPieces : null,
        currentRackId: cur.currentRackId,
        currentRackLabel: cur.currentRackLabel,
      });
    }

    // Manual loose item (HKITEM:<name>[|<code>]) — no system PO. Always "found",
    // never resolved to a rack (productionOrderId null), so the caller just adds
    // it. Mirrors the worker scanner's manual-item branch.
    const manual = parseItemQr(code);
    if (manual) {
      return c.json({
        found: true,
        productionOrderId: null,
        productName: manual.name,
        poNo: null,
        // A loose HKITEM piece has no system PO, hence no Sales Order; its
        // description is just the encoded name.
        salesOrderNo: null,
        description: manual.name,
        // No system PO → no job_card to stamp.
        jobCardId: null,
        // A loose HKITEM piece has no system piece numbering.
        pieceNo: null,
        totalPieces: null,
        currentRackId: null,
        currentRackLabel: null,
      });
    }

    // Production/FG sticker QR URL encodes po=<poNo>; pull it out. Otherwise the
    // raw string is itself the term (a bare poNo / PO id / job-card id / Code 128
    // token typed or linear-scanned). parseStickerData returns null for non-URLs.
    const sticker = parseStickerData(code);
    const term = (sticker?.poNo || code).trim();
    if (!term) return c.json(notFound);

    // PACKING-sentinel sticker (op=FG-PACKING&po=…&pn=<label>): resolve to the
    // ONE PACKING job_card for this PO+label, so the rack reads that card's WIP
    // label and stock-in stamps that exact card — NOT the whole FG (the bug:
    // the old PO-level resolvePo returned the spelled-out product name with no
    // wipLabel, and ignored pn / the compartment). Only the FG-PACKING shape
    // takes this branch; every other scan keeps the resolvePo chain unchanged.
    const isPackingSticker =
      sticker?.deptCode === "PACKING" || /^FG-PACKING$/.test(sticker?.opId ?? "");
    const po =
      (isPackingSticker
        ? await resolvePackingCard(c.var.DB, term, sticker?.pieceLabel, sticker?.jobCardId)
        : null) ?? (await resolvePo(c.var.DB, term));
    if (!po) return c.json(notFound);

    // Per-piece (mig 0192): a FG-PACKING sticker encodes ?p=<pieceNo>&t=<total>,
    // so parseStickerData hands us the piece number — each physical piece of a
    // multi-piece WIP resolves to a DISTINCT warehouse identity. Prefer the
    // resolved card's piece_pics count for totalPieces (the SAME count
    // applyPackingRack uses, so the office row + this scan converge), falling back
    // to the sticker's own t= when no card / no count. No p= (old single-piece
    // prints) → pieceNo null → byte-identical card-level identity.
    const scanPieceNo = sticker?.pieceNo ?? null;
    let totalPieces: number | null = null;
    if (scanPieceNo != null) {
      const counted = await pieceCountOf(c.var.DB, po.jobCardId);
      totalPieces = counted > 1 ? counted : (sticker?.totalPieces ?? null);
    }

    const cur = await currentRackOfPiece(
      c.var.DB,
      po.description,
      po.salesOrderNo,
      po.productionOrderId,
      scanPieceNo,
      totalPieces,
    );
    return c.json({
      found: true,
      productionOrderId: po.productionOrderId,
      productName: po.productName,
      poNo: po.poNo,
      // Per-piece: the SO this piece belongs to + a clear description, so the
      // scan list shows "1013 King Size Headboard" alongside its SO number.
      salesOrderNo: po.salesOrderNo,
      description: po.description,
      // The exact job_card this piece resolved to (PACKING-sentinel or job-card
      // sticker). The scan page threads it back into stock-in so the rack stamp
      // hits this card's rackingNumber precisely. null for a PO-level match.
      jobCardId: po.jobCardId,
      // Per-piece markers threaded back so stock-in writes the SAME
      // piece-distinct identity (null when single-piece / no p=).
      pieceNo: scanPieceNo,
      totalPieces: totalPieces && totalPieces > 1 ? totalPieces : null,
      currentRackId: cur.currentRackId,
      currentRackLabel: cur.currentRackLabel,
    });
  } catch (err) {
    console.error("[GET /api/public/rack-qr/:rackId/item] failed:", err);
    return c.json({ error: BUSY }, 503);
  }
});

// POST /api/public/rack-qr/:rackId/stock-in
// body { items: [{ productionOrderId, jobCardId, pieceNo, totalPieces, description }] }
// One entry per scanned sticker. A box that stands on another rack is moved, a loose
// item (no order) is always added. Needs a signed-in person (scanPageActor), who is
// recorded.
app.post("/:rackId/stock-in", async (c: Context<Env>) => {
  const rackId = (c.req.param("rackId") || "").trim();
  try {
    // 403, not 401: the app's fetch wrapper sends a 401 to the office sign-in,
    // which is the wrong screen for a worker whose session has ended.
    const actor = await scanPageActor(c);
    if (actor.busy) return actor.busy;
    if (!actor.name) {
      return actor.noPermission
        ? c.json({ error: "Your account cannot stock in.", code: "NO_PERMISSION" }, 403)
        : c.json({ error: "Sign in to stock in.", code: "SIGN_IN_REQUIRED" }, 403);
    }
    const rack = await findRack(c.var.DB, rackId);
    if (!rack) return c.json({ error: "rack not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { items?: ScannedBox[] };
    const scanned = Array.isArray(body.items) ? body.items : [];
    if (scanned.length === 0) return c.json({ error: "items array is required" }, 400);
    // A sticker is one box, whatever count the request names.
    const res = await stockInToRack(c.var.DB, rack, scanned.map((item) => ({ ...item, qty: 1 })), actor.name);
    return res.ok ? c.json(res) : c.json(res, 400);
  } catch (err) {
    console.error("[POST /api/public/rack-qr/:rackId/stock-in] failed:", err);
    return c.json({ error: "Could not stock in. Please try again." }, 500);
  }
});

export default app;
