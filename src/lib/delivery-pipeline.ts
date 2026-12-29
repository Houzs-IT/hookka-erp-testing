// Single source of truth for the Delivery page's Planning / Pending Delivery
// classification. The dashboard's "Pending Delivery" card and the Delivery
// page MUST show the same number, so both import these predicates instead of
// each re-deriving the gate (the dashboard previously replicated it off the
// raw job_cards table and drifted to RM 25,218 vs the page's RM 50,793).

import { parseRepairScope } from "./repair-scope";
import { aggregateRacksFromPackingCards } from "./rack-format";

export type PipelineJobCard = {
  departmentCode: string;
  status: string;
  completedDate?: string | null;
  wipType?: string;
};

export type PipelinePO = {
  id: string;
  status: string;
  consignmentOrderId?: string;
  // 0236 — TRUE when this PO was BUILT for stock. It stays true for life: it
  // records how the piece came into the world, not who owns it now.
  isStock?: boolean;
  // 0237 — the stock order it was built under. Ownership has moved to a real
  // customer exactly when salesOrderId no longer equals this. See
  // poReadyForDelivery.
  stockOriginSoId?: string | null;
  salesOrderId?: string | null;
  itemCategory?: string;
  // Read by isPillow: pillows skip the PACKING wait.
  productCode?: string;
  productName?: string;
  specialOrder?: string;
  // Service-order Repair Scope snapshot (0160, JSON string or null).
  // A CUSTOM scope can exclude UPHOLSTERY entirely — the readiness
  // fallback below keys on this field, never on card absence alone.
  repairScope?: string | null;
  jobCards?: PipelineJobCard[];
};

// Mirrors api/routes/fg-units.ts isHeadboardOnlySpecial — one rule shared
// across the codebase so the planning/ready filters stay in sync with the
// backend cascade.
export function isHbOnlySpecial(specialOrder: string | null | undefined): boolean {
  if (!specialOrder) return false;
  return specialOrder.toLowerCase().includes("headboard only");
}

// Drop DIVAN UPH JCs when the PO is a BEDFRAME + Headboard Only — matches
// filterJcsForCompletionGate in the backend production-orders route. Legacy
// HB-only POs carry stranded DIVAN job cards that will never complete;
// ignoring them lets the row qualify for Pending Delivery the moment the HB
// pieces are packed.
export function pickRelevantUphCards(po: PipelinePO): PipelineJobCard[] {
  const uph = (po.jobCards || []).filter(
    (j) => j.departmentCode === "UPHOLSTERY",
  );
  const isBf = (po.itemCategory || "").toUpperCase() === "BEDFRAME";
  if (!isBf || !isHbOnlySpecial(po.specialOrder)) return uph;
  return uph.filter((j) => (j.wipType || "").toUpperCase() !== "DIVAN");
}

// Repair-Scope fallback predicate (0160): TRUE only when the PO carries a
// stamped non-FULL scope that EXCLUDES UPHOLSTERY (only a CUSTOM scope can —
// every owner preset includes it). Keyed on the scope, never on UPH-card
// absence alone, so a normal full PO whose UPH cards merely haven't been
// created yet can NOT slip through the gates below.
function repairScopeExcludesUph(po: PipelinePO): boolean {
  const scope = parseRepairScope(po.repairScope ?? null);
  return scope !== null && !scope.depts.includes("UPHOLSTERY");
}

// Pillows only (owner 2026-11-20): a pillow is ready for a DO once every card
// before PACKING is done (FAB_CUT -> FAB_SEW -> FIBRE), because PACKING only
// wraps it. Other no-UPHOLSTERY products still wait for the PO to complete.
// There is no pillow category (pillows are ACCESSORY), so match the product.
export function isPillow(po: { productCode?: string | null; productName?: string | null }): boolean {
  return /PILLOW/i.test(`${po.productCode ?? ""} ${po.productName ?? ""}`);
}

// Every card before PACKING. Cards are inserted with the PO in one batch, so
// none can be missing here.
function cardsBeforePacking(po: PipelinePO): PipelineJobCard[] {
  return (po.jobCards || []).filter((j) => j.departmentCode !== "PACKING");
}

// Shared with the SO / CO READY_TO_SHIP cascade (production-orders/_helpers.ts).
export function cardsBeforePackingDone(
  cards: ReadonlyArray<{ departmentCode?: string | null; status: string }>,
): boolean {
  const pre = cards.filter((j) => j.departmentCode !== "PACKING");
  return pre.length > 0 && pre.every((j) => j.status === "COMPLETED" || j.status === "TRANSFERRED");
}

export function noUphRouteReady(po: PipelinePO): boolean {
  return cardsBeforePackingDone(po.jobCards || []);
}

// Planning: PO still in production — has upholstery cards and at least one
// is not yet done. Excludes CANCELLED/COMPLETED and CO-sourced POs.
// No UPHOLSTERY card: a pillow is in Planning while any card before PACKING is
// open; a scoped repair falls back to "any existing job card not yet done".
export function poInPlanning(po: PipelinePO): boolean {
  if (po.status === "COMPLETED" || po.status === "CANCELLED") return false;
  if (po.consignmentOrderId) return false;
  const uphCards = pickRelevantUphCards(po);
  if (uphCards.length === 0) {
    if (isPillow(po)) {
      return cardsBeforePacking(po).some((j) => j.status !== "COMPLETED" && j.status !== "TRANSFERRED");
    }
    if (!repairScopeExcludesUph(po)) return false;
    const jcs = po.jobCards || [];
    if (jcs.length === 0) return false;
    return jcs.some((j) => j.status !== "COMPLETED" && j.status !== "TRANSFERRED");
  }
  return uphCards.some((j) => j.status !== "COMPLETED" && j.status !== "TRANSFERRED");
}

// Pending Delivery: production complete (all upholstery cards done), not
// CANCELLED, not CO-sourced, and not already on a non-cancelled DO.
// No UPHOLSTERY card: a pillow is ready when every card before PACKING is
// COMPLETED/TRANSFERRED; anything else needs the PO COMPLETED, or a scoped
// repair with every card done (zero cards never qualifies).
export function poReadyForDelivery(po: PipelinePO, linkedPOIds: Set<string>): boolean {
  if (po.status === "CANCELLED") return false;
  // A held PO is paused work — it belongs in Outstanding, not Pending Delivery,
  // even if its upholstery cards happened to complete before it was put on hold.
  if (po.status === "ON_HOLD") return false;
  if (po.consignmentOrderId) return false;
  // An UNALLOCATED stock PO has no customer behind it — it is still booked
  // against the internal Factory Stock customer. Before this gate a finished
  // stock PO walked into Pending Delivery and could be picked onto a real
  // customer's delivery note, where the invoice then resolved back to a
  // placeholder at price zero.
  //
  // Allocation moves salesOrderId to the customer's order, and from that moment
  // the piece IS that order's piece — it flows through delivery, the
  // one-customer check and the invoice exactly like any other, with no special
  // case anywhere downstream. So the gate asks whether it still belongs to the
  // stock order, not whether it was born for stock.
  if (po.isStock && po.stockOriginSoId && po.salesOrderId === po.stockOriginSoId) {
    return false;
  }
  if (linkedPOIds.has(po.id)) return false;
  const uphCards = pickRelevantUphCards(po);
  if (uphCards.length === 0) {
    const jcs = po.jobCards || [];
    if (jcs.length === 0) return false;
    const allDone = jcs.every(
      (j) => j.status === "COMPLETED" || j.status === "TRANSFERRED",
    );
    // Products whose production route has NO upholstery step — ACCESSORY
    // pillows / cushions finish via FAB_CUT -> FAB_SEW -> PACKING and never
    // get an UPHOLSTERY job card. Without this branch they were COMPLETED yet
    // permanently stuck out of Pending Delivery (BUG-2026-06-20-001: 16 sofa-
    // pillow POs across 7 SOs un-shippable). The backend only flips a PO to
    // COMPLETED once every RELEVANT dept is done, so a sofa still mid-
    // production stays IN_PRODUCTION (its uncompleted upholstery cards keep it
    // out) — trusting the COMPLETED status here can't let a half-made sofa slip
    // through.
    if (po.status === "COMPLETED") return allDone;
    if (isPillow(po)) return noUphRouteReady(po);
    // Scoped repair that excludes upholstery (0160): ready when all cards done.
    if (repairScopeExcludesUph(po)) return allDone;
    return false;
  }
  return uphCards.every((j) => j.status === "COMPLETED" || j.status === "TRANSFERRED");
}

// Consignment mirror (CO-origin). The Consignment page classifies CO-origin
// POs exactly like Delivery does for SO-origin POs — same upholstery gate + the
// accessory/scoped no-UPHOLSTERY fallback. It had inlined the OLD, pre-accessory
// -fix predicate, so a COMPLETED pillow (ACCESSORY: FAB_CUT -> FAB_SEW ->
// PACKING, no UPHOLSTERY card) never reached the CN ready list — confirmed on
// prod: CO-2606-003-01 "LONG PILLOW", COMPLETED yet absent (BUG-2026-07-01-003,
// the CO twin of the DO-side BUG-2026-06-20-001). This reuses the IDENTICAL
// fallback poReadyForDelivery got. Kept as an explicit mirror (not a refactor of
// the live SO-origin predicate) so the delivery path is untouched; differs only
// by requiring a consignmentOrderId. Sofa behaviour is byte-identical to the old
// inline CN filter — only the no-UPHOLSTERY branch is new.
export function poReadyForConsignment(po: PipelinePO, linkedPOIds: Set<string>): boolean {
  if (po.status === "CANCELLED") return false;
  // Parity with poReadyForDelivery: a held PO is paused work — it belongs in
  // Outstanding, not the CN ready list, even if its cards happened to complete
  // before the hold. The inline CN filter this replaced lacked the guard, so a
  // held CO-PO could surface as ready-to-consign (DO side has excluded ON_HOLD
  // since the Pending-Delivery fix; CN had drifted).
  if (po.status === "ON_HOLD") return false;
  if (!po.consignmentOrderId) return false;
  if (linkedPOIds.has(po.id)) return false;
  const uphCards = pickRelevantUphCards(po);
  if (uphCards.length === 0) {
    const jcs = po.jobCards || [];
    if (jcs.length === 0) return false;
    const allDone = jcs.every(
      (j) => j.status === "COMPLETED" || j.status === "TRANSFERRED",
    );
    if (po.status === "COMPLETED") return allDone;
    if (isPillow(po)) return noUphRouteReady(po);
    // Scoped repair that excludes upholstery (0160): ready when all cards done.
    if (repairScopeExcludesUph(po)) return allDone;
    return false;
  }
  return uphCards.every((j) => j.status === "COMPLETED" || j.status === "TRANSFERRED");
}

// Consignment "Planning" mirror of poInPlanning (CO-origin). The CN page's
// Planning tab had hand-inlined the raw `departmentCode === "UPHOLSTERY"`
// filter + `uphCards.length === 0 -> drop`, so it (a) missed pickRelevantUphCards'
// HB-only DIVAN drop and (b) diverged from the shared predicate — the same
// copy-drift class that hid completed pillows from the ready list. This is the
// exact poInPlanning body with the origin guard inverted (requires a CO link).
// Common sofa/bedframe behaviour is unchanged.
export function poInPlanningConsignment(po: PipelinePO): boolean {
  if (po.status === "COMPLETED" || po.status === "CANCELLED") return false;
  if (!po.consignmentOrderId) return false; // SO-origin POs go to the Delivery page
  const uphCards = pickRelevantUphCards(po);
  if (uphCards.length === 0) {
    if (isPillow(po)) {
      return cardsBeforePacking(po).some((j) => j.status !== "COMPLETED" && j.status !== "TRANSFERRED");
    }
    if (!repairScopeExcludesUph(po)) return false;
    const jcs = po.jobCards || [];
    if (jcs.length === 0) return false;
    return jcs.some((j) => j.status !== "COMPLETED" && j.status !== "TRANSFERRED");
  }
  return uphCards.some((j) => j.status !== "COMPLETED" && j.status !== "TRANSFERRED");
}

// Set of PO IDs already carried on a non-cancelled, non-virtual DO. Built
// from the delivery_order_items array (DO stores only one representative
// salesOrderId, so SO-level matching misses siblings — BUG-2026-04-27).
export function buildLinkedPOIds(
  deliveryOrders: { id: string; status: string; items?: { productionOrderId?: string | null }[] }[],
): Set<string> {
  const linked = new Set<string>();
  for (const d of deliveryOrders) {
    if (d.status === "CANCELLED" || d.id.startsWith("virt-")) continue;
    for (const it of d.items || []) {
      if (it.productionOrderId) linked.add(it.productionOrderId);
    }
  }
  return linked;
}

// ---------------------------------------------------------------------------
// Shared Ready / Planning row builder (2026-07-13). Extracted VERBATIM from the
// Delivery page (src/pages/delivery/index.tsx mapPO + sibling tally) so the
// server can compute the SAME rows and stop shipping the ~1.2MB
// /api/production-orders?fields=minimal&include=jobCards to the client just to
// derive them. Both the FE and the /api/delivery-orders/ready-planning endpoint
// call this ONE function → the Ready/Planning lists are byte-identical by
// construction (same inputs, same code). See docs/PERF-DURABLE-ARCHITECTURE.md.
// ---------------------------------------------------------------------------
export type ReadyPlanningJobCard = PipelineJobCard & {
  wipLabel?: string;
  rackingNumber?: string;
};

export type ReadyPlanningPO = PipelinePO & {
  poNo: string;
  salesOrderId?: string;
  salesOrderNo?: string;
  companySOId?: string;
  customerPOId?: string;
  customerReference?: string;
  customerSO?: string;
  customerId?: string;
  customerName?: string;
  customerState?: string;
  productCode?: string;
  productName?: string;
  sizeLabel?: string;
  fabricCode?: string;
  quantity?: number;
  completedDate?: string | null;
  currentDepartment?: string;
  progress?: number;
  targetEndDate?: string;
  jobCards?: ReadyPlanningJobCard[];
};

export type ReadyPORow = {
  /** The piece is finished dead stock, not made for this order (set by the server). */
  fromDeadStock?: boolean;
  /** DOs already carrying other lines of this sales order (filled by the Delivery page, not by the pipeline). */
  soDos?: { doNo: string; status: string }[];
  id: string;
  poNo: string;
  salesOrderId: string;
  salesOrderNo: string;
  customerPOId: string;
  customerReference: string;
  customerSO: string;
  customerId: string;
  customerName: string;
  customerState: string;
  productCode: string;
  productName: string;
  itemCategory: string;
  sizeLabel: string;
  fabricCode: string;
  quantity: number;
  repairScope: string | null;
  valueSen: number;
  unitM3: number;
  completedDate: string | null;
  uphCompletedDate: string | null;
  packingCompletedDate: string | null;
  rackingNumber: string;
  hookkaExpectedDD: string;
  currentDepartment: string;
  progress: number;
  setTotalSiblings: number;
  setReadySiblings: number;
  setPendingItems?: string[];
  /** The row may go on a DO: its set is full, or it ships on its own. */
  setComplete: boolean;
};

type Count = { total: number; ready: number; pending: string[] };
export type SetFigure = Count & {
  /** The row may not go on a DO before the figure is full. */
  waits: boolean;
};
type SetPiece = PipelinePO & { poNo?: string };

/** The figure of each piece ("3/5"), for the list and for the server's check when a DO is made. */
export function setFigures(allPOs: readonly SetPiece[], linkedPOIds: Set<string>): (po: SetPiece) => SetFigure {
  const allUphDone = (po: SetPiece): boolean => {
    const uph = pickRelevantUphCards(po);
    if (uph.length === 0) return false;
    return uph.every(
      (j) => j.status === "COMPLETED" || j.status === "TRANSFERRED",
    );
  };
  const siblingsBySo = new Map<string, Count>();
  const pillowsBySo = new Map<string, Count>();
  // A sofa order goes out as one set, its accessories with it (owner 2026-12-29: "5/5"):
  // every piece counted here shows the set's count and waits for the whole set.
  const setMemberIds = new Set<string>();
  const sofaSoIds = new Set<string>();
  for (const po of allPOs) {
    if (po.status === "CANCELLED") continue;
    if (po.consignmentOrderId) continue;
    if (linkedPOIds.has(po.id)) continue;
    const uphCards = pickRelevantUphCards(po);
    // An accessory without an UPHOLSTERY card (pillow, cushion) is ready once Pending
    // Delivery lists it. One without any card is not made here: nothing to wait for.
    const accessory =
      uphCards.length === 0 &&
      (po.itemCategory || "").toUpperCase() === "ACCESSORY" &&
      (po.jobCards ?? []).length > 0;
    if (uphCards.length === 0 && !accessory) continue;
    const soId = po.salesOrderId || "";
    if (!soId) continue;
    setMemberIds.add(po.id);
    if ((po.itemCategory || "").toUpperCase() === "SOFA") sofaSoIds.add(soId);
    const done = accessory ? poReadyForDelivery(po, linkedPOIds) : allUphDone(po);
    for (const bySo of isPillow(po) ? [siblingsBySo, pillowsBySo] : [siblingsBySo]) {
      if (!bySo.has(soId)) bySo.set(soId, { total: 0, ready: 0, pending: [] });
      const slot = bySo.get(soId)!;
      slot.total += 1;
      if (done) slot.ready += 1;
      else slot.pending.push([po.poNo, po.productCode, po.productName].filter(Boolean).join(" · "));
    }
  }
  // The figure of a row, and whether the row must wait until it is full (owner 2026-12-29: no row without one).
  //   sofa and its accessories   the set
  //   pillows without a sofa     the order's pillows: they go in one box, so on one DO
  //   anything else              the order's pieces still here, for information: each ships on its own
  return (po: SetPiece): SetFigure => {
    const soId = po.salesOrderId || "";
    const category = (po.itemCategory || "").toUpperCase();
    const alone = { total: 1, ready: 1, pending: [], waits: false };
    if (!setMemberIds.has(po.id)) return alone;
    if (sofaSoIds.has(soId) && (category === "SOFA" || category === "ACCESSORY")) return { ...siblingsBySo.get(soId)!, waits: true };
    if (isPillow(po)) return { ...pillowsBySo.get(soId)!, waits: true };
    return { ...siblingsBySo.get(soId)!, waits: false };
  };
}

export type ReadyPlanningInputs = {
  allPOs: ReadyPlanningPO[];
  linkedPOIds: Set<string>;
  /** Production orders that are finished dead stock. */
  deadStockPOIds?: Set<string>;
  soMap: Map<
    string,
    { hookkaExpectedDD: string; companySOId: string; customerId: string }
  >;
  soRefMap: Map<
    string,
    { customerSO: string; reference: string; customerPO: string }
  >;
  poValMap: Map<string, number>;
  soPriceByProduct: Map<string, Map<string, number>>;
  productM3Map: Map<string, number>;
};

export function buildReadyPlanning(inputs: ReadyPlanningInputs): {
  ready: ReadyPORow[];
  planning: ReadyPORow[];
} {
  const {
    allPOs,
    linkedPOIds,
    soMap,
    soRefMap,
    poValMap,
    soPriceByProduct,
    productM3Map,
    deadStockPOIds,
  } = inputs;

  const figureOf = setFigures(allPOs, linkedPOIds);

  const mapPO = (po: ReadyPlanningPO): ReadyPORow => {
    const soInfo = soMap.get(po.salesOrderId || "");
    const sib = figureOf(po);
    const hbOnlyPacking =
      (po.itemCategory || "").toUpperCase() === "BEDFRAME" &&
      isHbOnlySpecial(po.specialOrder);
    const packingCards = (po.jobCards ?? []).filter(
      (j) =>
        j.departmentCode === "PACKING" &&
        (!hbOnlyPacking || (j.wipType || "").toUpperCase() !== "DIVAN"),
    );
    return {
      id: po.id,
      poNo: po.poNo,
      salesOrderId: po.salesOrderId || "",
      salesOrderNo:
        po.companySOId || soInfo?.companySOId || po.salesOrderNo || "",
      customerPOId: po.customerPOId || "",
      customerReference: po.customerReference || "",
      customerSO:
        po.customerSO || soRefMap.get(po.salesOrderId || "")?.customerSO || "",
      customerId: po.customerId || soInfo?.customerId || "",
      customerName: po.customerName || "",
      customerState: po.customerState || "",
      productCode: po.productCode || "",
      productName: po.productName || "",
      itemCategory: po.itemCategory || "",
      sizeLabel: po.sizeLabel || "",
      fabricCode: po.fabricCode || "",
      quantity: po.quantity || 0,
      repairScope: po.repairScope ?? null,
      valueSen:
        poValMap.get(po.id) ??
        (soPriceByProduct.get(po.salesOrderId || "")?.get(po.productCode || "") ??
          0) * (po.quantity || 0),
      unitM3: productM3Map.get(po.productCode || "") ?? 0,
      completedDate: po.completedDate || null,
      uphCompletedDate: (() => {
        const uphCards = pickRelevantUphCards(po);
        if (uphCards.length === 0) return null;
        const dates = uphCards
          .map((j) => j.completedDate)
          .filter((d): d is string => !!d);
        return dates.length > 0 ? dates.sort().reverse()[0] : null;
      })(),
      packingCompletedDate: (() => {
        if (packingCards.length === 0) return null;
        const allDone = packingCards.every(
          (j) => j.status === "COMPLETED" || j.status === "TRANSFERRED",
        );
        if (!allDone) return null;
        const dates = packingCards
          .map((j) => j.completedDate)
          .filter((d): d is string => !!d);
        return dates.length > 0 ? dates.sort().reverse()[0] : null;
      })(),
      rackingNumber: aggregateRacksFromPackingCards(packingCards),
      hookkaExpectedDD: soInfo?.hookkaExpectedDD || po.targetEndDate || "",
      currentDepartment: po.currentDepartment || "",
      progress: po.progress || 0,
      // What the set is still waiting for, shown when the badge is pointed at (owner 2026-12-21).
      setPendingItems: sib.pending,
      setTotalSiblings: sib.total,
      setReadySiblings: sib.ready,
      setComplete: !sib.waits || sib.ready === sib.total,
      ...(deadStockPOIds?.has(po.id) ? { fromDeadStock: true } : {}),
    };
  };

  const planning = allPOs.filter(poInPlanning).map(mapPO);
  const ready = allPOs
    .filter((po) => poReadyForDelivery(po, linkedPOIds))
    .map(mapPO);
  return { ready, planning };
}

// ---------------------------------------------------------------------------
// Consignment-note Ready / Planning row builder (2026-07-14). Extracted VERBATIM
// from the CN Note page (src/pages/consignment/note.tsx mapPO + the planning/ready
// filters) so the server can compute the SAME Planning + Pending-CN rows and stop
// shipping the ~1.2MB /api/production-orders?fields=minimal&include=jobCards to the
// client just to derive them. Both the FE and the
// /api/consignment-notes/ready-planning endpoint call this ONE function → the two
// lists are byte-identical by construction. Unlike the Delivery version these rows
// carry NO money field (CN amounts live on the CN records themselves), so this is
// a pure PO-listing derivation. See docs/PERF-DURABLE-ARCHITECTURE.md.
// ---------------------------------------------------------------------------
export type CnReadyPlanningPO = PipelinePO & {
  poNo: string;
  consignmentOrderId?: string;
  companyCOId?: string;
  customerId?: string;
  customerName?: string;
  customerState?: string;
  productCode?: string;
  productName?: string;
  sizeLabel?: string;
  fabricCode?: string;
  quantity?: number;
  completedDate?: string | null;
  rackingNumber?: string;
  hookkaExpectedDD?: string;
  currentDepartment?: string;
  progress?: number;
  targetEndDate?: string;
  jobCards?: ReadyPlanningJobCard[];
};

export type CnReadyPORow = {
  id: string;
  poNo: string;
  consignmentOrderId: string;
  consignmentOrderNo: string;
  customerId: string;
  customerName: string;
  customerState: string;
  productCode: string;
  productName: string;
  itemCategory: string;
  sizeLabel: string;
  fabricCode: string;
  quantity: number;
  unitM3: number;
  completedDate: string | null;
  uphCompletedDate: string | null;
  rackingNumber: string;
  hookkaExpectedDD: string;
  currentDepartment: string;
  progress: number;
};

export type CnReadyPlanningInputs = {
  allPOs: CnReadyPlanningPO[];
  // consignmentOrderId → CO join fields (hookkaExpectedDD / companyCOId / customerId)
  coMap: Map<
    string,
    { hookkaExpectedDD: string; companyCOId: string; customerId: string }
  >;
  // PO ids already carried on a non-cancelled CN (dedup) — from /linked-po-ids.
  cnLinkedPOIds: Set<string>;
  // Legacy fallback: customers with an ACTIVE/PARTIALLY_SOLD CN whose items carry
  // no productionOrderId (pre-0066). Their POs hide from Pending-CN by customer.
  cnLinkedCustomersLegacy: Set<string>;
  productM3Map: Map<string, number>;
};

export function buildCnReadyPlanning(inputs: CnReadyPlanningInputs): {
  planning: CnReadyPORow[];
  ready: CnReadyPORow[];
} {
  const { allPOs, coMap, cnLinkedPOIds, cnLinkedCustomersLegacy, productM3Map } =
    inputs;

  const mapPO = (po: CnReadyPlanningPO): CnReadyPORow => {
    const coInfo = coMap.get(po.consignmentOrderId || "");
    return {
      id: po.id,
      poNo: po.poNo,
      consignmentOrderId: po.consignmentOrderId || "",
      consignmentOrderNo: po.companyCOId || coInfo?.companyCOId || "",
      customerId: po.customerId || coInfo?.customerId || "",
      customerName: po.customerName || "",
      customerState: po.customerState || "",
      productCode: po.productCode || "",
      productName: po.productName || "",
      itemCategory: po.itemCategory || "",
      sizeLabel: po.sizeLabel || "",
      fabricCode: po.fabricCode || "",
      quantity: po.quantity || 0,
      unitM3: productM3Map.get(po.productCode || "") ?? 0,
      completedDate: po.completedDate || null,
      uphCompletedDate: (() => {
        const uphCards = (po.jobCards || []).filter(
          (j) => j.departmentCode === "UPHOLSTERY",
        );
        if (uphCards.length === 0) return null;
        const dates = uphCards
          .map((j) => j.completedDate)
          .filter((d): d is string => !!d);
        return dates.length > 0 ? dates.sort().reverse()[0] : null;
      })(),
      rackingNumber: po.rackingNumber || "",
      hookkaExpectedDD: coInfo?.hookkaExpectedDD || po.targetEndDate || "",
      currentDepartment: po.currentDepartment || "",
      progress: po.progress || 0,
    };
  };

  const planning = allPOs.filter(poInPlanningConsignment).map(mapPO);
  const ready = allPOs
    .filter((po) => poReadyForConsignment(po, cnLinkedPOIds))
    .filter((po) => !cnLinkedCustomersLegacy.has(po.customerId || ""))
    .map(mapPO);
  return { planning, ready };
}

// HK-0153: the Pending Delivery grid lets an incomplete-set row be ticked, but
// the page drops it before Create DO. This line tells the user why.
export function incompleteSetHint(
  rows: Pick<ReadyPORow, "salesOrderNo" | "setReadySiblings" | "setTotalSiblings" | "setComplete">[],
): string {
  const bySo = new Map<string, string>();
  for (const r of rows) {
    if (r.setComplete || bySo.has(r.salesOrderNo)) continue;
    bySo.set(r.salesOrderNo, `${r.salesOrderNo} (${r.setReadySiblings}/${r.setTotalSiblings} ready)`);
  }
  if (bySo.size === 0) return "";
  return `Waiting for the full set: ${[...bySo.values()].join(", ")}. Create DO appears when every piece is ready.`;
}
