// ---------------------------------------------------------------------------
// scan-party-resolve.ts — ONE resolver for a scanned customer PO's customer +
// delivery hub. Owner 2026-08-01: 「picker 显示什么，建出来就该是什么」.
//
// Why this exists
// ---------------
// scan-po-modal used to carry THREE separate copies of the same tolerant match:
// the create path (the only one that persisted), the customer <select>, and a
// hub reverse-lookup. The customer picker's result lived in a render-local
// `matchId` that was never written back to state, so `po.customerId` stayed
// null even while the dropdown displayed the right company.
//
// The hub picker was the ONLY consumer reading raw `po.customerId`. It saw
// null → "this customer has no hubs" → the <select> never rendered → it fell
// back to a plain text badge showing the OCR'd hub name. `deliveryHubId` was
// therefore never set and every scanned Houzs SO was created hub-less while
// the preview looked entirely correct (9 SOs in one batch, 2026-08-01).
//
// Routing the pickers, the pre-create hub gate and the create payload through
// this one function makes "what you see" and "what gets created" the same
// value by construction, rather than three code paths that happen to agree.
//
// Precedence, for both fields: an EXPLICIT operator pick always wins — the
// resolver checks the incoming id first and returns it untouched, so choosing
// a customer / hub by hand is never overridden on the next render.
//
// Pure + dependency-free so it's unit-tested (scan-party-resolve.test.mjs) and
// reusable from the backend (scan-po validateAndEnrichPO) later.
// ---------------------------------------------------------------------------
import { matchByCompanyName, normalizeCompanyName } from "./company-name-match";
import { bestMatch } from "./party-fuzzy-match";

/** Resolve a scanned name against a taught alias map (normalised key). */
function resolveAlias(
  aliasMap: Record<string, string> | null | undefined,
  rawName: string | null | undefined,
): string | null {
  if (!aliasMap) return null;
  const key = normalizeCompanyName(rawName);
  return key ? (aliasMap[key] ?? null) : null;
}

export type CatalogHub = { id: string; shortName: string; state: string | null };

export type CatalogCustomer = {
  id: string;
  name: string;
  hubs: CatalogHub[];
};

export type ScannedParty = {
  customerId?: string | null;
  customerName?: string | null;
  /** Hub name as OCR read it off the document, e.g. "Houzs KL". */
  deliveryHub?: string | null;
  deliveryHubId?: string | null;
};

export type ResolvedParty = {
  customerId: string | null;
  /** The resolved customer's hubs; empty when no customer resolved. */
  hubs: CatalogHub[];
  hubId: string | null;
};

/**
 * Uppercase + strip every non-alphanumeric.
 * "Houzs KL" / "houzs-kl" / "HOUZS  KL" → "HOUZSKL".
 *
 * Deliberately NOT normalizeCompanyName: a hub short name is our own label,
 * not a legal entity — it has no Sdn Bhd suffix to strip, and stripping trade
 * words could collide two real hubs.
 */
export function normalizeHubName(s: string | null | undefined): string {
  return (s ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "");
}

// Words printed around a hub name that are not part of it (HK-0214: 2990 Home
// prints "PG WAREHOUSE" for its hub "2990 PG").
const HUB_FILLER_WORDS = new Set(["WAREHOUSE", "WH", "HUB", "STORE", "BRANCH"]);
const hubWords = (s: string | null | undefined): string[] =>
  (s ?? "").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);

/**
 * The one hub of `hubs` that the hub name printed on a PO names, or null.
 * An exact name (ignoring case, spaces, punctuation) wins. Otherwise every
 * printed word, filler words left out, must be a word of exactly one hub:
 * "PG WAREHOUSE" → "2990 PG", "PG" → "Houzs PG". Two hits → null.
 */
export function matchHubByName<H extends { shortName: string }>(
  hubs: readonly H[],
  printed: string | null | undefined,
): H | null {
  const target = normalizeHubName(printed);
  if (!target) return null;
  const exact = hubs.filter((h) => normalizeHubName(h.shortName) === target);
  if (exact.length > 0) return exact.length === 1 ? exact[0] : null;
  const all = hubWords(printed);
  const core = all.filter((w) => !HUB_FILLER_WORDS.has(w));
  // Only filler printed ("WAREHOUSE"): match it as a word, for a hub named "X WAREHOUSE".
  const words = core.length > 0 ? core : all;
  const hits = hubs.filter((h) => {
    const own = new Set(hubWords(h.shortName));
    return words.every((w) => own.has(w));
  });
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Resolve the catalog customer and delivery hub for one scanned PO.
 *
 * Customer: explicit id → tolerant legal-name match (ignores Sdn Bhd) → the
 * unique customer that owns a hub with the name printed on the PO.
 * Hub: explicit id → the PO's hub name matched against that customer's hubs.
 *
 * Both lookups are unique-guarded: an ambiguous match resolves to null so the
 * operator picks manually, never a silent wrong company.
 */
export function resolveScanParty(
  customers: readonly CatalogCustomer[] | null | undefined,
  po: ScannedParty,
  /** Taught aliases: normalised OCR name → customerId. Checked FIRST. */
  aliasMap?: Record<string, string> | null,
): ResolvedParty {
  let customerId = po.customerId ?? null;
  if (!customerId && customers && customers.length > 0) {
    // 0) A human already told us who this letterhead is. Outranks every
    //    heuristic — it is the only signal that survives a typo in the master
    //    record or a name OCR reads differently every time.
    const taughtId = resolveAlias(aliasMap, po.customerName);
    let hit = taughtId
      ? (customers.find((c) => c.id === taughtId) ?? null)
      : null;
    if (!hit) hit = matchByCompanyName(customers, po.customerName ?? "");
    if (!hit && po.deliveryHub) {
      const target = normalizeHubName(po.deliveryHub);
      if (target) {
        const byHub = customers.filter((c) =>
          c.hubs.some((h) => normalizeHubName(h.shortName) === target),
        );
        if (byHub.length === 1) hit = byHub[0];
      }
    }
    // 3) Still nothing — rank by edit distance and take the clear winner, so a
    //    typo in the master record (or an OCR misread) no longer dead-ends.
    //    bestMatch refuses a near-tie, leaving genuine ambiguity to the operator.
    if (!hit) hit = bestMatch(customers, po.customerName)?.party ?? null;
    if (hit) customerId = hit.id;
  }

  const hubs = customerId
    ? (customers?.find((c) => c.id === customerId)?.hubs ?? [])
    : [];

  let hubId = po.deliveryHubId ?? null;
  if (!hubId) hubId = matchHubByName(hubs, po.deliveryHub)?.id ?? null;
  if (!hubId && !po.deliveryHub?.trim() && hubs.length === 1) hubId = hubs[0].id;

  return { customerId, hubs, hubId };
}
