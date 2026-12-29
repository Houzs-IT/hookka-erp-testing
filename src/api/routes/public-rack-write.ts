// ---------------------------------------------------------------------------
// public-rack-write.ts — packing-sticker → RACK assignment (reading is open).
//
// A storekeeper scans the QR printed on a Packing (FG) sticker with a normal
// phone camera. The QR encodes /p/<token>; that page calls:
//
//   GET  /api/public/rack-write/:token        → minimal piece summary + racks
//   POST /api/public/rack-write/:token/rack    → { rackingNumber }  (set/clear)
//
// This is the ITEM→RACK direction (assign a rack to THE scanned piece). It is
// the mirror image of the existing public /r/:rackId rack-qr flow (which scans
// a RACK then scans items INTO it). It exists because the Packing-sticker QR
// used to deep-link into /worker/scan — a logged-in Worker-Portal page — so a
// storekeeper without a PIN hit the worker login screen and was blocked.
//
// Security model:
//   • The token opens the READ only. Setting or clearing a rack needs a worker
//     app session or an office session with warehouse:create (scanPageActor),
//     and each change is written to stock_movements with that person's name.
//   • qr_token is 64 random hex chars (two UUIDs), minted lazily by the AUTHED
//     mint endpoint only (POST /api/production-orders/packing-rack-tokens, at
//     sticker-print time) — this route never creates tokens. We do NOT use the
//     bare (short, enumerable) job_card id in the URL: a guessed id would let
//     anyone rewrite the rack on any card.
//   • Scope-limited: the ONLY write is set/clear the rackingNumber on the one
//     token-resolved PACKING job card (via the SHARED applyPackingRack helper —
//     PACKING-only, rack must exist in rack_locations, reject-don't-normalize,
//     empty clears). The POST reads EXACTLY one body field (rackingNumber);
//     every other field is ignored. No prices/customers/addresses anywhere.
//   • Tenant safety: org is resolved from the token's own job_card → PO row, not
//     from the request (no cross-tenant reach). The rack catalog + writes are
//     plain reads/writes; no getOrgId() call is in this path.
//   • Auth bypass is via PUBLIC_PREFIXES ("/api/public/rack-write/") in
//     lib/auth-middleware.ts (reads; a change without a worker token meets the
//     office session gate); the shared apiRateLimit middleware still applies
//     (keyed by client IP) with a tightened override of { perMinute: 30,
//     perHour: 300 } in lib/api-rate-limit-config.ts (the read is reachable
//     without login).
//   • The token is NEVER logged (it is the credential).
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { ensureJobCardQrTokenColumn } from "../lib/jobcard-qr-token";
import { applyPackingRack, recordRackChange } from "../lib/packing-rack-write";
import { archiveUnionSource } from "../lib/archive-union";
import { scanPageActor } from "../lib/scan-page-actor";

const app = new Hono<Env>();

// Tokens are 64 hex chars. Reject anything else before touching the DB — fast
// 404 for junk paths and no way to probe with empty/odd values.
const TOKEN_RE = /^[0-9a-f]{64}$/i;

const unknownToken = (c: Context<Env>) =>
  c.json(
    {
      success: false,
      error:
        "Unknown or expired QR code. Please ask the Hookka office for a freshly printed sticker.",
    },
    404,
  );

export type PackingCardRow = {
  id: string;
  productionOrderId: string | null;
  departmentCode: string | null;
  rackingNumber: string | null;
  wipLabel: string | null;
  // PO header — minimal, no-price fields only.
  poNo: string | null;
  productName: string | null;
  productCode: string | null;
  sizeLabel: string | null;
  salesOrderNo: string | null;
};

// Resolve the token to its PACKING job card + the minimal PO header fields the
// scan page needs. Reads qr_token (snake_case) — the only credential. Returns
// null when nothing matches.
// Exported so the /r/ rack-scan item lookup (public-rack-qr.ts) can resolve a
// scanned /p/<token> packing sticker to the SAME exact card — one definition,
// archive-aware, no drift between the two public scan surfaces.
export async function resolveCard(
  db: D1Database,
  token: string,
): Promise<PackingCardRow | null> {
  await ensureJobCardQrTokenColumn(db);
  // FIX 1 — archive-aware resolve. An old printed sticker may belong to a card
  // whose PO has since been COMPLETED + archived (job_cards → job_cards_archive,
  // production_orders → production_orders_archive). archiveUnionSource self-heals
  // the archive's drifted columns (adds the missing qr_token, backfills org_id)
  // and returns a UNION derived-table SQL string spanning hot + archive; it
  // falls back to the hot table literal on any introspection failure (no
  // regression vs the old hot-only resolve). The aliases/columns are unchanged.
  const jcSrc =
    (await archiveUnionSource(db, "job_cards", "job_cards_archive", { replacedCards: true })) ??
    "job_cards";
  const poSrc =
    (await archiveUnionSource(
      db,
      "production_orders",
      "production_orders_archive",
    )) ?? "production_orders";
  return db
    .prepare(
      `SELECT jc.id AS id, jc.productionOrderId AS productionOrderId,
              jc.departmentCode AS departmentCode, jc.rackingNumber AS rackingNumber,
              jc.wipLabel AS wipLabel,
              po.poNo AS poNo, po.productName AS productName,
              po.productCode AS productCode, po.sizeLabel AS sizeLabel,
              po.salesOrderNo AS salesOrderNo
         FROM ${jcSrc} jc
         LEFT JOIN ${poSrc} po ON po.id = jc.productionOrderId
        WHERE jc.qr_token = ? LIMIT 1`,
    )
    .bind(token)
    .first<PackingCardRow>();
}

// The clear human description for the piece — prefer the PACKING card's WIP
// label (what the Packing sheet prints, e.g. '8" Divan- 6FT Frame'); fall back
// to productName + size (then productName / code) so it is never blank.
function pieceDescription(card: PackingCardRow): string {
  const wip = (card.wipLabel || "").trim();
  if (wip) return wip;
  const name = (card.productName || card.productCode || card.poNo || "").trim();
  const size = (card.sizeLabel || "").trim();
  return size ? `${name} ${size}`.trim() : name;
}

// The warehouse rack catalog for the picker. Same source as the worker scan
// page's /api/worker/racks — natural-sorted on the client. No prices.
async function loadRackCatalog(
  db: D1Database,
): Promise<Array<{ rack: string; occupied: boolean }>> {
  const res = await db
    .prepare("SELECT rack, status FROM rack_locations ORDER BY rack")
    .all<{ rack: string; status: string }>();
  return (res.results ?? []).map((r) => ({
    rack: r.rack,
    occupied: r.status === "OCCUPIED",
  }));
}

// Read the optional ?p=<pieceNo> query param — the physical piece this sticker
// represents. Returns null when absent / not a positive integer (old single-
// piece prints), in which case the route stays on the legacy card-level path.
function readPieceNo(c: Context<Env>): number | null {
  const raw = (c.req.query("p") || "").trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

// Resolve the per-piece rack for one (card, pieceNo), or null when there is no
// per-piece row / column (back-compat: caller then shows the card-level rack).
// Best-effort — never throws; a missing racking_number column reads as null.
async function pieceRackOf(
  db: D1Database,
  jobCardId: string,
  pieceNo: number,
): Promise<{ exists: boolean; rack: string }> {
  try {
    const row = await db
      .prepare(
        "SELECT racking_number AS rack FROM piece_pics WHERE jobCardId = ? AND pieceNo = ? LIMIT 1",
      )
      .bind(jobCardId, pieceNo)
      .first<{ rack: string | null }>();
    if (!row) return { exists: false, rack: "" };
    return { exists: true, rack: (row.rack || "").trim() };
  } catch {
    return { exists: false, rack: "" };
  }
}

// GET /api/public/rack-write/:token — minimal piece summary + rack picker list.
// NO prices / customers / addresses: only enough to know what is being racked
// (poNo, SO no., piece/WIP description, current rack) + the rack catalog.
// When ?p=<pieceNo> is present, the "current rack" reflects THAT piece's
// per-piece rack (piece_pics.racking_number); without it, the card-level rack.
app.get("/:token", async (c) => {
  const token = (c.req.param("token") || "").trim();
  if (!TOKEN_RE.test(token)) return unknownToken(c);
  try {
    const card = await resolveCard(c.var.DB, token);
    if (!card) return unknownToken(c);
    // The token is minted on a PACKING card, but guard anyway — the only
    // write this route allows is PACKING-only.
    if ((card.departmentCode || "").toUpperCase() !== "PACKING") {
      return unknownToken(c);
    }
    const racks = await loadRackCatalog(c.var.DB);
    // Per-piece current rack when ?p= is present and that piece row exists;
    // otherwise the legacy card-level rack (back-compat).
    let currentRack = (card.rackingNumber || "").trim();
    const pieceNo = readPieceNo(c);
    if (pieceNo != null && card.id) {
      const pr = await pieceRackOf(c.var.DB, card.id, pieceNo);
      if (pr.exists) currentRack = pr.rack;
    }
    const actor = await scanPageActor(c);
    if (actor.busy) return actor.busy;
    return c.json({
      success: true,
      signedInAs: actor.name,
      noPermission: actor.noPermission,
      data: {
        poNo: card.poNo ?? "",
        salesOrderNo: (card.salesOrderNo || "").trim(),
        description: pieceDescription(card),
        rackingNumber: currentRack,
        racks,
      },
    });
  } catch (err) {
    console.error("[GET /api/public/rack-write/:token] failed:", err);
    return c.json(
      {
        success: false,
        error: "Could not load this sticker. Please try again.",
      },
      500,
    );
  }
});

// POST /api/public/rack-write/:token/rack — set/clear the rack on THIS card.
// The ONLY mutation on this surface; needs a signed-in person (scanPageActor),
// who is recorded as performedBy. Reads EXACTLY ONE body
// field (rackingNumber); any other field is ignored. The validation + writes
// are the SHARED applyPackingRack helper (PACKING-only, rack must exist in
// rack_locations, reject-don't-normalize, empty clears; UPDATE job_cards then
// mirror production_orders) — the same path the worker /packing-rack uses, so
// the two can't drift.
app.post("/:token/rack", async (c) => {
  const token = (c.req.param("token") || "").trim();
  if (!TOKEN_RE.test(token)) return unknownToken(c);

  // 403, not 401: see auth-middleware.ts (isScanPageWrite).
  const actor = await scanPageActor(c);
  if (actor.busy) return actor.busy;
  if (!actor.name) {
    return actor.noPermission
      ? c.json({ success: false, error: "Your account cannot change racks.", code: "NO_PERMISSION" }, 403)
      : c.json({ success: false, error: "Sign in to set the rack.", code: "SIGN_IN_REQUIRED" }, 403);
  }

  // Pull ONLY the one allowed field off the body. Everything else (jobCardId,
  // status, prices, …) is deliberately ignored — the token alone identifies
  // the card, and rack is the sole writable property.
  const body = (await c.req.json().catch(() => ({}))) as {
    rackingNumber?: unknown;
  };
  const rackingNumber =
    typeof body.rackingNumber === "string" ? body.rackingNumber : null;
  if (rackingNumber == null) {
    return c.json(
      { success: false, error: "rackingNumber is required" },
      400,
    );
  }

  try {
    const card = await resolveCard(c.var.DB, token);
    if (!card) return unknownToken(c);
    // The jobCardId is taken from the TOKEN'S resolved row only — never from the
    // request — so a tampered payload cannot point the write at another card.
    // pieceNo comes from the URL (?p=) — the sticker self-identifies which
    // physical piece it is; absent → card-level (legacy) behavior in the helper.
    const pieceNo = readPieceNo(c);
    // Read before the write, for the record of what changed.
    const pieceBefore = pieceNo != null ? await pieceRackOf(c.var.DB, card.id, pieceNo) : null;
    const res = await applyPackingRack(
      c.var.DB,
      card.id,
      rackingNumber,
      pieceNo,
    );
    if (!res.ok) {
      // NOT_PACKING / UNKNOWN_RACK / BAD_INPUT → 400 (validation); NOT_FOUND →
      // 404 (the token's card vanished between GET and POST).
      const status = res.code === "NOT_FOUND" ? 404 : 400;
      return c.json({ success: false, error: res.error }, status);
    }
    const from = res.perPiece ? (pieceBefore?.rack ?? "") : (card.rackingNumber || "").trim();
    await recordRackChange(c.var.DB, {
      productionOrderId: card.productionOrderId,
      productCode: card.productCode,
      description: pieceDescription(card),
      from,
      to: res.rackingNumber,
      performedBy: actor.name,
    });
    return c.json({
      success: true,
      data: { rackingNumber: res.rackingNumber },
    });
  } catch (err) {
    console.error("[POST /api/public/rack-write/:token/rack] failed:", err);
    return c.json(
      {
        success: false,
        error: "Could not save the rack number. Please try again.",
      },
      500,
    );
  }
});

export default app;
