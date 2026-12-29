// ---------------------------------------------------------------------------
// fg-stickers.ts — the FG (packing) stickers of a set of production orders,
// one per FG unit (one physical box). Shared by the Production page (Packing /
// Upholstery tab, Foam pre-print, Fibre headers) and the AI connector's
// get_sticker_pdf, so the sticker the connector draws carries exactly the
// fields, numbering and QR payload the page prints (owner 2026-12-13).
// The page fetches (and on Print materialises) the FG units; everything after
// the fetch lives here.
// ---------------------------------------------------------------------------
import type { ProductionOrder } from "../pages/production/types";
import { packingRackScanUrl } from "../api/lib/jobcard-qr-token";
import { legPacksSeparately, type LegHeightOption } from "./leg-packing";
import { specialWords } from "./special-order-surcharge";

// Each FgSticker = one FG unit (one physical box), NOT one PO.
// A PO with qty=3 and 3 pieces/set produces 9 FgSticker rows.
export type FgSticker = {
  key: string;                // fgUnit.id (or synthetic id for leg-pack)
  unitSerial: string;         // full canonical serial for QR
  shortCode: string;          // human-readable batch+piece
  poNo: string;
  poId: string;
  productName: string;
  productCode: string;
  sku: string;                // product.skuCode (fallback to productCode) — kept for compatibility, header now uses productCode directly per Wei Siang spec 2026-05-09
  sizeLabel: string;          // product.sizeCode (e.g. "5 FTS") or order.sizeLabel
  // SOFA-only seat depth in inches (e.g. "28"). Surfaced on the
  // sticker as a separate "Seat" row in ADDITION to sizeLabel (the
  // variant code "1A(LHF)" stays). Empty for non-sofa categories.
  seatSize?: string;
  fabricCode: string;
  fabricColor: string;
  customerName: string;
  customerHub: string;
  salesOrderNo: string;
  salesOrderId: string;       // for SO-level sofa pack aggregation
  // WIP-style label shown on the sticker body. For SOFA this is the SO-
  // wide joined compartment string (e.g. "5530-1A(LHF)+1NA+1A(RHF)") so
  // packers see the full sofa configuration on every compartment box.
  // For BEDFRAME this is the per-PO size+fabric WIP label.
  wipLabel?: string;
  // Sofa-only: the SO-wide leg height summary (string for display).
  legsInfo?: string;
  // Sofa: per-line "Special order" note from the SO (free-text).
  specialOrder?: string;
  // Customer-facing references shown on the body, between Company SO
  // and Special. customerPOId = customer's own PO number; customerRef =
  // customer's free-text reference (e.g. ship-to dept code).
  customerPOId?: string;
  customerRef?: string;
  // Customer SO — customer's own SO number (sales_orders.customerSO).
  // Distinct from companySOId; shown on bedframe stickers per Wei
  // Siang spec (2026-05-09). Sofa stickers don't need this field.
  customerSO?: string;
  // Bedframe: divan height in inches (used both as a body field and to
  // build the Divan box's "Code" line "{N}\" Divan {sizeLabel}").
  divanHeightInches?: number | null;
  // Bedframe: gap height in inches (used in totalH = gap + divan + leg
  // for the HB box's WIP label "{productCode}-HB{totalH}\"").
  gapInches?: number | null;
  // The "Code" line on the sticker body — describes what's physically in
  // THIS box (vs the top header which shows the product/WIP). Set by
  // the aggregator per piece-type:
  //   BF HB:    "{productCode} {sizeCode} HB"     (e.g. "1013 Q HB")
  //   BF Divan: "{divanH}\" Divan {sizeLabel}"    (e.g. "8\" Divan 6FT")
  //   Sofa:     {fullCompartment}                 (SO-wide concat)
  //   Pillow:   {productName}                     (e.g. "Square Pillow")
  boxLabel?: string;
  // Synthetic Pillow sticker — same pairing pattern as legs but pinned
  // to the LAST compartment as a 2-in-1.
  isSyntheticPillow?: boolean;
  // The PILLOW CARTON sticker (owner 2026-11-20): every pillow of an SO is
  // packed in ONE box with its own sticker, numbered after the sofa pieces
  // (sofa 2 pieces + pillows → pillow box is 3/3). It lists each pillow
  // line (item + colour + qty) and the total. Replaces the old 2-in-1
  // corner note on the last sofa compartment.
  isPillowCarton?: boolean;
  pillowLines?: { name: string; fabric: string; qty: number }[];
  pillowTotal?: number;
  pieceNo: number;
  totalPieces: number;
  pieceName: string;
  unitNo: number;
  totalUnits: number;
  mfdDate: string | null;
  // Category + leg height — needed by the SO-level sofa aggregator that
  // renumbers pieceNo across all sofa POs in the same SO and inserts a
  // synthetic Legs sticker when any sofa line in the SO has
  // legHeightInches > 0.5". Not persisted; populated from the source PO
  // when stickers are loaded.
  itemCategory?: "BEDFRAME" | "SOFA" | "ACCESSORY";
  legHeightInches?: number | null;
  // Combined-sticker pairing. When set, this sticker shares a physical
  // card with `comboPairKey`. The aggregator pairs Compartment 1 with
  // the Legs sticker so they print on a single 2-in-1 label.
  comboPairKey?: string;
  // True when this sticker is a synthetic leg-pack injected by the
  // aggregator (no fg_units row backing it). Used by the renderer to
  // skip standalone rendering — the combined card carries both.
  isSyntheticLegs?: boolean;
  // The unguessable 64-hex token for the PUBLIC packing-sticker → rack page
  // (/p/<token>). Resolved + minted at print/show time by the authed
  // POST /api/production-orders/packing-rack-tokens (keyed by poNo+pieceName →
  // the PO's ONE matching PACKING job_card). When present, the printed QR
  // encodes /p/<token> so a storekeeper with NO Worker-Portal PIN can set the
  // rack; when absent (no single PACKING card resolved, or the mint failed)
  // the QR keeps the /worker/scan deep link so the logged-in worker flow is
  // never broken.
  packingToken?: string;
  // The resolved PACKING job_card id (from the same mint call). Embedded on
  // the /worker/scan fallback URL as &jc= so an external scan can resolve by
  // card id even when the printed poNo drifted AND the token mint couldn't
  // persist — the FG-PACKING sticker otherwise carries only po= (TASK 2).
  packingJobCardId?: string;
};

/** The FG unit fields a sticker reads (GET /api/fg-units and POST /api/fg-units/generate/:poId return them). */
export type FgUnitMini = {
  id: string; unitSerial: string; shortCode: string;
  poId: string; poNo: string;
  productCode: string; productName: string;
  unitNo: number; totalUnits: number;
  pieceNo: number; totalPieces: number; pieceName: string;
  customerName: string; customerHub?: string;
  mfdDate: string | null;
};

/** The product fields a sticker reads (GET /api/products/:id). */
export type FgProductMini = {
  id: string; code: string;
  skuCode?: string; sizeCode?: string; fabricColor?: string;
  pieces?: { count: number; names: string[] };
};

/** The customer's own SO number on a sales order: the populated customerSOId column over the sparse customerSO (commit 2c548b60). */
export function customerSoOf(so: { customerSO?: string | null; customerSOId?: string | null }): string {
  return so.customerSOId || so.customerSO || "";
}

/** One FG unit of order `o` as a sticker, before the SO-level aggregation. */
export function fgStickerFromUnit(
  u: FgUnitMini,
  o: ProductionOrder,
  p: FgProductMini | undefined,
  customerSO: string,
): FgSticker {
  return {
    key: u.id,
    unitSerial: u.unitSerial,
    shortCode: u.shortCode,
    poNo: u.poNo,
    poId: u.poId,
    productName: u.productName,
    productCode: u.productCode,
    sku: p?.skuCode || u.productCode,
    sizeLabel: p?.sizeCode || o.sizeLabel || o.sizeCode || "",
    // Wei Siang 2026-05-15: SOFA stickers need BOTH the variant
    // code ("1A(LHF)" — kept on the Size row above) AND the
    // SEAT size (depth in inches, e.g. "28"). The seat size
    // lives on the SO line's sizeLabel — kv_config.sofaSizes
    // dropdown bare numerics (sales-orders.ts L1500-1504).
    // Empty for non-sofa categories.
    // The sticker adds the inch mark; some orders save the size with it.
    seatSize: o.itemCategory === "SOFA" ? (o.sizeLabel || o.sizeCode || "").replace(/"+$/, "") : "",
    fabricCode: o.fabricCode || "",
    fabricColor: p?.fabricColor || o.fabricCode || "",
    customerName: u.customerName || o.customerName || "",
    customerHub: u.customerHub || "",
    // CO-aware + line-suffix: For BEDFRAME / ACCESSORY use the
    // FG unit's poNo which IS the line-suffixed PO id (e.g.
    // "CO-2605-007-01" / "SO-2604-218-01"). For SOFA fall back
    // to the parent SO/CO id (no line suffix) because a sofa
    // SET spans multiple variant-POs and the parent id is
    // what identifies the set. Wei Siang 2026-05-15:
    // "consignment order 也是要 show consignment order 出来".
    salesOrderNo:
      o.itemCategory === "SOFA"
        ? (o.salesOrderNo || o.companySOId || o.companyCOId || u.poNo || "")
        // A piece from stock keeps its stock order's number (SOH-...). Once an
        // order has it, the label names that order.
        : ((/^SOH-/.test(u.poNo || "") && (o.salesOrderNo || o.companySOId)) || u.poNo || o.salesOrderNo || o.companySOId || o.companyCOId || ""),
    // SO id used by aggregateSofaStickers to group sofa POs of
    // the same SO so pieceNo / totalPieces span the whole SO.
    salesOrderId: o.salesOrderId || o.consignmentOrderId || "",
    pieceNo: u.pieceNo,
    totalPieces: u.totalPieces,
    pieceName: u.pieceName,
    unitNo: u.unitNo,
    totalUnits: u.totalUnits,
    mfdDate: u.mfdDate,
    itemCategory: (o.itemCategory as "BEDFRAME" | "SOFA" | "ACCESSORY" | undefined),
    legHeightInches: o.legHeightInches ?? null,
    divanHeightInches: o.divanHeightInches ?? null,
    gapInches: o.gapInches ?? null,
    specialOrder: specialWords(o.specialOrder),
    customerPOId: o.customerPOId ?? "",
    customerRef: o.customerReference ?? "",
    customerSO,
  };
}

/** The leg-height option list of a variants-config entry (sofaLegHeights / legHeights). */
export function legHeightOptionsOf(list: unknown): LegHeightOption[] {
  return Array.isArray(list)
    ? (list.filter(
        (o) => o && typeof o === "object" && "value" in (o as object),
      ) as LegHeightOption[])
    : [];
}

// Mirror of joinModelLabel from src/api/routes/_shared/production-builder.ts:
// join multiple sofa productCodes into a single composite "fullcompartment"
// string with shared-prefix stripping. Preserves order + duplicates so the
// packer sees every component on the sticker.
//   ["5530-1A(LHF)", "5530-1NA", "5530-1A(RHF)"]
//     → "5530-1A(LHF)+1NA+1A(RHF)"
function joinModelLabel(codes: string[]): string {
  const all = codes.filter(Boolean);
  if (all.length === 0) return "";
  if (all.length === 1) return all[0];
  const firstDash = all[0].indexOf("-");
  if (firstDash > 0) {
    const prefix = all[0].slice(0, firstDash + 1);
    if (all.every((m) => m.startsWith(prefix))) {
      return prefix + all.map((m) => m.slice(prefix.length)).join("+");
    }
  }
  return all.join("+");
}

/**
 * SO-level aggregation of the per-unit stickers of `ordersToProcess`: sofa
 * compartments renumbered across the SO, synthetic Legs stickers (2-in-1 with
 * Compartment 1 / the bed's first piece), the pillow carton, and the bedframe
 * HB / Divan box labels. `all` is in the orders' order; the result keeps the
 * page's print order. Mutates the stickers in `all` as the page always has.
 */
export function aggregateFgStickers(
  all: FgSticker[],
  ordersToProcess: readonly ProductionOrder[],
  legHeightOptions: LegHeightOption[],
  bedframeLegHeightOptions: LegHeightOption[],
): FgSticker[] {
  // SO-level sofa pack aggregation. Sofa pack count is computed across
  // every sofa PO in the same SO (not per PO). Within a sofa SO we also:
  //   - Inject a synthetic Legs sticker as 2-in-1 with Compartment 1
  //     when any sofa line's leg height has the catalog "Pack leg
  //     separately" flag set (legacy fallback: leg taller than 1").
  //   - Pull the SO's pillow stickers (ACCESSORY POs whose productName
  //     contains "pillow") out of nonSofa and append them as the LAST
  //     pack — last sofa compartment becomes 2-in-1 with the pillow.
  // The pillow is its own real fg_unit (not synthetic like legs) so its
  // QR scans normally; it just gets renumbered + paired into the
  // compartment chain.
  // ONE carton sticker for all of an SO's pillows. The first pillow's own
  // fg_unit carries the QR (its PACKING card mints the token); the lines
  // group by item + colour with their qty.
  const buildPillowCarton = (
    pillows: FgSticker[],
    pieceNo: number,
    totalPieces: number,
    forSofa: string,
    soNoOverride?: string,
  ): FgSticker => {
    const sorted = [...pillows].sort((a, b) => a.poNo.localeCompare(b.poNo) || a.unitNo - b.unitNo);
    const lines = new Map<string, { name: string; fabric: string; qty: number }>();
    for (const p of sorted) {
      const name = (p.productName || p.productCode || "Pillow").replace(/^SOFA\s+/i, "").trim();
      const fabric = p.fabricCode || "";
      const k = `${name}|${fabric}`;
      const line = lines.get(k) ?? { name, fabric, qty: 0 };
      line.qty += 1;
      lines.set(k, line);
    }
    const rep = sorted[0];
    const pillowLines = [...lines.values()];
    // A pillow's fg unit carries its own LINE number (SO-2611-318-03) in
    // salesOrderNo; the carton belongs to the whole order, so print the SO
    // number (owner 2026-11-20 live check).
    const soNo = soNoOverride || (rep.salesOrderNo || "").replace(/-\d{2,}$/, "");
    return {
      ...rep,
      salesOrderNo: soNo || rep.salesOrderNo,
      key: `pillow-carton-${rep.salesOrderId || rep.key}`,
      unitSerial: `${(soNoOverride || (rep.salesOrderNo || "").replace(/-\d{2,}$/, "")) || rep.salesOrderId}-PL`,
      pieceNo,
      totalPieces,
      productCode: "PILLOW",
      boxLabel: forSofa,
      wipLabel: forSofa,
      isPillowCarton: true,
      isSyntheticPillow: false,
      comboPairKey: undefined,
      pillowLines,
      pillowTotal: pillowLines.reduce((s, l) => s + l.qty, 0),
    };
  };
  const isPillowSticker = (s: FgSticker): boolean =>
    s.itemCategory === "ACCESSORY" &&
    /pillow/i.test(s.productName + " " + s.productCode);

  const sofaBySo = new Map<string, FgSticker[]>();
  const pillowsBySo = new Map<string, FgSticker[]>();
  const nonSofa: FgSticker[] = [];
  for (const s of all) {
    if (s.itemCategory === "SOFA" && s.salesOrderId) {
      const list = sofaBySo.get(s.salesOrderId) ?? [];
      list.push(s);
      sofaBySo.set(s.salesOrderId, list);
    } else if (isPillowSticker(s) && s.salesOrderId) {
      const list = pillowsBySo.get(s.salesOrderId) ?? [];
      list.push(s);
      pillowsBySo.set(s.salesOrderId, list);
    } else {
      nonSofa.push(s);
    }
  }
  // Owner 2026-11-20: the pillow carton is for orders whose pillows are
  // NOT packed yet, and every order after. Stickers are re-drawn on every
  // open, so an order whose pillows already finished Packing keeps the
  // layout it was printed with (legacy: corner note on the last sofa box;
  // one sticker per pillow for a pillow-only order).
  // "Already packed" = every pillow's PACKING card finished BEFORE the carton
  // went live (2026-11-20). A carton packed since then keeps the carton
  // layout when it is reopened.
  const CARTON_LIVE = "2026-11-20";
  const PACK_DONE = new Set(["COMPLETED", "TRANSFERRED"]);
  const pillowsPacked = new Map<string, boolean>(); // salesOrderId → every pillow packed before CARTON_LIVE
  for (const o of ordersToProcess) {
    // Same order key the stickers group by (sales OR consignment order).
    const orderKey = o.salesOrderId || o.consignmentOrderId;
    if (!orderKey) continue;
    if ((o.itemCategory || "").toUpperCase() !== "ACCESSORY") continue;
    if (!/pillow/i.test(`${o.productName || ""} ${o.productCode || ""}`)) continue;
    const packing = (o.jobCards || []).filter((j) => j.departmentCode === "PACKING");
    const done =
      packing.length > 0 &&
      packing.every(
        (j) => PACK_DONE.has(j.status) && !!j.completedDate && String(j.completedDate).slice(0, 10) < CARTON_LIVE,
      );
    pillowsPacked.set(orderKey, (pillowsPacked.get(orderKey) ?? true) && done);
  }
  const legacyPillows = (soId: string): boolean => pillowsPacked.get(soId) === true;

  // Pillows of a SO with NO sofa: ONE carton, numbered 1/1 (owner
  // 2026-11-20: all pillows of an order go in one box) — or, already packed,
  // the stickers they were printed with.
  for (const [soId, pillows] of pillowsBySo) {
    if (!sofaBySo.has(soId)) {
      if (legacyPillows(soId)) nonSofa.push(...pillows);
      else nonSofa.push(buildPillowCarton(pillows, 1, 1, ""));
      pillowsBySo.delete(soId);
    }
  }

  // Bedframe boxLabel — matches Production Sheet's WIP column format.
  //   Full bedframe (HB + Divan):
  //     HB box    → "{productCode}-HB{totalH}\""    e.g. "1005-(Q)-HB22\""
  //     Divan box → "{divanH}\" Divan-{sizeLabel}"  e.g. "8\" Divan-6FT"
  //   Divan-only (productCode starts "DIVAN"):
  //     ALL boxes are Divan boxes, no HB.
  //   totalH = gapInches + divanHeightInches + legHeightInches
  for (const s of nonSofa) {
    if (s.itemCategory === "BEDFRAME") {
      const parts = [s.sizeLabel, s.fabricCode].filter(Boolean);
      s.wipLabel = parts.join(" | ");
      const isDivanOnly = (s.productCode || "").toUpperCase().startsWith("DIVAN");
      // Divan-only: every box is a Divan. Full BF: pieceNo 1 = HB, rest = Divan.
      if (!isDivanOnly && s.pieceNo === 1) {
        const totalH = (s.gapInches ?? 0) + (s.divanHeightInches ?? 0) + (s.legHeightInches ?? 0);
        s.boxLabel = totalH > 0
          ? `${s.productCode}-HB${totalH}"`
          : `${s.productCode}-HB`;
        s.pieceName = "HB";
      } else {
        const divanH = s.divanHeightInches != null ? `${s.divanHeightInches}"` : "";
        const sizeLbl = s.sizeLabel || "";
        s.boxLabel = divanH && sizeLbl
          ? `${divanH} Divan-${sizeLbl}`
          : `${divanH || sizeLbl} Divan`.trim() || (s.productCode + " Divan");
        s.pieceName = "Divan";
      }
    }
  }

  // Bedframe legs — mirror the sofa leg behaviour, but PER BED (per PO
  // line), because each bedframe SKU line picks its own leg in Maintenance.
  // When a bed's leg height is ticked "pack separately" in the BEDFRAME leg
  // catalog (legHeights), inject a synthetic leg piece for that bed:
  //   - numbered last for the bed (e.g. HB + 2 Divan + Leg → leg is 4/4),
  //   - badge shows the actual leg size (e.g. "6\" leg"),
  //   - rendered 2-in-1 with the bed's FIRST piece (the headboard) via the
  //     same comboPairKey machinery as sofa — never a standalone page.
  // The HB box-height number is left exactly as-is (Wei Siang 2026-06-02:
  // splitting the leg's packing does not change the headboard height).
  const bedframeBeds = new Map<string, FgSticker[]>();
  for (const s of nonSofa) {
    if (s.itemCategory === "BEDFRAME" && s.salesOrderId) {
      const bedKey = `${s.poId || s.poNo}__${s.unitNo}`;
      const list = bedframeBeds.get(bedKey) ?? [];
      list.push(s);
      bedframeBeds.set(bedKey, list);
    }
  }
  const bedframeLegStickers: FgSticker[] = [];
  for (const [, bed] of bedframeBeds) {
    const hasLegs = bed.some((s) =>
      legPacksSeparately(s.legHeightInches, bedframeLegHeightOptions),
    );
    if (!hasLegs) continue;
    bed.sort((a, b) => a.pieceNo - b.pieceNo);
    const totalWithLeg = bed.length + 1;
    const heights = Array.from(
      new Set(
        bed
          .map((s) => s.legHeightInches)
          .filter((h): h is number => h !== null && h !== undefined && h > 0),
      ),
    ).sort((a, b) => a - b);
    const legsInfo = heights.length ? heights.map((h) => `${h}"`).join(", ") : "";
    // Bump every real piece's total so they read 1/4, 2/4, 3/4...; keep
    // their existing pieceNo (HB = 1, Divans follow) and HB box label.
    for (const s of bed) s.totalPieces = totalWithLeg;
    const first = bed[0]; // HB for a full bedframe, first Divan for divan-only
    const legBadge = legsInfo ? `${legsInfo} leg` : "leg";
    bedframeLegStickers.push({
      ...first,
      key: `legs-${first.key}`,
      unitSerial: `${first.unitSerial}-LEGS`,
      shortCode: "LEGS",
      pieceNo: totalWithLeg,
      totalPieces: totalWithLeg,
      pieceName: legBadge,
      isSyntheticLegs: true,
      comboPairKey: first.key,
      legsInfo: legsInfo || first.legsInfo,
    });
  }
  nonSofa.push(...bedframeLegStickers);

  const aggregated: FgSticker[] = [...nonSofa];
  for (const [soId, group] of sofaBySo) {
    // Deterministic order so renumbering is stable across loads.
    group.sort((a, b) =>
      a.poNo.localeCompare(b.poNo) ||
      a.unitNo - b.unitNo ||
      a.pieceNo - b.pieceNo,
    );
    // Wei Siang 2026-05-14 clarified the leg behaviour: KEEP the
    // synthetic leg sticker (so the piece count is correct, e.g.
    // 4/4 for "3 sofa + 1 leg"), but RENDER it as a 2-in-1 with
    // Compartment 1's physical card — never as a standalone fourth
    // page. The comboPairKey + pair-lookup below already implements
    // the 2-in-1 visual; just hasLegs needs to track real legs
    // again so the legs sticker actually gets generated.
    //
    // The leg now becomes its own piece when ANY sofa line in the SO
    // carries a leg height whose catalog "Pack leg separately" flag is
    // ticked (legPacksSeparately resolves the flag, falling back to the
    // legacy >1" rule for un-flagged / unknown heights).
    const hasLegs = group.some(
      (s) => legPacksSeparately(s.legHeightInches, legHeightOptions),
    );
    const rawPillows = pillowsBySo.get(soId) ?? [];
    // Every pillow of the SO goes in ONE carton = ONE more piece
    // (owner 2026-11-20), however many pillow types there are. Already
    // packed → the legacy layout: one piece per pillow product, the first
    // shown as a corner note on the last sofa box.
    const hasPillow = rawPillows.length > 0;
    const legacy = hasPillow && legacyPillows(soId);
    const legacyGroups = new Map<string, FgSticker[]>();
    if (legacy) {
      for (const p of rawPillows) {
        const k = p.productCode || p.productName || "PILLOW";
        legacyGroups.set(k, [...(legacyGroups.get(k) ?? []), p]);
      }
    }
    const compartmentCount = group.length;
    const totalPacks =
      compartmentCount + (hasLegs ? 1 : 0) + (legacy ? legacyGroups.size : hasPillow ? 1 : 0);

    // Sofa fullCompartment label — joined productCodes of every sofa PO
    // in the SO (preserving order + duplicates) with shared-prefix
    // stripping. Same string lives on every compartment sticker so the
    // packer sees the full sofa config on each box.
    const fullCompartment = joinModelLabel(group.map((s) => s.productCode));
    // Sofa legs summary — distinct heights across the SO. Usually one
    // height; multi-height SOs surface all values.
    const legHeights = Array.from(
      new Set(
        group
          .map((s) => s.legHeightInches)
          .filter((h): h is number => h !== null && h !== undefined && h > 0),
      ),
    ).sort((a, b) => a - b);
    const legsInfo =
      legHeights.length === 0
        ? ""
        : legHeights.map((h) => `${h}"`).join(", ");

    // Renumber sofa compartments. Wei Siang spec 2026-05-10:
    //   Sofas: 1, 2, ..., N (in SO line order)
    //   Leg (if any): N+1 (after ALL sofas, not position 2)
    //   Pillow (if any): N+2 (after leg) — or N+1 if no leg
    // Physical 2合1 pairings unchanged: Leg shares Compartment 1's
    // box, Pillow shares the LAST compartment's box.
    group.forEach((s, idx) => {
      s.pieceNo = idx + 1;
      s.totalPieces = totalPacks;
      s.wipLabel = fullCompartment;
      // boxLabel = SO-wide joined fullCompartment so the WIP body
      // line is meaningfully DIFFERENT from the productCode header.
      // (Listing format = productCode but that duplicates the header
      // — packer wants to see all sibling components on the sticker.)
      s.boxLabel = fullCompartment;
      s.pieceName = "sofa";
      if (legsInfo) s.legsInfo = legsInfo;
    });

    // Build the output in pieceNo order:
    //   Sofas 1..N (in SO line order)
    //   Leg at N+1 (if any) — physically 2合1 with Compartment 1
    //   Pillows at N+1+i (or N+2 with leg, etc) — first pillow 2合1
    //     with the LAST sofa compartment
    // Pairing direction: secondary.comboPairKey → primary. The
    // render-time lookup walks the sticker list and finds any
    // secondary whose comboPairKey points back to a given primary,
    // so primary cards display their paired secondary inline.
    const compartment1 = group[0];

    const outputForSo: FgSticker[] = [];
    // Sofas first, in order
    outputForSo.push(...group);
    // Leg (after all sofas, position N+1)
    if (hasLegs) {
      const legsKey = `legs-${compartment1.salesOrderId}`;
      const legBadge = legsInfo ? `${legsInfo} leg` : "leg";
      const legsSticker: FgSticker = {
        ...compartment1,
        key: legsKey,
        unitSerial: `${compartment1.salesOrderNo || compartment1.salesOrderId}-LEGS`,
        shortCode: "LEGS",
        pieceNo: compartmentCount + 1,
        totalPieces: totalPacks,
        pieceName: legBadge,
        boxLabel: fullCompartment,
        isSyntheticLegs: true,
        comboPairKey: compartment1.key,
        wipLabel: fullCompartment,
        legsInfo: legsInfo || compartment1.legsInfo,
      };
      outputForSo.push(legsSticker);
    }
    if (legacy) {
      // The pre-2026-11-20 layout, unchanged, for orders already packed.
      const legShift = hasLegs ? 1 : 0;
      const lastCompartment = group[group.length - 1];
      let pillowIdx = 0;
      for (const [, pillowGroup] of legacyGroups) {
        const rep = pillowGroup[0];
        const name = rep.productName || rep.productCode || "Pillow";
        const fabric = rep.fabricCode ? ` ${rep.fabricCode}` : "";
        const labelWithFabric = `${name}${fabric} x${pillowGroup.length}`;
        rep.pieceNo = compartmentCount + legShift + 1 + pillowIdx;
        rep.totalPieces = totalPacks;
        rep.wipLabel = fullCompartment;
        rep.boxLabel = labelWithFabric;
        rep.pieceName = labelWithFabric;
        if (pillowIdx === 0) {
          rep.comboPairKey = lastCompartment.key;
          rep.isSyntheticPillow = true;
        }
        outputForSo.push(rep);
        pillowIdx++;
      }
    } else if (hasPillow) {
      // Pillow carton (after the leg, last): its own sticker, no longer a
      // corner note on the last compartment (owner 2026-11-20).
      const legShift = hasLegs ? 1 : 0;
      outputForSo.push(
        buildPillowCarton(rawPillows, compartmentCount + legShift + 1, totalPacks, fullCompartment, compartment1.salesOrderNo),
      );
    }

    aggregated.push(...outputForSo);
  }

  return aggregated;
}

/** The (poNo, pieceName) pairs whose PACKING card token the printed QRs need. Synthetic Legs / Pillow ride on their primary's card. */
export function packingTokenItems(stickers: readonly FgSticker[]): Array<{ poNo: string; pieceName: string }> {
  return stickers
    .filter((s) => !s.isSyntheticLegs && !s.isSyntheticPillow && s.poNo)
    .map((s) => ({ poNo: s.poNo, pieceName: s.pieceName }));
}

/** Attach the packing-rack tokens / card ids (keyed "<poNo>|<pieceName>") to the stickers. */
export function withPackingTokens(
  stickers: FgSticker[],
  tokens: Record<string, string>,
  cardIds: Record<string, string> | undefined,
): FgSticker[] {
  return stickers.map((s) => {
    const key = `${s.poNo}|${s.pieceName}`;
    const token = tokens[key];
    const jcId =
      cardIds && typeof cardIds === "object" ? cardIds[key] : undefined;
    if (!token && !jcId) return s;
    return {
      ...s,
      ...(token ? { packingToken: token } : {}),
      ...(jcId ? { packingJobCardId: jcId } : {}),
    };
  });
}

/**
 * The QR value a packing sticker encodes. PREFER the public no-login rack page
 * (/p/<token>) so a storekeeper without a Worker-Portal PIN can set the rack;
 * FALL BACK to the /worker/scan deep link (FG-PACKING sentinel) when no token
 * resolved. `origin` = the canonical origin (canonicalizeOrigin).
 */
export function packingStickerUrl(
  origin: string,
  s: {
    poNo: string;
    pieceNo: number;
    totalPieces: number;
    pieceName: string;
    packingToken?: string;
    packingJobCardId?: string;
  },
): string {
  // Pass the piece number so each physical sticker of a multi-piece WIP gets
  // its OWN public rack link (/p/<token>?p=<pieceNo>) and can be racked
  // separately. Single-piece cards (pieceNo 1, totalPieces 1) still send
  // ?p=1 — harmless, the route only diverges from card-level when the piece
  // actually carries a per-piece rack.
  if (s.packingToken)
    return packingRackScanUrl(origin, s.packingToken, s.pieceNo);
  // Fallback deep-link. ADD &jc=<packing card id> when known so the scan
  // resolves by the stable card id even if the printed poNo drifted (TASK
  // 2). Additive — po=/p=/t=/pn= unchanged, so OLD stickers (and stickers
  // minted before a card id was available) still resolve exactly as before.
  let url = `${origin}/worker/scan?op=FG-PACKING&po=${encodeURIComponent(
    s.poNo,
  )}&p=${s.pieceNo}&t=${s.totalPieces}&pn=${encodeURIComponent(
    s.pieceName,
  )}`;
  if (s.packingJobCardId) {
    url += `&jc=${encodeURIComponent(s.packingJobCardId)}`;
  }
  return url;
}

/** FG sticker Notes: largest size (11 → 7pt) whose wrapped lines fit above the QR (bedframe gets one label line). */
export function fgNotesFontSize(oemMark: string, specialOrder: string | undefined, category: string | undefined): number {
  const len = oemMark.length + (specialOrder?.length ?? 0) + 4;
  const roomPt = (category || "").toUpperCase() === "BEDFRAME" ? 17.5 : 30;
  for (const f of [11, 10, 9, 8]) {
    if (Math.ceil((len * 0.6 * f) / 162) * f * 1.15 <= roomPt) return f;
  }
  return 7;
}

/** Model font size on the FG / Fibre sticker: big for short codes, shrinks to stay on one line (floor 11pt). */
export function fgModelFontSizePt(productCode: string): number {
  return Math.max(11, Math.min(20, Math.round(250 / (productCode.length + 2))));
}

// "SQUARE PILLOW (16\"X16\")" → { item: "SQUARE PILLOW", size: "16\" x 16\"" }, so the
// colour and qty never get cut off a narrow label line (the pillow carton's body).
export function splitPillowName(name: string): { item: string; size: string } {
  const m = /^(.*?)\s*\(\s*(\d+(?:\.\d+)?)\s*"?\s*[xX×]\s*(\d+(?:\.\d+)?)\s*"?\s*\)\s*$/.exec(name);
  return m ? { item: m[1].trim(), size: `${m[2]}" x ${m[3]}"` } : { item: name, size: "" };
}

/** For whoever prints a pile: which orders are not in it. */
export function missedStickersText(poNos: string[]): string {
  const named = poNos.slice(0, 5).join(", ");
  const more = poNos.length > 5 ? ` and ${poNos.length - 5} more` : "";
  return `No stickers for ${named}${more}: they could not be made. Print ${poNos.length === 1 ? "this order" : "these orders"} again.`;
}
