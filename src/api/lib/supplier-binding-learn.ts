// ---------------------------------------------------------------------------
// supplier-binding-learn.ts — remember what a human already worked out.
//
// Owner 2026-08-04: "为什么要手动 pick 呢？… 包括之前的记录，你也可以看的，它有
// 记录的."
//
// The records existed and were being thrown away. `supplier_material_bindings`
// had exactly ONE writer — the supplier-materials maintenance page — so when an
// operator resolved a scanned line to an internal code and created the PI or
// GRN, that decision went nowhere. The same supplier document next month
// presented the same line, unrecognised, and was picked by hand again.
//
// So: when a document is created from lines that already carry BOTH the
// supplier's own wording and a resolved internal code, record the pairing. The
// next scan resolves it automatically.
//
// Deliberately conservative:
//   • never overwrite an existing binding's commercial terms — price, lead
//     time and MOQ are negotiated data, not something a scan may rewrite;
//   • only FILL IN a blank supplierSku / supplierDescription on an existing
//     row, so a binding gains the second lookup key without losing the first;
//   • a line missing either half teaches nothing and is skipped;
//   • never a price: that comes only from a confirmed invoice
//     (supplier-invoice-price.ts), so a row made here shows no price yet;
//   • a pair that contradicts one already known is not learned: a supplier
//     code that names another of our items, or that this document itself uses
//     for two items. The caller writes what WAS learned into its change log,
//     and a row made here carries the document's number in `made_from`;
//   • every failure is swallowed. Learning is a side benefit of creating a
//     document — it must never be the reason a receipt or an invoice fails.
// ---------------------------------------------------------------------------
import { supplierCodeOf } from "../../lib/supplier-material-candidates";
import { freshReads } from "./db-reads";
import { bindingIdFor, codeKey, codeKeySql, ensureSupplierPriceColumns } from "./supplier-invoice-price";

export interface LearnableLine {
  /** Our internal material code, once the operator (or a match) resolved it. */
  materialCode?: string | null;
  /** The supplier's own code for it, when their paperwork carries one. */
  supplierSku?: string | null;
  /** The supplier's own wording — the only key some suppliers ever give us. */
  supplierDescription?: string | null;
  /**
   * False when the internal code came from the scanner's weakest tier — text
   * matched against the whole catalogue, with no PO line and no history with
   * this supplier to corroborate it.
   *
   * Such a line may fill the field, because the operator sees it and can
   * correct it. It may NOT teach a binding: a binding resolves silently on
   * every future document and is no longer flagged as a guess, so learning a
   * wrong one converts a visible, correctable mistake into an invisible,
   * permanent one. Defaults to true — anything a human picked, a PO line
   * confirmed, or this supplier has delivered before is fair to learn.
   */
  learnable?: boolean;
}

export type Learned = { item: string; supplierCode: string; supplierWording: string };

export interface LearnResult {
  created: number;
  enriched: number;
  skipped: number;
  /** What was remembered, for the caller's change log. */
  learned: Learned[];
}

type MaterialRow = { itemCode: string; description: string | null };
type BindingRow = {
  id: string;
  supplierId: string;
  materialCode: string;
  supplierSku: string | null;
  supplierDescription: string | null;
};

const word = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ").toUpperCase();
const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

/**
 * Record supplier → material pairings the document just proved.
 *
 * One trip to read and, only when there is something new, one to write.
 * Never throws.
 */
export async function learnSupplierBindings(
  db: D1Database,
  supplierId: string,
  lines: readonly LearnableLine[],
  from: { orgId: string; document: string },
): Promise<LearnResult> {
  const out: LearnResult = { created: 0, enriched: 0, skipped: 0, learned: [] };
  if (!supplierId || lines.length === 0) return out;

  // One entry per material — a document may bill the same code twice.
  const byCode = new Map<string, { code: string; sku: string; desc: string }>();
  // Which items each supplier code and wording stands for in THIS document,
  // guesses included: a code printed on two items identifies neither.
  const itemsOf = new Map<string, Set<string>>();
  const alsoFor = (kind: string, value: string, item: string) => {
    if (value) itemsOf.set(kind + value, (itemsOf.get(kind + value) ?? new Set()).add(item));
  };
  for (const l of lines) {
    const code = (l.materialCode ?? "").trim();
    // A running line number is not a supplier's code.
    const sku = supplierCodeOf(l.supplierSku);
    const desc = (l.supplierDescription ?? "").trim();
    if (code) {
      alsoFor("sku ", codeKey(sku), codeKey(code));
      alsoFor("wording ", word(desc), codeKey(code));
    }
    // Teaching needs BOTH halves: what we call it, and what they call it.
    // An uncorroborated match may fill a field but may not become a binding.
    if (!code || (!sku && !desc) || l.learnable === false) {
      out.skipped++;
      continue;
    }
    const known = byCode.get(codeKey(code));
    if (known) {
      known.sku ||= sku;
      known.desc ||= desc;
    } else byCode.set(codeKey(code), { code, sku, desc });
  }
  if (byCode.size === 0) return out;

  try {
    await ensureSupplierPriceColumns(db);
    const wanted = [...byCode.values()];
    const skus = [...new Set(wanted.map((w) => codeKey(w.sku)).filter(Boolean))];
    const codes = [...new Set([...byCode.keys(), ...skus])];
    const wordings = [...new Set(wanted.map((w) => word(w.desc)).filter(Boolean))];
    const fresh = freshReads(db);
    const [materials, bindings] = await Promise.all([
      // The code must name a material that actually exists and is active.
      //
      // A binding whose materialCode matches nothing is worse than no binding:
      // it disappears from every candidate set AND from the Internal Code
      // dropdown, while the Supplier SKU dropdown keeps listing it — so the
      // operator sees the code in one place and cannot use it in the other,
      // with nothing explaining why. Prod had 7 such rows from hand entry
      // (truncated codes, code/description swapped, a product code used as a
      // material). Without this check, learning would quietly copy each one
      // onto every future document that carried it.
      fresh
        .prepare(
          `SELECT r.itemCode AS "itemCode", r.description AS "description" FROM raw_materials r
            WHERE r.isActive = 1 AND (${codeKeySql("r.itemCode")} IN (${marks(codes.length)})${wordings.length ? ` OR UPPER(TRIM(r.description)) IN (${marks(wordings.length)})` : ""})`,
        )
        .bind(...codes, ...wordings)
        .all<MaterialRow>()
        .then((r) => r.results ?? []),
      fresh
        .prepare(
          `SELECT b.id AS "id", b.supplierId AS "supplierId", b.materialCode AS "materialCode",
                  b.supplierSku AS "supplierSku", b.supplierDescription AS "supplierDescription"
             FROM supplier_material_bindings b
            WHERE b.supplierId = ?${skus.length ? ` OR ${codeKeySql("b.supplierSku")} IN (${marks(skus.length)})` : ""}`,
        )
        .bind(supplierId, ...skus)
        .all<BindingRow>()
        .then((r) => r.results ?? []),
    ]);

    const writes: { stmt: D1PreparedStatement; what: Learned; made: boolean }[] = [];
    for (const [key, w] of byCode) {
      const fits = materials.filter((m) => codeKey(m.itemCode) === key);
      const material = fits.find((m) => word(m.itemCode) === word(w.code)) ?? (fits.length === 1 ? fits[0] : undefined);
      const skuKey = codeKey(w.sku);
      const skuTaken =
        !!skuKey &&
        ((itemsOf.get(`sku ${skuKey}`)?.size ?? 0) > 1 ||
          // The receipt screen looks a code up as one of ours first, then as any supplier's.
          (skuKey !== key && materials.some((m) => codeKey(m.itemCode) === skuKey)) ||
          bindings.some((b) => codeKey(b.supplierSku) === skuKey && codeKey(b.materialCode) !== key));
      if (!material || skuTaken) {
        out.skipped++;
        continue;
      }
      const wording = word(w.desc);
      const wordingKnown =
        !wording ||
        // Our own name for an item says nothing about the supplier's.
        codeKey(w.desc) === key ||
        materials.some((m) => word(m.description) === wording) ||
        (itemsOf.get(`wording ${wording}`)?.size ?? 0) > 1 ||
        bindings.some((b) => b.supplierId === supplierId && word(b.supplierDescription) === wording && codeKey(b.materialCode) !== key);
      const desc = wordingKnown ? "" : w.desc;
      const own = bindings.filter((b) => b.supplierId === supplierId && codeKey(b.materialCode) === key);
      const existing = own[0];
      if (existing) {
        // Fill in a missing lookup key WITHOUT touching commercial terms.
        const newSku = !(existing.supplierSku ?? "").trim() && !own.some((b) => codeKey(b.supplierSku) === skuKey) ? w.sku : "";
        const newDesc = !(existing.supplierDescription ?? "").trim() ? desc : "";
        if (!newSku && !newDesc) {
          out.skipped++;
          continue;
        }
        writes.push({
          made: false,
          what: { item: existing.materialCode, supplierCode: newSku, supplierWording: newDesc },
          // Only what is still blank: a person may have typed it in the meantime.
          stmt: db
            .prepare(
              `UPDATE supplier_material_bindings
                  SET supplierSku = CASE WHEN TRIM(COALESCE(supplierSku, '')) = '' THEN ? ELSE supplierSku END,
                      supplierDescription = CASE WHEN TRIM(COALESCE(supplierDescription, '')) = '' THEN ? ELSE supplierDescription END
                WHERE id = ?`,
            )
            .bind(newSku, newDesc, existing.id),
        });
        continue;
      }
      if (!w.sku && !desc) {
        out.skipped++;
        continue;
      }
      const code = material.itemCode;
      writes.push({
        made: true,
        what: { item: code, supplierCode: w.sku, supplierWording: desc },
        // Price, lead time and minimum order 0 = never given (BUG-2026-08-13-154).
        stmt: db
          .prepare(
            `INSERT INTO supplier_material_bindings
               (id, orgId, supplierId, materialCode, materialName, supplierSku, supplierDescription,
                unitPrice, currency, leadTimeDays, moq, isMainSupplier, made_from)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'MYR', 0, 0, 0, ?)
             ON CONFLICT DO NOTHING`,
          )
          .bind(await bindingIdFor(from.orgId, supplierId, code), from.orgId, supplierId, code, (material.description ?? "").trim() || code, w.sku, desc, from.document),
      });
    }
    if (writes.length === 0) return out;
    const res = await db.batch(writes.map((w) => w.stmt));
    writes.forEach((w, i) => {
      if (!(Number(res[i]?.meta?.changes ?? 0) > 0)) out.skipped++;
      else {
        out.learned.push(w.what);
        if (w.made) out.created++;
        else out.enriched++;
      }
    });
  } catch (err) {
    // A binding that fails to save costs one future auto-match. A document
    // that fails to save costs the operator their work — so never let the
    // former become the latter.
    console.warn(`[supplier-binding-learn] ${from.document}:`, err instanceof Error ? err.message : err);
    out.skipped += byCode.size;
  }
  return out;
}
