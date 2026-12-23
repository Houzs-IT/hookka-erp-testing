// Reads the BOMs and prices wip-cost.ts needs, once per request, and costs any
// number of finished cards from them. No query per card.
import { loadBomResolveCache, computeRequiredLines, type ProductionOrderRow } from "./po-cost-cascade";
import { computeExpectedJcs, type ProductionOrderRow as JobCardOrder } from "./expected-job-cards";
import { memoReadDb } from "./mrp-plan";
import { loadBindingsInEffect, priceByMaterial } from "./material-prices";
import {
  cardsOnHand,
  fabCutSetCost,
  isMergedFabCut,
  pieceCost,
  stockCost,
  type PieceCost,
  type ProductSpec,
  type StockCost,
} from "./wip-cost";

export type CostOrder = {
  id: string;
  productId: string | null;
  productCode: string | null;
  itemCategory: string | null;
  sizeCode: string | null;
  sizeLabel: string | null;
  fabricCode: string | null;
  quantity: number;
  gapInches: number | null;
  divanHeightInches: number | null;
  legHeightInches: number | null;
  companySOId: string | null;
};

type CostCard = {
  departmentCode: string | null;
  wipKey: string | null;
};

/** A finished card, its order, and the pieces it made. */
export type FinishedCard = { card: CostCard; po: CostOrder; completedDate: string; quantity: number };

export async function loadStockCoster(
  db: D1Database,
  orders: Iterable<CostOrder>,
): Promise<(made: readonly FinishedCard[], stockQty: number) => Promise<StockCost>> {
  const [cache, bindings, tplRes] = await Promise.all([
    loadBomResolveCache(db),
    loadBindingsInEffect(db),
    db
      .prepare(
        `SELECT productCode AS "productCode", l1Processes AS "l1Processes", baseModel AS "baseModel"
           FROM bom_templates WHERE versionStatus = 'ACTIVE' ORDER BY effectiveFrom DESC`,
      )
      .all<{ productCode: string | null; l1Processes: string | null; baseModel: string | null }>(),
  ]);
  const prices = priceByMaterial(bindings);
  const tpls = new Map<string, { l1Processes: string | null; baseModel: string | null }>();
  for (const t of tplRes.results ?? []) {
    if (t.productCode && !tpls.has(t.productCode)) tpls.set(t.productCode, t);
  }
  const memoDb = memoReadDb(db);

  // Two orders with the same product and variants cost the same per piece.
  const specs = new Map<string, Promise<ProductSpec>>();
  const specOf = (o: CostOrder): Promise<ProductSpec> => {
    const key = JSON.stringify([
      o.productId, o.productCode, o.itemCategory, o.sizeCode, o.sizeLabel, o.fabricCode,
      o.gapInches, o.divanHeightInches, o.legHeightInches,
    ]);
    const hit = specs.get(key);
    if (hit) return hit;
    const made = buildSpec(o);
    specs.set(key, made);
    return made;
  };

  const buildSpec = async (o: CostOrder): Promise<ProductSpec> => {
    const code = o.productCode ?? "";
    const tpl = tpls.get(code);
    // A product without a BOM has the all-department stand-in chain and no
    // minutes: that is an unknown cost, not a free piece.
    if (!tpl) return { steps: [], lines: [] };
    const one = { ...o, quantity: 1 };
    const steps = computeExpectedJcs(one as unknown as JobCardOrder, {
      wipComponents: cache.templatesByProductCode.get(code)?.wipComponents ?? null,
      l1Processes: tpl.l1Processes,
      baseModel: tpl.baseModel,
    }).map((s) => ({ ...s, pieces: s.wipQty }));
    const required = await computeRequiredLines(memoDb, one as unknown as ProductionOrderRow, { cache });
    const lines = required.map((l) => {
      const price = l.rm ? prices.get(l.rm.itemCode.trim().toUpperCase()) : undefined;
      return {
        wipKey: l.wipKey,
        deptCode: l.consumeDept,
        name: l.rm?.itemCode || l.name || l.code,
        amountSen: price === undefined ? null : l.required * price,
      };
    });
    return { steps, lines };
  };

  // Orders of one sofa SO with the same model and fabric share a Fab Cut card.
  const sofaSets = new Map<string, CostOrder[]>();
  for (const o of orders) {
    if (o.itemCategory !== "SOFA") continue;
    const model = tpls.get(o.productCode ?? "")?.baseModel || o.productCode;
    const key = `${o.companySOId}::${model}::${o.fabricCode ?? ""}::FAB_CUT`;
    sofaSets.set(key, [...(sofaSets.get(key) ?? []), o]);
  }

  const costCard = async (card: CostCard, order: CostOrder): Promise<PieceCost | null> => {
    if (!isMergedFabCut(card)) {
      return pieceCost(await specOf(order), card.wipKey ?? "", card.departmentCode ?? "");
    }
    const covered = sofaSets.get(card.wipKey ?? "") ?? [order];
    return fabCutSetCost(
      await Promise.all(covered.map(async (o) => ({ spec: await specOf(o), quantity: Number(o.quantity) || 1 }))),
    );
  };

  return async (made, stockQty) => {
    const parts = await Promise.all(
      cardsOnHand(made, stockQty).map(async ({ card: m, qty }) => ({ cost: await costCard(m.card, m.po), qty })),
    );
    return stockCost(parts, stockQty);
  };
}
