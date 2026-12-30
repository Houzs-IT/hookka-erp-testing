// Choices for one dead-stock line on Stock Adjustments. Every list comes from
// the server, which reads it from the products' BOMs: nothing is free text, so
// a new order can match the piece.
//   WIP pieces:        GET /api/stock-adjustments/spare-options
//   finished products: GET /api/stock-adjustments/fg-options
export type SpareDept = { deptCode: string; deptName: string; needsSize: boolean; needsFabric: boolean; needsDivanHeight: boolean; needsTotalHeight: boolean; anySizeAllowed: boolean };
export type SparePart = { id: string; name: string; wipType: string; products: { code: string; sizeCode: string; sizeLabel: string }[]; depts: SpareDept[] };
export type SpareModel = { category: string; model: string; parts: SparePart[]; sizes: { code: string; label: string }[] };
export type SpareConfig = { totalHeights: number[]; divanHeights: number[]; specials: string[]; sofaSpecials: string[] };
export type FgProduct = { productCode: string; productName: string; category: string; model: string; sizeLabel: string; asks: { fabric: boolean; seatSize: boolean; divan: boolean; totalHeight: boolean; leg: boolean } };
export type FgOptions = { products: FgProduct[]; fabrics: string[]; sofaSizes: string[]; divanHeights: number[]; gaps: number[]; legHeights: number[]; sofaLegHeights: number[]; specials: string[]; sofaSpecials: string[] };

export type SpareCatalog = {
  models: { category: string; model: string }[];
  config: SpareConfig;
  /** Parts, departments and sizes per model, loaded when a row picks the model. */
  loaded: Record<string, SpareModel | undefined>;
  fg: FgOptions;
};
export type SparePick = {
  category: string; model: string; part: string; dept: string; size: string; height: string;
  divan: string; gap: string; leg: string; fabric: string; specials: string[];
  /** a finished product, not a WIP piece */
  finished?: boolean;
};
export type Choice = { value: string; label: string };
export type PickField = Exclude<keyof SparePick, "category" | "finished" | "specials">;

export const ANY_SIZE = "*";
export const SPARE_WIP_DEPT_LABEL: Record<string, string> = {
  FAB_CUT: "Fab Cut", FAB_SEW: "Fab Sew", FOAM_CUTTING: "Foam Cutting", FOAM: "Foam Bonding", FIBRE: "Fibre", WOOD_CUT: "Wood Cut", FRAMING: "Framing", WEBBING: "Webbing", UPHOLSTERY: "Upholstery",
};

export const modelKey = (category: string, model: string): string => `${category}|${model}`;
const inches = (list: number[]): Choice[] => list.map((n) => ({ value: String(n), label: `${n}"` }));
const plain = (list: string[]): Choice[] => list.map((v) => ({ value: v, label: v }));
const uniq = (list: string[]): string[] => [...new Set(list)];
const isSofa = (category: string): boolean => category === "SOFA";
/** The entry of the sofa size list for a sofa without a seat size. */
const NO_SEAT_SIZE = "DEFAULT";
const seatChoices = (sizes: string[]): Choice[] =>
  sizes.map((v) => ({ value: v, label: v === NO_SEAT_SIZE ? "No seat size" : `${v}"` }));
const seatKey = (v: string): string => v.replace(/["”“']/g, "").trim().toUpperCase().replace(NO_SEAT_SIZE, "");

/** The products of one model that this pick's Part narrows down to. A sofa is
 *  picked by module; a bed by size, unless two products share a size. */
function finishedProducts(fg: FgOptions, p: SparePick) {
  const all = fg.products.filter((x) => x.category === p.category && x.model === p.model);
  const bySize = !isSofa(p.category) && new Set(all.map((x) => x.sizeLabel)).size === all.length;
  return { all, bySize, product: bySize ? all.find((x) => x.sizeLabel === p.size) ?? all[0] : all.find((x) => x.productCode === p.part) };
}

/** The product a finished pick stands for. */
export const finishedProduct = (fg: FgOptions, p: SparePick): FgProduct | undefined => finishedProducts(fg, p).product;

export const specialsFor = (catalog: SpareCatalog, p: SparePick): string[] => {
  const from = p.finished ? catalog.fg : catalog.config;
  return isSofa(p.category) ? from.sofaSpecials : from.specials;
};

export const categoriesFor = (catalog: SpareCatalog, finished?: boolean): string[] =>
  uniq((finished ? catalog.fg.products : catalog.models).map((m) => m.category));

/** What each dropdown offers for the choices made so far. An empty list means
 *  the piece does not have that detail. */
export function spareChoices(catalog: SpareCatalog, p: SparePick): Record<PickField, Choice[]> {
  const none: Choice[] = [];
  if (p.finished) {
    const { all, bySize, product } = finishedProducts(catalog.fg, p);
    const asks = product?.asks;
    return {
      model: plain(uniq(catalog.fg.products.filter((x) => x.category === p.category).map((x) => x.model))),
      part: bySize
        ? [{ value: "", label: p.category === "BEDFRAME" ? "Complete bed" : "Whole piece" }]
        : all.map((x) => ({ value: x.productCode, label: x.productCode })),
      dept: [{ value: "", label: "Finished" }],
      size: bySize
        ? all.filter((x) => x.sizeLabel).map((x) => ({ value: x.sizeLabel, label: x.sizeLabel }))
        : asks?.seatSize ? seatChoices(catalog.fg.sofaSizes) : product?.sizeLabel ? [{ value: product.sizeLabel, label: product.sizeLabel }] : none,
      height: none,
      divan: asks?.divan ? inches(catalog.fg.divanHeights) : none,
      gap: asks?.totalHeight ? inches(catalog.fg.gaps) : none,
      // A product without legs is a real build, but it has to be picked: left
      // empty by mistake, the piece fits no order.
      leg: asks?.leg ? [{ value: "0", label: "No leg" }, ...inches((isSofa(p.category) ? catalog.fg.sofaLegHeights : catalog.fg.legHeights).filter((n) => n > 0))] : none,
      fabric: asks?.fabric ? plain(catalog.fg.fabrics) : none,
    };
  }
  const m = catalog.loaded[modelKey(p.category, p.model)];
  const part = m?.parts.find((x) => x.id === p.part);
  const dept = part?.depts.find((x) => x.deptCode === p.dept);
  const made = new Set(part?.products.map((x) => x.sizeCode || x.sizeLabel));
  return {
    model: plain(catalog.models.filter((x) => x.category === p.category).map((x) => x.model)),
    part: (m?.parts ?? []).map((x) => ({ value: x.id, label: x.name })),
    dept: (part?.depts ?? []).map((x) => ({ value: x.deptCode, label: x.deptName })),
    // Where the piece has no size on the floor, no size is asked.
    size: !dept?.needsSize ? none
      : dept.anySizeAllowed ? [{ value: ANY_SIZE, label: "Any size" }]
      : isSofa(p.category) ? seatChoices((m?.sizes ?? []).map((s) => s.code))
      : (m?.sizes ?? []).filter((s) => made.has(s.code)).map((s) => ({ value: s.code, label: s.label })),
    height: dept?.needsTotalHeight ? inches(catalog.config.totalHeights) : none,
    divan: dept?.needsDivanHeight ? inches(catalog.config.divanHeights) : none,
    gap: none,
    leg: none,
    fabric: dept?.needsFabric ? plain(catalog.fg.fabrics) : none,
  };
}

const ORDER: PickField[] = ["model", "part", "dept", "size", "height", "divan", "gap", "leg", "fabric"];
/** Never filled in by the system: a guess here would send the piece to the wrong order. */
const MUST_PICK: PickField[] = ["size", "height", "divan", "gap", "leg", "fabric"];

/** Apply a change; anything the new choice does not offer is cleared or moves
 *  to its first option. */
export function changePick(catalog: SpareCatalog, before: SparePick, change: Partial<SparePick>): SparePick {
  const p = { ...before, ...change };
  for (const k of ORDER) {
    const options = spareChoices(catalog, p)[k];
    if (options.some((o) => o.value === p[k])) continue;
    p[k] = options.length === 1 || (options.length > 0 && !MUST_PICK.includes(k)) ? options[0].value : "";
  }
  const known = specialsFor(catalog, p);
  p.specials = p.specials.filter((s) => known.includes(s));
  return p;
}

export const firstPick = (catalog: SpareCatalog, category: string, finished = false): SparePick =>
  changePick(catalog, { category, model: "", part: "", dept: "", size: "", height: "", divan: "", gap: "", leg: "", fabric: "", specials: [], ...(finished ? { finished } : {}) }, {});

/** The first detail still to pick, or null when the piece is complete. */
export function missingField(catalog: SpareCatalog, p: SparePick): PickField | null {
  const choices = spareChoices(catalog, p);
  if (!p.finished && !p.part) return "part";
  return ORDER.find((k) => choices[k].length > 0 && !choices[k].some((o) => o.value === p[k])) ?? null;
}

const num = (v: string): number | null => (v ? Number(v) : null);

/** One line of POST /api/stock-adjustments/wip-bulk. */
export const wipLine = (p: SparePick) => ({
  category: p.category, model: p.model, partId: p.part, deptCode: p.dept,
  ...(p.size === ANY_SIZE ? { anySize: true } : p.size ? { sizeCode: p.size } : {}),
  specials: p.specials, fabricCode: p.fabric || null,
  divanHeightInches: num(p.divan), totalHeightInches: num(p.height),
});

/** One IN line of POST /api/stock-adjustments/fg-bulk. */
export const fgLine = (fg: FgOptions, p: SparePick) => {
  const product = finishedProduct(fg, p);
  return {
    productCode: product?.productCode ?? "", fabricCode: p.fabric || undefined,
    seatSize: product?.asks.seatSize ? p.size : undefined,
    divanHeightInches: num(p.divan), gapInches: num(p.gap), legHeightInches: num(p.leg) || null, specials: p.specials,
  };
};

/** Finished pieces on the shelf that are exactly this build. */
export const shelfQtyOf = (
  shelf: { productCode: string; sizeCode?: string; sizeLabel: string; fabricCode: string; gapInches: number | null; divanHeightInches: number | null; legHeightInches: number | null; specialOrder: string; qty: number }[],
  l: ReturnType<typeof fgLine>,
): number =>
  shelf.filter((f) =>
    f.productCode === l.productCode && f.fabricCode === (l.fabricCode ?? "") &&
    (!l.seatSize || seatKey(f.sizeCode || f.sizeLabel) === seatKey(l.seatSize)) &&
    (f.divanHeightInches || 0) === (l.divanHeightInches || 0) && (f.gapInches || 0) === (l.gapInches || 0) &&
    (f.legHeightInches || 0) === (l.legHeightInches || 0) && specialKey(f.specialOrder) === specialKey(l.specials.join(";")),
  ).reduce((n, f) => n + f.qty, 0);

export type SpareOnHand = { category: string; model: string; partId: string | null; deptCode: string; sizeCode: string; anySize: boolean; special: string; fabricCode: string; divanHeightInches: number | null; totalHeightInches: number | null; qty: number };
const same = (a: string, b: string): boolean => a.trim().toUpperCase() === b.trim().toUpperCase();
const specialKey = (s: string): string => s.split(";").map((x) => x.trim().toUpperCase()).filter(Boolean).sort().join(";");

/** Pieces already on the dead stock shelf that are exactly this pick. */
export function onHandOf(shelf: SpareOnHand[], p: SparePick): number {
  return shelf
    .filter((s) =>
      same(s.category, p.category) && same(s.model, p.model) && s.partId === p.part && s.deptCode === p.dept &&
      (p.size === ANY_SIZE || !p.size ? s.anySize || !s.sizeCode : !s.anySize && seatKey(s.sizeCode) === seatKey(p.size)) &&
      same(s.fabricCode, p.fabric) && num(p.divan) === s.divanHeightInches && num(p.height) === s.totalHeightInches &&
      specialKey(s.special) === specialKey(p.specials.join(";")))
    .reduce((n, s) => n + s.qty, 0);
}
