// ---------------------------------------------------------------------------
// specials-config.ts — server-side read of the owner-editable special-order
// price list (kv_config.variants-config.specials), so the backend prices a
// scanned order exactly like the frontend prices a typed one.
//
// The frontend reads this same list via maintenanceConfig and applies it in
// calcPredefinedSurcharge (sales/create.tsx). Before BUG-2026-07-17-002 the
// backend never needed it — it just trusted whatever the client posted. Now it
// derives the surcharge when the client omits it (the scan paths), so it needs
// the same source of truth or the two would drift the moment the owner edits a
// price in Settings.
//
// Read pattern mirrors sofa-size-validation.ts (the existing precedent for
// reading variants-config inside a write path): missing row / malformed JSON /
// missing key all degrade to `null`, which makes the derivation fall back to
// the static catalog in src/lib/pricing-options.ts. Degrading is right here —
// a wedged config must never block order creation, and the static table is the
// same list the config was seeded from. A database that gave no answer is not
// a wedged config: see orStop.
// ---------------------------------------------------------------------------
import type { CfgSpecial } from "../../lib/special-order-surcharge";
import type { CfgHeight } from "../../lib/height-surcharge";
import { mergeVariantsConfig } from "../../lib/variants-config-merge";
import { isNoAnswer } from "./supabase-compat";

const KV_CONFIG_KEY = "variants-config";

/**
 * A price list that is missing or damaged must not block an order. A database
 * that gave no answer is different: the prices are there, and the order would
 * be stored with its options at nothing. Nothing is written yet, so it stops.
 */
class PricesUnread extends Error {
  constructor(cause: unknown) {
    super("The system is busy, so the option prices could not be read. Nothing was saved. Try again in a moment.", { cause });
  }
}
function orStop(err: unknown): void {
  if (err instanceof PricesUnread) throw err;
  if (isNoAnswer(err)) throw new PricesUnread(err);
}

/**
 * The variants-config blob that applies to an order: master merged with the
 * customer's own copy (`variants-config:<customerId>`) when one exists —
 * the SAME merge the Sales Order screen applies (mergeVariantsConfig).
 * BUG-2026-11-30-643: the server used to read master only, so a line that
 * omitted a surcharge (scan-PO path) billed the master price even for a
 * customer with its own Maintenance prices. null when neither row is readable.
 */
async function loadMergedVariantsConfig(
  db: DbLike,
  customerId?: string | null,
): Promise<Record<string, unknown> | null> {
  const read = async (key: string): Promise<Record<string, unknown> | null> => {
    try {
      const row = await db
        .prepare("SELECT value FROM kv_config WHERE key = ?")
        .bind(key)
        .first<{ value: string }>();
      if (!row?.value) return null;
      const v = JSON.parse(row.value) as unknown;
      return v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
    } catch (err) {
      orStop(err);
      return null;
    }
  };
  const master = await read(KV_CONFIG_KEY);
  const customer = customerId ? await read(`${KV_CONFIG_KEY}:${customerId}`) : null;
  return mergeVariantsConfig(master, customer);
}

type DbLike = {
  prepare: (sql: string) => {
    bind: (...args: unknown[]) => { first: <T>() => Promise<T | null> };
  };
};

/**
 * Load `variants-config.specials` (bedframe specials) — or, with
 * key "sofaSpecials", the SOFA list (BUG-2026-09-23-183: sofa lines were
 * priced against the bedframe list, so every sofa-only option derived 0).
 * Returns null when the config is absent/unreadable — callers then fall back
 * to the static catalog. Throws only when the database gave no answer.
 */
export async function loadSpecialsConfig(
  db: DbLike,
  key: "specials" | "sofaSpecials" = "specials",
  customerId?: string | null,
): Promise<CfgSpecial[] | null> {
  try {
    const cfg = await loadMergedVariantsConfig(db, customerId);
    if (!cfg) return null;
    const list = cfg[key];
    if (!Array.isArray(list)) return null;
    const out: CfgSpecial[] = [];
    for (const e of list) {
      if (!e || typeof e !== "object") continue;
      const { value, priceSen } = e as { value?: unknown; priceSen?: unknown };
      if (typeof value !== "string" || !value) continue;
      const p = Number(priceSen);
      if (!Number.isFinite(p)) continue;
      out.push({ value, priceSen: p });
    }
    return out.length > 0 ? out : null;
  } catch (err) {
    orStop(err);
    return null;
  }
}

/**
 * Load `variants-config.divanHeights` + `.legHeights` + `.sofaLegHeights` — the owner-editable
 * height price lists the typed form uses (selectDivan / selectLeg in
 * sales/create.tsx). The scan paths post a height with no price, so the write
 * path derives from these; see src/lib/height-surcharge.ts for the trust model.
 *
 * Unlike the specials list there is NO static fallback catalog for heights, so
 * an unreadable config degrades to nulls and the write path stores 0 —
 * i.e. exactly today's behaviour. A wedged config must never block order
 * creation, and under-charging is recoverable where a wrong charge is not.
 */
export async function loadHeightsConfig(
  db: DbLike,
  customerId?: string | null,
): Promise<{
  divanHeights: CfgHeight[] | null;
  legHeights: CfgHeight[] | null;
  /** SOFA leg list — the create page prices a sofa leg from this, never
   *  from the bedframe legHeights (BUG-2026-11-30-643). */
  sofaLegHeights: CfgHeight[] | null;
  totalHeights: CfgHeight[] | null;
}> {
  const empty = { divanHeights: null, legHeights: null, sofaLegHeights: null, totalHeights: null };
  try {
    const cfg = await loadMergedVariantsConfig(db, customerId);
    if (!cfg) return empty;
    const pick = (key: string): CfgHeight[] | null => {
      const raw = cfg[key];
      if (!Array.isArray(raw)) return null;
      const out: CfgHeight[] = [];
      for (const e of raw) {
        if (!e || typeof e !== "object") continue;
        const { value, priceSen } = e as { value?: unknown; priceSen?: unknown };
        if (typeof value !== "string" || !value) continue;
        const p = Number(priceSen);
        if (!Number.isFinite(p)) continue;
        out.push({ value, priceSen: p });
      }
      return out.length > 0 ? out : null;
    };
    return {
      divanHeights: pick("divanHeights"),
      legHeights: pick("legHeights"),
      sofaLegHeights: pick("sofaLegHeights"),
      totalHeights: pick("totalHeights"),
    };
  } catch (err) {
    orStop(err);
    return empty;
  }
}

/** Reads each customer's specials once: for a tool that goes through the orders of many. */
export function specialsByCustomer(db: DbLike, key: "specials" | "sofaSpecials" = "specials") {
  const read = new Map<string, Promise<CfgSpecial[] | null>>();
  return (customerId: string | null | undefined): Promise<CfgSpecial[] | null> => {
    const id = customerId ?? "";
    if (!read.has(id)) read.set(id, loadSpecialsConfig(db, key, id || null));
    return read.get(id)!;
  };
}
