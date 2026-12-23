// ---------------------------------------------------------------------------
// fg-sticker-pdf.ts — FG (packing) stickers and Fibre stickers as a PDF on the
// Worker, for the AI connector's get_sticker_pdf (owner 2026-12-13). The
// Production page prints both as HTML through window.print()
// (src/pages/production/index.tsx #batch-fg-print, and
// components/FibreStickerPage.tsx); this draws the same 100x150mm layouts with
// pdf-lib: 6mm padding, customer / hub header, PO / Cust Ref / Cust SO / Our SO
// / Model / WIP rows, Size / Colour / measurements, Notes, and the bottom block
// (QR bottom-left, piece position on the right; Legs / Pillow 2-in-1 pairs).
// Sticker fields come from the shared builders (src/lib/fg-stickers.ts,
// src/pages/production/fibre-sticker-set.ts); the QR uses the same payload and
// settings as getQRCodeDataURL (error correction Q, 2-module quiet zone).
// ---------------------------------------------------------------------------
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { type CjkFontLoader } from "../../lib/pdf-cjk-font";
import { embedCjkFontIfNeeded } from "./unified-do-invoice-pdf";
import { draw, drawQr, fitLine, width, wrapLines, type StickerFonts } from "./jobcard-sticker-pdf";
import { fgModelFontSizePt, fgNotesFontSize, splitPillowName, type FgSticker } from "../../lib/fg-stickers";
import type { FibreStickerSetPosition, PackingStickerHeader } from "../../pages/production/fibre-sticker-set";

const MM = 72 / 25.4;
const PX = 72 / 96;
const W = 100 * MM;
const H = 150 * MM;
const PAD = 6 * MM;
const INNER = W - PAD * 2;
const LABEL_W = 30 * MM;
const BLACK = rgb(0, 0, 0);
const RED = rgb(0x9a / 255, 0x3a / 255, 0x2d / 255);
const OLIVE = rgb(0x6b / 255, 0x5c / 255, 0x32 / 255);
const GREY = rgb(0x6b / 255, 0x72 / 255, 0x80 / 255);
const RULE = rgb(0xe6 / 255, 0xe0 / 255, 0xd9 / 255);

/** The page's FG QR sizes: <QRImg size={104}> alone, 72 beside a pillow pair (CSS px). */
export const FG_QR_MM = { alone: (104 * 25.4) / 96, withPillow: (72 * 25.4) / 96 } as const;
/** The Fibre sticker's QR: 28mm. */
export const FIBRE_QR_MM = 28;

type Color = ReturnType<typeof rgb>;

/** Baseline of a `size` text line whose CSS line box (size x lineHeight) starts at `top`. */
function baseline(top: number, size: number, lineHeight: number): number {
  return top - (size * lineHeight - size * 1.117) / 2 - size * 0.905;
}

/** Header rows shared by the FG and Fibre stickers; returns the y under the second rule. */
type HeaderFields = {
  top: string;
  customerPOId?: string;
  customerRef?: string;
  customerSO?: string;
  salesOrderNo?: string;
  productCode?: string;
  boxLabel?: string;
  boxLabelName: string;
};

function row(page: PDFPage, y: number, label: string, value: string, fonts: StickerFonts, opts: { size?: number; base?: PDFFont; labelColor?: Color } = {}): number {
  const lh = 14 * 1.25;
  const b = baseline(y, 14, 1.25);
  draw(page, label, PAD, b, 14, fonts.bold, fonts, opts.labelColor ?? BLACK);
  const size = opts.size ?? 14;
  const base = opts.base ?? fonts.regular;
  draw(page, fitLine(`: ${value}`, INNER - LABEL_W, size, base, fonts), PAD + LABEL_W, b, size, base, fonts);
  return y - lh;
}

function drawHeader(page: PDFPage, h: HeaderFields, fonts: StickerFonts): number {
  let y = H - PAD;
  for (const line of wrapLines(h.top || "-", INNER, 22, fonts.bold, fonts)) {
    draw(page, line, (W - width(line, 22, fonts.bold, fonts)) / 2, baseline(y, 22, 1.1), 22, fonts.bold, fonts);
    y -= 22 * 1.1;
  }
  y -= 2 * MM;
  page.drawLine({ start: { x: PAD, y: y - 0.75 }, end: { x: W - PAD, y: y - 0.75 }, thickness: 1.5, color: BLACK });
  y -= 1.5 + 2 * MM;
  const gap = 1.5 * MM;
  y = row(page, y, "PO No", h.customerPOId || "-", fonts) - gap;
  y = row(page, y, "Cust Ref", h.customerRef || "-", fonts) - gap;
  y = row(page, y, "Cust SO", h.customerSO || "-", fonts) - gap;
  y = row(page, y, "Our SO No", h.salesOrderNo || "-", fonts) - gap;
  const model = h.productCode || "-";
  y = row(page, y, "Model", model, fonts, { size: fgModelFontSizePt(model), base: fonts.bold });
  if (h.boxLabel) y = row(page, y - gap, h.boxLabelName, h.boxLabel, fonts, { size: 11 });
  y -= 2 * MM;
  page.drawLine({ start: { x: PAD, y: y - 0.375 }, end: { x: W - PAD, y: y - 0.375 }, thickness: 0.75, color: BLACK });
  return y - 0.75 - 2 * MM;
}

/** One styled run of Notes text; runs flow on together and wrap word by word (the page's inline spans). */
type Run = { text: string; bold: boolean; color: Color };

function wrapRuns(runs: Run[], maxW: number, size: number, fonts: StickerFonts): Array<Array<Run & { x: number }>> {
  const lines: Array<Array<Run & { x: number }>> = [[]];
  let x = 0;
  for (const r of runs) {
    const base = r.bold ? fonts.bold : fonts.regular;
    for (const word of r.text.split(/(\s+)/).filter(Boolean)) {
      const space = /^\s+$/.test(word);
      const w = width(space ? " " : word, size, base, fonts);
      if (!space && x > 0 && x + w > maxW) {
        lines.push([]);
        x = 0;
      }
      if (space && x === 0) continue;
      for (const piece of space || w <= maxW ? [space ? " " : word] : wrapLines(word, maxW, size, base, fonts)) {
        const pw = width(piece, size, base, fonts);
        if (x > 0 && x + pw > maxW) {
          lines.push([]);
          x = 0;
        }
        lines[lines.length - 1].push({ ...r, text: piece, x });
        x += pw;
      }
    }
  }
  return lines.filter((l) => l.length > 0);
}

/** Notes row: red label, then the runs wrapped in the value column, clipped above `floor`. */
function drawNotes(page: PDFPage, y: number, runs: Run[], size: number, fonts: StickerFonts, floor: number): void {
  const lb = baseline(y, 14, 1.25);
  if (lb < floor) return;
  draw(page, "Notes", PAD, lb, 14, fonts.bold, fonts, RED);
  const lines = wrapRuns([{ text: ": ", bold: false, color: BLACK }, ...runs], INNER - LABEL_W, size, fonts);
  let top = y + (14 * 1.25 - size * 1.15) / 2;
  for (const line of lines) {
    const b = baseline(top, size, 1.15);
    if (b - size * 0.212 < floor) break;
    for (const seg of line) draw(page, seg.text, PAD + LABEL_W + seg.x, b, size, seg.bold ? fonts.bold : fonts.regular, fonts, seg.color);
    top -= size * 1.15;
  }
}

function dashedRule(page: PDFPage, y: number): void {
  page.drawLine({ start: { x: PAD, y }, end: { x: W - PAD, y }, thickness: 0.75, color: BLACK, dashArray: [3, 2] });
}

function centredIn(page: PDFPage, s: string, x: number, w: number, b: number, size: number, base: PDFFont, fonts: StickerFonts): void {
  const t = fitLine(s, w, size, base, fonts);
  draw(page, t, x + (w - width(t, size, base, fonts)) / 2, b, size, base, fonts);
}

/** One stacked text line of a bottom column: text, size, bold, CSS line-height, extra space under it. */
type Stack = { text: string; size: number; lh: number; below: number };

/** Draws `lines` bottom-aligned in a centred column, the last line's box ending at `bottom`; returns the column height. */
function stackUp(page: PDFPage, lines: Stack[], x: number, w: number, bottom: number, fonts: StickerFonts): number {
  let y = bottom;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    y += l.below;
    centredIn(page, l.text, x, w, baseline(y + l.size * l.lh, l.size, l.lh), l.size, fonts.bold, fonts);
    y += l.size * l.lh;
  }
  return y - bottom;
}

function stackHeight(lines: Stack[]): number {
  return lines.reduce((h, l) => h + l.size * l.lh + l.below, 0);
}

/** The pillow carton body (PillowCartonLines, print scale): what is in the box. */
function drawCarton(page: PDFPage, y: number, s: FgSticker, fonts: StickerFonts, floor: number): void {
  const lines = s.pillowLines ?? [];
  const shrink = lines.length <= 3 ? 1 : lines.length <= 5 ? 0.85 : 0.72;
  const size = Math.round(14 * shrink * 10) / 10;
  const lh = size * 1.25;
  y -= 2 * PX;
  page.drawLine({ start: { x: PAD, y }, end: { x: W - PAD, y }, thickness: 0.75, color: RULE });
  y -= 2 * PX;
  const fits = () => baseline(y, size, 1.25) - size * 0.212 >= floor;
  const label = (t: string) => draw(page, t, PAD, baseline(y, size, 1.25), size, fonts.bold, fonts, GREY);
  const value = (t: string, bold: boolean, at = PAD + LABEL_W) =>
    draw(page, fitLine(t, W - PAD - at, size, bold ? fonts.bold : fonts.regular, fonts), at, baseline(y, size, 1.25), size, bold ? fonts.bold : fonts.regular, fonts);
  const qtyRow = (name: string, n: number) => {
    if (!fits()) return;
    label(name);
    const w = draw(page, ": ", PAD + LABEL_W, baseline(y, size, 1.25), size, fonts.regular, fonts);
    draw(page, ` ${n} PCS`, PAD + LABEL_W + w, baseline(y, size, 1.25), 18, fonts.bold, fonts);
    y -= Math.max(lh, 18 * 1.25);
  };
  if (lines.length === 1) {
    const one = splitPillowName(lines[0].name);
    for (const t of wrapLines(`: ${one.item}`, INNER - LABEL_W, size, fonts.regular, fonts)) {
      if (!fits()) return;
      if (t.startsWith(":")) label("Item");
      value(t, false);
      y -= lh;
    }
    if (one.size && fits()) {
      label("Size");
      value(`: ${one.size}`, false);
      y -= lh;
    }
    if (fits()) {
      label("Colour");
      value(`: ${lines[0].fabric || "-"}`, true);
      y -= lh;
    }
    qtyRow("Qty", lines[0].qty);
    return;
  }
  for (const l of lines) {
    if (!fits()) return;
    const n = splitPillowName(l.name);
    const qty = `\u00D7 ${l.qty}`;
    const qw = width(qty, size, fonts.bold, fonts);
    draw(page, qty, W - PAD - qw, baseline(y, size, 1.25), size, fonts.bold, fonts);
    const item = `${n.item.replace(/\s*PILLOW$/i, "")}${n.size ? ` ${n.size}` : ""} · `;
    const maxW = INNER - qw - 1 * MM;
    const shown = fitLine(item, maxW, size, fonts.regular, fonts);
    const iw = draw(page, shown, PAD, baseline(y, size, 1.25), size, fonts.regular, fonts);
    if (shown === item) draw(page, fitLine(l.fabric || "-", maxW - iw, size, fonts.bold, fonts), PAD + iw, baseline(y, size, 1.25), size, fonts.bold, fonts);
    y -= lh;
  }
  qtyRow("Total", s.pillowTotal ?? 0);
}

/** One FG sticker page, as the page's #batch-fg-print card. `qrPayload` = packingStickerUrl(origin, s). */
export type FgStickerPage = {
  sticker: FgSticker;
  legsPair: FgSticker | null;
  pillowPair: FgSticker | null;
  qrPayload: string;
  oemMark: string;
};

/**
 * The printed FG pages in order: one per sticker, skipping the synthetic Legs /
 * Pillow stickers, which print inside their primary's card. `qrFor` = the QR
 * payload, `oemFor` = the customer's OEM Tag / Label for the sticker.
 */
export function fgStickerPages(
  stickers: readonly FgSticker[],
  qrFor: (s: FgSticker) => string,
  oemFor: (s: FgSticker) => string,
): FgStickerPage[] {
  return stickers
    .filter((s) => !s.isSyntheticLegs && !s.isSyntheticPillow)
    .map((s) => ({
      sticker: s,
      legsPair: stickers.find((x) => x.isSyntheticLegs && x.comboPairKey === s.key) ?? null,
      pillowPair: stickers.find((x) => x.isSyntheticPillow && x.comboPairKey === s.key) ?? null,
      qrPayload: qrFor(s),
      oemMark: oemFor(s),
    }));
}

function drawFgPage(pdf: PDFDocument, p: FgStickerPage, fonts: StickerFonts): void {
  const s = p.sticker;
  const page = pdf.addPage([W, H]);
  let y = drawHeader(page, {
    top: s.customerHub || s.customerName,
    customerPOId: s.customerPOId,
    customerRef: s.customerRef,
    customerSO: s.customerSO,
    salesOrderNo: s.salesOrderNo,
    productCode: s.productCode,
    boxLabel: s.boxLabel,
    boxLabelName: s.isPillowCarton ? "For sofa" : "WIP",
  }, fonts);

  const qr = (p.pillowPair ? FG_QR_MM.withPillow : FG_QR_MM.alone) * MM;
  const qrX = PAD + 2 * MM;
  const qrBottom = PAD + 1.5 * MM;
  const gap = 2 * MM;
  const centreX = qrX + qr + gap;
  const sideW = p.pillowPair ? (W - PAD - centreX - 2 * gap) / 2 : 0;
  const centreW = p.pillowPair ? sideW : W - PAD - centreX;
  const centre: Stack[] = [];
  if (p.legsPair) {
    centre.push({ text: `${p.legsPair.pieceNo}/${p.legsPair.totalPieces}`, size: 22, lh: 1, below: 0 });
    centre.push({ text: p.legsPair.pieceName.toUpperCase(), size: 12, lh: 1.2, below: 2 * MM });
  }
  centre.push({ text: (s.isPillowCarton ? "PILLOW" : s.pieceName || "Packing").toUpperCase(), size: 11, lh: 1.2, below: 0 });
  centre.push({ text: `${s.pieceNo}/${s.totalPieces}`, size: p.pillowPair || p.legsPair ? 22 : 28, lh: 1, below: 1 * MM });
  centre.push({ text: s.shortCode, size: 9, lh: 1.2, below: 0 });
  const pillow: Stack[] = p.pillowPair
    ? [
        { text: `${p.pillowPair.pieceNo}/${p.pillowPair.totalPieces}`, size: 20, lh: 1, below: 1 * MM },
        { text: p.pillowPair.pieceName.toUpperCase(), size: 12, lh: 1.2, below: 0 },
      ]
    : [];
  const rowH = Math.max(qr + 1.5 * MM, stackHeight(centre), stackHeight(pillow));
  const blockTop = PAD + rowH + 2 * MM + 2 * MM;

  if (s.isPillowCarton) {
    drawCarton(page, y, s, fonts, blockTop);
  } else {
    const gapRow = 1.5 * MM;
    y = row(page, y, "Size", s.sizeLabel || "-", fonts) - gapRow;
    if (s.itemCategory === "SOFA" && s.seatSize) y = row(page, y, "Seat", `${s.seatSize}"`, fonts) - gapRow;
    y = row(page, y, "Colour", s.fabricCode || "-", fonts) - gapRow;
    if (s.itemCategory === "BEDFRAME") {
      y = row(page, y, "Gap", s.gapInches != null ? `${s.gapInches}"` : "-", fonts) - gapRow;
      y = row(page, y, "Divan", s.divanHeightInches != null ? `${s.divanHeightInches}"` : "-", fonts) - gapRow;
    }
    if (!p.legsPair) y = row(page, y, "Leg", s.legHeightInches != null && s.legHeightInches > 0 ? `${s.legHeightInches}"` : "-", fonts) - gapRow;
    if (s.specialOrder || !p.legsPair) {
      const runs: Run[] = [];
      if (p.oemMark) runs.push({ text: `${p.oemMark} `, bold: true, color: OLIVE });
      if (s.specialOrder) runs.push({ text: `* ${s.specialOrder}`, bold: true, color: RED });
      else if (!p.oemMark) runs.push({ text: "-", bold: false, color: BLACK });
      drawNotes(page, y, runs, fgNotesFontSize(p.oemMark, s.specialOrder, s.itemCategory), fonts, blockTop);
    }
  }

  dashedRule(page, blockTop);
  drawQr(page, p.qrPayload, qrX, qrBottom + qr, qr / MM);
  stackUp(page, centre, centreX, centreW, PAD, fonts);
  if (p.pillowPair) {
    const sepX = centreX + centreW + gap;
    page.drawLine({ start: { x: sepX, y: PAD }, end: { x: sepX, y: PAD + rowH }, thickness: 0.75, color: BLACK, dashArray: [3, 2] });
    stackUp(page, pillow, sepX + gap, sideW, PAD, fonts);
  }
}

/** One Fibre sticker page, as components/FibreStickerPage.tsx. */
export type FibreStickerPdfPage = {
  header: PackingStickerHeader;
  qrPayload: string;
  componentLabel: string | null;
  setPosition: FibreStickerSetPosition;
};

function drawFibrePage(pdf: PDFDocument, f: FibreStickerPdfPage, fonts: StickerFonts): void {
  const h = f.header;
  const page = pdf.addPage([W, H]);
  let y = drawHeader(page, {
    top: h.customerHub || h.customerName,
    customerPOId: h.customerPOId,
    customerRef: h.customerRef,
    customerSO: h.customerSO,
    salesOrderNo: h.salesOrderNo,
    productCode: h.productCode,
    boxLabel: h.boxLabel,
    boxLabelName: "WIP",
  }, fonts);
  const gapRow = 1.5 * MM;
  y = row(page, y, "Size", h.sizeLabel || "-", fonts) - gapRow;
  if (h.itemCategory === "SOFA" && h.seatSize) y = row(page, y, "Seat", `${h.seatSize}"`, fonts) - gapRow;
  y = row(page, y, "Colour", h.fabricCode || "-", fonts) - gapRow;
  if (h.itemCategory === "BEDFRAME") {
    y = row(page, y, "Gap", h.gapInches != null ? `${h.gapInches}"` : "-", fonts) - gapRow;
    y = row(page, y, "Divan", h.divanHeightInches != null ? `${h.divanHeightInches}"` : "-", fonts) - gapRow;
  }
  if (h.legHeightInches != null && h.legHeightInches > 0) y = row(page, y, "Leg", `${h.legHeightInches}"`, fonts) - gapRow;

  const qr = FIBRE_QR_MM * MM;
  const qrX = PAD + 2 * MM;
  const colX = qrX + qr + 2 * MM;
  const colW = W - PAD - colX;
  const badgeH = f.componentLabel ? 16 * 1.05 + 1 * MM + 3 : 0;
  const colH = 11 * 1.2 + 1 * MM + (f.componentLabel ? badgeH + 1 * MM : 0) + 28;
  const rowH = Math.max(qr + 1.5 * MM, colH);
  const blockTop = PAD + rowH + 2 * MM + 2 * MM;
  if (h.specialOrder) drawNotes(page, y, [{ text: `* ${h.specialOrder}`, bold: true, color: RED }], 11, fonts, blockTop);

  dashedRule(page, blockTop);
  drawQr(page, f.qrPayload, qrX, PAD + 1.5 * MM + qr, FIBRE_QR_MM);
  let yb = PAD;
  centredIn(page, `${f.setPosition.position}/${f.setPosition.setSize}`, colX, colW, baseline(yb + 28, 28, 1), 28, fonts.bold, fonts);
  yb += 28 + 1 * MM;
  if (f.componentLabel) {
    const t = f.componentLabel.toUpperCase();
    const bw = Math.min(colW, width(t, 16, fonts.bold, fonts) + 4 * MM + 3);
    const bx = colX + (colW - bw) / 2;
    page.drawRectangle({ x: bx, y: yb, width: bw, height: badgeH, borderColor: BLACK, borderWidth: 1.5 });
    centredIn(page, t, bx, bw, baseline(yb + badgeH - 1.5 - 0.5 * MM, 16, 1.05), 16, fonts.bold, fonts);
    yb += badgeH + 1 * MM;
  }
  centredIn(page, "FIBRE", colX, colW, baseline(yb + 11 * 1.2, 11, 1.2), 11, fonts.bold, fonts);
}

async function stickerFonts(pdf: PDFDocument, data: unknown, loadCjkFont: CjkFontLoader | null): Promise<StickerFonts> {
  return {
    regular: await pdf.embedFont(StandardFonts.Helvetica),
    bold: await pdf.embedFont(StandardFonts.HelveticaBold),
    cjk: await embedCjkFontIfNeeded(pdf, data, loadCjkFont),
  };
}

/** Every FG sticker page as one PDF, 100x150mm, one page each, in order. */
export async function buildFgStickerPdf(pages: readonly FgStickerPage[], loadCjkFont: CjkFontLoader | null): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle("FG stickers");
  const fonts = await stickerFonts(pdf, pages.map((p) => p.sticker), loadCjkFont);
  for (const p of pages) drawFgPage(pdf, p, fonts);
  return pdf.save();
}

/** Every Fibre sticker as one PDF, 100x150mm, one page each, in order. */
export async function buildFibreStickerPdf(pages: readonly FibreStickerPdfPage[], loadCjkFont: CjkFontLoader | null): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle("Fibre stickers");
  const fonts = await stickerFonts(pdf, pages.map((p) => p.header), loadCjkFont);
  for (const p of pages) drawFibrePage(pdf, p, fonts);
  return pdf.save();
}
