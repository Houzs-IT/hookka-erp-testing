// ---------------------------------------------------------------------------
// generate-customer-quotation-pdf-v2.ts
//
// Date-aware customer quotation PDF. Driven by the envelope returned from
// GET /api/customer-quotation?customerId=&asOf=. Every price the PDF
// renders has already been resolved server-side as of the operator-picked
// asOf date — this generator is a pure mapper from envelope to pages.
//
// Sections:
//   1. Letterhead (logo + company block + Quotation title + dates)
//   2. Customer block
//   3. Customer Products (grouped by category)
//      A sofa model's combos stand under its compartments, in the same table.
//   4. Sofa Combos of models that have no compartment price here (only then)
//   5. Customer Maintenance Config (Bedframe / Sofa / Common sub-blocks)
//   6. Footer (page numbers + "Prices effective on <asOf>")
//
// This is the ONLY customer-quotation generator. The legacy
// generate-customer-quotation-pdf.ts was left in place when this file landed,
// on the assumption that "other callers (sales / SO export paths)" still used
// it — they did not; it had zero importers and was deleted in
// chore/dead-code-sweep.
// ---------------------------------------------------------------------------
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { COMPANY } from "@/lib/constants";
import { fmtRM, fmtDate, drawLetterhead } from "@/lib/pdf-utils";
import { sofaSeatHeights, sofaSeatLabel } from "./sofa-seat-heights";
import { getVariantsConfigSync } from "./kv-config";
import { bedframePrice3Sen } from "./utils";
import { familyOf } from "./product-family";
import type { ModelPhoto } from "./model-photos";

// ---------------------------------------------------------------------------
// Envelope types — must match the GET /api/customer-quotation response.
// ---------------------------------------------------------------------------
export type QuotationCustomer = {
  id: string;
  code: string;
  name: string;
  address: string | null;
  phone: string | null;
  email: string | null;
};

export type QuotationProductRow = {
  productId: string;
  code: string;
  name: string;
  category: string;
  sizeCode: string | null;
  sizeLabel: string | null;
  basePriceSen: number | null;
  price1Sen: number | null;
  seatHeightPrices: Array<{ height: string; priceSen: number; tier?: string }>;
};

export type QuotationSofaCombo = {
  id: string;
  baseModel: string;
  componentSizes: string[][];
  fabricTier: string;
  pricesByHeight: Record<string, number>;
  effectiveFrom: string;
  customerName: string | null;
};

export type QuotationMaintenanceBlob = {
  master: unknown;
  masterEffectiveFrom: string | null;
  customer: unknown;
  customerEffectiveFrom: string | null;
};

// kv_config('org-letterhead'): optional override for the company block. When
// absent we fall back to COMPANY.HOOKKA, which is what the legacy generator
// already uses. The shape is intentionally loose so future fields (logo URL,
// SST/GST no., etc.) can be added without forcing a frontend bump.
export type LetterheadConfig = {
  name?: string;
  addressLines?: string[];
  phone?: string;
  email?: string;
  ssmNo?: string;
  taxNo?: string;
} | null;

export type QuotationEnvelope = {
  customer: QuotationCustomer;
  asOf: string;
  products: QuotationProductRow[];
  sofaCombos: QuotationSofaCombo[];
  maintenanceConfig: QuotationMaintenanceBlob;
  letterhead?: LetterheadConfig;
  /** Cover photo by model (lib/model-photos.ts). */
  photos?: Record<string, ModelPhoto>;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const DASH = "—";
// Seat-height columns follow Maintenance -> Sofa -> Sizes (owner 2026-08-21),
// read from the shared kv-config cache EACH TIME a PDF is generated — see
// seatHeightColumns below. It used to be computed once at module import, so a
// size added (or a config that hydrated) after the first import never reached
// the quotation (BUG-2026-11-30-634).

/** Normalise a seat-height key the way nthTierForHeight compares it. */
function normHeight(v: unknown): string {
  return String(v ?? "").replace(/"/g, "").trim();
}

function sortHeights(list: string[]): string[] {
  const isNum = (s: string) => /^\d+(?:\.\d+)?$/.test(s);
  return [...list].sort((a, b) => {
    const an = isNum(a);
    const bn = isNum(b);
    if (an && bn) return Number(a) - Number(b);
    if (an) return -1;
    if (bn) return 1;
    return a.localeCompare(b);
  });
}

/**
 * The sofa seat-height columns for one PDF: the Maintenance Sizes list read NOW.
 *
 * A price stored at a size that is no longer in that list is left out: SO and
 * CO writes reject such a sizeLabel (sofa-size-validation.ts), so no screen can
 * order it.
 * With no list, nothing is enforced, so priced heights outside the fallback
 * set are appended (BUG-634).
 */
export function seatHeightColumns(products: QuotationProductRow[]): string[] {
  const cfg = getVariantsConfigSync();
  const configured = sofaSeatHeights(cfg);
  const listed = Array.isArray(cfg?.sofaSizes) && cfg.sofaSizes.some((s) => normHeight(s) !== "");
  if (listed) return configured;
  const known = new Set(configured);
  const extra = new Set<string>();
  for (const p of products) {
    for (const s of p.seatHeightPrices ?? []) {
      const h = normHeight(s.height);
      if (h && !known.has(h) && typeof s.priceSen === "number" && s.priceSen > 0) extra.add(h);
    }
  }
  return [...configured, ...sortHeights([...extra])];
}
// Photo box beside a model's prices, in mm.
const PHOTO_W = 40;
const PHOTO_H = 28;
const SOFA_PHOTO_W = 52;
const SOFA_PHOTO_H = 36;
const TIERS_ORDER = ["PRICE_1", "PRICE_2", "PRICE_3"] as const;
const TIER_LABEL: Record<string, string> = {
  PRICE_1: "P1",
  PRICE_2: "P2",
  PRICE_3: "P3",
  ANY: "ANY",
};

function rmOrDash(sen: number | null | undefined): string {
  if (sen == null || sen <= 0) return DASH;
  return fmtRM(sen);
}

/** A sofa price without "RM": the table heading says it once. */
const sofaMoney = (sen: number | null | undefined): string => rmOrDash(sen).replace(/^RM\s*/, "");

function nthTierForHeight(
  rows: QuotationProductRow["seatHeightPrices"],
  height: string,
  tier: string,
): number | null {
  if (!rows || rows.length === 0) return null;
  const hit = rows.find(
    (s) => normHeight(s.height) === height && (s.tier ?? "PRICE_2") === tier,
  );
  return hit?.priceSen ?? null;
}

function fmtComponentGroups(groups: string[][]): string {
  // Render OR-groups as "A / B" joined by " + " across groups.
  // Example: [["2A(LHF)","2A(RHF)"], ["L(LHF)","L(RHF)"]] -> "2A(LHF) / 2A(RHF) + L(LHF) / L(RHF)"
  return groups
    .map((g) => g.join(" / "))
    .join(" + ");
}

/** One line per compartment of the set, both sides as "2A(LHF/RHF)" like the compartment rows. */
function comboLines(groups: string[][]): string {
  return groups
    .map((g) => {
      const parts = g.map((c) => /^(.+)\((LHF|RHF)\)$/.exec(c));
      const bothSides = g.length === 2 && parts[0] && parts[1] && parts[0][1] === parts[1][1] && parts[0][2] !== parts[1][2];
      return bothSides ? `${parts[0]![1]}(LHF/RHF)` : g.join(" / ");
    })
    .join(" +\n");
}

const comboPrice = (c: QuotationSofaCombo, height: string): number => {
  const hit = Object.entries(c.pricesByHeight).find(([h, v]) => normHeight(h) === height && typeof v === "number" && v > 0);
  return hit ? hit[1] : 0;
};

/** Cheapest first (Wei Siang 2026-05-09); a combo without a price last. */
const cheapestCombo = (c: QuotationSofaCombo): number => {
  const vals = Object.values(c.pricesByHeight).filter((v) => typeof v === "number" && v > 0);
  return vals.length === 0 ? Infinity : Math.min(...vals);
};

// Build a CategoryKey -> rows map preserving the order BEDFRAME / SOFA / ACCESSORY.
const CATEGORY_ORDER = ["BEDFRAME", "SOFA", "ACCESSORY"] as const;
type CategoryKey = (typeof CATEGORY_ORDER)[number];
function groupByCategory(
  products: QuotationProductRow[],
): Record<CategoryKey, QuotationProductRow[]> {
  const buckets: Record<CategoryKey, QuotationProductRow[]> = {
    BEDFRAME: [],
    SOFA: [],
    ACCESSORY: [],
  };
  for (const p of products) {
    const cat = (p.category || "").toUpperCase();
    if (cat === "BEDFRAME" || cat === "SOFA" || cat === "ACCESSORY") {
      buckets[cat as CategoryKey].push(p);
    }
  }
  return buckets;
}

// ---------------------------------------------------------------------------
// Letterhead config defaults
// ---------------------------------------------------------------------------
function resolveLetterhead(cfg: LetterheadConfig): {
  name: string;
  addressLines: string[];
  phone: string;
  email: string;
  ssmNo: string;
  taxNo: string;
} {
  const co = COMPANY.HOOKKA;
  if (!cfg) {
    return {
      name: co.name,
      addressLines: [...co.addressLines],
      phone: co.phone,
      email: co.email,
      ssmNo: co.regNo,
      taxNo: co.tin,
    };
  }
  return {
    name: cfg.name || co.name,
    addressLines:
      Array.isArray(cfg.addressLines) && cfg.addressLines.length > 0
        ? cfg.addressLines
        : [...co.addressLines],
    phone: cfg.phone || co.phone,
    email: cfg.email || co.email,
    ssmNo: cfg.ssmNo || co.regNo,
    taxNo: cfg.taxNo || co.tin,
  };
}

// ---------------------------------------------------------------------------
// Maintenance blob renderers — pulls priced & string lists out of the JSON
// ---------------------------------------------------------------------------
type MaintPriced = { value: string; priceSen: number };

function asPricedList(v: unknown): MaintPriced[] {
  if (!Array.isArray(v)) return [];
  const out: MaintPriced[] = [];
  for (const row of v) {
    if (row && typeof row === "object" && !Array.isArray(row)) {
      const r = row as Record<string, unknown>;
      const value = typeof r.value === "string" ? r.value : "";
      const priceSen = typeof r.priceSen === "number" ? r.priceSen : 0;
      if (value) out.push({ value, priceSen });
    } else if (typeof row === "string") {
      out.push({ value: row, priceSen: 0 });
    }
  }
  return out;
}

function asStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((s): s is string => typeof s === "string");
}

// (legacy helpers fmtPricedList / fmtStringList removed — the new
//  per-list mini-table layout doesn't need string formatting helpers)

// ---------------------------------------------------------------------------
// Main generator
// ---------------------------------------------------------------------------
export default function generateCustomerQuotationPdfV2(
  env: QuotationEnvelope,
): jsPDF {
  const { customer, asOf, products, sofaCombos, maintenanceConfig } = env;
  const letterhead = resolveLetterhead(env.letterhead ?? null);
  const SEAT_HEIGHTS = seatHeightColumns(products);
  /** Combos already printed with the compartments of their model. */
  const placedCombos = new Set<QuotationSofaCombo>();

  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 15;
  const today = new Date().toISOString();

  // -------------------------------------------------------------------------
  // 1. LETTERHEAD (top of page 1; also re-rendered before the SOFA section
  //    so Wei Siang can chop the bedframe pages and hand the SOFA pages out
  //    standalone with their own letterhead.)
  // -------------------------------------------------------------------------
  // Shared letterhead — single source of truth across all docs. Returns the
  // body-start Y so each call site continues from the same place. The asOf /
  // generated dates ride along as the right-side meta; the customer code is
  // the document number slot.
  function renderLetterhead(): number {
    return drawLetterhead(doc, {
      docTitle: "QUOTATION",
      docNo: `Customer: ${customer.code}`,
      docDate: `Effective: ${fmtDate(asOf)}`,
      statusText: `Generated: ${fmtDate(today)}`,
      logo: true,
      companyInfo: {
        name: letterhead.name,
        regNo: letterhead.ssmNo,
        tin: letterhead.taxNo,
        address: letterhead.addressLines.join(", "),
        phone: letterhead.phone,
        email: letterhead.email,
      },
    });
  }

  let y = renderLetterhead();
  doc.setTextColor(31, 29, 27);

  // -------------------------------------------------------------------------
  // 2. CUSTOMER BLOCK
  // -------------------------------------------------------------------------
  doc.setFontSize(9);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(0, 0, 0);
  doc.text("BILL TO", margin, y);
  doc.setLineWidth(0.3);
  doc.setDrawColor(180, 180, 180);
  doc.line(margin, y + 1.5, margin + 50, y + 1.5);
  y += 5;

  doc.setFontSize(8);
  const billRows: [string, string][] = [
    ["Customer", customer.name || DASH],
    ["Address", customer.address || DASH],
    ["Phone", customer.phone || DASH],
    ["Email", customer.email || DASH],
  ];
  for (const [label, value] of billRows) {
    doc.setFont("helvetica", "normal");
    doc.setTextColor(107, 114, 128);
    doc.text(label, margin, y);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(31, 29, 27);
    const lines = doc.splitTextToSize(String(value), pageW - margin * 2 - 30);
    doc.text(lines, margin + 25, y);
    y += lines.length * 4 + 1;
  }
  y += 4;

  // -------------------------------------------------------------------------
  // Shared autoTable styles
  // -------------------------------------------------------------------------
  const sharedStyles = {
    fontSize: 7.5,
    cellPadding: 1.8,
    textColor: [31, 29, 27] as [number, number, number],
    lineColor: [226, 221, 216] as [number, number, number],
    lineWidth: 0.3,
    overflow: "linebreak" as const,
  };
  const sharedHead = {
    fillColor: [243, 240, 235] as [number, number, number],
    textColor: [0, 0, 0] as [number, number, number],
    fontSize: 8,
    fontStyle: "bold" as const,
    lineColor: [180, 180, 180] as [number, number, number],
    lineWidth: 0.3,
  };
  const sharedAlt = { fillColor: [249, 250, 251] as [number, number, number] };

  function ensureRoom(needed: number) {
    if (y + needed > pageH - 18) {
      doc.addPage();
      y = margin;
    }
  }

  function sectionHeader(title: string, subtitle?: string) {
    ensureRoom(14);
    doc.setDrawColor(107, 92, 50);
    doc.setLineWidth(0.6);
    doc.line(margin, y, pageW - margin, y);
    y += 5;
    doc.setFontSize(11);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(107, 92, 50);
    doc.text(title, margin, y);
    if (subtitle) {
      doc.setFontSize(8);
      doc.setFont("helvetica", "normal");
      doc.setTextColor(120, 120, 120);
      doc.text(subtitle, pageW - margin, y, { align: "right" });
    }
    y += 4;
  }

  /** The model's photo inside a w x h box at (x, top), centred. */
  function drawPhoto(family: string, x: number, top: number, w: number, h: number) {
    const photo = env.photos?.[family];
    doc.setDrawColor(226, 221, 216);
    doc.setLineWidth(0.3);
    doc.rect(x, top, w, h);
    if (!photo) {
      doc.setFontSize(6.5);
      doc.setFont("helvetica", "normal");
      doc.setTextColor(160, 160, 160);
      doc.text("No photo", x + w / 2, top + h / 2 + 1, { align: "center" });
      return;
    }
    const scale = Math.min((w - 1) / photo.width, (h - 1) / photo.height);
    const pw = photo.width * scale, ph = photo.height * scale;
    doc.addImage(photo.dataUrl, "JPEG", x + (w - pw) / 2, top + (h - ph) / 2, pw, ph, family, "FAST");
  }

  function advanceYAfterTable() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    y = (doc as any).lastAutoTable.finalY + 8;
  }

  // -------------------------------------------------------------------------
  // 3. CUSTOMER PRODUCTS
  // -------------------------------------------------------------------------
  sectionHeader(
    `Customer Products (${products.length})`,
    `Prices as of ${fmtDate(asOf)}`,
  );

  if (products.length === 0) {
    doc.setFontSize(8);
    doc.setFont("helvetica", "italic");
    doc.setTextColor(120, 120, 120);
    doc.text("No products assigned to this customer.", margin, y);
    y += 8;
  } else {
    const grouped = groupByCategory(products);

    for (const cat of CATEGORY_ORDER) {
      const rows = grouped[cat];
      if (rows.length === 0) continue;

      // SOFA gets its own page with a fresh letterhead so the bedframe
      // pages can be detached and the SOFA pages handed out standalone.
      // Only when BEDFRAME rows came first: a sofa-only customer would
      // otherwise get a page 1 holding just the letterhead + Bill To
      // (bug 2026-11-30, quotation 300-2 for 2990 HOME).
      if (cat === "SOFA" && grouped.BEDFRAME.length > 0) {
        doc.addPage();
        y = renderLetterhead();
      }

      ensureRoom(20);
      doc.setFontSize(9);
      doc.setFont("helvetica", "bold");
      doc.setTextColor(31, 29, 27);
      doc.text(`${cat}  (${rows.length})`, margin, y);
      y += 2;

      if (cat === "SOFA") {
        // Sofa: tier matrix grouped by base model (5531/5535/5539/...).
        // Per Wei Siang 2026-05-09: separate models with their own sub-table
        // so 40-row quotations stay readable. Also auto-hide seat-height
        // columns where every row in the model is dash (e.g. customers
        // restricted to 24/28/30 don't see empty 32"/35" columns).
        //
        // Base-model extraction: split on first "-" (e.g. "5531-1A(LHF)" →
        // "5531"). Falls back to the whole code if no dash.
        const sofaByModel = new Map<string, typeof rows>();
        for (const p of rows) {
          const model = p.code.split("-")[0] || p.code;
          if (!sofaByModel.has(model)) sofaByModel.set(model, []);
          sofaByModel.get(model)!.push(p);
        }
        const orderedModels = [...sofaByModel.keys()].sort();

        for (const model of orderedModels) {
          const rawRows = sofaByModel.get(model)!;

          // Merge LHF/RHF pairs whose seat_height_prices are identical into
          // a single virtual row labelled "X(LHF/RHF)" — Wei Siang 2026-05-09.
          // Pattern: code matches /^(\d+)-(.+)\((LHF|RHF)\)$/. Pair key is
          // (model, suffix-without-side, tier-array). When both sides exist
          // and price arrays match exactly, one merged row replaces the two.
          // Non-pair components and non-matching pairs pass through unchanged.
          const seatKey = (sh: typeof rawRows[number]["seatHeightPrices"]) =>
            (sh ?? [])
              .map((t) => `${String(t.height).replace('"', '').trim()}|${t.tier ?? "PRICE_2"}|${t.priceSen}`)
              .sort()
              .join(",");
          const sideRe = /^(.+)\((LHF|RHF)\)$/;
          const byKey = new Map<string, { lhf?: typeof rawRows[number]; rhf?: typeof rawRows[number] }>();
          const singletons: typeof rawRows = [];
          for (const p of rawRows) {
            const compPart = p.code.replace(/^\d+-/, "");
            const m = compPart.match(sideRe);
            if (!m) { singletons.push(p); continue; }
            const baseSuffix = m[1];
            const side = m[2] as "LHF" | "RHF";
            // A base-price-only SKU (no seat prices) prints its base price,
            // so LHF/RHF may only merge when those base prices agree too.
            const priceKey = (p.seatHeightPrices ?? []).length > 0
              ? seatKey(p.seatHeightPrices)
              : `base:${p.basePriceSen ?? ""}`;
            const key = `${baseSuffix}::${priceKey}`;
            if (!byKey.has(key)) byKey.set(key, {});
            byKey.get(key)![side === "LHF" ? "lhf" : "rhf"] = p;
          }
          const modelRows: typeof rawRows = [...singletons];
          for (const [key, pair] of byKey) {
            if (pair.lhf && pair.rhf) {
              const baseSuffix = key.split("::")[0];
              modelRows.push({
                ...pair.lhf,
                code: `${model}-${baseSuffix}(LHF/RHF)`,
              });
            } else {
              if (pair.lhf) modelRows.push(pair.lhf);
              if (pair.rhf) modelRows.push(pair.rhf);
            }
          }
          // Custom order per Wei Siang 2026-05-09: 1S, 2S, 3S, 1A, 2A, 1B,
          // 2B, 1NA, 2NA, L, CNR, STOOL. The (LHF/RHF) suffix is stripped
          // for ordering; merged pair rows already collapse both sides.
          const SUFFIX_ORDER = [
            "1S", "2S", "3S",
            "1A", "2A",
            "1B", "2B",
            "1NA", "2NA",
            "L", "CNR", "STOOL",
          ];
          const orderIdx = (code: string) => {
            const suffix = code.replace(/^\d+-/, "").replace(/\((LHF|RHF|LHF\/RHF)\)$/, "");
            const i = SUFFIX_ORDER.indexOf(suffix);
            return i === -1 ? 999 : i;
          };
          modelRows.sort((a, b) => {
            const ai = orderIdx(a.code);
            const bi = orderIdx(b.code);
            if (ai !== bi) return ai - bi;
            return a.code.localeCompare(b.code);
          });

          // One row per piece (owner 2026-12-24: a different layout per
          // category, no Description). Its price tiers are stacked inside the
          // row, so the code is printed once. The last column is "Base Price":
          // a SKU priced only by its base price must still be printed
          // (BUG-2026-11-30-636). Columns nobody has a price in are left out.
          const body: string[][] = [];
          for (const p of modelRows) {
            if (!p.seatHeightPrices || p.seatHeightPrices.length === 0) {
              if (p.basePriceSen != null && p.basePriceSen > 0) {
                body.push([p.code, DASH, ...SEAT_HEIGHTS.map(() => DASH), sofaMoney(p.basePriceSen)]);
              }
              continue;
            }
            const tiers = TIERS_ORDER.filter((tier) =>
              SEAT_HEIGHTS.some((h) => (nthTierForHeight(p.seatHeightPrices, h, tier) ?? 0) > 0));
            if (tiers.length === 0) continue;
            body.push([
              p.code,
              tiers.map((tier) => TIER_LABEL[tier] ?? tier).join("\n"),
              ...SEAT_HEIGHTS.map((h) => {
                const cell = tiers.map((tier) => sofaMoney(nthTierForHeight(p.seatHeightPrices, h, tier)));
                return cell.every((v) => v === DASH) ? DASH : cell.join("\n");
              }),
              DASH,
            ]);
          }
          if (body.length === 0) continue;

          // The model's combos, in the same columns (owner 2026-12-28). A seat
          // size only a combo has a price in gets a column too.
          const combos = sofaCombos.filter((c) => c.baseModel === model).sort((a, b) => cheapestCombo(a) - cheapestCombo(b));
          combos.forEach((c) => placedCombos.add(c));
          const comboOnly = sortHeights([...new Set(combos.flatMap((c) =>
            Object.keys(c.pricesByHeight).map(normHeight).filter((h) => comboPrice(c, h) > 0 && !SEAT_HEIGHTS.includes(h))))]);
          const heights = [...SEAT_HEIGHTS, ...comboOnly];
          for (const row of body) row.splice(row.length - 1, 0, ...comboOnly.map(() => DASH));
          const comboBody = combos.map((c) => [
            comboLines(c.componentSizes),
            TIER_LABEL[c.fabricTier] ?? c.fabricTier,
            ...heights.map((h) => sofaMoney(comboPrice(c, h))),
            DASH,
          ]);

          const valueCols = [...heights.map(sofaSeatLabel), "Base Price"];
          const used = valueCols.map((_, i) => i).filter((i) => [...body, ...comboBody].some((r) => r[2 + i] !== DASH));
          const right: Record<number, { halign: "right" }> = {};
          used.forEach((_, i) => { right[2 + i] = { halign: "right" }; });

          // Title bar over the photo and the table.
          ensureRoom(SOFA_PHOTO_H + 16);
          y += 2;
          doc.setFillColor(243, 240, 235);
          doc.rect(margin, y, pageW - margin * 2, 7, "F");
          doc.setFontSize(10);
          doc.setFont("helvetica", "bold");
          doc.setTextColor(31, 29, 27);
          doc.text(`${model}  (${body.length})`, margin + 2.5, y + 4.9);
          doc.setFontSize(7);
          doc.setFont("helvetica", "normal");
          doc.setTextColor(120, 120, 120);
          doc.text("Prices in RM, by seat size", pageW - margin - 2.5, y + 4.7, { align: "right" });
          y += 9;
          const top = y;
          const page = doc.getNumberOfPages();
          drawPhoto(familyOf(model) || model, margin, top, SOFA_PHOTO_W, SOFA_PHOTO_H);
          autoTable(doc, {
            startY: top,
            margin: { left: margin + SOFA_PHOTO_W + 3, right: margin, bottom: 18 },
            head: [["Code", "Tier", ...used.map((i) => valueCols[i])]],
            body: [
              ...body.map((r) => [r[0], r[1], ...used.map((i) => r[2 + i])]),
              ...(comboBody.length === 0 ? [] : [[{
                content: `Sofa Combos (${comboBody.length})`,
                colSpan: 2 + used.length,
                styles: { fontStyle: "bold" as const, fillColor: [243, 240, 235] as [number, number, number], textColor: [31, 29, 27] as [number, number, number] },
              }]]),
              ...comboBody.map((r) => [r[0], r[1], ...used.map((i) => r[2 + i])]),
            ],
            theme: "plain",
            rowPageBreak: "avoid",
            styles: { ...sharedStyles, fontSize: 7, cellPadding: 1.5, valign: "middle", lineWidth: { bottom: 0.2 } },
            headStyles: { ...sharedHead, fontSize: 7.5, fillColor: [255, 255, 255], lineWidth: { bottom: 0.4 } },
            columnStyles: { ...right, 0: { cellWidth: 28, fontStyle: "bold" }, 1: { cellWidth: 10, textColor: [120, 120, 120] } },
            didParseCell: ({ section, column, cell }) => {
              if (section === "head" && column.index > 1) cell.styles.halign = "right";
            },
          });
          advanceYAfterTable();
          // A short table must not pull the next model up beside this photo.
          if (doc.getNumberOfPages() === page) y = Math.max(y, top + SOFA_PHOTO_H + 6);
          // Extra gap between model sub-tables for visual separation.
          y += 2;
        }
      } else if (cat === "BEDFRAME") {
        // One block per model: its photo on the left, its sizes on the right.
        const byFamily = new Map<string, typeof rows>();
        for (const p of rows) {
          const family = familyOf(p.code) || p.code;
          byFamily.set(family, [...(byFamily.get(family) ?? []), p]);
        }
        y += 1.5;
        for (const [family, own] of byFamily) {
        ensureRoom(PHOTO_H + 4);
        const top = y;
        const page = doc.getNumberOfPages();
        drawPhoto(family, margin, top, PHOTO_W, PHOTO_H);
        autoTable(doc, {
          startY: top,
          margin: { left: margin + PHOTO_W + 3, right: margin, bottom: 18 },
          head: [["Code", "Size", "Price 3", "Price 2", "Price 1"]],
          body: own.map((p) => [
            p.code,
            p.sizeLabel || p.sizeCode || DASH,
            rmOrDash(bedframePrice3Sen(p.basePriceSen)),
            rmOrDash(p.basePriceSen),
            rmOrDash(p.price1Sen),
          ]),
          styles: sharedStyles,
          headStyles: sharedHead,
          alternateRowStyles: sharedAlt,
          columnStyles: {
            0: { cellWidth: "auto" },
            1: { cellWidth: 24 },
            2: { cellWidth: 24, halign: "right" },
            3: { cellWidth: 24, halign: "right" },
            4: { cellWidth: 24, halign: "right" },
          },
        });
        advanceYAfterTable();
        y -= 4;
        // A short table must not pull the next model up beside this photo.
        if (doc.getNumberOfPages() === page) y = Math.max(y, top + PHOTO_H + 4);
        }
        y += 4;
      } else {
        // ACCESSORY: photo cards, three across.
        const gap = 4;
        const cardW = (pageW - margin * 2 - gap * 2) / 3;
        const photoH = 34;
        const cardH = photoH + 15;
        y += 1.5;
        rows.forEach((p, i) => {
          const col = i % 3;
          if (col === 0) ensureRoom(cardH);
          const x = margin + col * (cardW + gap);
          drawPhoto(familyOf(p.code) || p.code, x, y, cardW, photoH);
          doc.setDrawColor(226, 221, 216);
          doc.rect(x, y, cardW, cardH);
          doc.setFontSize(8);
          doc.setFont("helvetica", "bold");
          doc.setTextColor(31, 29, 27);
          doc.text(doc.splitTextToSize(p.code, cardW - 5)[0] as string, x + 2.5, y + photoH + 5);
          doc.text(rmOrDash(p.basePriceSen), x + cardW - 2.5, y + photoH + 11, { align: "right" });
          doc.setFont("helvetica", "normal");
          doc.setTextColor(107, 114, 128);
          doc.text(p.sizeLabel || p.sizeCode || "", x + 2.5, y + photoH + 11);
          if (col === 2 || i === rows.length - 1) y += cardH + gap;
        });
        y += 4;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. SOFA COMBOS that did not stand with their model above
  // -------------------------------------------------------------------------
  const otherCombos = sofaCombos.filter((c) => !placedCombos.has(c));
  if (sofaCombos.length === 0 || otherCombos.length > 0) {
    sectionHeader(
      `Sofa Combos (${otherCombos.length})`,
      `Customer-scoped overrides take precedence`,
    );
  }

  if (sofaCombos.length === 0) {
    doc.setFontSize(8);
    doc.setFont("helvetica", "italic");
    doc.setTextColor(120, 120, 120);
    doc.text("No combo rules apply on this date.", margin, y);
    y += 8;
  } else {
    // Group combos by baseModel (Wei Siang 2026-05-09 — same treatment as
    // the SOFA SKU section). Each model gets its own sub-header + sub-table
    // with only the heights that group actually uses (auto-hide empties).
    const byModel = new Map<string, typeof sofaCombos>();
    for (const c of otherCombos) {
      if (!byModel.has(c.baseModel)) byModel.set(c.baseModel, []);
      byModel.get(c.baseModel)!.push(c);
    }
    const orderedModels = [...byModel.keys()].sort();

    for (const model of orderedModels) {
      const modelCombos = byModel.get(model)!;
      // Sort combos cheap → expensive within the model (Wei Siang 2026-05-09).
      // Use the lowest seat-height price as the sort key — falls back to
      // any present price when 24" is absent. Empty/0 prices treated as
      // Infinity so they sort last.
      modelCombos.sort((a, b) => cheapestCombo(a) - cheapestCombo(b));
      // Heights actually present across THIS model's combos.
      const heightsSet = new Set<string>();
      for (const c of modelCombos) {
        for (const [h, v] of Object.entries(c.pricesByHeight)) {
          if (typeof v === "number" && v > 0) heightsSet.add(h);
        }
      }
      const heights = Array.from(heightsSet).sort((a, b) => {
        const an = /^\d+(?:\.\d+)?$/.test(a);
        const bn = /^\d+(?:\.\d+)?$/.test(b);
        if (an && bn) return Number(a) - Number(b);
        if (an) return -1;
        if (bn) return 1;
        return a.localeCompare(b);
      });
      if (heights.length === 0) continue;

      const head: string[] = [
        "Components",
        "Tier",
        "Scope",
        ...heights.map(sofaSeatLabel),
      ];
      const body: string[][] = modelCombos.map((c) => {
        const row: string[] = [
          fmtComponentGroups(c.componentSizes),
          TIER_LABEL[c.fabricTier] ?? c.fabricTier,
          c.customerName ? `Customer (${c.customerName})` : "Master",
        ];
        for (const h of heights) {
          const sen = c.pricesByHeight[h];
          row.push(typeof sen === "number" && sen > 0 ? fmtRM(sen) : DASH);
        }
        return row;
      });

      ensureRoom(14);
      y += 1.5;
      doc.setFontSize(8);
      doc.setFont("helvetica", "bold");
      doc.setTextColor(80, 80, 80);
      doc.text(`${model}  (${modelCombos.length})`, margin, y);
      y += 1.5;

      autoTable(doc, {
        startY: y,
        margin: { left: margin, right: margin },
        head: [head],
        body,
        styles: sharedStyles,
        headStyles: sharedHead,
        alternateRowStyles: sharedAlt,
        columnStyles: {
          0: { cellWidth: "auto" }, // Components
          1: { cellWidth: 14 },     // Tier
          2: { cellWidth: 28 },     // Scope
          3: { halign: "right" },   // heights
          4: { halign: "right" },
          5: { halign: "right" },
          6: { halign: "right" },
          7: { halign: "right" },
        },
      });
      advanceYAfterTable();
      y += 2; // gap between model sub-tables
    }
  }

  // -------------------------------------------------------------------------
  // 5. MAINTENANCE CONFIG
  // -------------------------------------------------------------------------
  // Pick customer override when present, master otherwise. Surface the
  // effective-from of whichever was used so the operator can sanity-check.
  const usedBlob =
    maintenanceConfig.customer ?? maintenanceConfig.master ?? null;
  const usedFrom =
    maintenanceConfig.customer != null
      ? maintenanceConfig.customerEffectiveFrom
      : maintenanceConfig.masterEffectiveFrom;
  const usedScope =
    maintenanceConfig.customer != null ? "Customer override" : "Master";

  // Customer Maintenance Config gets its own page with a fresh letterhead
  // so the bedframe / sofa / config portions can each be detached and handed
  // out standalone. — Wei Siang 2026-05-09
  doc.addPage();
  y = renderLetterhead();

  sectionHeader(
    "Customer Maintenance Config",
    usedFrom
      ? `${usedScope} — effective ${fmtDate(usedFrom)}`
      : `No config on this date`,
  );

  if (!usedBlob || typeof usedBlob !== "object") {
    doc.setFontSize(8);
    doc.setFont("helvetica", "italic");
    doc.setTextColor(120, 120, 120);
    doc.text("No maintenance config available.", margin, y);
    y += 8;
  } else {
    const b = usedBlob as Record<string, unknown>;

    // Render each list as its OWN small table so the operator can scan
    // values + surcharges line-by-line. Priced lists get an Item +
    // Surcharge two-column table. String lists (Gaps / Sizes / Fabrics)
    // get a compact comma-joined inline row labelled by the field name.
    type Block = {
      title: string;
      pricedLists: Array<{ label: string; rows: MaintPriced[] }>;
      stringLists: Array<{ label: string; rows: string[] }>;
    };
    const blocks: Block[] = [
      {
        title: "Bedframe",
        pricedLists: [
          { label: "Divan Heights", rows: asPricedList(b.divanHeights) },
          { label: "Total Heights", rows: asPricedList(b.totalHeights) },
          { label: "Leg Heights",   rows: asPricedList(b.legHeights) },
          { label: "Specials",      rows: asPricedList(b.specials) },
        ],
        stringLists: [
          { label: "Gaps", rows: asStringList(b.gaps) },
        ],
      },
      {
        title: "Sofa",
        pricedLists: [
          { label: "Leg Heights", rows: asPricedList(b.sofaLegHeights) },
          { label: "Specials",    rows: asPricedList(b.sofaSpecials) },
        ],
        stringLists: [
          { label: "Sizes", rows: asStringList(b.sofaSizes) },
        ],
      },
      {
        title: "Common",
        pricedLists: [],
        stringLists: [
          { label: "Fabrics", rows: asStringList(b.fabrics) },
        ],
      },
    ];

    // Only print the surcharge blocks for the categories this quotation
    // actually covers: a sofa-only pick (Export with chosen models, or a
    // sofa-only customer) should not carry the bedframe divan / leg tables
    // (owner 2026-11-30, quotation 300-2). With no products at all, keep both.
    const cats = groupByCategory(products);
    const hasBed = cats.BEDFRAME.length > 0;
    const hasSofa = cats.SOFA.length > 0 || sofaCombos.length > 0;
    const showAll = !hasBed && !hasSofa;
    const shownBlocks = blocks.filter(
      (bl) =>
        showAll ||
        (bl.title === "Bedframe" ? hasBed : bl.title === "Sofa" ? hasSofa : true),
    );

    for (const block of shownBlocks) {
      ensureRoom(15);
      doc.setFontSize(10);
      doc.setFont("helvetica", "bold");
      doc.setTextColor(107, 92, 50);
      doc.text(block.title, margin, y);
      y += 4;

      // Priced lists — Item / Surcharge two-column mini-tables, one per list.
      for (const pl of block.pricedLists) {
        if (pl.rows.length === 0) continue;
        ensureRoom(15);
        doc.setFontSize(8);
        doc.setFont("helvetica", "bold");
        doc.setTextColor(75, 85, 99);
        doc.text(pl.label, margin + 2, y);
        y += 1;
        autoTable(doc, {
          startY: y,
          margin: { left: margin + 2, right: margin },
          head: [["Item", "Surcharge"]],
          body: pl.rows.map((r) => [
            r.value,
            r.priceSen > 0 ? fmtRM(r.priceSen) : DASH,
          ]),
          styles: { ...sharedStyles, fontSize: 7.5 },
          headStyles: sharedHead,
          alternateRowStyles: sharedAlt,
          columnStyles: {
            0: { cellWidth: 50 },
            1: { cellWidth: 30, halign: "right" },
          },
          tableWidth: 80,
        });
        advanceYAfterTable();
      }

      // String lists — inline comma-joined under their label.
      for (const sl of block.stringLists) {
        if (sl.rows.length === 0) continue;
        ensureRoom(8);
        doc.setFontSize(8);
        doc.setFont("helvetica", "bold");
        doc.setTextColor(75, 85, 99);
        doc.text(`${sl.label}:`, margin + 2, y);
        doc.setFont("helvetica", "normal");
        doc.setTextColor(31, 29, 27);
        const labelWidth = doc.getTextWidth(`${sl.label}: `);
        const text = sl.rows.join(", ");
        // wrap if needed
        const usableWidth = pageW - margin * 2 - 4 - labelWidth;
        const wrapped = doc.splitTextToSize(text, usableWidth);
        doc.text(wrapped, margin + 2 + labelWidth + 1, y);
        y += 4 + (wrapped.length - 1) * 3.5;
      }

      y += 3;
    }
  }

  // -------------------------------------------------------------------------
  // 6. FOOTER (every page)
  // -------------------------------------------------------------------------
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    const footerY = pageH - 10;
    doc.setDrawColor(226, 221, 216);
    doc.setLineWidth(0.3);
    doc.line(margin, footerY - 4, pageW - margin, footerY - 4);
    doc.setFontSize(7);
    doc.setFont("helvetica", "italic");
    doc.setTextColor(120, 120, 120);
    doc.text(
      `Prices effective on ${fmtDate(asOf)}. Generated ${fmtDate(today)}.`,
      margin,
      footerY,
    );
    doc.setFont("helvetica", "normal");
    doc.text(`Page ${p} of ${totalPages}`, pageW - margin, footerY, {
      align: "right",
    });
  }

  return doc;
}
