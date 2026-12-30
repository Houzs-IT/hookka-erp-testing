// ---------------------------------------------------------------------------
// spare-wip — the rules for SPARE work-in-progress: finished pieces on the
// floor that no open order needs (owner 2026-12-23).
//
// Pure module: no database. It answers three questions, each in ONE place:
//
//   1. Which parts can be recorded as spare, and what is the piece's WIP code?
//      `buildModelOptions` / `resolveSpareLine`. The code always comes out of
//      `breakBomIntoJobCardWips`, the function that labels the job cards of a
//      new order. Never build a code any other way: a spare whose code differs
//      from the job card's by one space is a second, unusable stock item.
//   2. Does a spare piece fit an order's part? `spareFits`. It compares the
//      stored fields (model, part, size, special, department), never the code.
//   3. Which cards does one spare piece finish? `cardsCoveredBy`. Read off the
//      order's own cards through branch-upstream, so Foam Cutting is only
//      finished by a piece that already carries its foam.
// ---------------------------------------------------------------------------
import {
  breakBomIntoJobCardWips,
  type BomVariantContext,
  type WipBreakdownItem,
} from "./bom-wip-breakdown";
import { parseL1Processes } from "./expected-job-cards";
import { directUpstreamInBranch } from "./branch-upstream";

export const SPARE_DEPT_NAMES: Record<string, string> = {
  FAB_CUT: "Fab Cut",
  FAB_SEW: "Fab Sew",
  FOAM_CUTTING: "Foam Cutting",
  FOAM: "Foam Bonding",
  FIBRE: "Fibre",
  WOOD_CUT: "Wood Cut",
  FRAMING: "Framing",
  WEBBING: "Webbing",
  UPHOLSTERY: "Upholstery",
  PACKING: "Packing",
};
export const spareDeptName = (code: string): string => SPARE_DEPT_NAMES[code] ?? code;

/**
 * Not recorded as spare. Fab Cut of an order is one card for the whole set
 * (the "(FC)" merge), so a single part's cut fabric is never what an order's
 * card counts. Packing writes no WIP at all.
 */
const NOT_OFFERED_DEPTS: ReadonlySet<string> = new Set(["FAB_CUT", "PACKING"]);

/** May be adjusted, never matched to an order by the system. An upholstered
 *  piece wears a fabric, and its code does not say which. */
const NOT_MATCHED_DEPTS: ReadonlySet<string> = new Set(["UPHOLSTERY", "PACKING", "FAB_CUT"]);

// ---------------------------------------------------------------------------
// Names and specials
// ---------------------------------------------------------------------------
const squash = (s: string): string => s.replace(/\s+/g, " ").trim();
const upper = (s: string | null | undefined): string => String(s ?? "").trim().toUpperCase();

/** What the part is, without the model / product / size / fabric around it:
 *  "{MODEL} -Back Cushion {SEAT_SIZE}" → "Back Cushion". */
export function sparePartName(rawTopCode: string, productCode: string, model: string): string {
  let s = ` ${rawTopCode} `;
  s = s.replace(/\{[A-Z_]+\}/g, " ");
  for (const literal of [productCode, model].filter(Boolean).sort((a, b) => b.length - a.length)) {
    s = s.split(` ${literal} `).join(" ");
  }
  s = s.replace(/\((fibre|foam|fc|fs|main)\)/gi, " ");
  s = squash(s).replace(/^-+\s*|\s*-+$/g, "").trim();
  return s || "Main";
}

export type CardPart = { wipType: string; partName: string; productCode: string };

/** The part a job card belongs to, read from its wipKey
 *  (`productCode::index::TYPE::raw code`, see deriveTopLevelWipKey). Null for
 *  the merged Fab Cut card and the order-level (FG) cards. */
export function partFromWipKey(wipKey: string | null | undefined, model: string): CardPart | null {
  const bits = String(wipKey ?? "").split("::");
  if (bits.length === 2 && bits[1] === "FG_MAIN") {
    return { wipType: "FG_MAIN", partName: "Main", productCode: bits[0] };
  }
  // A merged Fab Cut key is `order::model::fabric::FAB_CUT`, and models are
  // numbers too, so the number test alone would read it as a part.
  if (bits.length < 4 || !/^\d+$/.test(bits[1]) || bits[bits.length - 1] === "FAB_CUT") return null;
  const raw = bits.slice(3).join("::");
  return { wipType: bits[2], partName: sparePartName(raw, bits[0], model), productCode: bits[0] };
}

/** Options that change nothing on a frame, so the piece counts as plain. */
const PLAIN_SPECIAL = /^(bottom full(y)? cover|none|nil|n\/a|-)$/;

/** Every special on a line, lower-cased and sorted. "OTHER: ..." text is kept:
 *  a note we cannot read is a reason NOT to match, never one to ignore. */
export function specialTokens(text: string | null | undefined): string[] {
  return allSpecials(text).filter((t) => !PLAIN_SPECIAL.test(t));
}
function allSpecials(text: string | null | undefined): string[] {
  const parts = String(text ?? "").split(/[;,\n]/).map((part) => squash(part).toLowerCase());
  return [...new Set(parts.filter(Boolean))].sort();
}
/** A FINISHED piece keeps every special, "bottom fully cover" included: it
 *  changes nothing on a loose frame, but the customer sees it on a bed. */
export const normalizeFinishedSpecial = (text: string | null | undefined): string =>
  allSpecials(text).filter((t) => !/^(none|nil|n\/a|-)$/.test(t)).join("; ");
export const normalizeSpecial = (text: string | null | undefined): string =>
  specialTokens(text).join("; ");

/** "5568 Backrest", "5536 BACKCUSHION" → the model whose back cushion the
 *  order wants instead of its own. */
export function namedBackModel(token: string): string | null {
  const m = /^(\d{4}[a-z]?)\s*-?\s*back\s*-?\s*(rest|cushion)s?$/i.exec(squash(token));
  return m ? m[1].toUpperCase() : null;
}

export const normalizeSizeCode = (s: string | null | undefined): string =>
  upper(s).replace(/["”“']/g, "").replace(/\s+/g, "");
/** On the sofa size list, a sofa without a seat size (a stool, a 7FT sofa). */
export const NO_SEAT_SIZE = "DEFAULT";
/** The size to compare by: some orders save "no seat size" as DEFAULT, others
 *  save nothing. It is one size. */
export const sizeToMatch = (s: string | null | undefined): string => {
  const size = normalizeSizeCode(s);
  return size === NO_SEAT_SIZE ? "" : size;
};

// ---------------------------------------------------------------------------
// Picker options
// ---------------------------------------------------------------------------
export type SpareProduct = {
  code: string;
  category: string;
  baseModel: string | null;
  sizeCode: string | null;
  sizeLabel: string | null;
};
export type SpareBom = {
  productCode: string;
  baseModel: string | null;
  wipComponents: string | null;
  l1Processes: string | null;
};

export type SpareDeptOption = {
  deptCode: string;
  deptName: string;
  /** The label with its tokens still in it, for the on-screen preview. */
  template: string;
  needsSize: boolean;
  needsFabric: boolean;
  needsDivanHeight: boolean;
  needsTotalHeight: boolean;
  /** "Any size" may be chosen: the code has a size, the floor does not. */
  anySizeAllowed: boolean;
  /** A cut arm: entered under Left or Right, used on either side. */
  eitherSide: boolean;
  autoMatch: boolean;
};
export type SparePartOption = {
  id: string;
  name: string;
  wipType: string;
  partName: string;
  /** The part belongs to one product (a sofa module), not to the whole model. */
  productSpecific: boolean;
  products: { code: string; sizeCode: string; sizeLabel: string }[];
  /** Pieces the BOM uses for one unit (a 5FT/6FT divan set is 2 pieces). */
  pcsPerSet: number;
  depts: SpareDeptOption[];
};
export type SpareModelOptions = {
  category: string;
  model: string;
  parts: SparePartOption[];
  sizes: { code: string; label: string }[];
  notOffered: { productCode: string; reason: string }[];
};

/** Heights no real product has, so a height can be told apart from any digits
 *  the BOM author typed. */
const DIVAN_MARK = 9001;
const GAP_MARK = 500;

const parseL1 = (raw: string | null) => parseL1Processes(raw);

/** Model used inside labels. Must stay `baseModel ?? productCode`, the
 *  production builder's own fallback. */
const labelModel = (bom: SpareBom): string => bom.baseModel ?? bom.productCode;

/** Model a product is grouped under on the picker. */
export const spareModelOf = (product: SpareProduct, bom: SpareBom | null | undefined): string =>
  squash(bom?.baseModel || product.baseModel || product.code);

function breakdown(bom: SpareBom, variants: Omit<BomVariantContext, "productCode" | "model"> & {
  productCode?: string; model?: string;
}): WipBreakdownItem[] {
  return breakBomIntoJobCardWips(bom.wipComponents, parseL1(bom.l1Processes), bom.productCode, {
    productCode: bom.productCode,
    model: labelModel(bom),
    ...variants,
  });
}

/** The labels with their tokens left in. Same function as the job cards, fed
 *  with the token names themselves. */
function templatesOf(bom: SpareBom): { wip: WipBreakdownItem; depts: Map<string, string> }[] {
  const wips = breakdown(bom, {
    productCode: "{PRODUCT_CODE}",
    model: "{MODEL}",
    sizeLabel: "{SIZE}",
    sizeCode: "{SEAT_SIZE}",
    fabricCode: "{FABRIC}",
    divanHeightInches: DIVAN_MARK,
    gapInches: GAP_MARK,
    legHeightInches: 0,
  });
  return wips.map((wip) => ({
    wip,
    depts: new Map(
      wip.processes.map((p) => [
        p.deptCode,
        (p.wipLabel || wip.wipLabel)
          .split(`${DIVAN_MARK + GAP_MARK}"`).join("{TOTAL_HEIGHT}")
          .split(`${DIVAN_MARK}"`).join("{DIVAN_HEIGHT}"),
      ]),
    ),
  }));
}

/** Wood Cut only cuts wood strips, so no part of a sofa has a size there,
 *  although many codes carry one (owner 2026-12-23 for arms and back cushions,
 *  2026-12-26 for every part). */
export const anySizeAtDept = (category: string, deptCode: string): boolean =>
  upper(category) === "SOFA" && deptCode === "WOOD_CUT";

/** A cut arm has no left or right yet, although the BOM names it Left or Right
 *  (owner's count of 2026-12-23: "5569 arm 10"). */
const armSideNeutral = (partName: string): string => upper(partName).replace(/^(LEFT|RIGHT) (?=ARM)/, "");
export function eitherSideAtDept(wipType: string, partName: string, deptCode: string): boolean {
  return deptCode === "WOOD_CUT" && wipType === "SOFA_ARMREST" && armSideNeutral(partName) !== upper(partName);
}

/** Every whole inch 14 to 32, plus what Settings > Variants lists: the floor
 *  holds 16" headboards no order can pick today. */
export function spareTotalHeights(configured: number[]): number[] {
  const whole = Array.from({ length: 19 }, (_, i) => 14 + i);
  return [...new Set([...whole, ...configured])].sort((a, b) => a - b);
}

const KNOWN_TOKENS = /\{(PRODUCT_CODE|MODEL|SIZE|SEAT_SIZE|FABRIC|DIVAN_HEIGHT|TOTAL_HEIGHT)\}/g;

function displayName(wipType: string, partName: string, module: string): string {
  const base =
    wipType === "HEADBOARD" && /^HB$/i.test(partName) ? "Headboard" : partName === "Main" ? "" : partName;
  return squash(`${module} ${base}`) || "Whole piece";
}

/**
 * Everything one model can offer. Driven by the products and their ACTIVE BOMs;
 * nothing here lists a product, a module or a part by name.
 */
export function buildModelOptions(
  category: string,
  model: string,
  products: SpareProduct[],
  boms: Map<string, SpareBom>,
  sofaSizes: string[],
): SpareModelOptions {
  const isSofa = upper(category) === "SOFA";
  const notOffered: { productCode: string; reason: string }[] = [];

  // Products that share a size cannot be told apart by size: name them.
  const sizeCount = new Map<string, number>();
  for (const p of products) {
    const k = normalizeSizeCode(p.sizeCode || p.sizeLabel);
    sizeCount.set(k, (sizeCount.get(k) ?? 0) + 1);
  }

  const parts = new Map<string, SparePartOption>();
  for (const product of [...products].sort((a, b) => a.code.localeCompare(b.code))) {
    const bom = boms.get(product.code);
    if (!bom) {
      notOffered.push({ productCode: product.code, reason: "No active BOM" });
      continue;
    }
    const templates = templatesOf(bom);
    const emptyBom =
      templates.length === 1 &&
      templates[0].wip.wipKey === `${product.code}::FG_MAIN` &&
      parseL1(bom.l1Processes).length === 0;
    if (emptyBom) {
      notOffered.push({ productCode: product.code, reason: "The active BOM has no parts and no steps" });
      continue;
    }
    const sizeKey = normalizeSizeCode(product.sizeCode || product.sizeLabel);
    const sizeIsUnique = !isSofa && sizeKey !== "" && sizeCount.get(sizeKey) === 1;

    for (const { wip, depts } of templates) {
      const part = partFromWipKey(wip.wipKey, model);
      if (!part) continue;
      const labels = [...depts.entries()].filter(([d]) => !NOT_OFFERED_DEPTS.has(d));
      const broken = labels.find(([, t]) => t.replace(KNOWN_TOKENS, "").includes("{"));
      if (broken) {
        notOffered.push({
          productCode: product.code,
          reason: `BOM part "${part.partName}" has a name the system cannot fill in: ${broken[1]}`,
        });
        continue;
      }
      if (labels.length === 0) continue;
      const namesProduct = labels.some(
        ([, t]) => t.includes("{PRODUCT_CODE}") || (product.code !== model && t.includes(product.code)),
      );
      const productSpecific = namesProduct && !sizeIsUnique;
      const signature = labels.map(([d, t]) => `${d}=${t}`).join("|");
      const baseId = [wip.wipType, part.partName, productSpecific ? product.code : ""].join("|");
      // Same part, different labels inside one model: keep both, name the second.
      let id = baseId;
      for (let n = 2; ; n++) {
        const seen = parts.get(id);
        if (!seen || seen.depts.map((d) => `${d.deptCode}=${d.template}`).join("|") === signature) break;
        id = `${baseId}|${n}`;
      }
      const entry = {
        code: product.code,
        sizeCode: String(product.sizeCode ?? "").trim(),
        sizeLabel: String(product.sizeLabel ?? "").trim(),
      };
      const existing = parts.get(id);
      if (existing) {
        if (!existing.products.some((p) => p.code === product.code)) existing.products.push(entry);
        continue;
      }
      const module = productSpecific
        ? product.code.startsWith(`${model}-`)
          ? product.code.slice(model.length + 1)
          : product.code
        : "";
      parts.set(id, {
        id,
        name:
          displayName(wip.wipType, part.partName, module) + (id === baseId ? "" : ` (${product.code})`),
        wipType: wip.wipType,
        partName: part.partName,
        productSpecific,
        products: [entry],
        pcsPerSet: wip.quantityMultiplier,
        depts: labels.map(([deptCode, template]) => ({
          deptCode,
          deptName: spareDeptName(deptCode),
          template,
          needsSize:
            /\{(SEAT_SIZE|SIZE)\}/.test(template) || (sizeIsUnique && template.includes("{PRODUCT_CODE}")),
          needsFabric: template.includes("{FABRIC}"),
          needsDivanHeight: template.includes("{DIVAN_HEIGHT}"),
          needsTotalHeight: template.includes("{TOTAL_HEIGHT}"),
          anySizeAllowed: anySizeAtDept(category, deptCode),
          eitherSide: eitherSideAtDept(wip.wipType, part.partName, deptCode),
          autoMatch: !NOT_MATCHED_DEPTS.has(deptCode),
        })),
      });
    }
  }

  const sizes = isSofa
    ? sofaSizes.map((s) => ({ code: normalizeSizeCode(s), label: normalizeSizeCode(s) }))
    : [
        ...new Map(
          products
            .filter((p) => boms.has(p.code) && (p.sizeCode || p.sizeLabel))
            .map((p) => [
              normalizeSizeCode(p.sizeCode || p.sizeLabel),
              {
                code: String(p.sizeCode || p.sizeLabel).trim(),
                label: squash(`${p.sizeCode ?? ""} ${p.sizeLabel ?? ""}`),
              },
            ]),
        ).values(),
      ];

  return { category: upper(category), model, parts: [...parts.values()], sizes, notOffered };
}

// ---------------------------------------------------------------------------
// One picked line → structured fields + the job card's code
// ---------------------------------------------------------------------------
export type SpareLinePick = {
  partId: string;
  deptCode: string;
  sizeCode?: string | null;
  anySize?: boolean;
  specials?: string[] | null;
  fabricCode?: string | null;
  divanHeightInches?: number | null;
  totalHeightInches?: number | null;
};

export type SpareSpec = {
  category: string;
  model: string;
  productCode: string;
  productSpecific: boolean;
  wipType: string;
  partName: string;
  deptCode: string;
  sizeCode: string;
  sizeLabel: string;
  anySize: boolean;
  special: string;
  fabricCode: string;
  divanHeightInches: number | null;
  totalHeightInches: number | null;
  autoMatch: boolean;
  wipCode: string;
};

export type SpareLineError = { field: string; message: string };

/** The code a job card gets for this exact piece. */
export function spareCode(
  bom: SpareBom,
  wipType: string,
  partName: string,
  deptCode: string,
  model: string,
  v: { sizeCode: string; sizeLabel: string; fabricCode: string; divan: number | null; total: number | null },
): string | null {
  // A headboard's label prints gap + divan + leg as one number, so the split
  // does not matter to the code.
  const divan = v.divan ?? 0;
  const wips = breakdown(bom, {
    sizeCode: v.sizeCode,
    sizeLabel: v.sizeLabel,
    fabricCode: v.fabricCode,
    divanHeightInches: divan,
    gapInches: v.total != null ? v.total - divan : 0,
    legHeightInches: 0,
  });
  for (const wip of wips) {
    const part = partFromWipKey(wip.wipKey, model);
    if (!part || wip.wipType !== wipType || part.partName !== partName) continue;
    const p = wip.processes.find((x) => x.deptCode === deptCode);
    if (p) return p.wipLabel || wip.wipLabel;
  }
  return null;
}

/** Validate a picked line against what the BOMs offer. */
export function resolveSpareLine(
  options: SpareModelOptions,
  boms: Map<string, SpareBom>,
  pick: SpareLinePick,
): { spec: SpareSpec } | { error: SpareLineError } {
  const fail = (field: string, message: string) => ({ error: { field, message } });
  const part = options.parts.find((p) => p.id === pick.partId);
  if (!part) return fail("part", `Pick a part of ${options.model} from its BOM.`);
  const dept = part.depts.find((d) => d.deptCode === upper(pick.deptCode));
  if (!dept) {
    return fail(
      "department",
      `${part.name} of ${options.model} does not go through ${spareDeptName(upper(pick.deptCode)) || "that department"}.`,
    );
  }

  let sizeCode = "";
  let sizeLabel = "";
  let product = part.products[0];
  const wantsAny = pick.anySize === true || !dept.needsSize;
  if (pick.anySize === true && dept.needsSize && !dept.anySizeAllowed) {
    return fail("size", `${part.name} finished at ${dept.deptName} needs a size.`);
  }
  if (!wantsAny) {
    const want = normalizeSizeCode(pick.sizeCode);
    if (!want) return fail("size", "Pick a size.");
    if (options.category === "SOFA") {
      if (!options.sizes.some((s) => normalizeSizeCode(s.code) === want)) {
        return fail("size", `Seat size ${pick.sizeCode} is not on the sofa size list.`);
      }
      // Without a seat size the code carries none, like the job cards' own.
      sizeCode = sizeToMatch(want);
      sizeLabel = sizeCode;
    } else {
      const hit = part.products.find((p) => normalizeSizeCode(p.sizeCode || p.sizeLabel) === want);
      if (!hit) return fail("size", `${options.model} ${part.name} has no size ${pick.sizeCode} in the product list.`);
      product = hit;
      sizeCode = hit.sizeCode || hit.sizeLabel;
      sizeLabel = hit.sizeLabel;
    }
  }

  const height = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 && n < 200 ? n : null;
  };
  const divan = dept.needsDivanHeight ? height(pick.divanHeightInches) : null;
  if (dept.needsDivanHeight && divan == null) return fail("height", "Pick the divan height.");
  const total = dept.needsTotalHeight ? height(pick.totalHeightInches) : null;
  if (dept.needsTotalHeight && total == null) return fail("height", "Pick the total height.");
  const fabricCode = dept.needsFabric ? squash(String(pick.fabricCode ?? "")) : "";
  if (dept.needsFabric && !fabricCode) return fail("fabric", "Pick the fabric.");

  const bom = boms.get(product.code);
  const code = bom
    ? spareCode(bom, part.wipType, part.partName, dept.deptCode, options.model, {
        sizeCode, sizeLabel, fabricCode, divan, total,
      })
    : null;
  if (!code || code.includes("{")) {
    return fail("part", `No BOM of ${options.model} makes this combination.`);
  }
  return {
    spec: {
      category: options.category,
      model: options.model,
      productCode: product.code,
      productSpecific: part.productSpecific,
      wipType: part.wipType,
      partName: part.partName,
      deptCode: dept.deptCode,
      sizeCode,
      sizeLabel,
      anySize: wantsAny || dept.anySizeAllowed,
      special: normalizeSpecial((pick.specials ?? []).join(";")),
      fabricCode,
      divanHeightInches: divan,
      totalHeightInches: total,
      autoMatch: dept.autoMatch,
      wipCode: code,
    },
  };
}

/** One record per distinct piece. Two lines with the same key are one stock. */
export function spareKey(s: SpareSpec): string {
  // A WIP row that could not be tied to a BOM is only known by its code.
  if (!s.category) return `CODE|${s.wipCode}${s.special ? `|${s.special}` : ""}`;
  return [
    s.model,
    s.productSpecific ? s.productCode : "",
    s.wipType,
    s.partName,
    s.deptCode,
    s.anySize ? `*${s.sizeCode}` : s.sizeCode,
    s.special,
    s.fabricCode,
    s.divanHeightInches ?? "",
    s.totalHeightInches ?? "",
  ].join("|").toUpperCase();
}

// ---------------------------------------------------------------------------
// Matching (owner's rulings, 2026-12-23)
// ---------------------------------------------------------------------------
/** Models that use the same back cushion. */
const BACK_CUSHION_GROUPS = [["5530", "5531"], ["5562", "5563", "5540"]];
/** Models that use the same bases, module for module. */
const BASE_GROUPS = [["5530", "5531"]];
/** Bed models that never share a part with any other model. */
const SOLO_BED_MODELS = ["2008", "2009"];

const shares = (groups: string[][], a: string, b: string): boolean =>
  upper(a) === upper(b) || groups.some((g) => g.includes(upper(a)) && g.includes(upper(b)));
export const isSoloBedModel = (model: string): boolean =>
  SOLO_BED_MODELS.some((m) => new RegExp(`^${m}(?!\\d)`).test(upper(model)));

const moduleOf = (productCode: string, model: string): string => {
  const p = upper(productCode);
  const m = upper(model);
  return p.startsWith(`${m}-`) ? p.slice(m.length + 1) : p;
};
/** Only at Wood Cut: the strips are the same for left and right (owner
 *  2026-12-26: "it can be mirrored"), and for a 1A and a 2A, which his count
 *  lists as one piece. */
const cutModule = (module: string): string => module.replace(/\((LHF|RHF)\)$/, "").replace(/^2A$/, "1A");

/** 3FT and 3.5FT headboards are the same boards at Wood Cut. */
const singleHeadboardSize = (code: string, label: string): string => {
  const feet = /(\d+(?:\.\d+)?)\s*FT/.exec(upper(label))?.[1];
  if (feet === "3" || feet === "3.5" || ["S", "SS"].includes(normalizeSizeCode(code))) return "3FT/3.5FT";
  return normalizeSizeCode(code || label);
};

export type OrderPart = {
  category: string;
  model: string;
  productCode: string;
  wipType: string;
  partName: string;
  deptCode: string;
  sizeCode: string;
  sizeLabel: string;
  specialOrder: string | null;
  fabricCode: string;
  divanHeightInches: number | null;
  totalHeightInches: number | null;
};

/** Why no order will ever be given this piece by itself, null when one can. */
export function neverMatchesReason(s: SpareSpec): string | null {
  if (!s.category) return "the system cannot tell from its code which product it is for";
  if (NOT_MATCHED_DEPTS.has(s.deptCode)) return "pieces that finished this department are not given to orders by themselves";
  if (specialTokens(s.special).some((t) => namedBackModel(t))) return "its special order names another model's back cushion";
  return s.autoMatch ? null : "it is not used for matching";
}

export type SpareFit = {
  /** Same model as the order: preferred over a shared one. */
  sameModel: boolean;
};

const sameHeight = (a: number | null, b: number | null): boolean =>
  a != null && b != null && Number(a) === Number(b);

/**
 * Does this spare piece fit this part of this order? Null = no, and "not sure"
 * is always no.
 */
export function spareFits(spare: SpareSpec, order: OrderPart): SpareFit | null {
  if (!spare.autoMatch || NOT_MATCHED_DEPTS.has(spare.deptCode)) return null;
  if (spare.deptCode !== order.deptCode || spare.wipType !== order.wipType) return null;
  const samePart =
    upper(spare.partName) === upper(order.partName) ||
    (eitherSideAtDept(spare.wipType, spare.partName, spare.deptCode) &&
      eitherSideAtDept(order.wipType, order.partName, order.deptCode) &&
      armSideNeutral(spare.partName) === armSideNeutral(order.partName));
  if (!samePart) return null;
  if (upper(spare.category) !== upper(order.category)) return null;

  const sameModel = upper(spare.model) === upper(order.model);
  const sofa = upper(order.category) === "SOFA";
  const backCushion = sofa && order.wipType === "SOFA_CUSHION" && /^back cushion$/i.test(order.partName);
  const woodCut = order.deptCode === "WOOD_CUT";

  // --- specials: the two sets must be the same -------------------------------
  let orderSpecials = specialTokens(order.specialOrder);
  const named = orderSpecials.map(namedBackModel).filter((m): m is string => !!m);
  if (named.length > 0) {
    // The order wears another model's back. Its own bases and arms may be made
    // to suit that back, so nothing but the named cushion is taken.
    if (!backCushion || named.length > 1 || upper(spare.model) !== named[0]) return null;
    orderSpecials = orderSpecials.filter((t) => !namedBackModel(t));
  }
  if (spare.special !== orderSpecials.join("; ")) return null;

  // --- fabric: only on the codes that carry it --------------------------------
  if (upper(spare.fabricCode) && upper(spare.fabricCode) !== upper(order.fabricCode)) return null;

  const sizeOk = spare.anySize || (sofa && woodCut) || sizeToMatch(spare.sizeCode) === sizeToMatch(order.sizeCode);

  if (sofa) {
    if (backCushion) {
      if (named.length === 0 && !shares(BACK_CUSHION_GROUPS, spare.model, order.model)) return null;
      return sizeOk ? { sameModel } : null;
    }
    if (order.wipType === "SOFA_BASE") {
      const a = moduleOf(spare.productCode, spare.model);
      const b = moduleOf(order.productCode, order.model);
      const sameModule = woodCut ? cutModule(a) === cutModule(b) : a === b;
      if (!sameModule || !shares(BASE_GROUPS, spare.model, order.model) || !sizeOk) return null;
      return { sameModel };
    }
  }

  if (order.wipType === "HEADBOARD" || order.wipType === "DIVAN") {
    const heightOk =
      order.wipType === "HEADBOARD"
        ? sameHeight(spare.totalHeightInches, order.totalHeightInches)
        : sameHeight(spare.divanHeightInches, order.divanHeightInches);
    if (!heightOk) return null;
    // A divan's code names no model, so any model's divan of that size and
    // height is the same piece. A headboard is only shared as cut wood.
    const mayShare =
      !isSoloBedModel(spare.model) && !isSoloBedModel(order.model) &&
      (order.wipType === "DIVAN" || woodCut) && !spare.fabricCode;
    if (!sameModel && !mayShare) return null;
    if (sizeOk) return { sameModel };
    return order.wipType === "HEADBOARD" && woodCut &&
      singleHeadboardSize(spare.sizeCode, spare.sizeLabel) === singleHeadboardSize(order.sizeCode, order.sizeLabel)
      ? { sameModel }
      : null;
  }

  // --- no ruling: exactly the same piece --------------------------------------
  if (!sameModel || !sizeOk) return null;
  if (spare.productSpecific && upper(spare.productCode) !== upper(order.productCode)) return null;
  if (spare.divanHeightInches != null && !sameHeight(spare.divanHeightInches, order.divanHeightInches)) return null;
  if (spare.totalHeightInches != null && !sameHeight(spare.totalHeightInches, order.totalHeightInches)) return null;
  return { sameModel };
}

// ---------------------------------------------------------------------------
// Backfill
// ---------------------------------------------------------------------------
type BranchCard = Parameters<typeof directUpstreamInBranch>[0] & { departmentCode?: string | null };

/** The card a spare piece stands at, plus every card before it on the same
 *  branch of the order's own BOM. */
export function cardsCoveredBy<T extends BranchCard>(target: T, poCards: T[]): T[] {
  const out = new Map<string, T>();
  const walk = (card: T): void => {
    if (out.has(card.id)) return;
    out.set(card.id, card);
    for (const up of directUpstreamInBranch(card, poCards)) {
      const own = poCards.find((c) => c.id === up.id);
      if (own) walk(own);
    }
  };
  walk(target);
  return [...out.values()];
}
