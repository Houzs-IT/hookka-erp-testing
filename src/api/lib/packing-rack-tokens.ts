// ---------------------------------------------------------------------------
// packing-rack-tokens.ts — resolve (poNo, pieceName) pairs to their ONE PACKING
// job card and that card's public rack qr_token. Used by
// POST /api/production-orders/packing-rack-tokens (the page's print: mints a
// missing token) and its GET twin (the AI connector: never mints).
// ---------------------------------------------------------------------------
import { ensureJobCardQrTokenColumn, newJobCardQrToken } from "./jobcard-qr-token";
import { pickPackingCard } from "./packing-card-resolve";
import { marks, tuples } from "./sql-values";

/**
 * Resolve each wanted (poNo, pieceName) to its ONE PACKING job card and that
 * card's qr_token, writing into `tokens` / `cardIds` as it goes (so a failure
 * part-way still leaves what resolved). `mint` = create a missing token (the
 * print path); without it only tokens that already exist are returned.
 */
export async function resolvePackingRackTokens(
  db: D1Database,
  wanted: Map<string, { poNo: string; pieceName: string }>,
  mint: boolean,
  tokens: Record<string, string>,
  cardIds: Record<string, string>,
): Promise<void> {
  if (mint) await ensureJobCardQrTokenColumn(db);
  // Batched lookups. This was a serial per-(poNo,pieceName) loop — ~6 DB
  // round-trips each (PO → PACKING cards → mint × N) — so a handful of
  // stickers fired dozens of sequential calls and stalled the FG-sticker
  // preview/print. Now: ONE query for every PO, ONE for every PACKING card,
  // then the UNIQUE tokens together. Output is byte-identical to the
  // old loop (same pickPackingCard narrowing, same FIX 3 per-wipLabel keys,
  // same FIX 4 null-token guard).
  const poNos = [...new Set([...wanted.values()].map((w) => w.poNo))];
  if (poNos.length > 0) {
    const poPh = poNos.map(() => "?").join(",");
    const posRes = await db.prepare(
      `SELECT id, poNo FROM production_orders WHERE poNo IN (${poPh}) OR id IN (${poPh})`,
    )
      .bind(...poNos, ...poNos)
      .all<{ id: string; poNo: string | null }>();
    // poNo (and, defensively, id) → production_order id.
    const poIdByKey = new Map<string, string>();
    const resolvedIds = new Set<string>();
    for (const po of posRes.results ?? []) {
      if (po.poNo) poIdByKey.set(po.poNo, po.id);
      poIdByKey.set(po.id, po.id);
      resolvedIds.add(po.id);
    }

    // ADDITIVE poNo-drift recovery (the mint-side twin of the worker.ts
    // scan-lookup fallback, ~line 481). FG-PACKING stickers carry ONLY po=
    // (no jc-id to fall back on), so if the printed poNo drifted from the
    // current production_orders.poNo (SO edited → pieces renumbered, a
    // trailing space, a case change) the exact match above misses → no card
    // → no /p/ token → the reprint keeps the /worker/scan fallback that
    // dead-ends at the LOGIN page on an external phone. Recover the misses in
    // TWO batched queries (never a per-poNo loop): (a) trim/case-insensitive
    // poNo, then (b) fg_units (sticker po = the unit's stored poNo →
    // fg_units.poId is the stable PO id). Only resolves a LIVE PO (purged PO →
    // honest miss → reprint), and never overrides an exact hit. BUG-2026-06-26.
    const unresolved = poNos.filter((p) => !poIdByKey.has(p));
    if (unresolved.length > 0) {
      try {
        const ph = unresolved.map(() => "?").join(",");
        const ciRes = await db.prepare(
          `SELECT id, poNo FROM production_orders WHERE LOWER(TRIM(poNo)) IN (${ph})`,
        )
          .bind(...unresolved.map((p) => p.trim().toLowerCase()))
          .all<{ id: string; poNo: string | null }>();
        const byNorm = new Map<string, string>();
        for (const po of ciRes.results ?? []) {
          if (po.poNo && !byNorm.has(po.poNo.trim().toLowerCase())) {
            byNorm.set(po.poNo.trim().toLowerCase(), po.id);
          }
        }
        for (const w of unresolved) {
          const id = byNorm.get(w.trim().toLowerCase());
          if (id) {
            poIdByKey.set(w, id);
            resolvedIds.add(id);
          }
        }
      } catch (e) {
        console.warn("[packing-rack-tokens] CI poNo fallback failed:", e);
      }
    }
    const stillUnresolved = poNos.filter((p) => !poIdByKey.has(p));
    if (stillUnresolved.length > 0) {
      try {
        const ph = stillUnresolved.map(() => "?").join(",");
        const fuRes = await db.prepare(
          `SELECT poNo, poId FROM fg_units WHERE poNo IN (${ph}) AND poId IS NOT NULL`,
        )
          .bind(...stillUnresolved)
          .all<{ poNo: string | null; poId: string | null }>();
        const fuByPoNo = new Map<string, string>();
        for (const u of fuRes.results ?? []) {
          if (u.poNo && u.poId && !fuByPoNo.has(u.poNo)) {
            fuByPoNo.set(u.poNo, u.poId);
          }
        }
        // Confirm each recovered poId still points at a LIVE production_order
        // (a purged PO → drop it → honest miss, same contract as worker.ts).
        const candidateIds = [...new Set(fuByPoNo.values())].filter(
          (id) => !resolvedIds.has(id),
        );
        if (candidateIds.length > 0) {
          const livePh = candidateIds.map(() => "?").join(",");
          const liveRes = await db.prepare(
            `SELECT id FROM production_orders WHERE id IN (${livePh})`,
          )
            .bind(...candidateIds)
            .all<{ id: string }>();
          const liveIds = new Set((liveRes.results ?? []).map((r) => r.id));
          for (const [poNo, poId] of fuByPoNo) {
            if (liveIds.has(poId)) {
              poIdByKey.set(poNo, poId);
              resolvedIds.add(poId);
            }
          }
        }
      } catch (e) {
        console.warn("[packing-rack-tokens] fg_units fallback failed:", e);
      }
    }

    const poIds = [...resolvedIds];
    // Every PACKING card for those POs in one query, grouped by PO.
    const cardsByPo = new Map<
      string,
      Array<{ id: string; wipLabel: string | null; status: string | null }>
    >();
    if (poIds.length > 0) {
      const cPh = poIds.map(() => "?").join(",");
      const cardsRes = await db.prepare(
        `SELECT id, productionOrderId, wipLabel, status FROM job_cards
           WHERE productionOrderId IN (${cPh}) AND departmentCode = 'PACKING'`,
      )
        .bind(...poIds)
        .all<{
          id: string;
          productionOrderId: string;
          wipLabel: string | null;
          status: string | null;
        }>();
      for (const card of cardsRes.results ?? []) {
        const arr = cardsByPo.get(card.productionOrderId) ?? [];
        arr.push({ id: card.id, wipLabel: card.wipLabel, status: card.status });
        cardsByPo.set(card.productionOrderId, arr);
      }
    }
    // Resolve every wanted key → the ONE card id it should mint (pickPackingCard),
    // plus the FIX 3 per-wipLabel keys for multi-card POs. Collect first, then
    // mint the UNIQUE card ids in parallel.
    const keyToCardId = new Map<string, string>();
    for (const [key, { poNo, pieceName }] of wanted) {
      const poId = poIdByKey.get(poNo);
      if (!poId) continue;
      const cards = cardsByPo.get(poId) ?? [];
      if (cards.length === 0) continue;
      const pick = pickPackingCard(cards, pieceName);
      if (pick) keyToCardId.set(key, pick.id);
      // FIX 3 — multi-card PO: also offer a token per wipLabel key.
      if (cards.length > 1) {
        for (const card of cards) {
          const label = (card.wipLabel ?? "").trim();
          if (!label) continue;
          const labelKey = `${poNo}|${label}`;
          if (!keyToCardId.has(labelKey)) keyToCardId.set(labelKey, card.id);
        }
      }
    }
    // A missing token is claimed for all cards in one statement and then read
    // back, so a token no card carries is never handed out (FIX 4). One by one
    // this was four questions a card: 35 s for a full Packing sheet.
    const uniqueCardIds = [...new Set(keyToCardId.values())];
    const tokenByCardId = new Map<string, string>();
    if (mint && uniqueCardIds.length > 0) {
      const fresh = [...uniqueCardIds].sort().map((id) => [id, newJobCardQrToken()]);
      await db
        .prepare(
          `UPDATE job_cards SET qr_token = v.column2 FROM (VALUES ${tuples(fresh)}) AS v
            WHERE job_cards.id = v.column1 AND (job_cards.qr_token IS NULL OR job_cards.qr_token = '')`,
        )
        .bind(...fresh.flat())
        .run();
    }
    if (uniqueCardIds.length > 0) {
      // Read-only: only tokens a print already minted; a missing column or
      // an unminted card leaves that sticker on the /worker/scan fallback.
      try {
        const existing = await db
          .prepare(`SELECT id, qr_token FROM job_cards WHERE id IN (${marks(uniqueCardIds)})`)
          .bind(...uniqueCardIds)
          .all<{ id: string; qr_token: string | null }>();
        for (const r of existing.results ?? []) {
          if (r.qr_token) tokenByCardId.set(r.id, r.qr_token);
        }
      } catch (e) {
        console.warn("[packing-rack-tokens] read of existing tokens failed:", e);
      }
    }
    for (const [key, cid] of keyToCardId) {
      cardIds[key] = cid;
      const t = tokenByCardId.get(cid);
      if (t) tokens[key] = t;
    }
  }
}

/** The de-duplicated (poNo, pieceName) pairs of a packing-rack-tokens request. */
export function packingRackWanted(rawItems: Array<{ poNo?: unknown; pieceName?: unknown }>): Map<string, { poNo: string; pieceName: string }> {
  // De-dup the (poNo, pieceName) pairs — many physical pieces of one PO share a
  // pieceName and resolve to the same card; resolve + mint once each.
  const wanted = new Map<string, { poNo: string; pieceName: string }>();
  for (const it of rawItems) {
    const poNo = typeof it?.poNo === "string" ? it.poNo.trim() : "";
    const pieceName =
      typeof it?.pieceName === "string" ? it.pieceName.trim() : "";
    if (!poNo) continue;
    wanted.set(`${poNo}|${pieceName}`, { poNo, pieceName });
  }
  return wanted;
}
