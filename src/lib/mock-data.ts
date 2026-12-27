// ============================================================
// HOOKKA ERP - Shared Mutable Mock Data Store
// Types and helpers from before the database. The sample records were removed:
// this repository is public.
// Matches Google Sheet "Production Sheet" structure
// ============================================================

// NOTE: Types are canonically defined in @/types/index.ts.
// This file keeps its own type definitions for backward compatibility.
// New code should import types from "@/types" instead of "@/lib/mock-data".

// Re-export types that were extracted to @/types and removed from this file.
// This ensures backward compatibility for consumers importing from mock-data.
export type {
  Department, Customer, DeliveryHub, MaterialSubstitute,
  BOMComponent, DeptWorkingTime, Product, FabricItem, RawMaterial, Worker,
  ItemCategory,
  SOStatus, ProductionStatus, JobCardStatus, DeliveryStatus,
  AttendanceStatus, StockCategory,
} from "@/types";

import type {
  Department, Customer, MaterialSubstitute,
  DeptWorkingTime, Product, FabricItem, RawMaterial, Worker,
  ItemCategory,
  SOStatus, ProductionStatus, JobCardStatus, DeliveryStatus,
  AttendanceStatus,
  RMBatch, CostLedgerEntry, FGBatch,
} from "@/types";

// --- Helpers ---
let _idCounter = 1000;
export function generateId(): string {
  return `id-${Date.now()}-${(_idCounter++).toString(36)}`;
}

// --- Departments — 8 production + 4 non-production + R&D (per Working Hours revamp) ---
//   1-8   production (carry SOFA / BEDFRAME / ACCESSORY category in working_hour_entries)
//   9-12  non-production (no category): WAREHOUSING (借工), REPAIR (修货),
//         MAINTENANCE (维护), PRODUCTION_SHORTFALL (闲置)
//   13    R&D — non-production
//
// `isProduction` replaces the previously hardcoded PRODUCTION_DEPT_CODES set
// in the frontend so new depts added via the admin UI carry the right
// SOFA/BEDFRAME/ACCESSORY-category semantics without a code change.
export const departments: Department[] = [
  { id: "dept-1", code: "FAB_CUT", name: "Fabric Cutting", shortName: "Fab Cut", sequence: 1, color: "#3B82F6", workingHoursPerDay: 9, isProduction: true },
  { id: "dept-2", code: "FAB_SEW", name: "Fabric Sewing", shortName: "Fab Sew", sequence: 2, color: "#6366F1", workingHoursPerDay: 9, isProduction: true },
  { id: "dept-3", code: "WOOD_CUT", name: "Wood Cutting", shortName: "Wood Cut", sequence: 3, color: "#F59E0B", workingHoursPerDay: 9, isProduction: true },
  { id: "dept-4", code: "FOAM", name: "Foam Bonding", shortName: "Foam Bonding", sequence: 4, color: "#8B5CF6", workingHoursPerDay: 9, isProduction: true },
  { id: "dept-5", code: "FRAMING", name: "Framing", shortName: "Framing", sequence: 5, color: "#F97316", workingHoursPerDay: 9, isProduction: true },
  { id: "dept-6", code: "WEBBING", name: "Webbing", shortName: "Webbing", sequence: 6, color: "#10B981", workingHoursPerDay: 9, isProduction: true },
  { id: "dept-7", code: "UPHOLSTERY", name: "Upholstery", shortName: "Upholstery", sequence: 7, color: "#F43F5E", workingHoursPerDay: 9, isProduction: true },
  { id: "dept-8", code: "PACKING", name: "Packing", shortName: "Packing", sequence: 8, color: "#06B6D4", workingHoursPerDay: 9, isProduction: true },
  { id: "dept-9", code: "WAREHOUSING", name: "Warehousing", shortName: "Warehouse", sequence: 9, color: "#14B8A6", workingHoursPerDay: 9, isProduction: false },
  { id: "dept-10", code: "REPAIR", name: "Repair", shortName: "Repair", sequence: 10, color: "#EAB308", workingHoursPerDay: 9, isProduction: false },
  { id: "dept-11", code: "MAINTENANCE", name: "Maintenance", shortName: "Maint", sequence: 11, color: "#64748B", workingHoursPerDay: 9, isProduction: false },
  { id: "dept-12", code: "PRODUCTION_SHORTFALL", name: "Production Shortfall", shortName: "Shortfall", sequence: 12, color: "#DC2626", workingHoursPerDay: 9, isProduction: false },
  { id: "dept-13", code: "R_AND_D", name: "R&D", shortName: "R&D", sequence: 13, color: "#0EA5E9", workingHoursPerDay: 9, isProduction: false },
];

// --- Customers ---
export const customers: Customer[] = [];

// --- Products (SKU definitions matching SKU SF / SKU BF sheets) ---

// Helper BOM builders
// Product-specific department working times from Google Sheet
const HILTON_DEPT_TIMES: DeptWorkingTime[] = [
  { departmentCode: "FAB_CUT", minutes: 40, category: "CAT 4" },
  { departmentCode: "FAB_SEW", minutes: 150, category: "CAT 2" },
  { departmentCode: "WOOD_CUT", minutes: 20, category: "CAT 3" },
  { departmentCode: "FOAM", minutes: 25, category: "CAT 3" },
  { departmentCode: "FRAMING", minutes: 40, category: "CAT 4" },
  { departmentCode: "WEBBING", minutes: 15, category: "CAT 3" },
  { departmentCode: "UPHOLSTERY", minutes: 40, category: "CAT 4" },
  { departmentCode: "PACKING", minutes: 15, category: "CAT 2" },
];

// Legacy constants kept for backward compatibility (unused but referenced nowhere else)
const BEDFRAME_DEPT_TIMES: DeptWorkingTime[] = HILTON_DEPT_TIMES;

// Seat height pricing tiers for sofa modules (in sen = RM * 100)
// Re-exported from @/lib/pricing-options so pages can import the constant
// without dragging in the full mock-data seed bundle.
export { SEAT_HEIGHT_OPTIONS } from "@/lib/pricing-options";

export const products: Product[] = [];


// --- Fabric Inventory (matching Fab Maint sheet) ---
export const fabrics: FabricItem[] = [];

// --- Raw Materials (from SQL Accounting stock items) ---
export const rawMaterials: RawMaterial[] = [];

// --- Workers (matching Attendance sheet employees) ---
export const workers: Worker[] = [];

// ============================================================
// SALES ORDERS (matching Google Sheet Master Tracker)
// 1 SO = multiple items, each item becomes a production order line (-01, -02, etc.)
// ============================================================

export type SalesOrderItem = {
  id: string;
  lineNo: number; // 1, 2, 3...
  lineSuffix: string; // "-01", "-02" etc.
  productId: string;
  productCode: string;
  productName: string;
  itemCategory: ItemCategory;
  sizeCode: string;
  sizeLabel: string;
  fabricCode: string;
  quantity: number;
  // Customization (matching Google Sheet columns)
  gapInches: number | null;
  divanHeightInches: number | null;
  divanPriceSen: number;
  legHeightInches: number | null;
  legPriceSen: number;
  specialOrder: string;
  specialOrderPriceSen: number;
  // Pricing
  basePriceSen: number;
  unitPriceSen: number; // base + divan + leg + special
  lineTotalSen: number;
  // Per-line discount (migration 0179). 0 = no discount. Optional so existing
  // mock-data literals don't all need updating; backend always emits this field.
  discountSen?: number;
  notes: string;
};

export type SalesOrder = {
  id: string;
  // Customer PO (from customer)
  customerPO: string;
  customerPOId: string; // e.g. PO-2603-104
  customerPODate: string;
  // Customer SO
  customerSO: string;
  customerSOId: string;
  // Reference
  reference: string;
  // Customer info
  customerId: string;
  customerName: string;
  customerState: string;
  // Optional delivery hub (branch). Added after the fact — not all rows carry it.
  hubId?: string | null;
  hubName?: string;
  // Company SO (HOOKKA's SO number)
  companySO: string;
  companySOId: string; // e.g. SO-2604-045
  companySODate: string;
  // Delivery
  customerDeliveryDate: string;
  hookkaExpectedDD: string;
  hookkaDeliveryOrder: string;
  // Items
  items: SalesOrderItem[];
  // Totals
  subtotalSen: number;
  totalSen: number;
  // Status
  status: SOStatus;
  preHoldStatus?: SOStatus; // saved before ON_HOLD so we can resume to correct state
  overdue: string; // "PENDING" | "OVERDUE" | "COMPLETED"
  notes: string;
  // Stock (make-to-stock) flag — set when the SO was generated from the
  // Production page as a placeholder for future customer demand. The
  // companySOId uses an "SOH-" prefix (e.g. SOH-2604-001) and the customer
  // fields are intentionally blank. When a real customer order lands, this
  // SO is renamed in-place to the customer SO number; the child PO /
  // jobCards keep their ids + progress so none of the production work
  // is lost in the swap. Optional so legacy rows default to false.
  isStock?: boolean;
  createdAt: string;
  updatedAt: string;
};

// --- Production Orders (matching department sheets) ---
export type JobCard = {
  id: string;
  departmentId: string;
  departmentCode: string;
  departmentName: string;
  sequence: number;
  status: JobCardStatus;
  dueDate: string;
  // WIP grouping — which sub-component this card belongs to.
  // "FG" means the L1 (finished-good level) card. Per-WIP cards carry the
  // WIP code/type/label so the dept dashboard can show e.g. a Divan row and
  // a Headboard row for the same PO landing in FRAMING.
  // Optional for backward-compat with legacy seed data — the dept dashboard
  // falls back to "FG" / product label when missing.
  wipKey?: string;       // stable id for unlock chains, e.g. "FG", "DIVAN", "HB", "BASE", "CUSHION", "ARM"
  wipCode?: string;      // e.g. "Divan Heights Queen"
  wipType?: string;      // WIPType discriminator
  wipLabel?: string;     // human label for table column, e.g. "Divan", "Headboard", "Sofa Base"
  // BOM-branch identifier (added 2026-04-27). Equals the top-level
  // wipComponent's wipCode that this JC's subtree descended from. Within
  // one wipKey, the BOM has parallel branches (e.g. BF Divan: "Foam"
  // branch and "Fabric" branch) that converge at UPHOLSTERY. Empty
  // string for joint terminals (UPH, PACK) which sit at the BOM root
  // and are shared by every branch. (wipKey, branchKey) is the correct
  // grouping key for lock + consume + WIP-display sibling lookups.
  branchKey?: string;
  // Effective quantity for THIS WIP on the parent PO. Computed at PO
  // generation time as `node.quantity × parentWipQty × item.quantity`.
  // Example: a bedframe SO line qty=1 with Divan BOM quantity=2 yields a
  // Divan job card with wipQty=2 (two divans need to be fabricated).
  // Falls back to the PO quantity when missing (legacy seed data).
  wipQty?: number;
  // Prerequisite department condition
  prerequisiteMet: boolean;
  // Worker assignment (PIC = Person In Charge)
  pic1Id: string | null;
  pic1Name: string;
  pic2Id: string | null;
  pic2Name: string;
  // Timing
  completedDate: string | null;
  estMinutes: number;
  actualMinutes: number | null;
  // Category (CAT 1-6 from Google Sheet)
  category: string;
  productionTimeMinutes: number;
  // Overdue tracking
  overdue: string; // "COMPLETED" | "PENDING" | "3 DAYS OVERDUE" etc.
  // Per-card rack assignment. Set from the Packing dept grid so two WIPs
  // under the same SO/PO (e.g. a divan and its matching headboard) can land
  // on DIFFERENT racks. Falls back to the PO-level rackingNumber when unset.
  rackingNumber?: string;
  // Per-piece PIC tracking (B-flow sticker-binding FIFO).
  // Length == wipQty (falls back to parent PO.quantity). Each physical piece
  // has its own pic1/pic2 slots. The piece is lazily bound to a scanned
  // sticker on first scan via `boundStickerKey = "{scannedPoId}::{scannedJcId}::{pieceNo}"`.
  // Subsequent scans of the same sticker find the same target piecePic, so
  // two workers sharing one physical piece both land as pic1+pic2 of the
  // SAME piecePic (Q5). Third-worker attempts return PIC_FULL.
  // Legacy jc.pic1Id/pic2Id stays populated for A-flow compat + quick-look
  // in grids — it mirrors piecePics[0] when B-flow is active.
  piecePics?: PiecePic[];
};

/**
 * One physical piece's PIC slots. Part of JobCard.piecePics.
 *
 * `boundStickerKey` is set on the FIRST scan that routes a sticker here via
 * FIFO. Subsequent scans of that same sticker (by any worker) find this row
 * by key and share it, instead of running FIFO again and getting a different
 * target. This is what makes "two workers same Divan" work (Q5).
 */
export type PiecePic = {
  pieceNo: number;                  // 1-indexed within the JC
  pic1Id: string | null;
  pic1Name: string;
  pic2Id: string | null;
  pic2Name: string;
  completedAt: string | null;       // ISO, set when pic1 first fills
  lastScanAt: string | null;        // ISO, per-piece 3s debounce
  boundStickerKey: string | null;   // "{poId}::{jcId}::{pieceNo}" of the sticker that claimed this slot
};

export type ProductionOrder = {
  id: string;
  poNo: string; // e.g. SO-2604-045-01 (from SO + line suffix)
  salesOrderId: string;
  salesOrderNo: string;
  lineNo: number;
  // Customer info
  customerPOId: string;
  customerReference: string;
  customerName: string;
  customerState: string;
  companySOId: string;
  // CO-origin POs (migration 0064): a PO can come from a Consignment Order
  // instead of a Sales Order. When the parent is a CO, salesOrderId / companySOId
  // are empty and these two fields carry the CO linkage. Mutex with SO.
  consignmentOrderId?: string;
  companyCOId?: string;
  // Product info
  productId: string;
  productCode: string;
  productName: string;
  itemCategory: ItemCategory;
  sizeCode: string;
  sizeLabel: string;
  fabricCode: string;
  quantity: number;
  // Customization
  gapInches: number | null;
  divanHeightInches: number | null;
  legHeightInches: number | null;
  specialOrder: string;
  notes: string;
  // Status
  status: ProductionStatus;
  currentDepartment: string; // department code
  progress: number; // 0-100
  // Department job cards (8 departments)
  jobCards: JobCard[];
  // Dates
  startDate: string;
  targetEndDate: string;
  completedDate: string | null;
  // Racking (from Packing department)
  rackingNumber: string;
  // Stock IN status
  stockedIn: boolean;
  createdAt: string;
  updatedAt: string;
};

// --- Delivery Orders ---
export type DeliveryOrderItem = {
  id: string;
  productionOrderId: string;
  poNo: string;
  productCode: string;
  productName: string;
  sizeLabel: string;
  fabricCode: string;
  quantity: number;
  itemM3: number;
  rackingNumber: string;
  packingStatus: string;
  salesOrderNo?: string;
};

export type DeliveryOrder = {
  id: string;
  doNo: string;
  salesOrderId: string;
  companySO: string;
  companySOId: string;
  // Customer info
  customerId: string;
  customerPOId: string;
  customerName: string;
  customerState: string;
  deliveryAddress: string;
  contactPerson: string;
  contactPhone: string;
  // Optional delivery hub (branch)
  hubId?: string | null;
  hubName?: string;
  // Optional 3PL / lorry dispatch fields
  dropPoints?: number;
  deliveryCostSen?: number;
  lorryId?: string | null;
  lorryName?: string;
  // Optional proof of delivery (set once SIGNED)
  proofOfDelivery?: ProofOfDelivery;
  // Dates
  deliveryDate: string;
  hookkaExpectedDD: string;
  // Driver
  driverId: string | null;
  driverName: string;
  vehicleNo: string;
  // Items
  items: DeliveryOrderItem[];
  // Totals
  totalM3: number;
  totalItems: number;
  // Status
  status: DeliveryStatus;
  overdue: string;
  // Tracking
  dispatchedAt: string | null;
  deliveredAt: string | null;
  remarks: string;
  createdAt: string;
  updatedAt: string;

  // ---------- B-flow extensions ----------
  // Master QR code printed on the DO header. Scanning it marks every
  // fgUnitIds entry as DELIVERED in one shot (customer sign-off).
  doQrCode?: string;
  // Explicit list of FGUnit ids this DO covers. A-flow uses `items` (by PO);
  // B-flow uses individual FG tracking so we list FGUnit ids directly.
  fgUnitIds?: string[];
  signedAt?: string | null;
  signedByWorkerId?: string | null;
  signedByWorkerName?: string | null;
};

// --- Invoice Types ---
export type InvoiceItem = {
  id: string;
  productCode: string;
  productName: string;
  sizeLabel: string;
  fabricCode: string;
  quantity: number;
  unitPriceSen: number;
  totalSen: number;
};

export type InvoicePayment = {
  id: string;
  date: string;
  amountSen: number;
  method: "CASH" | "CHEQUE" | "BANK_TRANSFER" | "CREDIT_CARD" | "E_WALLET";
  reference: string;
};

export type Invoice = {
  id: string;
  invoiceNo: string; // INV-YYMM-XXX
  deliveryOrderId: string;
  doNo: string;
  salesOrderId: string;
  companySOId: string;
  customerId: string;
  customerName: string;
  customerState: string;
  // Optional delivery hub (branch)
  hubId?: string | null;
  hubName?: string;
  items: InvoiceItem[];
  subtotalSen: number;
  totalSen: number;
  status: string; // DRAFT, SENT, PAID, PARTIAL_PAID, OVERDUE, CANCELLED
  invoiceDate: string;
  dueDate: string;
  paidAmount: number;
  paymentDate: string | null;
  paymentMethod: string;
  payments: InvoicePayment[];
  notes: string;
  createdAt: string;
  updatedAt: string;
};

// --- Attendance Records ---
export type AttendanceRecord = {
  id: string;
  employeeId: string;
  employeeName: string;
  departmentCode: string;
  departmentName: string;
  date: string;
  clockIn: string | null;
  clockOut: string | null;
  status: AttendanceStatus;
  workingMinutes: number;
  productionTimeMinutes: number;
  efficiencyPct: number;
  overtimeMinutes: number;
  // Breakdown by department (for cross-trained workers)
  deptBreakdown: { deptCode: string; minutes: number; productCode: string }[];
  notes: string;
};

// ============================================================
// MOCK DATA
// ============================================================

let _soSeq = 46;
export function getNextSONo(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `SO-${yymm}-${String(_soSeq++).padStart(3, "0")}`;
}

let _doSeq = 19;
export function getNextDONo(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `DO-${yymm}-${String(_doSeq++).padStart(3, "0")}`;
}

// Helper to create job cards for all 8 departments
export function createJobCards(dueDate: string, category: ItemCategory, estMinutesPerDept: number): JobCard[] {
  return departments.map((dept) => ({
    id: generateId(),
    departmentId: dept.id,
    departmentCode: dept.code,
    departmentName: dept.shortName,
    sequence: dept.sequence,
    status: "WAITING" as JobCardStatus,
    dueDate,
    prerequisiteMet: dept.sequence === 1,
    pic1Id: null,
    pic1Name: "",
    pic2Id: null,
    pic2Name: "",
    completedDate: null,
    estMinutes: estMinutesPerDept,
    actualMinutes: null,
    category: `CAT ${Math.min(dept.sequence, 4)}`,
    productionTimeMinutes: estMinutesPerDept,
    overdue: "PENDING",
  }));
}

// --- SALES ORDERS (matching Google Sheet Sales Order Details) ---
export const salesOrders: SalesOrder[] = [];

// HMR-safe mutable mock stores. Next.js (Turbopack in particular) re-executes
// this module on hot reload — if we kept `productionOrders` as a plain
// `const = []` then every save in an unrelated file would reset it to empty
// and lose any PATCH mutations (completion dates, PIC assignments, etc).
// Stashing the array on globalThis makes HMR reuse the same instance across
// reloads, so in-memory edits survive until the dev server itself restarts.
// WIP inventory item — shared between inventory and production-orders routes
export type WipItem = {
  id: string;
  code: string;
  type: string;       // HB | DIVAN | BASE | CUSHION | ARM | etc.
  relatedProduct: string;
  deptStatus: string; // last department that produced / holds this WIP
  stockQty: number;
  status: string;     // PENDING | IN_PRODUCTION | COMPLETED
};

// --- FG Unit Tracking (per physical unit × per piece of set) ---
// One FGUnit row = one physical box with its own sticker/QR. A PO with qty=3
// for a bedframe (pieces.count = 3) produces 9 FGUnit rows (3 units × 3 pieces).
// Status lifecycle:
//   A-version (legacy):  PENDING → PACKED → LOADED → DELIVERED [→ RETURNED]
//   B-version (sticker): PENDING_UPHOLSTERY → UPHOLSTERED → PACKED → LOADED → DELIVERED [→ RETURNED]
// Both are kept in the same union so existing code compiles; B-flow uses the new values.
export type FGUnitStatus =
  | "PENDING"              // legacy A
  | "PENDING_UPHOLSTERY"   // B: materialised at FG-sticker print, waiting for upholstery scan
  | "UPHOLSTERED"          // B: upholstery scan complete
  | "PACKED"
  | "LOADED"
  | "DELIVERED"
  | "RETURNED";

// Append-only trail of every scan on this FG. Inherited from source batch piece
// at materialize time, then extended by upholstery/packing/loading scans.
export interface FGScanEvent {
  timestamp: string;
  deptCode: string;           // FAB_CUT | FAB_SEW | FOAM | ... | UPHOLSTERY | PACKING | LOADING | DELIVERY
  workerId?: string;
  workerName?: string;
  picSlot?: 1 | 2;            // which PIC slot on that scan
  action: 'COMPLETE' | 'UNDO' | 'SIGN' | 'DISPATCH';
  // When inherited from a batch piece, keep a pointer back.
  sourceBatchId?: string;
  sourcePieceIndex?: number;
  sourceSlotIndex?: number;
  note?: string;
}

export interface FGUnit {
  id: string;
  unitSerial: string;       // e.g. "SO-2604-100-R1-U02-P2/3" — full canonical serial
  shortCode: string;        // e.g. "711993-2" — human-friendly 6-digit + piece suffix
  soId: string;
  soNo: string;
  soLineNo: number;
  poId: string;
  poNo: string;
  productCode: string;
  productName: string;
  unitNo: number;           // which unit of the set (1..totalUnits)
  totalUnits: number;
  pieceNo: number;          // which piece of the unit (1..totalPieces)
  totalPieces: number;
  pieceName: string;        // e.g. "HB", "Divan", "Legs"
  customerName: string;
  customerHub?: string;
  mfdDate: string | null;
  status: FGUnitStatus;
  packerId?: string;
  packerName?: string;
  packedAt?: string;
  loadedAt?: string;
  deliveredAt?: string;
  returnedAt?: string;

  // ---------- B-flow extensions ----------
  // Link back to the source batch (FAB_CUT/FAB_SEW history lives there).
  batchId?: string;
  // Which piece index + slot index inside that batch materialised this FG.
  sourcePieceIndex?: number;
  sourceSlotIndex?: number;
  // Upholstery PIC fields (set when upholstery scan completes).
  upholsteredBy?: string;
  upholsteredByName?: string;
  upholsteredAt?: string;
  // Delivery order link (set when added to a DO; cleared on removal).
  doId?: string;
  // Append-only scan history for rework/return traceability.
  scanHistory?: FGScanEvent[];
}

const __g = globalThis as unknown as {
  __hookka_productionOrders__?: ProductionOrder[];
  __hookka_deliveryOrders__?: DeliveryOrder[];
  __hookka_wipItems__?: WipItem[];
  __hookka_fgUnits__?: FGUnit[];
};
if (!__g.__hookka_productionOrders__) {
  __g.__hookka_productionOrders__ = [];
}
if (!__g.__hookka_deliveryOrders__) __g.__hookka_deliveryOrders__ = [];
if (!__g.__hookka_fgUnits__) __g.__hookka_fgUnits__ = [];
if (!__g.__hookka_wipItems__) {
  __g.__hookka_wipItems__ = [
    { id: 'wip-1',  code: '1003(A)(Q)-HB22"',  type: 'HB',     relatedProduct: '1003(A)-(Q)', deptStatus: 'UPHOLSTERY', stockQty: 3, status: 'COMPLETED'    },
    { id: 'wip-2',  code: '1003(A)(K)-HB22"',  type: 'HB',     relatedProduct: '1003(A)-(K)', deptStatus: 'FRAMING',    stockQty: 0, status: 'IN_PRODUCTION' },
    { id: 'wip-3',  code: '1009(A)(Q)-HB24"',  type: 'HB',     relatedProduct: '1009(A)-(Q)', deptStatus: 'UPHOLSTERY', stockQty: 5, status: 'COMPLETED'    },
    { id: 'wip-4',  code: '1009(A)(K)-HB24"',  type: 'HB',     relatedProduct: '1009(A)-(K)', deptStatus: 'FOAM',       stockQty: 0, status: 'IN_PRODUCTION' },
    { id: 'wip-5',  code: '1013(Q)-HB20"',     type: 'HB',     relatedProduct: '1013-(Q)',    deptStatus: 'PACKING',    stockQty: 8, status: 'COMPLETED'    },
    { id: 'wip-6',  code: '8" Divan-5FT',      type: 'DIVAN',  relatedProduct: 'DIVAN-(Q)',   deptStatus: 'FRAMING',    stockQty: 2, status: 'IN_PRODUCTION' },
    { id: 'wip-7',  code: '8" Divan-6FT',      type: 'DIVAN',  relatedProduct: 'DIVAN-(K)',   deptStatus: 'UPHOLSTERY', stockQty: 6, status: 'COMPLETED'    },
    { id: 'wip-8',  code: '10" Divan-5FT',     type: 'DIVAN',  relatedProduct: 'DIVAN-(Q)',   deptStatus: 'WOOD_CUT',   stockQty: 0, status: 'PENDING'      },
    { id: 'wip-9',  code: '10" Divan-6FT',     type: 'DIVAN',  relatedProduct: 'DIVAN-(K)',   deptStatus: 'FRAMING',    stockQty: 1, status: 'IN_PRODUCTION' },
    { id: 'wip-10', code: '12" Divan-3FT',     type: 'DIVAN',  relatedProduct: 'DIVAN-(S)',   deptStatus: 'PACKING',    stockQty: 4, status: 'COMPLETED'    },
    { id: 'wip-11', code: '5530-1NA-28"-BASE', type: 'BASE',   relatedProduct: '5530-1NA',    deptStatus: 'FRAMING',    stockQty: 0, status: 'IN_PRODUCTION' },
    { id: 'wip-12', code: '5535-2A-28"-BASE',  type: 'BASE',   relatedProduct: '5535-2A',     deptStatus: 'UPHOLSTERY', stockQty: 3, status: 'COMPLETED'    },
    { id: 'wip-13', code: '5535-1NA-26"-BASE', type: 'BASE',   relatedProduct: '5535-1NA',    deptStatus: 'WEBBING',    stockQty: 0, status: 'IN_PRODUCTION' },
    { id: 'wip-14', code: '5560-2A-30"-BASE',  type: 'BASE',   relatedProduct: '5560-2A',     deptStatus: 'FOAM',       stockQty: 0, status: 'PENDING'      },
    { id: 'wip-15', code: '5530-28"-CUSHION',  type: 'CUSHION',relatedProduct: '5530-1NA',    deptStatus: 'FAB_SEW',    stockQty: 2, status: 'IN_PRODUCTION' },
    { id: 'wip-16', code: '5535-28"-CUSHION',  type: 'CUSHION',relatedProduct: '5535-2A',     deptStatus: 'UPHOLSTERY', stockQty: 7, status: 'COMPLETED'    },
    { id: 'wip-17', code: '5535-26"-CUSHION',  type: 'CUSHION',relatedProduct: '5535-1NA',    deptStatus: 'FAB_CUT',    stockQty: 0, status: 'PENDING'      },
    { id: 'wip-18', code: '5560-30"-CUSHION',  type: 'CUSHION',relatedProduct: '5560-2A',     deptStatus: 'FOAM',       stockQty: 0, status: 'PENDING'      },
    { id: 'wip-19', code: '1020(Q)-HB18"',     type: 'HB',     relatedProduct: '1020-(Q)',    deptStatus: 'FAB_SEW',    stockQty: 0, status: 'IN_PRODUCTION' },
    { id: 'wip-20', code: '8" Divan-3.5FT',    type: 'DIVAN',  relatedProduct: 'DIVAN-(SS)',  deptStatus: 'PACKING',    stockQty: 3, status: 'COMPLETED'    },
  ];
}
export const productionOrders: ProductionOrder[] = __g.__hookka_productionOrders__;
export const deliveryOrders: DeliveryOrder[] = __g.__hookka_deliveryOrders__;
export const wipItems: WipItem[] = __g.__hookka_wipItems__;
export const fgUnits: FGUnit[] = __g.__hookka_fgUnits__!;

// Generate FGUnit rows for a PO. Idempotent — returns existing rows if already
// generated for this poId (check by caller; this helper itself always creates).
// One unit per (unit index × piece index). Bedframe qty=3 with pieces.count=3 → 9 rows.
export function generateFGUnitsForPO(
  po: ProductionOrder,
  so: SalesOrder,
  product: Product | undefined,
): FGUnit[] {
  const pieces = product?.pieces && product.pieces.count > 0
    ? product.pieces
    : { count: 1, names: ["Full Product"] };
  const totalUnits = Math.max(1, po.quantity || 1);
  const totalPieces = pieces.count;

  // Find customer hub (first hub of the customer as best-effort; PO/SO don't
  // currently carry hubId, so we leave it optional). Can be enriched later.
  const customer = customers.find((c) => c.id === so?.customerId || c.name === po.customerName);
  const hubShort = customer?.deliveryHubs?.[0]?.shortName;

  const pad = (n: number, w: number) => String(n).padStart(w, "0");
  const unitWidth = Math.max(2, String(totalUnits).length);

  const out: FGUnit[] = [];
  // One random 6-digit "batch code" shared across all units of this PO — the
  // sticker suffix (-1/-2/-3) differentiates pieces. Matches the photo format.
  const baseBatch = String(100000 + Math.floor(Math.random() * 900000));

  for (let u = 1; u <= totalUnits; u++) {
    for (let p = 1; p <= totalPieces; p++) {
      const pieceName = pieces.names[p - 1] ?? `Piece ${p}`;
      const unitSerial = `${po.salesOrderNo}-R${po.lineNo}-U${pad(u, unitWidth)}-P${p}/${totalPieces}`;
      // Use the same base batch for all pieces of the same unit, differ by piece.
      // Different units get a different last-digit offset to stay unique.
      const unitBatch = String(Number(baseBatch) + (u - 1)).slice(-6).padStart(6, "0");
      const shortCode = `${unitBatch}-${p}`;
      out.push({
        id: `fgu-${po.id}-${u}-${p}-${generateId()}`,
        unitSerial,
        shortCode,
        soId: so?.id || po.salesOrderId,
        soNo: po.salesOrderNo,
        soLineNo: po.lineNo,
        poId: po.id,
        poNo: po.poNo,
        productCode: po.productCode,
        productName: po.productName,
        unitNo: u,
        totalUnits,
        pieceNo: p,
        totalPieces,
        pieceName,
        customerName: po.customerName,
        customerHub: hubShort,
        mfdDate: po.completedDate || po.startDate || null,
        status: "PENDING",
      });
    }
  }
  return out;
}

// ============================================================
// SUPPLIERS & PROCUREMENT
// ============================================================

export type SupplierMaterial = {
  materialCategory: string; // BM_FABRIC, PLYWOOD, etc.
  supplierSKU: string;
  unitPriceSen: number;
  leadTimeDays: number;
  minOrderQty: number;
  priority: "A" | "B" | "C"; // preferred supplier ranking
};

export type Supplier = {
  id: string;
  code: string;
  name: string;
  contactPerson: string;
  phone: string;
  email: string;
  address: string;
  state: string;
  paymentTerms: string;
  status: string; // ACTIVE, INACTIVE
  rating: number; // 1-5 supplier rating
  materials: SupplierMaterial[];
};

export type POItem = {
  id: string;
  materialCategory: string;
  materialCode?: string;
  materialName: string;
  supplierSKU: string;
  quantity: number;
  unitPriceSen: number;
  totalSen: number;
  receivedQty: number;
  unit: string;
};

export type PurchaseOrder = {
  id: string;
  poNo: string; // PO-YYMM-XXX
  supplierId: string;
  supplierName: string;
  items: POItem[];
  subtotalSen: number;
  totalSen: number;
  status: string; // DRAFT, SUBMITTED, CONFIRMED, PARTIAL_RECEIVED, RECEIVED, CANCELLED
  orderDate: string;
  expectedDate: string;
  receivedDate: string | null;
  notes: string;
  createdAt: string;
  updatedAt: string;
};

let _poSeq = 19;
export function getNextPONo(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `PO-${yymm}-${String(_poSeq++).padStart(3, "0")}`;
}

export const suppliers: Supplier[] = [];

export const purchaseOrders: PurchaseOrder[] = [];

// ============================================================
// WAREHOUSE - Rack Locations & Stock Movements
// ============================================================

export type RackItem = {
  productionOrderId?: string;
  productCode: string;
  productName?: string;
  sizeLabel?: string;
  customerName?: string;
  qty?: number;
  stockedInDate?: string;
  notes?: string;
};

export type RackLocation = {
  id: string;
  rack: string;        // "Rack 1" .. "Rack 20" (flat — no sub-positions)
  position: string;    // kept for backwards compat, always "" now
  status: "OCCUPIED" | "EMPTY" | "RESERVED";
  items?: RackItem[];
  reserved?: boolean;
  productionOrderId?: string;
  productCode?: string;
  productName?: string;
  sizeLabel?: string;
  customerName?: string;
  stockedInDate?: string;
  notes?: string;
};

export type StockMovement = {
  id: string;
  type: "STOCK_IN" | "STOCK_OUT" | "TRANSFER";
  rackLocationId: string;
  rackLabel: string;
  productionOrderId?: string;
  productCode: string;
  productName: string;
  quantity: number;
  reason: string;
  performedBy: string;
  createdAt: string;
};

// Flat rack layout per user request — "Rack 1" … "Rack 20", no sub-positions.
const rackNames = Array.from({ length: 20 }, (_, i) => `Rack ${i + 1}`);

// Occupied slots — simplified from the old 100-slot grid. Indexed by the
// flat rack label directly.
const occupiedSlotData: Array<{
  rack: string;
  productionOrderId?: string; productCode: string; productName: string;
  sizeLabel: string; customerName: string; stockedInDate: string; notes?: string;
}> = [];

// Reserved slots
const reservedSlotSet = new Set(["Rack 19", "Rack 20"]);

export const rackLocations: RackLocation[] = rackNames.map((rack) => {
  const occ = occupiedSlotData.find((o) => o.rack === rack);
  const reserved = reservedSlotSet.has(rack);
  return {
    id: rack,
    rack,
    position: "",
    status: occ ? "OCCUPIED" as const : reserved ? "RESERVED" as const : "EMPTY" as const,
    ...(occ ? {
      productionOrderId: occ.productionOrderId || "",
      productCode: occ.productCode,
      productName: occ.productName,
      sizeLabel: occ.sizeLabel,
      customerName: occ.customerName,
      stockedInDate: occ.stockedInDate,
      notes: occ.notes || "",
    } : {}),
  };
});

// Derive rack status from items count and reserved flag
export function computeRackStatus(
  items: unknown[] | undefined,
  reserved: boolean | undefined
): "OCCUPIED" | "EMPTY" | "RESERVED" {
  if (items && items.length > 0) return "OCCUPIED";
  if (reserved) return "RESERVED";
  return "EMPTY";
}

let _movementCounter = 10;
export function getNextMovementNo(): string {
  _movementCounter++;
  return `SM-${String(_movementCounter).padStart(4, "0")}`;
}

export const stockMovements: StockMovement[] = [];

// --- QC INSPECTIONS ---
export type QCDefect = {
  id: string;
  type: "FABRIC" | "ALIGNMENT" | "STRUCTURAL" | "STAIN" | "DIMENSION" | "FINISH" | "OTHER";
  severity: "MINOR" | "MAJOR" | "CRITICAL";
  description: string;
  actionTaken: "REWORK" | "ACCEPT" | "REJECT" | "REPAIR";
};

export type QCInspection = {
  id: string;
  inspectionNo: string;  // QC-YYMM-XXX
  productionOrderId: string;
  poNo: string;
  productCode: string;
  productName: string;
  customerName: string;
  department: string;  // UPHOLSTERY or PACKING
  inspectorId: string;
  inspectorName: string;
  result: "PASS" | "FAIL" | "CONDITIONAL_PASS";
  defects: QCDefect[];
  notes: string;
  inspectionDate: string;
  createdAt: string;
};

let _qcSeq = 11;
export function getNextQCNo(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `QC-${yymm}-${String(_qcSeq++).padStart(3, "0")}`;
}

export const qcInspections: QCInspection[] = [];

// ============================================================
// ACCOUNTING - Chart of Accounts, Journal Entries, Aging
// ============================================================

export type ChartOfAccount = {
  code: string;
  name: string;
  type: "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE" | "COST";
  parentCode?: string;
  balance: number; // in sen
  isActive: boolean;
};

export type JournalLine = {
  accountCode: string;
  accountName: string;
  debitSen: number;
  creditSen: number;
  description: string;
};

export type JournalEntry = {
  id: string;
  entryNo: string;
  date: string;
  description: string;
  lines: JournalLine[];
  status: "DRAFT" | "POSTED" | "REVERSED";
  createdBy: string;
  createdAt: string;
};

export type AgingDocDetail = {
  no: string;
  date: string;
  mo: number; // bucket 0..4: current / 1 / 2 / 3 / 3+ months
  amountSen: number; // negative = un-knocked advance
};

export type ARAgingEntry = {
  customerId: string;
  customerName: string;
  currentSen: number;
  days30Sen: number;
  days60Sen: number;
  days90Sen: number;
  over90Sen: number;
  docs?: AgingDocDetail[];
};

export type APAgingEntry = {
  supplierId: string;
  supplierName: string;
  currentSen: number;
  days30Sen: number;
  days60Sen: number;
  days90Sen: number;
  over90Sen: number;
  docs?: AgingDocDetail[];
};

export const chartOfAccounts: ChartOfAccount[] = [];

let _jeSeq = 43;
export function getNextJENo(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `JE-${yymm}-${String(_jeSeq++).padStart(4, "0")}`;
}

export const journalEntries: JournalEntry[] = [];

export const arAging: ARAgingEntry[] = [];

export const apAging: APAgingEntry[] = [];

// ============================================================
// PAYROLL & LEAVE MANAGEMENT
// ============================================================

export type PayrollRecord = {
  id: string;
  workerId: string;
  workerName: string;
  period: string;           // "2026-04"
  basicSalarySen: number;
  workingDays: number;
  otHoursWeekday: number;
  otHoursSunday: number;
  otHoursHoliday: number;
  otAmountSen: number;
  grossSalarySen: number;
  epfEmployeeSen: number;   // 11%
  epfEmployerSen: number;   // 13%
  socsoEmployeeSen: number;
  socsoEmployerSen: number;
  eisEmployeeSen: number;
  eisEmployerSen: number;
  pcbSen: number;           // tax deduction
  totalDeductionsSen: number;
  netPaySen: number;
  status: "DRAFT" | "APPROVED" | "PAID";
};

export type LeaveRecord = {
  id: string;
  workerId: string;
  workerName: string;
  type: "ANNUAL" | "MEDICAL" | "UNPAID" | "EMERGENCY" | "PUBLIC_HOLIDAY";
  startDate: string;
  endDate: string;
  days: number;
  status: "PENDING" | "APPROVED" | "REJECTED";
  reason: string;
  approvedBy?: string;
};

let _payrollIdCounter = 1;
export function getNextPayrollId(): string {
  return `PAY-${String(_payrollIdCounter++).padStart(5, "0")}`;
}

// Mock payroll records (March 2026)
export const payrollRecords: PayrollRecord[] = [];

// Mock leave records
export const leaveRecords: LeaveRecord[] = [];

// ============================================================
// EQUIPMENT & MAINTENANCE
// ============================================================

export type Equipment = {
  id: string;
  code: string;
  name: string;
  department: string;
  type: "SEWING_MACHINE" | "CUTTING_TABLE" | "STAPLE_GUN" | "COMPRESSOR" | "SAW" | "DRILL" | "OTHER";
  status: "OPERATIONAL" | "MAINTENANCE" | "REPAIR" | "DECOMMISSIONED";
  lastMaintenanceDate: string;
  nextMaintenanceDate: string;
  maintenanceCycleDays: number;
  purchaseDate: string;
  notes: string;
};

export type MaintenanceLog = {
  id: string;
  equipmentId: string;
  equipmentName: string;
  type: "PREVENTIVE" | "CORRECTIVE" | "EMERGENCY";
  description: string;
  performedBy: string;
  date: string;
  costSen: number;
  downtimeHours: number;
};

export const equipmentList: Equipment[] = [];

export const maintenanceLogs: MaintenanceLog[] = [];

// --- Notifications ---
export type Notification = {
  id: string;
  type: "ORDER" | "PRODUCTION" | "INVENTORY" | "DELIVERY" | "QUALITY" | "FINANCE" | "SYSTEM";
  title: string;
  message: string;
  severity: "INFO" | "WARNING" | "CRITICAL";
  isRead: boolean;
  link?: string;
  createdAt: string;
};

export const notifications: Notification[] = [];

// --- Organisations ---
export type Organisation = {
  id: string;
  code: "HOOKKA" | "OHANA";
  name: string;
  regNo: string;
  tin: string;
  msic: string;
  address: string;
  phone: string;
  email: string;
  transferPricingPct: number;
  isActive: boolean;
};

export type InterCompanyConfig = {
  hookkaToOhanaRate: number;
  autoCreateMirrorDocs: boolean;
};

export const organisations: Organisation[] = [];

// ============================================================
// E-INVOICES (LHDN MyInvois)
// ============================================================

export type EInvoice = {
  id: string;
  invoiceId: string;
  invoiceNo: string;
  customerName: string;
  customerTIN?: string;
  submissionId?: string;
  uuid?: string;
  status: "PENDING" | "SUBMITTED" | "VALID" | "INVALID" | "CANCELLED";
  submittedAt?: string;
  validatedAt?: string;
  errorMessage?: string;
  xmlContent?: string;
  totalExcludingTax: number;
  taxAmount: number;
  totalIncludingTax: number;
  createdAt: string;
};

export function generateEInvoiceXml(invoiceNo: string, issueDate: string, customerName: string, customerTIN: string | undefined, totalExcludingTax: number, taxAmount: number, totalIncludingTax: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">
  <ID>${invoiceNo}</ID>
  <IssueDate>${issueDate}</IssueDate>
  <InvoiceTypeCode listVersionID="1.0">01</InvoiceTypeCode>
  <DocumentCurrencyCode>MYR</DocumentCurrencyCode>
  <AccountingSupplierParty>
    <Party>
      <PartyIdentification>
        <ID schemeID="TIN">C60515534080</ID>
      </PartyIdentification>
      <PartyIdentification>
        <ID schemeID="BRN">202501060540</ID>
      </PartyIdentification>
      <PartyName>
        <Name>HOOKKA INDUSTRIES SDN BHD</Name>
      </PartyName>
      <PostalAddress>
        <CityName>Shah Alam</CityName>
        <CountrySubentityCode>10</CountrySubentityCode>
        <Country>
          <IdentificationCode>MYS</IdentificationCode>
        </Country>
      </PostalAddress>
      <PartyTaxScheme>
        <CompanyID>C60515534080</CompanyID>
        <TaxScheme>
          <ID>OTH</ID>
        </TaxScheme>
      </PartyTaxScheme>
    </Party>
  </AccountingSupplierParty>
  <AccountingCustomerParty>
    <Party>
      <PartyIdentification>
        <ID schemeID="TIN">${customerTIN || "EI00000000010"}</ID>
      </PartyIdentification>
      <PartyName>
        <Name>${customerName}</Name>
      </PartyName>
    </Party>
  </AccountingCustomerParty>
  <TaxTotal>
    <TaxAmount currencyID="MYR">${taxAmount.toFixed(2)}</TaxAmount>
    <TaxSubtotal>
      <TaxableAmount currencyID="MYR">${totalExcludingTax.toFixed(2)}</TaxableAmount>
      <TaxAmount currencyID="MYR">${taxAmount.toFixed(2)}</TaxAmount>
      <TaxCategory>
        <ID>01</ID>
        <Percent>10</Percent>
        <TaxScheme>
          <ID>OTH</ID>
        </TaxScheme>
      </TaxCategory>
    </TaxSubtotal>
  </TaxTotal>
  <LegalMonetaryTotal>
    <TaxExclusiveAmount currencyID="MYR">${totalExcludingTax.toFixed(2)}</TaxExclusiveAmount>
    <TaxInclusiveAmount currencyID="MYR">${totalIncludingTax.toFixed(2)}</TaxInclusiveAmount>
    <PayableAmount currencyID="MYR">${totalIncludingTax.toFixed(2)}</PayableAmount>
  </LegalMonetaryTotal>
  <InvoiceLine>
    <ID>1</ID>
    <InvoicedQuantity unitCode="C62">1</InvoicedQuantity>
    <LineExtensionAmount currencyID="MYR">${totalExcludingTax.toFixed(2)}</LineExtensionAmount>
    <TaxTotal>
      <TaxAmount currencyID="MYR">${taxAmount.toFixed(2)}</TaxAmount>
    </TaxTotal>
    <Item>
      <Description>Consolidated invoice line</Description>
    </Item>
    <Price>
      <PriceAmount currencyID="MYR">${totalExcludingTax.toFixed(2)}</PriceAmount>
    </Price>
  </InvoiceLine>
</Invoice>`;
}

// ⚠ THESE CARRY FABRICATED LHDN CLEARANCES. BUG-2026-08-13-014.
//
// 15 seed rows, 12 of them with a hardcoded `LHDN-SUB-…` submissionId and a
// 15-character `uuid`, 6 of them `status: "VALID"` with a `validatedAt`.
// scripts/generate-seed-sql.ts emits e_invoices into scripts/seed.sql, so if
// that seed was ever applied to a real book these render on
// /invoices/e-invoice as cleared tax documents carrying reference numbers no
// government issued. There is no LHDN / MyInvois client in this repo and the
// submit action now refuses rather than minting more of them.
//
// They are LEFT AS DATA, not edited: this array is the demo/dev fixture and
// rewriting it does not clean any book it has already been applied to. The
// question "does prod have e_invoices rows marked VALID?" is an owner check —
// see the PR. If the answer is yes, they are not submissions.
export const eInvoices: EInvoice[] = [];

export let activeOrgId = "org-hookka";
export function setActiveOrgId(id: string) { activeOrgId = id; }
export const interCompanyConfig: InterCompanyConfig = { hookkaToOhanaRate: 0.65, autoCreateMirrorDocs: true };

// ============================================================
// MRP - Material Requirements Planning
// ============================================================

export type MaterialRequirement = {
  id: string;
  materialName: string;
  materialCategory: string;
  unit: string;
  grossRequired: number;
  onHand: number;
  onOrder: number;
  netRequired: number;
  status: "SUFFICIENT" | "LOW" | "SHORTAGE";
  suggestedPOQty: number;
  preferredSupplierId?: string;
  preferredSupplierName?: string;
};

export type MRPRun = {
  id: string;
  runDate: string;
  planningHorizon: string;
  productionOrderCount: number;
  totalMaterials: number;
  shortageCount: number;
  status: "COMPLETED" | "IN_PROGRESS";
  requirements: MaterialRequirement[];
};

export const mrpRuns: MRPRun[] = [];

// --- Bank Accounts & Transactions (Cash Flow module) ---
export type BankAccount = {
  id: string;
  bankName: string;
  accountNo: string;
  accountName: string;
  balanceSen: number;
  currency: string;
};

export type BankTransaction = {
  id: string;
  bankAccountId: string;
  date: string;
  description: string;
  amountSen: number; // positive = deposit, negative = withdrawal
  type: "DEPOSIT" | "WITHDRAWAL" | "TRANSFER";
  reference: string;
  isReconciled: boolean;
  matchedJournalId?: string;
};

export const bankAccounts: BankAccount[] = [];

export const bankTransactions: BankTransaction[] = [];

// --- Approval Requests ---
export type ApprovalRequest = {
  id: string;
  type: "PRICE_OVERRIDE" | "DISCOUNT" | "PO_APPROVAL" | "LEAVE_REQUEST" | "STOCK_ADJUSTMENT" | "CREDIT_OVERRIDE" | "SO_CANCELLATION";
  referenceNo: string;
  referenceId: string;
  title: string;
  description: string;
  requestedBy: string;
  requestedAt: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  approvedBy?: string;
  approvedAt?: string;
  reason?: string;
  amountSen?: number;
  metadata?: Record<string, string>;
};

export const approvalRequests: ApprovalRequest[] = [];

// ============================================================
// SUPPLIER MULTI-SKU & PRICE MANAGEMENT
// ============================================================

export type SupplierMaterialBinding = {
  id: string;
  supplierId: string;
  materialCode: string;
  materialName: string;
  supplierSku: string;
  unitPrice: number; // sen
  currency: "MYR" | "CNY";
  leadTimeDays: number;
  paymentTerms: string;
  moq: number;
  priceValidFrom: string;
  priceValidTo: string;
  isMainSupplier: boolean;
};

export type PriceHistory = {
  id: string;
  bindingId: string;
  supplierId: string;
  materialCode: string;
  oldPrice: number; // sen
  newPrice: number; // sen
  currency: "MYR" | "CNY";
  changedDate: string;
  changedBy: string;
  reason: string;
  approvalStatus: "APPROVED" | "PENDING" | "REJECTED";
};

export type SupplierScorecard = {
  supplierId: string;
  onTimeRate: number; // 0-100
  qualityRate: number; // 0-100
  leadTimeAccuracy: number; // 0-100
  avgPriceTrend: number; // %
  overallRating: number; // 1-5
  lastUpdated: string;
};

export const supplierMaterialBindings: SupplierMaterialBinding[] = [];

export const priceHistories: PriceHistory[] = [];

export const supplierScorecards: SupplierScorecard[] = [];

// ============================================================
// STOCK VALUE MAINTENANCE (Section 4.19)
// ============================================================

export type StockAccount = {
  code: string;       // e.g. "330-9000"
  description: string;
  category: "FG" | "WIP" | "RAW_MATERIAL";
};

export type MonthlyStockValue = {
  id: string;
  period: string;     // "YYYY-MM" format
  accountCode: string;
  accountDescription: string;
  openingValue: number;  // sen
  purchasesValue: number;
  consumptionValue: number;
  closingValue: number;  // sen
  physicalCountValue: number | null;
  variancePercent: number | null;
  status: "DRAFT" | "REVIEWED" | "POSTED";
  postedDate: string | null;
  postedBy: string | null;
};

export const stockAccounts: StockAccount[] = [];

export const monthlyStockValues: MonthlyStockValue[] = [];

// ============================================================
// CONSIGNMENT MANAGEMENT
// ============================================================

export type ConsignmentItemStatus = "AT_BRANCH" | "SOLD" | "RETURNED" | "DAMAGED";

export type ConsignmentItem = {
  id: string;
  productId: string;
  productName: string;
  productCode: string;
  quantity: number;
  unitPrice: number; // sen
  status: ConsignmentItemStatus;
  soldDate: string | null;
  returnedDate: string | null;
  // Per-line PO link (migration 0066). Null for legacy items + manually
  // entered items; populated when CN is created from Pending CN POs.
  productionOrderId?: string | null;
};

export type ConsignmentNote = {
  id: string;
  noteNumber: string; // CON-YYMM-XXX
  type: "OUT" | "RETURN";
  customerId: string;
  customerName: string;
  branchName: string;
  items: ConsignmentItem[];
  sentDate: string;
  status:
    | "ACTIVE"
    | "PARTIALLY_SOLD"
    | "IN_TRANSIT"
    | "FULLY_SOLD"
    | "RETURNED"
    | "CLOSED";
  totalValue: number; // sen
  notes: string;
  // Carrier metadata (migration 0066). Mirrors DeliveryOrder fields.
  driverId?: string | null;
  driverName?: string;
  driverContactPerson?: string;
  driverPhone?: string;
  vehicleId?: string | null;
  vehicleNo?: string;
  vehicleType?: string;
  // Lifecycle timestamps (migration 0066 + 0078). Stamped server-side on
  // status transitions PARTIALLY_SOLD / IN_TRANSIT / FULLY_SOLD / CLOSED.
  // inTransitAt added by migration 0078 — mirrors DO's 3-state shipping
  // lane (LOADED → IN_TRANSIT → DELIVERED).
  dispatchedAt?: string | null;
  inTransitAt?: string | null;
  deliveredAt?: string | null;
  acknowledgedAt?: string | null;
  // Linkage (migration 0066). consignmentOrderId is the parent CO;
  // hubId is the destination delivery branch.
  consignmentOrderId?: string | null;
  hubId?: string | null;
};

export const consignmentNotes: ConsignmentNote[] = [];

// ============================================================
// GOODS IN TRANSIT TRACKING (Section 4.31)
// ============================================================

export type TransitStatus = "ORDERED" | "SHIPPED" | "IN_TRANSIT" | "CUSTOMS" | "RECEIVED";

export type GoodsInTransit = {
  id: string;
  poId: string;
  poNumber: string;
  supplierId: string;
  supplierName: string;
  shippingMethod: "SEA" | "AIR" | "LAND" | "COURIER";
  containerNumber: string | null;
  trackingNumber: string | null;
  carrierName: string;
  status: TransitStatus;
  orderDate: string;
  shippedDate: string | null;
  expectedArrival: string;
  actualArrival: string | null;
  customsClearanceDate: string | null;
  customsStatus: "N/A" | "PENDING" | "CLEARED" | "HELD";
  currency: "MYR" | "CNY";
  productCost: number;
  shippingCost: number;
  customsDuty: number;
  exchangeRate: number | null;
  landedCost: number;
  items: { materialCode: string; materialName: string; quantity: number; unitCost: number }[];
  notes: string;
};

export const goodsInTransit: GoodsInTransit[] = [];

// ============================================================
// DEMAND FORECASTING & ANALYTICS (Section 4.25)
// ============================================================

export type ForecastEntry = {
  id: string;
  productId: string;
  productName: string;
  productCode: string;
  period: string; // "YYYY-MM"
  forecastQty: number;
  actualQty: number | null;
  method: "SMA_3" | "SMA_6" | "WMA";
  confidence: number; // 0-100
  createdDate: string;
};

export type HistoricalSales = {
  productId: string;
  productCode: string;
  productName: string;
  period: string; // "YYYY-MM"
  quantity: number;
  revenue: number; // sen
  customerId: string;
  customerName: string;
};

export type PromiseDateCalc = {
  productId: string;
  currentQueueDays: number;
  materialAvailability: "IN_STOCK" | "PARTIAL" | "NEED_ORDER";
  estimatedCompletionDays: number;
  promiseDate: string;
};

export const historicalSales: HistoricalSales[] = [];

export const forecastEntries: ForecastEntry[] = [];

export const promiseDateCalcs: PromiseDateCalc[] = [];

// ============================================================
// R&D (Research & Development) Projects
// ============================================================

export type RDProjectStage = "CONCEPT" | "DESIGN" | "PROTOTYPE" | "TESTING" | "APPROVED" | "PRODUCTION_READY";

export type RDPrototypeType = "FABRIC_SEWING" | "FRAMING";

export type RDPrototype = {
  id: string;
  projectId: string;
  prototypeType: RDPrototypeType;
  version: string;
  description: string;
  materialsCost: number;
  labourHours: number;
  testResults: string;
  feedback: string;
  improvements: string;
  defects: string;
  createdDate: string;
};

export type RDBOMItem = {
  id: string;
  materialCode: string;
  materialName: string;
  qty: number;
  unit: string;
  unitCostSen: number;
};

export type RDMaterialIssuance = {
  id: string;
  rdProjectId: string;
  rdProjectCode: string;
  materialId: string;
  materialCode: string;
  materialName: string;
  qty: number;
  unit: string;
  unitCostSen: number;
  totalCostSen: number;
  issuedDate: string;
  issuedBy: string;
  notes: string;
};

export type RDLabourLog = {
  id: string;
  rdProjectId: string;
  workerName: string;
  department: string;
  hours: number;
  date: string;
  description: string;
};

export type RDProjectType = "DEVELOPMENT" | "IMPROVEMENT" | "CLONE";

export type RDProject = {
  id: string;
  code: string;
  name: string;
  description: string;
  projectType: RDProjectType;
  productCategory: "BEDFRAME" | "SOFA" | "ACCESSORY";
  serviceId?: string;  // linked Return Case ID (for IMPROVEMENT type)
  currentStage: RDProjectStage;
  targetLaunchDate: string;
  assignedTeam: string[];
  milestones: { stage: RDProjectStage; targetDate: string; actualDate: string | null; approvedBy: string | null; photos?: string[] }[];
  totalBudget: number;
  actualCost: number;
  prototypes: RDPrototype[];
  productionBOM?: RDBOMItem[];
  materialIssuances?: RDMaterialIssuance[];
  labourLogs?: RDLabourLog[];
  // Clone-source fields (only meaningful when projectType === 'CLONE').
  sourceProductName?: string;
  sourceBrand?: string;
  sourcePurchaseRef?: string;
  sourceNotes?: string;
  // Cover photo — glanceable thumbnail of what the project is about. Stored
  // as a JPEG data URL via @/lib/image-compress.
  coverPhotoUrl?: string | null;
  createdDate: string;
  // DRAFT = idea backlog, NOT in Pipeline. Flipped to ACTIVE via the
  // "开启项目" button (POST /api/rd-projects/:id/start). See migration
  // 0090_rd_projects_draft_status.sql for the lifecycle definition.
  status: "DRAFT" | "ACTIVE" | "ON_HOLD" | "COMPLETED" | "CANCELLED";
  // Timestamp the project flipped DRAFT → ACTIVE. Null while in DRAFT.
  startedAt?: string | null;
};

export const rdProjects: RDProject[] = [];

// ============================================================
// PRICING CONFIG – Special Orders
// All surcharges in sen (1 RM = 100 sen)
//
// Constants live in @/lib/pricing-options so pages can import them
// without pulling in the full mock-data seed bundle. Re-exported here
// for back-compat with old imports.
// ============================================================
export type {
  DivanHeightOption,
  SpecialOrderOption,
  LegHeightOption,
} from "@/lib/pricing-options";
export {
  divanHeightOptions,
  specialOrderOptions,
  legHeightOptions,
  gapHeightOptions,
} from "@/lib/pricing-options";

// ─── Customer Hub (Parent + Branch architecture) ────────────────────
export type CustomerHub = {
  id: string;
  parentId: string | null; // null = is a parent or standalone
  creditorCode: string; // AutoCount format: 300-XXXX
  name: string;
  shortName: string; // e.g., "Acme KL"
  state: string; // KL, PG, SRW, SBH
  pic: string;
  picContact: string;
  picEmail: string;
  deliveryAddress: string;
  isParent: boolean;
  children?: string[]; // IDs of child branches
};

export const customerHubs: CustomerHub[] = [];

// ============================================================
// PRODUCT DEPARTMENT CONFIGS (matching Google Sheet "SKU" tab)
// Enhanced lookup with per-department category + estimated minutes,
// plus sub-assembly definitions.
// ============================================================

export type ProductDeptConfig = {
  productCode: string;
  unitM3: number;
  fabricUsage: number; // meters
  price2Sen: number; // secondary price (sen)
  fabCutCategory: string;
  fabCutMinutes: number;
  fabSewCategory: string;
  fabSewMinutes: number;
  foamCategory: string;
  foamMinutes: number;
  framingCategory: string;
  framingMinutes: number;
  upholsteryCategory: string;
  upholsteryMinutes: number;
  packingCategory: string;
  packingMinutes: number;
  subAssemblies: { code: string; name: string; quantity: number }[];
  heightsSubAssemblies: { code: string; name: string; quantity: number }[];
};

export const productDeptConfigs: ProductDeptConfig[] = [];

// ─── Lorry / Fleet Management ─────────────────────────────────────
export type LorryInfo = {
  id: string;
  name: string; // "Lorry 1", "Lorry 2"
  plateNumber: string;
  capacity: number; // M3 capacity
  driverName: string;
  driverContact: string;
  status: "AVAILABLE" | "IN_USE" | "MAINTENANCE";
};

export const lorries: LorryInfo[] = [];

// ─── 3PL Providers ─────────────────────────────────────────────────
export type ThreePLProvider = {
  id: string;
  name: string;
  phone: string;
  contactPerson: string;
  vehicleNo: string;
  vehicleType: string;
  capacityM3: number;
  ratePerTripSen: number;
  ratePerExtraDropSen: number;
  status: "ACTIVE" | "INACTIVE" | "ON_LEAVE";
  remarks: string;
  createdAt: string;
  updatedAt: string;
};

export const threePLProviders: ThreePLProvider[] = [];

// ─── Drivers alias (backward compat) ──────────────────────────────
export const drivers = threePLProviders;

// ─── Proof of Delivery ────────────────────────────────────────────
export type ProofOfDelivery = {
  receiverName: string;
  receiverIC: string;
  signatureDataUrl: string;
  photoDataUrls: string[];
  remarks: string;
  deliveredAt: string;
  capturedBy: string;
};

// ─── Enhanced Fabric Tracking (matches Google Sheet "Fabric" tab) ────
export type FabricTracking = {
  id: string;
  fabricCode: string;
  fabricDescription: string;
  fabricCategory: "B.M-FABR" | "S-FABR" | "S.M-FABR" | "LINING" | "WEBBING";
  priceTier: "PRICE_1" | "PRICE_2";
  price: number; // sen per meter
  soh: number; // Stock on Hand (meters)
  poOutstanding: number; // meters on order
  lastMonthUsage: number; // meters
  oneWeekUsage: number;
  twoWeeksUsage: number;
  oneMonthUsage: number;
  shortage: number; // negative = shortage
  reorderPoint: number;
  supplier: string;
  leadTimeDays: number;
};

export const fabricTrackings: FabricTracking[] = [];

// ─── P&L Multi-Dimensional Data ────────────────────────────────────

export type PLEntry = {
  id: string;
  period: string; // "YYYY-MM"
  accountCode: string;
  accountName: string;
  category: "REVENUE" | "COGS" | "OPERATING_EXPENSE" | "OTHER_INCOME" | "OTHER_EXPENSE";
  amount: number; // sen (positive values)
  productCategory?: "BEDFRAME" | "SOFA" | "ACCESSORY" | "ALL";
  customerId?: string;
  customerName?: string;
  state?: string;
};

export type BalanceSheetEntry = {
  id: string;
  accountCode: string;
  accountName: string;
  category: "CURRENT_ASSET" | "FIXED_ASSET" | "CURRENT_LIABILITY" | "LONG_TERM_LIABILITY" | "EQUITY";
  balance: number; // sen
  asOfDate: string;
};

// --- P&L Entries: 3 months (Jan-Mar 2026) by product category & customer ---

export const plEntries: PLEntry[] = [];

// --- Balance Sheet (as of 31 March 2026) ---

export const balanceSheetEntries: BalanceSheetEntry[] = [];

// ============================================================
// GRN (Goods Receipt Notes) & 3-Way Matching
// ============================================================

export type GRNItem = {
  poItemIndex: number;
  materialCode: string;
  materialName: string;
  orderedQty: number;
  receivedQty: number;
  acceptedQty: number;
  rejectedQty: number;
  rejectionReason: string | null;
  unitPrice: number; // sen
};

export type GoodsReceiptNote = {
  id: string;
  grnNumber: string; // GRN-YYMM-XXX
  poId: string;
  poNumber: string;
  supplierId: string;
  supplierName: string;
  receiveDate: string;
  receivedBy: string;
  items: GRNItem[];
  totalAmount: number; // sen
  qcStatus: "PENDING" | "PASSED" | "PARTIAL" | "FAILED";
  status: "DRAFT" | "CONFIRMED" | "POSTED";
  notes: string;
};

export type ThreeWayMatch = {
  id: string;
  poId: string;
  poNumber: string;
  grnId: string;
  grnNumber: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  supplierId: string;
  supplierName: string;
  matchStatus: "FULL_MATCH" | "PARTIAL_MATCH" | "MISMATCH" | "PENDING_INVOICE";
  poTotal: number; // sen
  grnTotal: number; // sen
  invoiceTotal: number | null; // sen
  variance: number; // sen (absolute difference)
  variancePercent: number;
  withinTolerance: boolean; // 2% tolerance
  items: {
    materialCode: string;
    poQty: number;
    grnQty: number;
    invoiceQty: number | null;
    poPrice: number;
    grnPrice: number;
    invoicePrice: number | null;
    matched: boolean;
  }[];
};

let _grnSeq = 6;
export function getNextGRNNumber(): string {
  return `GRN-2604-${String(_grnSeq++).padStart(3, "0")}`;
}

export const grns: GoodsReceiptNote[] = [];

export const threeWayMatches: ThreeWayMatch[] = [];

// ============================================================
// PRICE OVERRIDE & SO STATUS CHANGE AUDIT TRAIL
// ============================================================

export type PriceOverride = {
  id: string;
  soId: string;
  soNumber: string;
  lineIndex: number;
  originalPrice: number; // sen
  overridePrice: number; // sen
  reason: string;
  approvedBy: string;
  timestamp: string;
};

export type SOStatusChange = {
  id: string;
  soId: string;
  fromStatus: string;
  toStatus: string;
  changedBy: string;
  timestamp: string;
  notes: string;
  autoActions: string[]; // e.g., ["Created PO SO-2604-001-01"]
};

export const priceOverrides: PriceOverride[] = [];
export const soStatusChanges: SOStatusChange[] = [];

// ============================================================
// CREDIT NOTES, DEBIT NOTES, PAYMENT RECORDS
// ============================================================

export type CreditNote = {
  id: string;
  noteNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  date: string;
  reason: "RETURN" | "PRICE_ADJUSTMENT" | "DAMAGE" | "OVERCHARGE" | "OTHER";
  reasonDetail: string;
  items: { description: string; quantity: number; unitPrice: number; total: number }[];
  totalAmount: number;
  status: "DRAFT" | "APPROVED" | "POSTED";
  approvedBy: string | null;
};

export type DebitNote = {
  id: string;
  noteNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  date: string;
  reason: "UNDERCHARGE" | "ADDITIONAL_CHARGE" | "PRICE_ADJUSTMENT" | "OTHER";
  reasonDetail: string;
  items: { description: string; quantity: number; unitPrice: number; total: number }[];
  totalAmount: number;
  status: "DRAFT" | "APPROVED" | "POSTED";
  approvedBy: string | null;
};

export type PaymentRecord = {
  id: string;
  receiptNumber: string;
  customerId: string;
  customerName: string;
  date: string;
  amount: number;
  method: "BANK_TRANSFER" | "CHEQUE" | "CASH" | "CREDIT_CARD";
  reference: string;
  allocations: { invoiceId: string; invoiceNumber: string; amount: number }[];
  status: "RECEIVED" | "CLEARED" | "BOUNCED";
};

let _cnSeq = 4;
export function getNextCNNo(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `CN-${yymm}-${String(_cnSeq++).padStart(3, "0")}`;
}

let _dnSeq = 3;
export function getNextDNNo(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `DN-${yymm}-${String(_dnSeq++).padStart(3, "0")}`;
}

let _recSeq = 7;
export function getNextReceiptNo(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, "0")}`;
  return `REC-${yymm}-${String(_recSeq++).padStart(3, "0")}`;
}

export const creditNotes: CreditNote[] = [];

export const debitNotes: DebitNote[] = [];

export const paymentRecords: PaymentRecord[] = [];

// ============================================================
// PAYSLIP DETAILS - Malaysian Statutory Deductions & OT
// ============================================================

export type PayslipDetail = {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeNo: string;
  departmentCode: string;
  period: string; // "YYYY-MM"
  basicSalary: number; // sen
  workingDays: number;
  // Contracted hours/day for THIS worker (default 9). Additive, display-only —
  // feeds the payslip "Hourly Rate: basic / (days x hours)" formula label so it
  // matches the rate (which is already per-worker). Optional so older payloads
  // that omit it fall back to 9. See BUG-2026-07-17-012.
  workingHoursPerDay?: number;
  otWeekdayHours: number;
  otSundayHours: number;
  otPHHours: number;
  hourlyRate: number; // sen - calculated: basicSalary / (workingDays * workingHoursPerDay)
  otWeekdayAmount: number; // hourlyRate * 1.5 * hours
  otSundayAmount: number; // hourlyRate * 2.0 * hours
  otPHAmount: number; // hourlyRate * 3.0 * hours
  totalOT: number;
  allowances: number;
  grossPay: number; // basic + OT + allowances
  epfEmployee: number; // 11% of basic
  epfEmployer: number; // 13% of basic
  socsoEmployee: number;
  socsoEmployer: number;
  eisEmployee: number;
  eisEmployer: number;
  pcb: number; // tax deduction
  /** Provenance of `pcb`. See src/lib/pcb.ts — a 0 is only "no tax was due"
   *  when this says something was actually computed. */
  pcbStatus?: string | null;
  totalDeductions: number;
  netPay: number; // gross - deductions
  bankAccount: string;
  status: "DRAFT" | "APPROVED" | "PAID";
};

// Malaysian statutory calculation helpers
export function calcHourlyRate(basicSalarySen: number): number {
  return Math.round(basicSalarySen / (26 * 9));
}

export function calcOT(hourlyRateSen: number, weekdayHrs: number, sundayHrs: number, phHrs: number) {
  const weekday = Math.round(hourlyRateSen * 1.5 * weekdayHrs);
  const sunday = Math.round(hourlyRateSen * 2.0 * sundayHrs);
  const ph = Math.round(hourlyRateSen * 3.0 * phHrs);
  return { weekday, sunday, ph, total: weekday + sunday + ph };
}

export function calcStatutory(basicSalarySen: number) {
  return {
    epfEmployee: Math.round(basicSalarySen * 0.11),
    epfEmployer: Math.round(basicSalarySen * 0.13),
    socsoEmployee: 745,   // ~RM 7.45 for salary bracket RM1800-2200
    socsoEmployer: 2615,  // ~RM 26.15
    eisEmployee: 390,     // ~RM 3.90
    eisEmployer: 390,     // ~RM 3.90
    // NOT a computed withholding. The comment that used to sit here asserted,
    // as fact, that people from overseas owe nothing at this salary — a tax
    // claim nobody had worked out, and backwards: a NON-RESIDENT is withheld
    // a flat 30% of gross from the first ringgit. Seed rows carry no tax
    // profile, so the real engine's answer for them is "not computed"; the
    // status below is what makes every screen render "—" instead of RM 0.00.
    // The live engine is resolvePcb in src/lib/pcb.ts — this helper only
    // builds demo rows and must never grow a second tax calculation.
    pcb: 0,
    pcbStatus: "UNKNOWN" as const,
  };
}

let _payslipIdCounter = 1;
export function getNextPayslipId(): string {
  return `PS-${String(_payslipIdCounter++).padStart(5, "0")}`;
}

function generatePayslipForWorker(
  worker: Worker,
  period: string,
  otWeekday: number,
  otSunday: number,
  otPH: number,
  allowances: number,
  status: "DRAFT" | "APPROVED" | "PAID" = "DRAFT"
): PayslipDetail {
  const hourlyRate = calcHourlyRate(worker.basicSalarySen);
  const ot = calcOT(hourlyRate, otWeekday, otSunday, otPH);
  const grossPay = worker.basicSalarySen + ot.total + allowances;
  const stat = calcStatutory(worker.basicSalarySen);
  const totalDeductions = stat.epfEmployee + stat.socsoEmployee + stat.eisEmployee + stat.pcb;
  const netPay = grossPay - totalDeductions;

  return {
    id: getNextPayslipId(),
    employeeId: worker.id,
    employeeName: worker.name,
    employeeNo: worker.empNo,
    departmentCode: worker.departmentCode,
    period,
    basicSalary: worker.basicSalarySen,
    workingDays: worker.workingDaysPerMonth,
    otWeekdayHours: otWeekday,
    otSundayHours: otSunday,
    otPHHours: otPH,
    hourlyRate,
    otWeekdayAmount: ot.weekday,
    otSundayAmount: ot.sunday,
    otPHAmount: ot.ph,
    totalOT: ot.total,
    allowances,
    grossPay,
    epfEmployee: stat.epfEmployee,
    epfEmployer: stat.epfEmployer,
    socsoEmployee: stat.socsoEmployee,
    socsoEmployer: stat.socsoEmployer,
    eisEmployee: stat.eisEmployee,
    eisEmployer: stat.eisEmployer,
    pcb: stat.pcb,
    pcbStatus: stat.pcbStatus,
    totalDeductions,
    netPay,
    // Blank, never invented. This used to emit `CIMB-<empNo>XXXX`, which the
    // seed carried into the real payslips table, and a payslip that prints a
    // made-up account is worse than one that prints nothing (owner 2026-08-01:
    // 「假的acc就不要放了 放空都好过放假的」). A real account arrives via the
    // worker record; until then the document says so.
    bankAccount: "",
    status,
  };
}

// Pre-populated payslip data for March & February 2026
export const payslipDetails: PayslipDetail[] = [];

// ============================================================
// BACKWARD SCHEDULING - Department Lead Times & Schedule Entries
// ============================================================

export type DeptLeadTime = {
  deptCode: string;
  deptName: string;
  bedframeDays: number;
  sofaDays: number;
};

export type ScheduleEntry = {
  id: string;
  productionOrderId: string;
  soNumber: string;
  productCode: string;
  category: "BEDFRAME" | "SOFA";
  customerDeliveryDate: string;
  customerName: string;
  deptSchedule: {
    deptCode: string;
    deptName: string;
    startDate: string;
    endDate: string;
    minutes: number;
    status: "SCHEDULED" | "IN_PROGRESS" | "COMPLETED" | "OVERDUE";
  }[];
  hookkaExpectedDD: string;
};

export const deptLeadTimes: DeptLeadTime[] = [];

export const scheduleEntries: ScheduleEntry[] = [];

// ============================================================
// BOM (Bill of Materials) Visual Editor - Multi-Level BOM Tree
// ============================================================

export type WIPType = "HEADBOARD" | "DIVAN" | "SOFA_BASE" | "SOFA_CUSHION" | "SOFA_ARMREST" | "SOFA_HEADREST";

export type BOMNode = {
  id: string;
  productCode: string;
  name: string;
  level: number;
  type: "FINISHED_GOOD" | "SUB_ASSEMBLY" | "MATERIAL";
  wipType?: WIPType; // WIP category when type is SUB_ASSEMBLY
  inventoryCode?: string; // link to rawMaterials itemCode
  quantity: number;
  unit: string;
  stockAccount: string;
  routing: { department: string; deptCode: string; category: string; minutes: number }[];
  children: BOMNode[];
  materials: { code: string; name: string; qty: number; unit: string; wastePct: number; costPerUnit: number; inventoryCode?: string }[];
};

export type BOMVersion = {
  id: string;
  productId: string;
  productCode: string;
  version: string;
  status: "ACTIVE" | "DRAFT" | "OBSOLETE";
  effectiveFrom: string;
  effectiveTo: string | null;
  tree: BOMNode;
  totalMinutes: number;
  labourCost: number;
  materialCost: number;
  totalCost: number;
};

const LABOUR_RATE_SEN_PER_MIN = 14.6;

export const bomVersions: BOMVersion[] = [];

// ============================================================
// BOM Templates - defines production routing per product
// ============================================================

export type BOMTemplateProcess = {
  dept: string;
  deptCode: string;
  category: string;
  minutes: number;
};

// Code segment: either a literal word ("Divan-") or a variant placeholder
// (DIVAN_HEIGHT, SIZE, FABRIC, MODULE, PRODUCT_CODE, LEG_HEIGHT, TOTAL_HEIGHT).
// Matches the shape the BOM Module Builder writes to localStorage and now
// syncs to the server via PUT /api/bom/templates.
export type BOMCodeSegment = {
  type: "word" | "variant";
  variantCategory?: string;
  value: string;
  autoDetect?: boolean;
};

export type BOMTemplateWIP = {
  id: string;
  wipCode: string;
  // Optional code template; when present, used at SO confirm time to
  // interpolate real SO item values (divan height, size, fabric...) into
  // a human-readable WIP label like `8" Divan- 6FT`. Falls back to wipCode
  // when missing (legacy / seed templates).
  codeSegments?: BOMCodeSegment[];
  wipType: WIPType;
  quantity: number;
  processes: BOMTemplateProcess[];
  // Recursive sub-WIPs — each child is its own node with its own
  // codeSegments, processes, and further children. Matches the BOM
  // Module Builder's nested tree model.
  children?: BOMTemplateWIP[];
  // Raw materials required by this WIP component.
  // Each material links to rawMaterials via inventoryCode → itemCode.
  materials?: { code: string; name: string; qty: number; unit: string; inventoryCode?: string; autoDetect?: "FABRIC" | "LEG" }[];
  // Substitute / alternative materials for this WIP component.
  // Most commonly used for fabric substitution.
  substitutes?: MaterialSubstitute[];
};

export type BOMVersionStatus = "DRAFT" | "ACTIVE" | "OBSOLETE";

export type BOMTemplate = {
  id: string;
  productCode: string;
  baseModel: string;
  category: "BEDFRAME" | "SOFA";
  l1Processes: BOMTemplateProcess[];
  wipComponents: BOMTemplateWIP[];
  // Version control fields
  version: string;              // "1.0", "2.0", etc.
  versionStatus: BOMVersionStatus;
  effectiveFrom: string;        // ISO date
  effectiveTo?: string;         // ISO date, null/undefined = no end
  changeLog?: string;           // e.g. "Changed plywood from 12mm to 15mm"
};

// -- Bedframe BOM process constants --
// L1 (FG-level) processes intentionally empty — real BOMs have no FG layer.
// All production work lives on per-WIP routes (Divan / Headboard).
const BF_L1: BOMTemplateProcess[] = [];

// ---------------------------------------------------------------------------
// Bedframe BOM — mirrors the user's real BOM Module Builder tree for
// 1003-(K) exactly as shown in the app UI:
//
//   L2  "8" Divan- 6FT"                → Packing, Upholstery
//     L3  "8" Divan- 6FT Foam"         → Webbing
//       L4  "8" Divan- 6FT Frame"      → Framing
//         L5  "8" Divan- 6FT (WD)"     → Wood Cut
//     L3  "8" Divan- 6FT PC151-01"     → Fab Sew
//
// Each nested node carries its OWN codeSegments so the walker emits a
// card labeled with that node's resolved code into the dept its
// `processes` list points to. Same pattern applies to HB (kept flat 5
// processes for now — update when user shares HB BOM structure).
// ---------------------------------------------------------------------------

// Parent-level code segments — matches BOM Builder default.
const BF_DIVAN_PARENT_SEGS: BOMCodeSegment[] = [
  { type: "variant", variantCategory: "DIVAN_HEIGHT", value: "", autoDetect: true },
  { type: "word", value: "Divan-" },
  { type: "variant", variantCategory: "SIZE", value: "", autoDetect: true },
];
const BF_HB_PARENT_SEGS: BOMCodeSegment[] = [
  { type: "variant", variantCategory: "PRODUCT_CODE", value: "", autoDetect: true },
  { type: "word", value: "-HB" },
  { type: "variant", variantCategory: "TOTAL_HEIGHT", value: "", autoDetect: true },
];

// Helper: build Divan child segs = parent segs + literal suffix word.
function bfDivanChildSegs(suffix: string): BOMCodeSegment[] {
  return [...BF_DIVAN_PARENT_SEGS, { type: "word", value: suffix }];
}
// Helper: build Divan child segs with a {FABRIC} placeholder + optional trailing word.
function bfDivanFabricSegs(trailing?: string): BOMCodeSegment[] {
  const segs: BOMCodeSegment[] = [
    ...BF_DIVAN_PARENT_SEGS,
    { type: "variant", variantCategory: "FABRIC", value: "", autoDetect: true },
  ];
  if (trailing) segs.push({ type: "word", value: trailing });
  return segs;
}
// Helper: build HB child segs = parent segs + literal suffix word.
function bfHbChildSegs(suffix: string): BOMCodeSegment[] {
  return [...BF_HB_PARENT_SEGS, { type: "word", value: suffix }];
}
// Helper: build HB child segs with a {FABRIC} placeholder and optional words
// before/after the fabric token (e.g. `{FABRIC} Foam` or `{FABRIC} (FC)`).
function bfHbFabricSegs(trailing?: string): BOMCodeSegment[] {
  const segs: BOMCodeSegment[] = [
    ...BF_HB_PARENT_SEGS,
    { type: "variant", variantCategory: "FABRIC", value: "", autoDetect: true },
  ];
  if (trailing) segs.push({ type: "word", value: trailing });
  return segs;
}

// Build the nested Divan sub-tree. Mirrors the real BOM structure as
// authored in the BOM Module Builder:
//   Parent: `{DIVAN_HEIGHT} Divan- {SIZE}`  (Upholstery + Packing)
//    ├─ Foam                               (Webbing)
//    │   └─ Frame                          (Framing)
//    │       └─ (WD)                       (Wood Cut)
//    └─ {FABRIC}                           (Fab Sew)
//        └─ {FABRIC} (FC)                  (Fab Cut)
function bfDivanChildren(productCode: string): BOMTemplateWIP[] {
  return [
    {
      id: `wip-dv-foam-${productCode}`,
      wipCode: "Foam",
      codeSegments: bfDivanChildSegs("Foam"),
      wipType: "DIVAN",
      quantity: 1,
      processes: [
        { dept: "Webbing", deptCode: "WEBBING", category: "CAT 1", minutes: 4 },
      ],
      children: [
        {
          id: `wip-dv-frame-${productCode}`,
          wipCode: "Frame",
          codeSegments: bfDivanChildSegs("Frame"),
          wipType: "DIVAN",
          quantity: 1,
          processes: [
            { dept: "Framing", deptCode: "FRAMING", category: "CAT 1", minutes: 20 },
          ],
          children: [
            {
              id: `wip-dv-wd-${productCode}`,
              wipCode: "(WD)",
              codeSegments: bfDivanChildSegs("(WD)"),
              wipType: "DIVAN",
              quantity: 1,
              processes: [
                { dept: "Wood Cutting", deptCode: "WOOD_CUT", category: "CAT 1", minutes: 20 },
              ],
              children: [],
            },
          ],
        },
      ],
    },
    {
      id: `wip-dv-fab-${productCode}`,
      wipCode: "Fabric",
      codeSegments: bfDivanFabricSegs(),
      wipType: "DIVAN",
      quantity: 1,
      processes: [
        { dept: "Fab Sew", deptCode: "FAB_SEW", category: "CAT 1", minutes: 30 },
      ],
      substitutes: [
        { materialId: "fab-pc200", materialName: "PC200", materialCategory: "BM_FABRIC", costDiffPercent: 5, priority: 1, notes: "Slightly heavier weight, same colour range" },
        { materialId: "fab-avani", materialName: "AVANI 01", materialCategory: "BM_FABRIC", costDiffPercent: -3, priority: 2, notes: "Budget alternative, fewer colour options" },
      ],
      children: [
        {
          id: `wip-dv-fc-${productCode}`,
          wipCode: "(FC)",
          codeSegments: bfDivanFabricSegs("(FC)"),
          wipType: "DIVAN",
          quantity: 1,
          processes: [
            { dept: "Fabric Cutting", deptCode: "FAB_CUT", category: "CAT 1", minutes: 15 },
          ],
          children: [],
        },
      ],
    },
  ];
}

// Build the nested HB sub-tree. Mirrors the real BOM structure:
//   Parent: `{PRODUCT_CODE} -HB {TOTAL_HEIGHT}`  (Upholstery + Packing)
//    ├─ Webbing                               (Webbing)
//    │   └─ Frame                             (Framing)
//    │       └─ (WD)                          (Wood Cut)
//    └─ {FABRIC} Foam                         (Foam)
//        └─ {FABRIC}                          (Fab Sew)
//            └─ {FABRIC} (FC)                 (Fab Cut)
function bfHbChildren(productCode: string): BOMTemplateWIP[] {
  return [
    {
      id: `wip-hb-web-${productCode}`,
      wipCode: "Webbing",
      codeSegments: bfHbChildSegs("Webbing"),
      wipType: "HEADBOARD",
      quantity: 1,
      processes: [
        { dept: "Webbing", deptCode: "WEBBING", category: "CAT 7", minutes: 20 },
      ],
      children: [
        {
          id: `wip-hb-frame-${productCode}`,
          wipCode: "Frame",
          codeSegments: bfHbChildSegs("Frame"),
          wipType: "HEADBOARD",
          quantity: 1,
          processes: [
            { dept: "Framing", deptCode: "FRAMING", category: "CAT 4", minutes: 40 },
          ],
          children: [
            {
              id: `wip-hb-wd-${productCode}`,
              wipCode: "(WD)",
              codeSegments: bfHbChildSegs("(WD)"),
              wipType: "HEADBOARD",
              quantity: 1,
              processes: [
                { dept: "Wood Cutting", deptCode: "WOOD_CUT", category: "CAT 5", minutes: 10 },
              ],
              children: [],
            },
          ],
        },
      ],
    },
    {
      id: `wip-hb-foam-${productCode}`,
      wipCode: "Foam",
      codeSegments: bfHbFabricSegs("Foam"),
      wipType: "HEADBOARD",
      quantity: 1,
      processes: [
        { dept: "Foam Bonding", deptCode: "FOAM", category: "CAT 4", minutes: 25 },
      ],
      children: [
        {
          id: `wip-hb-fab-${productCode}`,
          wipCode: "Fabric",
          codeSegments: bfHbFabricSegs(),
          wipType: "HEADBOARD",
          quantity: 1,
          processes: [
            { dept: "Fab Sew", deptCode: "FAB_SEW", category: "CAT 4", minutes: 30 },
          ],
          substitutes: [
            { materialId: "fab-pc200", materialName: "PC200", materialCategory: "BM_FABRIC", costDiffPercent: 5, priority: 1, notes: "Slightly heavier weight, same colour range" },
            { materialId: "fab-avani", materialName: "AVANI 01", materialCategory: "BM_FABRIC", costDiffPercent: -3, priority: 2, notes: "Budget alternative, fewer colour options" },
          ],
          children: [
            {
              id: `wip-hb-fc-${productCode}`,
              wipCode: "(FC)",
              codeSegments: bfHbFabricSegs("(FC)"),
              wipType: "HEADBOARD",
              quantity: 1,
              processes: [
                { dept: "Fabric Cutting", deptCode: "FAB_CUT", category: "CAT 3", minutes: 15 },
              ],
              children: [],
            },
          ],
        },
      ],
    },
  ];
}

// -- Sofa BOM process constants --
// Sofa assembles at Upholstery — Base/Cushion/Arm come out of earlier depts
// as separate pieces, then Upholstery both upholsters and JOINS them into
// one finished sofa. So Upholstery stays per-WIP (one job card + sticker per
// piece), but Packing sits at FG/L1 level (a single job card + sticker for
// the assembled unit — see BOM Builder screenshot at bom-structure tab).
const SF_L1: BOMTemplateProcess[] = [
  { dept: "Packing", deptCode: "PACKING", category: "CAT 1", minutes: 40 },
];

const SF_BASE: BOMTemplateProcess[] = [
  { dept: "Fabric Sewing", deptCode: "FAB_SEW", category: "CAT 4", minutes: 150 },
  { dept: "Foam Bonding",  deptCode: "FOAM",    category: "CAT 4", minutes: 30  },
  { dept: "Wood Cutting",  deptCode: "WOOD_CUT", category: "CAT 4", minutes: 30 },
  { dept: "Framing",       deptCode: "FRAMING", category: "CAT 4", minutes: 40  },
  { dept: "Webbing",       deptCode: "WEBBING", category: "CAT 4", minutes: 20  },
  { dept: "Upholstery",    deptCode: "UPHOLSTERY", category: "CAT 4", minutes: 45 },
];
const SF_CUSHION: BOMTemplateProcess[] = [
  { dept: "Fabric Sewing", deptCode: "FAB_SEW", category: "CAT 1", minutes: 40 },
  { dept: "Foam Bonding",  deptCode: "FOAM",    category: "CAT 1", minutes: 15 },
  { dept: "Wood Cutting",  deptCode: "WOOD_CUT", category: "CAT 1", minutes: 15 },
  { dept: "Framing",       deptCode: "FRAMING", category: "CAT 1", minutes: 15 },
  { dept: "Webbing",       deptCode: "WEBBING", category: "CAT 1", minutes: 15 },
  { dept: "Upholstery",    deptCode: "UPHOLSTERY", category: "CAT 1", minutes: 15 },
];
const SF_ARM: BOMTemplateProcess[] = [
  { dept: "Fabric Sewing", deptCode: "FAB_SEW", category: "CAT 2", minutes: 30 },
  { dept: "Foam Bonding",  deptCode: "FOAM",    category: "CAT 2", minutes: 25 },
  { dept: "Wood Cutting",  deptCode: "WOOD_CUT", category: "CAT 1", minutes: 10 },
  { dept: "Framing",       deptCode: "FRAMING", category: "CAT 3", minutes: 25 },
  { dept: "Webbing",       deptCode: "WEBBING", category: "CAT 1", minutes: 10 },
  { dept: "Upholstery",    deptCode: "UPHOLSTERY", category: "CAT 2", minutes: 25 },
];

function mkBedframeBOMTemplate(productCode: string, baseModel: string, sizeLabel: string, sizeCode: string): BOMTemplate {
  const divanQty = (sizeCode === "K" || sizeCode === "Q" || sizeCode === "SK" || sizeCode === "SP") ? 2 : 1;
  // Parent WIP nodes carry ZERO processes — all production work lives
  // on their child sub-WIPs (`(WD)` / `Frame` / `Foam` / `UPH` / `PKG`)
  // so each dept card shows the full suffixed label.
  return {
    id: `bom-tpl-${productCode}`,
    productCode,
    baseModel,
    category: "BEDFRAME",
    l1Processes: BF_L1,
    version: "1.0",
    versionStatus: "ACTIVE" as BOMVersionStatus,
    effectiveFrom: "2026-01-01T00:00:00+08:00",
    wipComponents: [
      {
        id: `wip-dv-${productCode}`,
        wipCode: `Divan ${sizeLabel}`,
        codeSegments: BF_DIVAN_PARENT_SEGS,
        wipType: "DIVAN",
        quantity: divanQty,
        // Parent L2 only holds Packing + Upholstery — matches the
        // BOM Module Builder screenshot. Earlier-flow depts live in
        // the nested L3/L4/L5 children below.
        processes: [
          { dept: "Upholstery", deptCode: "UPHOLSTERY", category: "CAT 3", minutes: 15 },
          { dept: "Packing",    deptCode: "PACKING",    category: "CAT 3", minutes: 20 },
        ],
        children: bfDivanChildren(productCode),
      },
      {
        id: `wip-hb-${productCode}`,
        wipCode: `HB ${sizeLabel}`,
        codeSegments: BF_HB_PARENT_SEGS,
        wipType: "HEADBOARD",
        quantity: 1,
        // Parent L2 only holds Upholstery + Packing — everything else
        // lives in the nested child tree below.
        processes: [
          { dept: "Upholstery", deptCode: "UPHOLSTERY", category: "CAT 4", minutes: 40 },
          { dept: "Packing",    deptCode: "PACKING",    category: "CAT 2", minutes: 30 },
        ],
        children: bfHbChildren(productCode),
      },
    ],
  };
}

// Default codeSegments for sofa WIPs — mirror what the BOM Builder would
// produce. Base uses module key (`Base 1NA` / `Base 3NA`). Cushion and
// arms are literal labels; arms prepend the side word resolved from the
// product's sizeCode (LHF/RHF) at template-creation time, so they stay
// static segments.
const SF_BASE_SEGS: BOMCodeSegment[] = [
  { type: "word", value: "Base" },
  { type: "variant", variantCategory: "MODULE", value: "", autoDetect: true },
];
const SF_CUSHION_SEGS: BOMCodeSegment[] = [
  { type: "word", value: "Cushion" },
];

function mkSofaBOMTemplate(productCode: string, baseModel: string, sizeCode: string, hasArm: boolean): BOMTemplate {
  // Human-readable codes: `Base 1NA`, `Cushion`, `Left Arm` / `Right Arm`.
  const side = sizeCode.includes("LHF") ? "Left" : sizeCode.includes("RHF") ? "Right" : "Left";
  const wips: BOMTemplateWIP[] = [
    { id: `wip-base-${productCode}`, wipCode: `Base ${sizeCode}`.trim(), codeSegments: SF_BASE_SEGS, wipType: "SOFA_BASE", quantity: 1, processes: SF_BASE, children: [] },
    { id: `wip-cush-${productCode}`, wipCode: `Cushion`, codeSegments: SF_CUSHION_SEGS, wipType: "SOFA_CUSHION", quantity: 1, processes: SF_CUSHION, children: [] },
  ];
  if (hasArm) {
    // Side is baked into the template at creation time — no placeholder
    // for it because there's no "ARM_SIDE" variant in the Builder.
    const armSegs: BOMCodeSegment[] = [
      { type: "word", value: `${side} Arm` },
    ];
    wips.push({ id: `wip-arm-${productCode}`, wipCode: `${side} Arm`, codeSegments: armSegs, wipType: "SOFA_ARMREST", quantity: 1, processes: SF_ARM, children: [] });
  }
  return {
    id: `bom-tpl-${productCode}`,
    productCode,
    baseModel,
    category: "SOFA",
    l1Processes: SF_L1,
    version: "1.0",
    versionStatus: "ACTIVE" as BOMVersionStatus,
    effectiveFrom: "2026-01-01T00:00:00+08:00",
    wipComponents: wips,
  };
}

// Generate BOM templates for all products
export const bomTemplates: BOMTemplate[] = products.map((p) => {
  if (p.category === "BEDFRAME") {
    return mkBedframeBOMTemplate(p.code, p.baseModel, p.sizeLabel, p.sizeCode);
  } else {
    const hasArm = /\dA/.test(p.sizeCode);
    return mkSofaBOMTemplate(p.code, p.baseModel, p.sizeCode, hasArm);
  }
});

// ---------------------------------------------------------------------------
// BOM Version Control — demo v2.0 DRAFT templates for 1003-(K) and 5530-1NA.
// These represent pending BOM revisions that production can preview before
// activating. The v1.0 ACTIVE versions above remain the working BOMs.
// ---------------------------------------------------------------------------
{
  // 1003-(K) v2.0 DRAFT — upgraded plywood & foam density
  const v1 = bomTemplates.find((t) => t.productCode === "1003-(K)" && t.version === "1.0");
  if (v1) {
    bomTemplates.push({
      ...(JSON.parse(JSON.stringify(v1)) as typeof v1),
      id: `bom-tpl-1003-(K)-v2`,
      version: "2.0",
      versionStatus: "DRAFT",
      effectiveFrom: "2026-05-01T00:00:00+08:00",
      changeLog: "Upgraded plywood from 12mm to 15mm; increased foam density to 32D for better durability",
    });
  }

  // 5530-1NA v2.0 DRAFT — reinforced base frame
  const v2 = bomTemplates.find((t) => t.productCode === "5530-1NA" && t.version === "1.0");
  if (v2) {
    bomTemplates.push({
      ...(JSON.parse(JSON.stringify(v2)) as typeof v2),
      id: `bom-tpl-5530-1NA-v2`,
      version: "2.0",
      versionStatus: "DRAFT",
      effectiveFrom: "2026-05-01T00:00:00+08:00",
      changeLog: "Reinforced sofa base frame with cross bracing; added 2mm thicker webbing",
    });
  }
}

// HMR reset marker: bump to force Next.js to re-evaluate this module and
// reset in-memory SO statuses from the source literals (unsticks SOs that
// got mutated to CONFIRMED by the old broken confirm route).
// Bump: 8 — Added BOM version control fields
// ---------------------------------------------------------------------------
// Stub exports — original data wiped by splice tooling, stubbed so API routes
// compile. TODO: restore seeds when needed.
// ---------------------------------------------------------------------------
export const invoices: Invoice[] = [];
export const attendanceRecords: AttendanceRecord[] = [];
export function getNextInvoiceNo(): string {
  return `INV-${Date.now()}`;
}

// ---------------------------------------------------------------------------
// Production Lead Times
// ---------------------------------------------------------------------------
// Per-department offsets (in calendar days) used to backward-schedule job
// cards from the customer delivery date when a Sales Order is confirmed.
//
// Example (Bedframe): if the customer wants delivery on 25 Apr, the
// `hookkaExpectedDD` is computed as 25 − 2 = 23 Apr, then each dept card
// is due that many more days earlier — e.g. Upholstery 23 − 2 = 21 Apr,
// Framing 23 − 3 = 20 Apr, Wood Cutting 23 − 4 = 19 Apr, etc.
//
// Values come from the user's lead-time sheet (L/M/N columns). They are
// mutable via PUT /api/production/leadtimes so the Planning page can edit.
export type LeadTimeCategory = "BEDFRAME" | "SOFA";
export type ProductionLeadTimes = Record<LeadTimeCategory, Record<string, number>>;

export const productionLeadTimes: ProductionLeadTimes = {
  BEDFRAME: {
    FAB_CUT: 7,
    FAB_SEW: 5,
    FOAM: 3,
    WOOD_CUT: 4,
    FRAMING: 3,
    UPHOLSTERY: 2,
    PACKING: 2,
    WEBBING: 3,
    HOOKKA_DD: 2,
  },
  SOFA: {
    FAB_CUT: 10,
    FAB_SEW: 8,
    FOAM: 5,
    WOOD_CUT: 7,
    FRAMING: 6,
    UPHOLSTERY: 4,
    PACKING: 3,
    WEBBING: 6,
    HOOKKA_DD: 1,
  },
};

// ---------------------------------------------------------------------------
// BOM WIP Code interpolation
// ---------------------------------------------------------------------------
// The BOM Module Builder lets users design WIP code templates with mixed
// literal words and variant placeholders like `{DIVAN_HEIGHT} Divan- {SIZE}`.
// At SO confirm time we resolve those placeholders against the real SO item
// (divan height, size, fabric...) so the job card's WIP label shows exactly
// what the builder's sample row shows, e.g. `8" Divan- 6FT`.
//
// If an item doesn't carry the value (e.g. no divan height on an accessory),
// the placeholder is dropped so we don't end up with `{DIVAN_HEIGHT} Divan-`.
export type WipCodeContext = {
  productCode?: string;
  sizeLabel?: string;
  sizeCode?: string;
  fabricCode?: string;
  divanHeightInches?: number | null;
  legHeightInches?: number | null;
  gapInches?: number | null;
};

function formatInches(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "";
  return `${v}"`;
}

export function resolveWipCode(
  segments: BOMCodeSegment[] | undefined,
  ctx: WipCodeContext,
  fallback: string,
): string {
  if (!segments || segments.length === 0) return fallback;
  const divanH = formatInches(ctx.divanHeightInches);
  const legH = formatInches(ctx.legHeightInches);
  // TOTAL_HEIGHT = gap + divan + leg (matches sales page edit/create formula)
  const totalH = (() => {
    const g = ctx.gapInches ?? 0;
    const d = ctx.divanHeightInches ?? 0;
    const l = ctx.legHeightInches ?? 0;
    const sum = g + d + l;
    return sum > 0 ? `${sum}"` : "";
  })();
  const samples: Record<string, string> = {
    PRODUCT_CODE: ctx.productCode || "",
    SIZE: ctx.sizeLabel || "",
    DIVAN_HEIGHT: divanH,
    LEG_HEIGHT: legH,
    TOTAL_HEIGHT: totalH,
    FABRIC: ctx.fabricCode || "",
    MODULE: ctx.sizeCode || "",
    SPECIAL: "",
  };

  const parts = segments
    .map((s) => {
      if (s.type === "word") return s.value || "";
      const cat = s.variantCategory || "";
      if (s.value && !s.autoDetect) return s.value;
      return samples[cat] || "";
    })
    .filter((p) => p && p.trim().length > 0);

  if (parts.length === 0) return fallback;
  return parts.join(" ");
}

// Helper: given a target customer delivery date (ISO yyyy-mm-dd) and a
// production category, compute the due-date offsets for each dept and the
// derived hookka expected delivery date.
// Returns dept → ISO date, plus the hookkaExpectedDD.
export function computeBackwardSchedule(
  customerDeliveryDate: string,
  category: LeadTimeCategory,
): { hookkaExpectedDD: string; deptDueDates: Record<string, string> } {
  const cfg = productionLeadTimes[category] || productionLeadTimes.BEDFRAME;
  const cdd = new Date(customerDeliveryDate);
  const hookkaDDOffset = cfg.HOOKKA_DD ?? 0;
  const hookkaExpected = new Date(cdd);
  hookkaExpected.setDate(hookkaExpected.getDate() - hookkaDDOffset);
  const hookkaExpectedISO = hookkaExpected.toISOString().split("T")[0];

  const deptDueDates: Record<string, string> = {};
  for (const [deptCode, daysBack] of Object.entries(cfg)) {
    if (deptCode === "HOOKKA_DD") continue;
    const d = new Date(hookkaExpected);
    d.setDate(d.getDate() - daysBack);
    deptDueDates[deptCode] = d.toISOString().split("T")[0];
  }
  return { hookkaExpectedDD: hookkaExpectedISO, deptDueDates };
}

// ---------------------------------------------------------------------------
// Seed bootstrap: auto-confirm BF-imported SOs on module load.
// Mock state lives in memory, so every HMR / server restart resets the BF
// SOs back to DRAFT. This IIFE re-runs the same BOM-driven JobCard generation
// the confirm route does, so after boot the Sales list opens on the
// Confirmed tab with POs already in the dept dashboards.
// Now uses the shared production-order-builder module (lazy-required to
// avoid circular dependency).
// ---------------------------------------------------------------------------
(async function seedConfirmBFOrders() {
  if (productionOrders.length > 0) return;

  // Dynamic import avoids circular dependency: production-order-builder imports
  // from mock-data, but by the time this runs all exports are ready.
  // In the browser we use a lazy dynamic import; the IIFE is converted to async.
  const { buildProductionOrderForSOItem } = await import("./production-order-builder");

  const nowIso = new Date().toISOString();

  for (const order of salesOrders) {
    if (!order.id.startsWith("so-bf-")) continue;
    if (order.status !== "DRAFT") continue;

    for (const item of order.items) {
      if (
        productionOrders.some(
          (po: ProductionOrder) =>
            po.salesOrderId === order.id && po.lineNo === item.lineNo,
        )
      ) {
        continue;
      }

      const { po } = buildProductionOrderForSOItem(order, item);
      productionOrders.push(po);
    }

    order.status = "CONFIRMED";
    order.updatedAt = nowIso;

    soStatusChanges.push({
      id: generateId(),
      soId: order.id,
      fromStatus: "DRAFT",
      toStatus: "CONFIRMED",
      changedBy: "SeedBootstrap",
      timestamp: nowIso,
      notes: "Auto-confirmed at module load",
      autoActions: [],
    });
  }

  // --- Post-seed: advance a subset of POs through UPHOLSTERY ----------
  // Pick the first ~30 production orders and mark all dept cards up to and
  // including UPHOLSTERY as COMPLETED, so the production dashboard shows
  // realistic WIP and the delivery page sees pending deliveries.
  const DEPTS_BEFORE_PACKING = ["FAB_CUT", "FAB_SEW", "FOAM", "WOOD_CUT", "FRAMING", "WEBBING", "UPHOLSTERY"];
  const posToAdvance = productionOrders.slice(0, Math.min(30, productionOrders.length));
  for (const po of posToAdvance) {
    let advancedAny = false;
    for (const jc of po.jobCards) {
      if (DEPTS_BEFORE_PACKING.includes(jc.departmentCode)) {
        jc.status = "COMPLETED";
        jc.completedDate = nowIso;
        jc.prerequisiteMet = true;
        advancedAny = true;
      } else if (jc.departmentCode === "PACKING") {
        jc.status = "WAITING";
        jc.prerequisiteMet = true;
      }
    }
    if (advancedAny) {
      const completedCount = po.jobCards.filter(j => j.status === "COMPLETED").length;
      po.progress = Math.round((completedCount / Math.max(po.jobCards.length, 1)) * 100);
      po.currentDepartment = "PACKING";
      po.status = "IN_PROGRESS";
    }
  }
})();

// ---------------------------------------------------------------------------
// FIFO Costing — mock opening-balance batches.
//
// For every RM with balanceQty > 0 we seed ONE "OPENING" batch carrying the
// full balance at a plausible unit cost (by itemGroup — fabric is priced in
// RM/m, plywood in RM/pcs, etc). This is strictly mock data so the FIFO
// inventory display has something to show before real GRN flow is wired up.
// User said: "历史数据mockup 先之后会清洗" — seed now, clean later.
//
// The cost ledger starts empty — it fills up as real events (GRN, WIP
// complete, delivery) happen in Phase 2+.
// ---------------------------------------------------------------------------

/**
 * Rough unit-cost guess in SEN by raw material itemGroup. These are
 * placeholder figures just to populate the UI — real values come from
 * GRN unit prices once Phase 2 lands.
 */
function guessUnitCostSenByGroup(itemGroup: string, baseUOM: string): number {
  const g = itemGroup.toUpperCase();
  const u = baseUOM.toUpperCase();
  // Fabric — RM 8-35/m depending on material family
  if (g.startsWith("B.M-FABR") || g.startsWith("S.M-FABR") || g.includes("FABRIC")) {
    return u === "MTR" || u === "M" ? 2_500 : 3_500; // 25 / 35 RM
  }
  // Plywood / MDF — RM 40-120/pc depending on thickness
  if (g === "PLYWOOD" || g.includes("PLY") || g.includes("MDF") || g.includes("WOOD")) {
    return 7_500; // RM 75/pc avg
  }
  // Foam — RM 30-60/pc
  if (g === "FOAM" || g.includes("FOAM")) return 4_000; // RM 40
  // Webbing / belt — RM 5-15/m
  if (g.includes("WEB") || g.includes("BELT")) return 800; // RM 8
  // Filler / cotton / dacron — RM 8-20/kg
  if (g.includes("FILL") || g.includes("COTTON") || g.includes("DACRON")) return 1_500; // RM 15
  // Accessories / legs / corners — RM 2-30/pc
  if (g.includes("ACC") || g.includes("LEG") || g.includes("CORNER")) return 1_000; // RM 10
  // Staples / nails / small hardware — RM 20-80/box
  if (g.includes("OTHERS") || g.includes("HARDWARE") || u === "BOX") return 4_000; // RM 40
  // Equipment / consumables
  if (g.includes("EQUIP") || g === "EQUIPMEN") return 5_000; // RM 50
  // Packing — carton/bag/film
  if (g.includes("PACK") || g.includes("CARTON")) return 300; // RM 3
  // Fallback
  return 1_500; // RM 15
}

// Seed date: pretend the opening stock was received 60 days ago so FIFO
// sorts it before any future GRN receipts.
const openingBatchSeedDate = (() => {
  const d = new Date();
  d.setDate(d.getDate() - 60);
  return d.toISOString();
})();

export const rmBatches: RMBatch[] = rawMaterials
  .filter((rm) => rm.balanceQty > 0)
  .map((rm, i) => {
    const unitCostSen = guessUnitCostSenByGroup(rm.itemGroup, rm.baseUOM);
    return {
      id: `rmb-opening-${String(i + 1).padStart(4, "0")}`,
      rmId: rm.id,
      source: "OPENING" as const,
      receivedDate: openingBatchSeedDate,
      originalQty: rm.balanceQty,
      remainingQty: rm.balanceQty,
      unitCostSen,
      createdAt: openingBatchSeedDate,
      notes: "Opening balance seed — replace with real GRN data",
    };
  });

/** Cost ledger — starts empty; Phase 2 will push entries on GRN/issue/completion. */
export const costLedger: CostLedgerEntry[] = [];

/** FG cost layers — populated when production orders complete (Phase 3). */
export const fgBatches: FGBatch[] = [];

