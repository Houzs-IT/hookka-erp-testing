// The answers of /api/work-orders and /api/worker/work-order, shared by the
// server and the screens. "Work order" is the code name; people see
// "Production Order" (PRD-YYMM-NNN).

export type WorkOrderStatus = "OPEN" | "SENT" | "IN_PROGRESS" | "DONE" | "CANCELLED";
export type WorkOrderSource = "MRP" | "SCHEDULE" | "MANUAL";

export type WorkOrderNeedOrder = {
  jobCardId: string;
  poNo: string;
  customer: string;
  due: string | null;
  qty: number;
  status: "OPEN" | "ON_ORDER" | "SENT";
  /** Open, and a piece in stock or on a production order will fill it. */
  covered: boolean;
};

export type WorkOrderNeedRow = {
  key: string;
  wipCode: string;
  category: string;
  model: string;
  partName: string;
  sizeLabel: string;
  fabricCode: string;
  /** The order's special text, as every card on this line has it; "" for none. */
  special: string;
  needQty: number;
  stockQty: number;
  onOrderQty: number;
  toMakeQty: number;
  /** The earliest Hookka expected date of its orders. */
  firstDue: string | null;
  /** The earliest delivery date the customer asked for. */
  firstDelivery: string | null;
  orders: WorkOrderNeedOrder[];
};

export type WorkOrderHeader = {
  id: string;
  orderNo: string;
  barcode: string;
  dept: string;
  deptName: string;
  source: WorkOrderSource;
  status: WorkOrderStatus;
  qty: number;
  doneQty: number;
  stockQty: number;
  /** Unfinished pieces that cannot be made now: their order is on hold. */
  heldQty: number;
  createdAt: string;
  createdByName: string;
  sentAt: string | null;
  sentByName: string;
  cancelledAt: string | null;
  cancelledByName: string;
  /** The date asked for when it was opened, YYYY-MM-DD. */
  dueDate: string | null;
  /** The earliest delivery date of its pieces. */
  firstDue: string | null;
};

export type WorkOrderCard = {
  jobCardId: string;
  poNo: string;
  customer: string;
  /** Whose piece it is, "" when neither. A service order is a sales order. */
  salesOrderId: string;
  consignmentOrderId: string;
  isStock: boolean;
  due: string | null;
  /** The job card's own, or DONE_BEFORE: finished on this order, and has to be
   *  made again since (damaged). It still counts as done here. */
  status: string;
  completedDate: string | null;
  workerName: string;
  /** Why this unfinished piece cannot be made now; "" when it can. */
  blocked: "" | "ON_HOLD";
};

export type WorkOrderLine = {
  lineNo: number;
  wipCode: string;
  partName: string;
  sizeLabel: string;
  fabricCode: string;
  special: string;
  qty: number;
  doneQty: number;
  forOrdersQty: number;
  stockQty: number;
  barcode: string;
  cards: WorkOrderCard[];
};

export type WorkOrderMaterial = {
  code: string;
  description: string;
  uom: string;
  needed: number;
  stock: number;
  onPurchaseOrder: number;
  short: number;
  status: "READY" | "WAITING_PO" | "SHORT";
};

export type WorkOrderDetail = WorkOrderHeader & {
  lines: WorkOrderLine[];
  materials: WorkOrderMaterial[];
  /** Set when the materials could not be worked out; the list is then empty. */
  materialsError?: string;
};

/** POST /api/work-orders/details: many orders for printing, without materials. */
export type WorkOrderPrint = Omit<WorkOrderDetail, "materials" | "materialsError">;

/** GET /api/work-orders: beside `data` and `total`, for the department and the
 *  search of the list, whatever its status filter. */
export type WorkOrderCounts = { open: number; overdue: number };

/** POST /api/work-orders/bulk */
export type WorkOrderBulkBody =
  | { action: "send" | "cancel"; ids: string[] }
  /** Only the production order's own date; null clears it. */
  | { action: "due"; ids: string[]; dueDate: string | null };
export type WorkOrderBulkResult = {
  done: string[];
  failed: { id: string; orderNo: string; error: string }[];
};

/** POST /api/work-orders/:id/reduce: take unfinished pieces off. */
export type WorkOrderReduceBody =
  /** `qty` is the line's NEW total, not below what is finished; 0 = all off. */
  | { lines: { lineNo: number; qty: number }[] }
  /** Exactly these cards. */
  | { jobCardIds: string[] };

/** POST /api/work-orders/:id/complete: finish pieces from the office. `qty` is
 *  how many more are done. The answer is the phone's. */
export type WorkOrderCompleteBody = {
  requestId: string;
  completedDate: string;
  pic1Id: string;
  pic2Id?: string | null;
  lines: { lineNo: number; qty: number }[];
};

/** Beside the text of a 409 ON_PRODUCTION_ORDER: what holds the cards. The ids
 *  can be sent to /reduce as they are. */
export type WorkOrderHeld = { id: string; orderNo: string; jobCardIds: string[] };

/** POST /api/work-orders/numbers: only cards on an order that is not cancelled. */
export type WorkOrderNumbers = Record<string, { id: string; orderNo: string; barcode: string }>;

/** One wip-bulk line without `qty` and `direction`. */
export type WorkOrderPick = {
  category: string;
  model: string;
  partId: string;
  deptCode: string;
  sizeCode?: string | null;
  anySize?: boolean;
  specials?: string[];
  fabricCode?: string | null;
  divanHeightInches?: number | null;
  totalHeightInches?: number | null;
};

export type WorkOrderCreateLine = {
  jobCardIds?: string[];
  pick?: WorkOrderPick;
  needKey?: string;
  qty?: number;
  /** With needKey: how many of qty the person was told go to stock. More than
   *  that is refused, because somebody else ordered first. */
  stockQty?: number;
};

export type WorkOrderCreateBody = {
  requestId: string;
  dept: string;
  source: WorkOrderSource;
  markSent?: boolean;
  dueDate?: string | null;
  lines: WorkOrderCreateLine[];
};

/** POST /api/work-orders/materials: what these lines would need. Saves nothing. */
export type WorkOrderMaterialsBody = { dept: string; lines: WorkOrderCreateLine[] };
export type WorkOrderMaterialsResult = {
  materials: WorkOrderMaterial[];
  /** Counted from 1. A line can be named and still have other pieces counted. */
  notIncluded: { line: number; reason: string }[];
};

export type WorkOrderSkipped = { jobCardId: string; orderNo: string };

/** `id`, `orderNo` and `barcode` are null when every card was already on an
 *  open production order, so nothing new was opened. */
export type WorkOrderCreateResult = {
  id: string | null;
  orderNo: string | null;
  barcode: string | null;
  skipped: WorkOrderSkipped[];
  /** Order numbers of open orders that were not sent yet and that skipped cards
   *  are on: with `markSent` they were sent too, each as a whole. */
  alsoSent: string[];
};

export type WorkOrderLineError = { line: number; field: string; message: string };

export type WorkerWorkOrder = {
  orderNo: string;
  dept: string;
  deptName: string;
  lines: Pick<
    WorkOrderLine,
    "lineNo" | "wipCode" | "partName" | "sizeLabel" | "fabricCode" | "special" | "qty" | "doneQty"
  >[];
  lineNo: number | null;
  /** Who can be the second person now, without the caller. */
  workers: { id: string; name: string }[];
};

export type WorkerWorkOrderCompleteBody = {
  code: string;
  requestId: string;
  pic2Id?: string | null;
  lines: { lineNo: number; qty: number }[];
};

export type WorkerWorkOrderComplete = {
  completed: number;
  /** `poNo` is empty when the reason is about the whole line. */
  refused: { lineNo: number; poNo: string; reason: string }[];
  /** The count was cut short to answer in time: send `remaining` again with a
   *  new requestId. Those pieces are not listed as refused. */
  more: boolean;
  remaining: { lineNo: number; qty: number }[];
};
