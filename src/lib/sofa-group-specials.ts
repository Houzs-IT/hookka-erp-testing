// Owner 2026-12-08 (SO-2611-442): a sofa set's fabric is cut on ONE merged
// Fab Cut job card that lives on the first module's PO. The Fab Cut schedule,
// its print and its sticker must still carry EVERY module's special — the
// console's "Rubber Wood Top" was missing because only the anchor PO's
// "Nylon Fabric" was read.
//
// Merge group = same parent doc (SO / CO) + base model + fabric, the same key
// the Fab Cut merge and baserows-core's cross-PO scan use.

export interface SofaGroupMember {
  productCode: string;
  specialOrder: string | null | undefined;
}

/** Base model of a sofa productCode: "5562-1A(LHF)" → "5562". */
export function sofaBaseModel(productCode: string | null | undefined): string {
  return (productCode || "").split("-")[0];
}

/** Module part of a sofa productCode: "5562-1A(LHF)" → "1A(LHF)"; no dash → the code itself. */
function moduleOf(productCode: string): string {
  const i = productCode.indexOf("-");
  return i >= 0 ? productCode.slice(i + 1) : productCode;
}

/** Merge-group key for a sofa PO. Empty when the PO has no parent doc. */
export function sofaGroupKey(
  parentDocId: string | null | undefined,
  productCode: string | null | undefined,
  fabricCode: string | null | undefined,
): string {
  if (!parentDocId) return "";
  return `${parentDocId}::${sofaBaseModel(productCode)}::${fabricCode || ""}`;
}

/**
 * Every module's special in one line, de-duplicated. A special every module
 * shares prints plain; one that only some modules carry is tagged with them:
 * "Nylon Fabric · CSL: Rubber Wood Top". Multi-special lines ("A; B") are
 * split so a shared part is not repeated. "" when nobody has a special.
 */
export function combineSofaGroupSpecials(members: readonly SofaGroupMember[]): string {
  const order: string[] = [];
  const mods = new Map<string, string[]>();
  for (const m of members) {
    const mod = moduleOf(m.productCode || "");
    for (const raw of (m.specialOrder || "").split(";")) {
      const sp = raw.trim();
      if (!sp) continue;
      const key = sp.toLowerCase();
      let list = mods.get(key);
      if (!list) {
        list = [];
        mods.set(key, list);
        order.push(sp);
      }
      if (!list.includes(mod)) list.push(mod);
    }
  }
  const allMods = new Set(members.map((m) => moduleOf(m.productCode || "")));
  return order
    .map((sp) => {
      const list = mods.get(sp.toLowerCase()) ?? [];
      return list.length >= allMods.size ? sp : `${list.join("/")}: ${sp}`;
    })
    .join(" · ");
}
