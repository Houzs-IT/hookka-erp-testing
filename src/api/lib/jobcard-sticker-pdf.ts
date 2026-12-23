// ---------------------------------------------------------------------------
// jobcard-sticker-pdf.ts — job-card stickers as a PDF on the Worker, for the AI
// connector's get_sticker_pdf (owner 2026-12-12). The Production page prints
// these as HTML through window.print() (src/pages/production/index.tsx,
// #batch-jobcard-print); this draws the same two layouts with pdf-lib:
//   - FAB_CUT / FAB_SEW: 100x150mm, 6mm padding, QR 34mm bottom-left,
//     Fabric Cutting / Fabric Sewing sign-off lines, Qty + component badge.
//   - every other job-card dept: 50x75mm, 4mm padding, QR 30mm top-centre.
// The QR encodes the same payload with the same settings as getQRCodeDataURL
// (error correction Q, 2-module quiet zone). Sticker fields come from the
// shared builder (src/lib/jobcard-stickers.ts) the page itself uses.
// ---------------------------------------------------------------------------
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import QRCode from "qrcode";
import { componentBadgeLabel } from "../../lib/wip-types";
import { LARGE_STICKER_DEPTS, type DeptSticker } from "../../lib/jobcard-stickers";
import { needsCjkFont, cjkSafe, type CjkFontLoader } from "../../lib/pdf-cjk-font";
import { embedCjkFontIfNeeded, winAnsi } from "./unified-do-invoice-pdf";

const MM = 72 / 25.4;
const BLACK = rgb(0, 0, 0);
const RED = rgb(0x9a / 255, 0x3a / 255, 0x2d / 255);
const OLIVE = rgb(0x6b / 255, 0x5c / 255, 0x32 / 255);
const RULE = rgb(0xe6 / 255, 0xe0 / 255, 0xd9 / 255);

export type StickerFonts = { regular: PDFFont; bold: PDFFont; cjk: PDFFont | null };
export type StickerExtras = { oemMark: string; badge: string | null };

function fontFor(base: PDFFont, s: string, fonts: StickerFonts): PDFFont {
  return fonts.cjk && needsCjkFont(s) ? fonts.cjk : base;
}

function ink(font: PDFFont, s: string, fonts: StickerFonts): string {
  return font === fonts.cjk ? cjkSafe(s, new Set(font.getCharacterSet())) : winAnsi(s);
}

export function width(s: string, size: number, base: PDFFont, fonts: StickerFonts): number {
  const f = fontFor(base, s, fonts);
  return f.widthOfTextAtSize(ink(f, s, fonts), size);
}

export function draw(page: PDFPage, s: string, x: number, y: number, size: number, base: PDFFont, fonts: StickerFonts, color = BLACK): number {
  const f = fontFor(base, s, fonts);
  const t = ink(f, s, fonts);
  page.drawText(t, { x, y, size, font: f, color });
  return f.widthOfTextAtSize(t, size);
}

/** One line cut to `maxW` with an ellipsis (the page's CSS `truncate`). */
export function fitLine(s: string, maxW: number, size: number, base: PDFFont, fonts: StickerFonts): string {
  if (width(s, size, base, fonts) <= maxW) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (width(s.slice(0, mid) + "...", size, base, fonts) <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo) + "...";
}

/** Word-wrap to `maxW` (the page's `break-words`), breaking a too-long word by character. */
export function wrapLines(s: string, maxW: number, size: number, base: PDFFont, fonts: StickerFonts): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of s.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (width(next, size, base, fonts) <= maxW) {
      line = next;
      continue;
    }
    if (line) out.push(line);
    line = "";
    let rest = word;
    while (width(rest, size, base, fonts) > maxW && rest.length > 1) {
      let n = rest.length - 1;
      while (n > 1 && width(rest.slice(0, n), size, base, fonts) > maxW) n--;
      out.push(rest.slice(0, n));
      rest = rest.slice(n);
    }
    line = rest;
  }
  if (line) out.push(line);
  return out;
}

/** The QR's dark modules, 2-module quiet zone, error correction Q — as getQRCodeDataURL. */
export function qrMatrix(payload: string): { size: number; dark: (r: number, c: number) => boolean } {
  const q = QRCode.create(payload, { errorCorrectionLevel: "Q" });
  const n = q.modules.size;
  const margin = 2;
  return { size: n + margin * 2, dark: (r, c) => r >= margin && c >= margin && r < n + margin && c < n + margin && !!q.modules.get(r - margin, c - margin) };
}

export function drawQr(page: PDFPage, payload: string, x: number, yTop: number, sideMm: number): void {
  const m = qrMatrix(payload);
  const cell = (sideMm * MM) / m.size;
  for (let r = 0; r < m.size; r++) {
    for (let c = 0; c < m.size; c++) {
      if (m.dark(r, c)) page.drawRectangle({ x: x + c * cell, y: yTop - (r + 1) * cell, width: cell + 0.01, height: cell + 0.01, color: BLACK });
    }
  }
}

function centred(page: PDFPage, s: string, y: number, size: number, base: PDFFont, fonts: StickerFonts, pageW: number, pad: number, color = BLACK): void {
  const t = fitLine(s, pageW - pad * 2, size, base, fonts);
  draw(page, t, (pageW - width(t, size, base, fonts)) / 2, y, size, base, fonts, color);
}

/** 50x75mm job-card sticker (every dept except FAB_CUT / FAB_SEW). */
function drawSmall(pdf: PDFDocument, s: DeptSticker, fonts: StickerFonts): void {
  const W = 50 * MM;
  const H = 75 * MM;
  const pad = 4 * MM;
  const page = pdf.addPage([W, H]);
  let y = H - pad - 1 * MM;
  drawQr(page, s.qrPayload, (W - 30 * MM) / 2, y, 30);
  y -= 30 * MM + 1 * MM + 9;
  centred(page, `${s.poNo}${s.customerState ? ` · ${s.customerState}` : ""}`, y, 9, fonts.bold, fonts, W, pad);
  if (s.model) {
    y -= 9.5;
    centred(page, `Model ${s.model}`, y, 8, fonts.bold, fonts, W, pad);
  }
  y -= 0.5 * MM;
  const lines: string[] = [];
  if (s.wipName) lines.push(...wrapLines(`WIP-${s.wipName}`, W - pad * 2, 7, fonts.regular, fonts));
  if (s.leg) lines.push(`Leg-${s.leg}`);
  for (const line of lines) {
    y -= 8.5;
    centred(page, line, y, 7, fonts.regular, fonts, W, pad);
  }
  if (s.specialOrder) {
    for (const line of wrapLines(`* ${s.specialOrder}`, W - pad * 2, 7, fonts.bold, fonts)) {
      y -= 8.5;
      centred(page, line, y, 7, fonts.bold, fonts, W, pad, RED);
    }
  }
  centred(page, s.totalPieces > 1 ? `Piece ${s.pieceNo} of ${s.totalPieces}` : `Qty ${s.qty}`, pad + 1, 8, fonts.bold, fonts, W, pad);
}

/** 100x150mm Fab Cut / Fab Sew sticker. */
function drawLarge(pdf: PDFDocument, s: DeptSticker, extras: StickerExtras, fonts: StickerFonts): void {
  const W = 100 * MM;
  const H = 150 * MM;
  const pad = 6 * MM;
  const inner = W - pad * 2;
  const labelW = 35 * MM;
  const page = pdf.addPage([W, H]);
  let y = H - pad - 14;
  centred(page, s.poNo, y, 14, fonts.bold, fonts, W, pad);
  y -= 1.5 * MM + 3;
  page.drawLine({ start: { x: pad, y }, end: { x: W - pad, y }, thickness: 0.75, color: BLACK });
  y -= 1.5 * MM;
  const row = (label: string, value: string, opts: { valueBold?: boolean; valueSize?: number } = {}) => {
    y -= 11 * 1.3;
    draw(page, label, pad, y, 11, fonts.bold, fonts);
    const size = opts.valueSize ?? 11;
    const base = opts.valueBold ? fonts.bold : fonts.regular;
    draw(page, fitLine(`: ${value}`, inner - labelW, size, base, fonts), pad + labelW, y, size, base, fonts);
  };
  row("PO No", s.customerPOId || "-");
  row("Customer Name", s.customerName || "-");
  const model = s.model || "-";
  row("Model", model, { valueBold: true, valueSize: Math.max(10, Math.min(15, Math.round(230 / (model.length + 2)))) });
  if (s.wipName) row("WIP", s.wipName);
  y -= 1.5 * MM + 2;
  page.drawLine({ start: { x: pad, y }, end: { x: W - pad, y }, thickness: 0.75, color: RULE });
  y -= 1.5 * MM;
  row("Size", s.sizeLabel || "-");
  row("Colour", s.colour || "-");
  if (s.gap) row("Gap", s.gap);
  if (s.divan) row("Divan", s.divan);
  if (s.leg) row("Leg", s.leg);
  if (s.totalHeight) row("Total H", s.totalHeight);

  const qr = 34 * MM;
  // The right column (two 10mm sign-off lines 6mm apart, 2mm, then Qty / badge /
  // piece) stretches the block when it is taller than the QR, as the page's flex row does.
  const badgeH = extras.badge ? 18 * 1.05 + 1 * MM : 0;
  const pieceH = s.totalPieces > 1 ? 9 + 1 * MM : 0;
  const bottomRowH = Math.max(13, badgeH + pieceH);
  const colH = 26 * MM + 2 * MM + bottomRowH;
  const innerH = Math.max(qr + 1.5 * MM, colH);
  const blockTop = pad + innerH + 1.5 * MM + 1.5 * MM;
  y -= 11 * 1.2;
  draw(page, "Notes", pad, y, 11, fonts.bold, fonts, RED);
  const notes: Array<{ text: string; bold: boolean; color: ReturnType<typeof rgb> }> = [];
  if (extras.oemMark) notes.push({ text: extras.oemMark, bold: true, color: OLIVE });
  if (s.specialOrder) notes.push({ text: `* ${s.specialOrder}`, bold: true, color: RED });
  if (!notes.length) notes.push({ text: "-", bold: false, color: BLACK });
  let first = true;
  for (const n of notes) {
    const base = n.bold ? fonts.bold : fonts.regular;
    for (const line of wrapLines(`${first ? ": " : ""}${n.text}`, inner - labelW, 11, base, fonts)) {
      if (!first) y -= 11 * 1.2;
      if (y < blockTop + 2) break;
      draw(page, line, pad + labelW, y, 11, base, fonts, n.color);
      first = false;
    }
  }

  page.drawLine({ start: { x: pad, y: blockTop }, end: { x: W - pad, y: blockTop }, thickness: 0.75, color: BLACK, dashArray: [3, 2] });
  const qrX = pad + 2 * MM;
  const qrBottom = pad + 1.5 * MM;
  drawQr(page, s.qrPayload, qrX, qrBottom + qr, 34);
  const colX = qrX + qr + 2 * MM;
  const colW = W - pad - colX;
  const colTop = pad + innerH;
  const signOff = (label: string, lineY: number) => {
    const w = draw(page, label, colX, lineY + 1, 11, fonts.bold, fonts);
    page.drawLine({ start: { x: colX + w + 1.5 * MM, y: lineY }, end: { x: colX + colW, y: lineY }, thickness: 0.75, color: BLACK });
  };
  signOff("Fabric Cutting :", colTop - 10 * MM);
  signOff("Fabric Sewing :", colTop - 10 * MM - 6 * MM - 10 * MM);
  draw(page, `Qty ${s.qty}`, colX, qrBottom, 13, fonts.bold, fonts);
  let rightY = qrBottom;
  if (s.totalPieces > 1) {
    const t = `Piece ${s.pieceNo} of ${s.totalPieces}`;
    draw(page, t, W - pad - width(t, 9, fonts.bold, fonts), rightY, 9, fonts.bold, fonts);
    rightY += 9 + 1 * MM;
  }
  if (extras.badge) {
    const t = extras.badge.toUpperCase();
    const tw = width(t, 18, fonts.bold, fonts);
    const bw = tw + 4 * MM;
    const bh = 18 * 1.05 + 1 * MM;
    const bx = W - pad - bw;
    page.drawRectangle({ x: bx, y: rightY, width: bw, height: bh, borderColor: BLACK, borderWidth: 1.5 });
    draw(page, t, bx + 2 * MM, rightY + 0.5 * MM + 4, 18, fonts.bold, fonts);
  }
}

/**
 * Every sticker as one PDF, one page each, in order. `marks` = customer name ->
 * OEM marking (customers.oem_marking); `wipTypes` = the variants config's extra
 * WIP types (the component badge's names).
 */
export async function buildJobCardStickerPdf(
  stickers: readonly DeptSticker[],
  marks: ReadonlyMap<string, { bedframe: string; sofa: string; accessory: string }>,
  wipTypes: unknown,
  oemMark: (s: DeptSticker, m: typeof marks) => string,
  loadCjkFont: CjkFontLoader | null,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle("Job card stickers");
  const fonts: StickerFonts = {
    regular: await pdf.embedFont(StandardFonts.Helvetica),
    bold: await pdf.embedFont(StandardFonts.HelveticaBold),
    cjk: await embedCjkFontIfNeeded(pdf, stickers, loadCjkFont),
  };
  for (const s of stickers) {
    if (LARGE_STICKER_DEPTS.has(s.deptCode)) drawLarge(pdf, s, { oemMark: oemMark(s, marks), badge: componentBadgeLabel(s, wipTypes) }, fonts);
    else drawSmall(pdf, s, fonts);
  }
  return pdf.save();
}
