// Swap and Damaged: a finished piece standing in WIP for one order
// (docs/PRODUCTION-ORDER-MODULE.md, "Swap and damaged pieces").

type OrderPiece = {
  jobCardId: string;
  poNo: string;
  /** The sales or consignment order. */
  orderNo: string;
  customer: string;
  deliveryDate: string | null;
  dept: string;
  deptName: string;
  wipCode: string;
  partName: string;
  qty: number;
  /** "" = it can be picked, otherwise why not. */
  reason: string;
};
export type FinishedPiece = OrderPiece & { madeOn: string | null; madeBy: string };

/** POST /api/stock-adjustments/wip-out-orders. Saves nothing. One entry per OUT
 *  line that needs pieces of orders: `need` more than the `have` without one.
 *  `picked` = the latest deliveries, which is what goes unless changed. */
export type OutOrders = { line: number; wipCode: string; have: number; need: number; orders: OutPiece[]; picked: string[] };
/** `otherSpecial`: same code, but made with this special order and not the one
 *  on the line. Offered, never picked by the system. */
export type OutPiece = FinishedPiece & { otherSpecial?: string };

/** POST /api/order-pieces/candidates. Saves nothing. */
export type SwapCandidatesBody = { toJobCardIds: string[] };
/** `from`: what can be taken first, then latest delivery first. */
export type SwapCandidates = { to: OrderPiece; from: FinishedPiece[] };

/** POST /api/order-pieces/swap: all or nothing. */
export type SwapBody = { requestId: string; pairs: { toJobCardId: string; fromJobCardId: string }[] };
export type SwapResult = {
  swapped: {
    toJobCardId: string;
    fromJobCardId: string;
    toPoNo: string;
    fromPoNo: string;
    wipCode: string;
    qty: number;
    /** The open production order on which the piece to make again took the place. */
    productionOrderNo: string | null;
  }[];
};
export type OrderPieceError = { line: number; field: string; message: string };
