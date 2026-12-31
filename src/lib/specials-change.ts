// HK-0234: the catalog options of one saved order line, and what the line costs
// when they change. Used by the dialog (the price it shows) and by
// PATCH /api/sales-orders/:id/specials (the price it saves).
import { calculateLineTotalWithDiscount } from "./pricing";
import { specialOrderOptions } from "./pricing-options";
import {
  deriveSpecialOrderSurchargeSen,
  parseSpecialOrderTokens,
  specialNameForCode,
  type CfgSpecial,
  type CustomSpecialInput,
} from "./special-order-surcharge";

export interface SpecialsLine {
  specialOrder: string | null;
  specialOrderPriceSen: number;
  /** Charges typed by hand; they are part of `specialOrderPriceSen`. */
  customSpecials?: CustomSpecialInput[] | null;
  unitPriceSen: number;
  quantity: number;
  discountSen?: number;
}

/** The options to offer: the price list, plus any the line already has that left the list. */
export function offeredSpecials(cfg: CfgSpecial[] | null, current: string[]): CfgSpecial[] {
  const list = cfg ?? specialOrderOptions.map((o) => ({ value: o.name, priceSen: o.surcharge }));
  return [...list, ...current.filter((name) => !list.some((o) => o.value === name)).map((value) => ({ value, priceSen: 0 }))];
}

/**
 * The saved text as option names and the typed "OTHER: ..." note. The note may hold commas, and the
 * phone form adds options after it, so a piece of the note that is exactly an option's name is one.
 */
export function parseSavedSpecials(text: string | null, cfg: CfgSpecial[] | null): { options: string[]; other: string } {
  const saved = text ?? "";
  const at = saved.search(/(^|[;,])\s*OTHER\s*:/i);
  const head = at < 0 ? saved : saved.slice(0, at);
  const note = at < 0 ? "" : saved.slice(at).replace(/^[;,]/, "").trim();
  const names = new Set(offeredSpecials(cfg, []).map((o) => o.value));
  // Each piece keeps the separator in front of it, so the rest of the note stays as typed.
  const pieces = note.split(/(?=[;,])/);
  const isOption = (piece: string) => names.has(piece.slice(1).trim());
  const late = pieces.filter(isOption).map((piece) => piece.slice(1).trim());
  const other = pieces.filter((piece) => !isOption(piece)).join("");
  const options = [...parseSpecialOrderTokens(head).map((t) => specialNameForCode(t, cfg) ?? t), ...late];
  return { options: [...new Set(options)], other };
}

/**
 * The line with `wanted` as its options. An option taken off gives back its price, but never more
 * than the options were charged (many old lines were charged nothing); one put on is charged in full.
 */
export function changeSpecials(line: SpecialsLine, wanted: string[], cfg: CfgSpecial[] | null, isServiceOrder: boolean) {
  const { options, other } = parseSavedSpecials(line.specialOrder, cfg);
  const priceOf = (names: string[]) => deriveSpecialOrderSurchargeSen(names.join("; "), null, cfg);
  const saved = line.specialOrderPriceSen;
  const kept = priceOf(options.filter((o) => wanted.includes(o)));
  const typed = deriveSpecialOrderSurchargeSen(null, line.customSpecials);
  // Only an option that lowers the price may take it below what was typed by hand.
  const floor = Math.min(saved, typed + Math.min(0, kept));
  // With every option off and nothing typed, no option charge is left, whatever the list says today.
  const cleared = options.length > 0 && !other && !options.some((o) => wanted.includes(o));
  const afterRemoval = cleared ? Math.min(Math.max(saved, 0), typed) : Math.max(floor, saved - (priceOf(options) - kept));
  const specialOrderPriceSen = isServiceOrder ? saved : afterRemoval + priceOf(wanted) - kept;
  const unitPriceSen = line.unitPriceSen + specialOrderPriceSen - saved;
  return {
    changed: wanted.length !== options.length || wanted.some((o) => !options.includes(o)),
    specialOrder: [...wanted, other].filter(Boolean).join("; "),
    specialOrderPriceSen,
    unitPriceSen,
    lineTotalSen: calculateLineTotalWithDiscount(unitPriceSen, line.quantity, line.discountSen ?? 0),
  };
}
