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
  firstDue: string | null;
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
  isStock: boolean;
  due: string | null;
  status: string;
  completedDate: string | null;
  workerName: string;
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

/** POST /api/work-orders/bulk */
export type WorkOrderBulkResult = {
  done: string[];
  failed: { id: string; orderNo: string; error: string }[];
};

/** POST /api/work-orders/numbers: only cards on an order that is not cancelled. */
export type WorkOrderNumbers = Record<string, { orderNo: string; barcode: string }>;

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
};

export type WorkOrderCreateBody = {
  requestId: string;
  dept: string;
  source: WorkOrderSource;
  markSent?: boolean;
  dueDate?: string | null;
  lines: WorkOrderCreateLine[];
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
};

export type WorkerWorkOrderCompleteBody = {
  code: string;
  requestId: string;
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
