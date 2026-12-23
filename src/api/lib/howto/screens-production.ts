// ---------------------------------------------------------------------------
// howto/screens-production.ts — screen map for PRODUCTION (board, department
// sheets, scanners, outsource), PLANNING, QUALITY, the worker phone
// app (/worker/*) and the public QR pages (/d, /r, /p). Written from the page
// code; see screen-types.ts for the rules tests/mcp-screen-map.test.mjs checks.
//
// Code map (for the next editor):
//   /production + every /production/<dept>  → src/pages/production/index.tsx
//     (one shared ProductionPage; overview.tsx / dept.tsx are thin wrappers)
//   batch toolbar + dialogs                  → src/pages/production/components/BatchActionToolbar.tsx
//   /planning                                → src/pages/planning/index.tsx
//   /planning/dept/*                         → src/pages/planning/dept/_DepartmentSchedulePage.tsx
//   /quality                                 → src/pages/quality.tsx
//   /worker/*                                → src/pages/worker/*, shell src/layouts/WorkerLayout.tsx,
//                                              English strings in src/lib/worker-i18n.ts
// ---------------------------------------------------------------------------
import type { ScreenAction, ScreenEntry } from "./screen-types";

// ---- Shared department-sheet actions (src/pages/production/index.tsx, mode="dept") ----
// Every /production/<dept> route renders the SAME ProductionPage component, so
// these actions are literally the same code on every department page.
const DEPT_COMMON: ScreenAction[] = [
  {
    label: "Create Stock PO",
    kind: "button",
    does: `Opens "Create Stock Production Order": pick the Type (WIP or FG), pick an item from the historical list, quantity and target end date, then "Create Stock PO" calls POST /api/production-orders/stock. Only shown to users holding production-orders create.`,
    permission: "production-orders:create",
    sideEffects: "Creates a stock sales order plus production orders and job cards (one order per piece, except a sofa set).",
  },
  {
    label: "Master Tracker",
    kind: "button",
    does: "Opens Planning on the Master Tracker tab (/planning?tab=tracker).",
  },
  {
    label: "Mode:",
    kind: "filter",
    does: `Chooses how "Print Schedule" prints: "Detailed" (one row per production order / job card) or "Total Listing" (rows merged by model + spec for the floor). Both respect the on-screen filters.`,
  },
  {
    label: "Print Schedule",
    kind: "button",
    does: `Opens a printable schedule of the rows the sheet currently shows (in the chosen Mode). When some printed job cards are not yet marked Sent it first asks "Mark items as Sent?" with "Print only", "Mark all" (mark and print) or "Cancel".`,
    permission: "production-orders:update",
    sideEffects: "Choosing mark-and-print stamps every printed job card as Sent (distributed to the department) via PATCH /api/production-orders/:id.",
  },
  {
    label: "Search SO / customer / model / fabric…",
    kind: "filter",
    does: "Free-text filter over SO number, customer, model and fabric.",
  },
  { label: "All customers", kind: "filter", does: "Tick one or more customers to narrow the sheet (empty = all)." },
  { label: "All states", kind: "filter", does: "Tick one or more customer states to narrow the sheet." },
  { label: "All categories", kind: "filter", does: "Tick product categories (Bedframe / Sofa / Accessories) to narrow the sheet." },
  {
    label: "From (due date)",
    kind: "filter",
    does: "Due-date range (with the To box next to it); filters on the production target due date.",
  },
  {
    label: "Bedframe ⚠",
    kind: "filter",
    does: "Shows the count of overdue bed-frame pieces system-wide (not limited by the date range; from GET /api/production-orders/overdue-counts). Click to filter the sheet to exactly those pieces; click again to clear. Greyed out at zero.",
  },
  {
    label: "Sofa ⚠",
    kind: "filter",
    does: "Shows the count of overdue sofa sets (counted per SO). Click to filter the sheet to the overdue sofa pieces; click again to clear.",
  },
  {
    label: "Clear overdue filter",
    kind: "button",
    does: "Appears in the red banner while an overdue chip is on; removes that filter.",
  },
  {
    label: "Clear all",
    kind: "button",
    does: "Clears every page filter (search, customer, state, category, dates, overdue chip) and every column filter saved in the grid below.",
  },
  {
    label: "Sent",
    kind: "toggle",
    does: `Leftmost tick column ("Tick when handed to the floor"). Ticking stamps the job card as Sent now; unticking clears it. Saves through PATCH /api/production-orders/:id.`,
    permission: "production-orders:update",
    sideEffects: "Sets / clears the job card's distributed (Sent) time; sent job cards are no longer moved by Schedule Proposals.",
  },
  {
    label: "Click to edit date",
    kind: "row-action",
    does: "Clicking a Due or Completion cell opens a date picker and saves the new date on that job card (PATCH /api/production-orders/:id). Setting a completion date marks the card COMPLETED; clearing it puts the card back to WAITING.",
    permission: "production-orders:update",
    sideEffects: `A completion date completes the department step without a worker scan. A date cell of an earlier department is locked ("Locked — undo later department first.") once a later department is done.`,
  },
  {
    label: "PIC 1",
    kind: "row-action",
    does: "Dropdown cells PIC 1 / PIC 2 pick the worker(s) credited for this job card; the list shows workers of this department. Saved through PATCH /api/production-orders/:id.",
    permission: "production-orders:update",
    sideEffects: "Changes whose production minutes the job card counts towards.",
  },
  {
    label: "Open Sales Order",
    kind: "row-action",
    does: `Right-click a row (or double-click it, or click the SO ID) to open the parent Sales Order — "Open Consignment Order" for consignment rows.`,
  },
  {
    label: "Apply Due Date",
    kind: "button",
    does: `Batch toolbar (appears after ticking rows). Opens "Apply Due Date": the date is written to every ticked job card via POST /api/production-orders/bulk-patch; "Clear due date" removes it (with a confirm). Status is unchanged.`,
    permission: "production-orders:update",
    sideEffects: "Rewrites the due date of every ticked job card.",
  },
  {
    label: "Apply Completion",
    kind: "button",
    does: `Batch toolbar. Opens "Apply Completion Date": stamps the date on every ticked job card and marks them COMPLETED (POST /api/production-orders/bulk-patch); "Clear date" reverts them to WAITING after a confirm.`,
    permission: "production-orders:update",
    sideEffects: "Completes (or reopens) many job cards at once without worker scans.",
  },
  {
    label: "Apply PIC",
    kind: "button",
    does: `Batch toolbar. Opens "Apply PIC" with PIC 1 / PIC 2 dropdowns ("Show all departments" widens the list), "Clear PIC 1", "Clear PIC 2", and "Apply to" N rows — saved with POST /api/production-orders/bulk-patch.`,
    permission: "production-orders:update",
    sideEffects: "Changes the credited workers on every ticked job card.",
  },
  {
    label: "Clear selection",
    kind: "button",
    does: "The X at the end of the batch toolbar unticks every row.",
  },
  {
    label: "Show QR",
    kind: "button",
    does: `In the "QR Stickers" panel: renders the on-screen job-card QR tiles for the rows the sheet shows ("Hide QR" folds them again).`,
  },
  {
    label: "Print All",
    kind: "button",
    does: `In the "QR Stickers" panel: opens the print view with one QR sticker per job card for exactly the rows the sheet shows (Fab Cut / Fab Sew use the large 100×150 mm sticker; Fibre prints its own fibre sticker set).`,
  },
];

const deptPage = (
  path: string,
  sidebarName: string,
  title: string,
  extra: ScreenAction[],
  keywords: string[],
  note = "",
): ScreenEntry => ({
  path,
  title,
  purpose: `${title} department production sheet: one row per job card of this department with its order, product, size, fabric, due date, completion, PICs and status, plus job-card QR stickers to print. Completed and transferred cards are hidden by default (re-tick them in the Status column filter). This page is the same shared component as PRODUCTION → Production → Fab Cut (see that entry for every button); only the department differs.${note}`,
  sidebar: `PRODUCTION → Production → ${sidebarName}`,
  sections: ["Production Tracking", "QR Stickers"],
  actions: [
    DEPT_COMMON.find((a) => a.label === "Print Schedule")!,
    DEPT_COMMON.find((a) => a.label === "Sent")!,
    DEPT_COMMON.find((a) => a.label === "Apply Completion")!,
    DEPT_COMMON.find((a) => a.label === "Show QR")!,
    DEPT_COMMON.find((a) => a.label === "Print All")!,
    ...extra,
  ],
  detail: "basic",
  keywords: ["production sheet", "job card", "生产", "部门", "工单", "pengeluaran", "kad kerja", ...keywords],
});

const PRINT_PACKING_STICKERS_UPH_PACK: ScreenAction = {
  label: "Print Packing Stickers",
  kind: "button",
  does: "Header button on Upholstery and Packing only: prints the finished-goods packing stickers (one per box, with piece N of M) for the orders the sheet shows; FG units are generated on demand via POST /api/fg-units/generate/:poId.",
  sideEffects: "Creates the FG unit records (serials) for those orders if they do not exist yet.",
};

const planningDept = (path: string, name: string, calendar: string, keywords: string[], note = ""): ScreenEntry => ({
  path,
  title: `${name} schedule (Planning)`,
  purpose: `Read-only department drill-in of Planning: a live recompute of the ${name} schedule from the current orders (GET /api/planning/schedule/...), shown as a date-grouped calendar and a By Day Summary. Nothing is written to the ERP.${note}`,
  sidebar: "PRODUCTION → Planning, then click the department name on a Capacity Overview or Capacity Loading card (not in the sidebar itself).",
  sections: ["Schedule Result", calendar, "By Day Summary"],
  actions: [
    { label: "Planning", kind: "button", does: "Back to the Production Planning page." },
    {
      label: "Recalculate",
      kind: "button",
      does: "Re-runs the live schedule from the current orders and redraws the tables. If the live schedule cannot load, the page falls back to the saved snapshot and says so.",
    },
  ],
  detail: "basic",
  keywords: ["schedule", "planning", "排产", "排期", "jadual", "perancangan", ...keywords],
});

export const SCREENS: ScreenEntry[] = [
  // =========================================================================
  // PRODUCTION — overview
  // =========================================================================
  {
    path: "/production",
    title: "Production Tracking (Overview)",
    purpose: `The production board across all departments: one card (or grid row) per production order showing every department step as a pill (Completed / In progress / Pending / Overdue / N/A). Use it to find an order, see where it is stuck, set due dates for many orders at once and send priority notices to workers' phones. Production orders are created by confirming a Sales Order; only stock orders are created here ("Create Stock PO").`,
    sidebar: "PRODUCTION → Production → Overview",
    sections: ["Production Tracking", "Cards", "Grid", "More filters", "Sort"],
    actions: [
      DEPT_COMMON.find((a) => a.label === "Create Stock PO")!,
      DEPT_COMMON.find((a) => a.label === "Master Tracker")!,
      {
        label: "Send Notification",
        kind: "button",
        does: `Disabled until orders are ticked ("Tick one or more orders first"). Opens the notice dialog for the ticked orders; sending posts an announcement with a priority to the chosen departments / workers via POST /api/announcements. Only shown with announcements create.`,
        permission: "announcements:create",
        sideEffects: "Pushes a notice to the selected workers' phones (worker home screen).",
      },
      DEPT_COMMON.find((a) => a.label === "Mode:")!,
      DEPT_COMMON.find((a) => a.label === "Print Schedule")!,
      DEPT_COMMON.find((a) => a.label === "Search SO / customer / model / fabric…")!,
      DEPT_COMMON.find((a) => a.label === "All customers")!,
      DEPT_COMMON.find((a) => a.label === "All states")!,
      DEPT_COMMON.find((a) => a.label === "All categories")!,
      DEPT_COMMON.find((a) => a.label === "From (due date)")!,
      { label: "To (due date)", kind: "filter", does: "End of the due-date range." },
      DEPT_COMMON.find((a) => a.label === "Bedframe ⚠")!,
      DEPT_COMMON.find((a) => a.label === "Sofa ⚠")!,
      DEPT_COMMON.find((a) => a.label === "Clear overdue filter")!,
      DEPT_COMMON.find((a) => a.label === "Clear all")!,
      { label: "Cards", kind: "toggle", does: "Shows each order as a card with one pill per department (default)." },
      { label: "Grid", kind: "toggle", does: "Shows the classic matrix: one row per order, one column per department, with sortable / filterable column headers." },
      {
        label: "More filters",
        kind: "filter",
        does: "Cards view: one pill per department (filter by that step's status and date) plus More filters for the order-level column filters.",
      },
      { label: "Sort", kind: "filter", does: "Cards view: sort by an order field or a department due date; the arrow next to it flips ascending / descending." },
      { label: "Select all", kind: "button", does: "Ticks every order currently visible (after filters)." },
      { label: "Clear all filters", kind: "button", does: "Grid view: shown when column filters or sort are active; resets them (Clear does the same in Cards view)." },
      {
        label: "Click to reschedule",
        kind: "row-action",
        does: "Clicking a department pill opens a date picker and saves a new due date for that job card (PATCH /api/production-orders/:id). Locked pills (a later department already done) cannot be changed.",
        permission: "production-orders:update",
        sideEffects: "Moves that department's due date; the cyan dot marks a date moved off the lead-time plan.",
      },
      {
        label: "Apply Due Date",
        kind: "button",
        does: `Yellow selection bar (after ticking orders): pick the department in "Due Date department:" (All departments or one) and apply a date via POST /api/production-orders/bulk-patch.`,
        permission: "production-orders:update",
        sideEffects: "Rewrites the due date on that department's job card (or all of them) for every ticked order.",
      },
      { label: "Clear", kind: "button", does: "Selection bar: unticks all orders. In the Cards filter strip it clears the department / order filters and sort." },
      {
        label: "Save All Now",
        kind: "button",
        does: `Appears in the amber "unsaved change" bar while edits are waiting for the 2-second auto-save; saves them immediately ("Retry now" when the network is slow).`,
        permission: "production-orders:update",
      },
      {
        label: "Open Sales Order",
        kind: "row-action",
        does: "Clicking an order card / row opens its Sales Order (or Consignment Order).",
      },
    ],
    detail: "full",
    keywords: [
      "production", "production board", "tracking", "overview", "work order", "overdue", "stock PO",
      "生产", "生产看板", "生产进度", "逾期", "工单", "备货单",
      "pengeluaran", "papan pengeluaran", "lewat", "status pengeluaran",
    ],
  },

  // =========================================================================
  // PRODUCTION — department sheet (full) + the other departments (basic)
  // =========================================================================
  {
    path: "/production/fab-cut",
    title: "Fab Cut — Production Sheet",
    purpose: `Fabric Cutting department sheet: one row per cut (sofa rows are merged by SO + fabric, bed-frame / accessory rows per order) with order, product, size, fabric usage, stock readiness ("Ready" / "Waiting PO" / "Short"), due date, completion, PICs and status, plus the job-card QR stickers to print. All ten department pages (Fab Cut, Fab Sew, Foam Cutting, Foam Bonding, Fibre, Wood Cut, Framing, Webbing, Upholstery, Packing) are the same shared page, so everything below applies to them too except the department-specific sticker buttons.`,
    sidebar: "PRODUCTION → Production → Fab Cut",
    sections: ["Production Tracking", "QR Stickers", "Stock", "Customer PO", "Customer SO", "Due", "Completion", "PIC 1", "PIC 2", "Status"],
    actions: [
      ...DEPT_COMMON,
      {
        label: "Show Fab Sew QR",
        kind: "button",
        does: "Fab Cut only: loads and shows the downstream Fabric Sewing QR stickers for the orders in the current Fab Cut filter (Hide Fab Sew QR folds them).",
      },
      {
        label: "Print Fab Sew Stickers",
        kind: "button",
        does: "Fab Cut only: prints those downstream Fabric Sewing stickers so the cutting station can hand them on with the cut pieces.",
      },
    ],
    detail: "full",
    keywords: [
      "fab cut", "fabric cutting", "cutting", "sticker", "print sticker", "QR sticker", "schedule",
      "裁布", "开料", "裁剪", "贴纸", "打印贴纸", "排程",
      "potong kain", "pemotongan", "pelekat", "cetak pelekat",
    ],
  },
  deptPage("/production/fab-sew", "Fab Sew", "Fab Sew", [], ["fab sew", "sewing", "车缝", "缝纫", "jahit"], " Fab Sew prints the large 100×150 mm sticker."),
  deptPage("/production/foam-cutting", "Foam Cutting", "Foam Cutting", [], ["foam cutting", "切海绵", "potong span"]),
  deptPage(
    "/production/foam",
    "Foam Bonding",
    "Foam Bonding",
    [
      {
        label: "Show Packing Stickers",
        kind: "button",
        does: "Foam Bonding only: previews the packing stickers (HB / Divan / Sofa pieces) for the SOs the Foam grid shows (or the ticked rows, or the SO in the top search).",
      },
      {
        label: "Print Packing Stickers",
        kind: "button",
        does: "Foam Bonding only: prints those packing stickers.",
        sideEffects: "Generates FG unit serials for the orders if they do not exist yet.",
      },
    ],
    ["foam bonding", "foam", "粘海绵", "海绵", "span", "lekat span"],
  ),
  deptPage("/production/wood-cut", "Wood Cut", "Wood Cut", [], ["wood cut", "wood cutting", "木工", "开木", "potong kayu"]),
  deptPage("/production/framing", "Framing", "Framing", [], ["framing", "frame", "钉架", "木架", "rangka"]),
  deptPage("/production/webbing", "Webbing", "Webbing", [], ["webbing", "拉带", "织带", "anyaman"]),
  deptPage("/production/fibre", "Fibre", "Fibre", [], ["fibre", "fiber", "棉", "塞棉", "gentian"], ` Here "Print All" prints the Fibre sticker set.`),
  deptPage("/production/upholstery", "Upholstery", "Upholstery", [PRINT_PACKING_STICKERS_UPH_PACK], ["upholstery", "包布", "扪布", "sofa", "upholsteri"]),
  {
    ...deptPage("/production/packing", "Packing", "Packing", [], ["packing", "包装", "打包", "bungkus", "pembungkusan"]),
    purpose: `Packing department production sheet: one row per packing job card. Instead of the QR Stickers panel it has the "Packing Sticker Preview" panel — one finished-goods box sticker per physical piece (piece N of M, short code, QR). This page is the same shared component as PRODUCTION → Production → Fab Cut; only the department differs.`,
    sections: ["Production Tracking", "Packing Sticker Preview"],
    actions: [
      DEPT_COMMON.find((a) => a.label === "Print Schedule")!,
      DEPT_COMMON.find((a) => a.label === "Sent")!,
      DEPT_COMMON.find((a) => a.label === "Apply Completion")!,
      PRINT_PACKING_STICKERS_UPH_PACK,
      { label: "Show QR", kind: "button", does: `In "Packing Sticker Preview": loads the FG units and shows the box stickers for the rows the sheet shows.` },
      {
        label: "Print All",
        kind: "button",
        does: `In "Packing Sticker Preview": prints the box stickers for the rows the sheet shows.`,
        sideEffects: "Generates FG unit serials for the orders if they do not exist yet.",
      },
    ],
  },

  // =========================================================================
  // PRODUCTION — scanners, outsource
  // =========================================================================
  {
    path: "/production/scan",
    title: "Production Scanner (office)",
    purpose: "Office / tablet scanner for a job-card sticker: look up an order by its PO number or job card ID, pick the worker and complete the job card on their behalf. Printed job-card sticker QR codes open this page.",
    sidebar: `Not in the sidebar (removed 2026-06-21) — opened by scanning a printed job-card sticker QR, or type /production/scan. Workers normally use the worker app's Scan tab instead.`,
    sections: ["Production Scanner", "Manual Entry", "Product Details"],
    actions: [
      { label: "Enter PO number or Job Card ID", kind: "filter", does: "Type the code and press Enter or the search button; looks it up via GET /api/production-orders/scan-lookup.", permission: "production-orders:read" },
      { label: "Select worker...", kind: "filter", does: "Choose the worker who did the work (filtered to the department; All shows everyone)." },
      {
        label: "COMPLETE",
        kind: "button",
        does: "Completes the job card for the chosen worker via POST /api/production-orders/:id/scan-complete.",
        permission: "production-orders:create",
        sideEffects: "Completes the department step, credits the worker's production minutes and moves the WIP on.",
      },
      { label: "Scan Another", kind: "button", does: "Clears the result to scan the next sticker." },
    ],
    detail: "basic",
    keywords: ["scanner", "scan job card", "扫码", "扫描", "imbas", "pengimbas"],
  },
  {
    path: "/production/sequence-unlocks",
    title: "Sequence Unlock Report",
    purpose: "Every time someone released the production sequence lock (completed a step while an earlier step of the BOM, other than Fibre or a divan's frame, was still open): who, when, which step, what it was waiting for, and the reason. Shows whether a department keeps finishing work without scanning it, or keeps skipping.",
    sidebar: `Production page → "Unlock report" button in the header. Only Super Admin, Admin, Office and Production accounts see it.`,
    sections: ["Sequence unlocks"],
    // Period buttons 7d / 14d / 30d / 90d (GET /api/production-orders/sequence-unlocks?days=N).
    actions: [
      { label: "Production", kind: "button", does: "Back to the Production page." },
    ],
    detail: "basic",
    keywords: ["unlock report", "sequence lock", "skipped step", "工序锁", "解锁记录", "跳工序", "kunci langkah"],
  },
  {
    path: "/production/fg-scan",
    title: "FG Unit Scan",
    purpose: "Move individual finished-goods units (by serial / short code from the packing sticker) through Pack → Load → Deliver, or mark a Return. It records packing and dispatch of units that are already stock — it does not create stock (stock comes from completing Upholstery).",
    sidebar: "Not in the sidebar — open /production/fg-scan directly on the ERP.",
    sections: ["FG Unit Scan", "Action", "Serial / Short code", "Recent scans (this session)"],
    actions: [
      { label: "Pack", kind: "toggle", does: "Selects the PACK step for every following scan (unit must be PENDING; a worker is required)." },
      { label: "Load", kind: "toggle", does: "Selects the LOAD step (unit must be PACKED)." },
      { label: "Deliver", kind: "toggle", does: "Selects the DELIVER step (unit must be LOADED)." },
      { label: "Return", kind: "toggle", does: "Selects RETURN (accepted from any state — use only for a real return)." },
      {
        label: "Scan or type FG unit serial...",
        kind: "button",
        does: "Scan the sticker with a handheld scanner (it presses Enter) or type the serial and press the scan button; calls POST /api/fg-units/scan with the selected action and worker.",
        permission: "fg-units:create",
        sideEffects: "Changes the unit status (PENDING → PACKED → LOADED → DELIVERED, or RETURNED) and writes the FG ledger; no undo on this page.",
      },
      { label: "Select worker...", kind: "filter", does: "Worker credited for the step — required for Pack, optional ((no worker)) for the others." },
      { label: "All", kind: "toggle", does: "Switches the worker list between Packing workers only and all workers." },
      { label: "Clear", kind: "button", does: `Empties the "Recent scans (this session)" list (local only).` },
    ],
    detail: "full",
    keywords: [
      "FG scan", "finished goods", "pack", "load", "deliver", "return", "serial",
      "成品扫描", "成品", "包装", "装车", "送货", "退货",
      "imbas barang siap", "bungkus", "muat", "hantar", "pulangan",
    ],
  },
  {
    path: "/production/outsource-issue",
    title: "Outsource Work",
    purpose: "Issue items (by their production sticker) to outsourced workers, approve them when the worker brings them back and scans them finished, and track everything still out. Approval completes that department's job card.",
    sidebar: "PRODUCTION → Outsource Work",
    sections: ["Outsource Work", "Issue Work", "Select worker", "Scan sticker", "Pending approval", "Incomplete", "Completed", "All", "Worker", "PO no", "Product & Item", "Piece", "Status", "Payroll", "Days out", "Actions"],
    actions: [
      { label: "Worker", kind: "filter", does: "Step 1 in Issue Work: choose the active outsourced worker (shows employee no, name, department, open items). The scan box stays disabled until a worker is picked." },
      {
        label: "Issue",
        kind: "button",
        does: `Step 2: scan / type / paste the sticker code in "Scan sticker" and press Issue — POST /api/outsource-issues issues one item to the selected worker.`,
        permission: "outsource-issues:create",
        sideEffects: "The item shows as Incomplete here and appears in the worker's My task on his phone.",
      },
      { label: "Scan QR", kind: "button", does: "Opens the camera to scan the sticker; each decoded code is issued like the Issue button.", permission: "outsource-issues:create" },
      {
        label: "Issued this session",
        kind: "button",
        does: "Opens the list of items issued in this sitting, each with an Undo button.",
      },
      {
        label: "Undo",
        kind: "row-action",
        does: "Inside Issued this session: cancels that issue via DELETE /api/outsource-issues/:id.",
        permission: "outsource-issues:delete",
        sideEffects: `A completed item cannot be undone ("This item is already completed and cannot be undone.").`,
      },
      {
        label: "Only allow issued items",
        kind: "toggle",
        does: "Super Admin only. When on, an outsourced worker can finish work in his department only on items issued to him here (and nobody else can complete an item issued to him). Saved in the kv-config setting outsource_issue.enforce.",
        sideEffects: "Changes what every outsourced worker's phone scan is allowed to complete.",
      },
      { label: "Pending approval", kind: "tab", does: "Status filter: items the worker has scanned finished and that wait for the office." },
      { label: "Incomplete", kind: "tab", does: "Status filter: items still with the worker." },
      { label: "Completed", kind: "tab", does: "Status filter: approved items (count for payroll)." },
      { label: "All", kind: "tab", does: "Status filter: everything." },
      { label: "All workers", kind: "filter", does: "Narrow the list to one worker." },
      { label: "Issued from", kind: "filter", does: "Issued-date range (from / to)." },
      { label: "Refresh list", kind: "button", does: "Reloads the list (GET /api/outsource-issues)." },
      { label: "Search PO no, product, or item…", kind: "filter", does: "Free-text search in the list." },
      {
        label: "Approve",
        kind: "row-action",
        does: "On a Pending approval row: replays the worker's finished scan (POST /api/production-orders/:id/scan-complete…) so the department job card completes and the issue becomes Completed.",
        permission: "production-orders:create",
        sideEffects: "Completes the job card (WIP moves to the next department) and makes the piece payable to the outsourced worker.",
      },
      {
        label: "Send back",
        kind: "row-action",
        does: "On a Pending approval row: POST /api/outsource-issues/:id/send-back returns it to Incomplete for the worker to finish and rescan.",
        permission: "outsource-issues:update",
      },
      { label: "Check", kind: "row-action", does: "Red status tag (not a button): the department work is already done but this issue is still open — review it." },
      { label: "Retry", kind: "button", does: "Shown when the list failed to load; loads it again." },
    ],
    detail: "full",
    keywords: [
      "outsource", "outsourced worker", "issue work", "subcontract", "approve",
      "外包", "外发", "发外包", "外包审批",
      "kerja luar", "pekerja luar", "sub-kontrak", "lulus",
    ],
  },

  // =========================================================================
  // PLANNING
  // =========================================================================
  {
    path: "/planning",
    title: "Production Planning",
    purpose: "Capacity management and scheduling: how much work is queued per department against its capacity, efficiency, the lead times used to auto-schedule job cards, the Master Tracker of every order's department dates, and Schedule Proposals (the planning engine's suggested due dates to approve).",
    sidebar: "PRODUCTION → Planning",
    sections: ["Production Planning", "Capacity Overview", "Capacity Loading", "Lead Times", "Master Tracker", "Schedule Proposals", "All Departments Efficiency Overview", "Production Lead Times"],
    actions: [
      { label: "Today's Schedule", kind: "button", does: "Opens today's A4 printable production schedule (/api/reports/schedule) in a new tab." },
      { label: "Overdue Report", kind: "button", does: "Opens the A4 printable overdue report (/api/reports/overdue) in a new tab." },
      { label: "Capacity Overview", kind: "tab", does: "Queued work vs rolling daily capacity per department, with Daily / Weekly / Monthly scope and the efficiency table." },
      { label: "Capacity Loading", kind: "tab", does: "Per-department loading chart (past average vs plan average), filterable All / Bedframe / Sofa." },
      { label: "Lead Times", kind: "tab", does: "Edit the days-before-delivery offsets per department used to auto-schedule job cards on SO confirm." },
      { label: "Master Tracker", kind: "tab", does: "Every order with each department's completion / due date; filters and batch due dates." },
      { label: "Schedule Proposals", kind: "tab", does: "Generate, review and approve the planning engine's proposed due dates." },
      { label: "Daily", kind: "toggle", does: "Capacity Overview scope: today only (Weekly = Mon–Sat this week, Monthly = this calendar month)." },
      { label: "Weekly", kind: "toggle", does: "Capacity Overview scope: the current Mon–Sat week." },
      { label: "Monthly", kind: "toggle", does: "Capacity Overview scope: the current calendar month." },
      { label: "Open the", kind: "link", does: "Clicking a department name on a capacity card opens that department's schedule drill-in (/planning/dept/...)." },
      { label: "Past 30d", kind: "button", does: "Efficiency table: resets the Completed between … and … range to the past 30 days." },
      { label: "Combine SOFA + BF", kind: "toggle", does: "Efficiency table: one combined row per department instead of separate Sofa / Bedframe rows (Combined when on)." },
      { label: "Bedframe", kind: "filter", does: "Capacity Loading / Master Tracker category filter (All / Bedframe / Sofa)." },
      { label: "Search PO, SO, customer, product...", kind: "filter", does: "Master Tracker free-text search." },
      { label: "All Status", kind: "filter", does: "Master Tracker status filter (Pending / In Progress / Completed / Cancelled), plus From / To dates." },
      { label: "Select all visible orders", kind: "toggle", does: "Master Tracker: ticks every visible order to show the batch toolbar." },
      {
        label: "Apply Due Date",
        kind: "button",
        does: "Master Tracker batch toolbar: choose the department (or all) and set a due date on the ticked orders' job cards via POST /api/production-orders/bulk-patch. Apply Completion and Apply PIC here only point you to the Production page.",
        permission: "production-orders:update",
        sideEffects: "Rewrites due dates on many job cards.",
      },
      {
        label: "Auto-schedule due dates",
        kind: "toggle",
        does: "Lead Times tab: ON = new SO confirms auto-compute job-card due dates from lead times; OFF = they are left blank for manual entry. Saved via PUT /api/production/leadtimes/settings.",
        permission: "production-leadtimes:update",
        sideEffects: "Changes how every future SO confirm schedules its job cards.",
      },
      {
        label: "History",
        kind: "button",
        does: "Lead Times tab: opens the lead-time history dialog to view or schedule future-dated lead-time changes (POST /api/production/leadtimes/schedule; delete a pending one with DELETE /api/production/leadtimes/history/:id).",
        permission: "production-leadtimes:update",
      },
      {
        label: "Save Lead Times",
        kind: "button",
        does: "Lead Times tab: saves the edited lead times (PUT /api/production/leadtimes) after a confirm dialog. Only future SO confirms use them.",
        permission: "production-leadtimes:update",
      },
      {
        label: "Recalculate Existing POs",
        kind: "button",
        does: "Lead Times tab: rewrites the job-card due dates of every existing active production order from the saved lead times (POST /api/production/leadtimes/recalc-all). Disabled when auto-schedule is OFF.",
        permission: "production-leadtimes:create",
        sideEffects: "Bulk-rewrites due dates on all active production orders.",
      },
      {
        label: "Generate now",
        kind: "button",
        does: "Schedule Proposals: runs the planning engine over all waiting job cards (POST /api/planning/proposals/generate) and lists one proposal per card that is unscheduled, overdue or off-plan.",
        permission: "production-orders:update",
      },
      {
        label: "Approve selected",
        kind: "button",
        does: "Schedule Proposals: applies the ticked proposals (POST /api/planning/proposals/approve).",
        permission: "production-orders:update",
        sideEffects: "Rewrites the job cards' due dates; cards already sent to the floor or no longer waiting are not moved. No un-approve.",
      },
      { label: "Reject", kind: "button", does: "Schedule Proposals: closes the ticked proposals without change (POST /api/planning/proposals/reject).", permission: "production-orders:update" },
      { label: "Show more", kind: "button", does: "Schedule Proposals: shows 200 more rows (Show all shows every row)." },
      { label: "Show all", kind: "button", does: "Schedule Proposals: shows every proposal row." },
    ],
    detail: "full",
    keywords: [
      "planning", "capacity", "lead time", "schedule proposals", "master tracker", "due date",
      "排产", "生产计划", "产能", "交期", "前置期", "排期",
      "perancangan pengeluaran", "kapasiti", "jadual", "tarikh siap",
    ],
  },
  planningDept("/planning/dept/fabric-cutting", "Fabric Cutting", "Cut Calendar", ["fabric cutting", "裁布", "potong kain"]),
  planningDept("/planning/dept/fabric-sewing", "Fabric Sewing", "Sew Calendar", ["fabric sewing", "车缝", "jahit"], " Links back to its upstream department (Fabric Cutting)."),
  planningDept("/planning/dept/wood-cutting", "Wood Cutting", "Wood Cut Calendar", ["wood cutting", "开木", "potong kayu"]),
  planningDept("/planning/dept/framing", "Framing", "Framing Calendar", ["framing", "钉架", "rangka"], " Also shows the downstream Sofa Foam Bonding, Upholstery and Packing tables as collapsible cards."),
  planningDept("/planning/dept/foam-cutting", "Foam Cutting", "Foam Cutting Calendar", ["foam cutting", "切海绵", "potong span"]),
  planningDept("/planning/dept/foam-bonding", "Foam Bonding", "Foam Bonding Calendar", ["foam bonding", "粘海绵", "lekat span"]),
  planningDept("/planning/dept/fibre", "Fibre", "Fibre Calendar", ["fibre", "塞棉", "gentian"]),
  planningDept("/planning/dept/upholstery", "Upholstery", "Upholstery Calendar", ["upholstery", "包布", "upholsteri"]),
  planningDept("/planning/dept/packing", "Packing", "Packing Calendar", ["packing", "包装", "bungkus"]),
  planningDept("/planning/dept/webbing", "Webbing", "Webbing Calendar (same day as framing)", ["webbing", "拉带", "anyaman"], " Webbing runs the same day as framing, so it has no separate schedule logic."),

  // =========================================================================
  // QUALITY
  // =========================================================================
  {
    path: "/quality",
    title: "QA / Quality Management",
    purpose: "Quality inspections: incoming raw material (IQC, once per goods receipt), in-process checks (IPQC, twice daily per working department) and finished goods (OQC, sampled against the sales order). Record PASS / FAIL / N/A per checklist item, see history, and maintain the checklist templates.",
    sidebar: "QUALITY → QC / Quality",
    sections: ["QA / Quality Management", "Pending Inspections", "Inspection History", "Templates", "Subject (what was sampled)", "Overall notes (optional)"],
    actions: [
      { label: "Pending Inspections", kind: "tab", does: "Open inspection slots grouped by slot time; click a row to expand its checklist." },
      { label: "Inspection History", kind: "tab", does: "Completed / skipped inspections with result, inspector, defects and photos; click a row for the detail panel." },
      { label: "Templates", kind: "tab", does: "Checklist templates per stage, department, category and material family." },
      { label: "Slot window", kind: "filter", does: "Chooses how many days of slots to show (All slots for the whole backlog)." },
      {
        label: "Generate Today's Slot",
        kind: "button",
        does: "Creates today's noon / 4 pm inspection batch from the active templates (POST /api/qc-pending/generate-now).",
        permission: "qc-inspections:create",
      },
      { label: "PASS", kind: "button", does: "Marks one checklist item PASS (FAIL and NA beside it); a FAIL needs a reason and a photo." },
      { label: "Add photo", kind: "button", does: "Takes / attaches a photo for that item (Replace photo once one is set; Remove deletes it)." },
      {
        label: "Submit",
        kind: "button",
        does: "Submits the inspection (POST /api/qc-pending/:id/complete); the bracket shows PASS or FAIL. Disabled until a subject is picked, every required item is answered and every FAIL has text + photo.",
        permission: "qc-inspections:create",
        sideEffects: "Each FAIL item raises an issue tag and a defect; a FAIL on a WIP job card resets it to BLOCKED (completion, quantity and production minutes cleared). A submitted inspection cannot be changed.",
      },
      {
        label: "Skip",
        kind: "button",
        does: `Skips the inspection with the reason typed in "Skip reason — e.g., No production at this stage today" (POST /api/qc-pending/:id/skip).`,
        permission: "qc-inspections:create",
        sideEffects: "The inspection is closed as SKIPPED and cannot be reopened.",
      },
      { label: "New Template", kind: "button", does: "Opens the template editor (name, stage, department code, category, items with Mandatory flags; Add Item adds a row).", permission: "qc-inspections:create" },
      { label: "Edit", kind: "row-action", does: "Opens a template in the editor; Save Changes calls PUT /api/qc-templates/:id (Create calls POST /api/qc-templates for a new one).", permission: "qc-inspections:update" },
      {
        label: "ACTIVE",
        kind: "toggle",
        does: "Clicking the ACTIVE / inactive pill switches the template on or off (PUT /api/qc-templates/:id).",
        permission: "qc-inspections:update",
        sideEffects: "Inactive templates no longer raise inspection slots.",
      },
    ],
    detail: "full",
    keywords: [
      "QC", "quality", "inspection", "IQC", "IPQC", "OQC", "checklist", "defect",
      "质检", "品检", "检验", "合格", "不合格", "检查表",
      "kawalan kualiti", "pemeriksaan", "lulus", "gagal",
    ],
  },

  // =========================================================================
  // WORKER PHONE APP (/worker/*) — worker's own employee no + 6-digit PIN
  // =========================================================================
  {
    path: "/worker",
    title: "Worker Portal — Home",
    purpose: "The shop-floor worker's phone home screen: clock in / out (photo + location), today's counts, announcements from the office, shortcuts to scan a job card, the quality check and reporting a problem, the department hours card and the personal efficiency dashboard. Uses the worker's own PIN login, not an ERP user account.",
    sidebar: "Not in the ERP sidebar. On the phone open the ERP website at /worker (it sends you to /worker/login first) and add it to the home screen. The bottom bar has Home, History, Team (leaders only), Scan, Pay and Me.",
    sections: ["Worker Portal", "Announcements", "Hours worked today", "Pieces done today", "Employee Detail Dashboard", "Working Hours", "Production Hours", "Standard Production Duration", "Efficiency %", "Completed products"],
    actions: [
      {
        label: "Clock in",
        kind: "button",
        does: "Opens the camera for a punch photo, reads GPS and posts the punch to /api/worker/clock (worker's own PIN login). Refused without location.",
        sideEffects: "Starts today's attendance; job-card scans are refused until you clock in.",
      },
      {
        label: "Clock out",
        kind: "button",
        does: "Same photo + location punch to /api/worker/clock to end the day (worker's own PIN login).",
        sideEffects: "Ends today's attendance and saves your hours by department; further scans are refused until you punch in again. The worker cannot undo a punch.",
      },
      { label: "Try again", kind: "button", does: "In the Turn on location box: asks the browser for location again." },
      { label: "SCAN JOB CARD", kind: "link", does: "Opens Scan (/worker/scan)." },
      { label: "Quality Check", kind: "link", does: "Shown only when your department has a check due today; opens /worker/qc." },
      { label: "Report Problem", kind: "link", does: "Opens Report a Problem (/worker/issue)." },
      { label: "My task", kind: "link", does: "Outsourced workers only: opens My task (/worker/tasks) with the items issued to you." },
      {
        label: "Got it",
        kind: "button",
        does: "Acknowledges the New Announcement popup (POST /api/worker/announcements/:id/ack, worker's own PIN login).",
        sideEffects: "The office sees you acknowledged it.",
      },
      { label: "Announcements", kind: "row-action", does: "Tap an announcement to fold / unfold it; opening the list marks them seen." },
      { label: "Today", kind: "filter", does: "Dashboard date presets (Today, 7d, 30d, This month, Last month) or pick From / To; reloads your hours from /api/worker/history." },
      { label: "Department completed today", kind: "button", does: "Department output card: tap History to open the department's monthly history (Bedframe / Sofa per day)." },
      { label: "· share", kind: "row-action", does: "On a completed product you shared with another PIC: shows who you shared it with." },
    ],
    detail: "full",
    keywords: [
      "worker app", "worker portal", "home", "clock in", "clock out", "punch", "announcement",
      "员工入口", "打卡", "上班", "下班", "公告",
      "portal pekerja", "punch masuk", "punch keluar", "pengumuman",
    ],
  },
  {
    path: "/worker/login",
    title: "Worker Portal — Sign in",
    purpose: "Worker sign-in with employee number + 6-digit PIN, first-time PIN setup and forgotten-PIN reset. No ERP user account is involved.",
    sidebar: "Not in the ERP sidebar. On the phone open the ERP website at /worker/login (add it to the home screen).",
    sections: ["Sign in", "First-time setup", "Reset PIN", "Employee No", "PIN"],
    actions: [
      {
        label: "Employee No",
        kind: "filter",
        does: "Type your employee number from HR, then tap the 6 PIN digits on the keypad; the app signs in by itself after the 6th digit (POST /api/worker-auth/login). Backspace deletes a digit.",
        sideEffects: "Too many wrong tries in a short time locks the employee number for a while.",
      },
      { label: "Forgot PIN?", kind: "link", does: "Opens Reset PIN: Employee No, Last 4 digits of your phone, New PIN, Confirm PIN." },
      {
        label: "Set new PIN",
        kind: "button",
        does: "Resets the PIN via POST /api/worker-auth/reset-pin — the last 4 digits must match the phone number HR has on file.",
      },
      {
        label: "Sign in",
        kind: "button",
        does: "On First-time setup (no PIN on file yet): saves the New PIN / Confirm PIN and signs in (POST /api/worker-auth/login).",
      },
      { label: "Back", kind: "button", does: "Returns from setup / reset to the sign-in screen." },
      { label: "Change language", kind: "menu", does: "Top-right globe: English, Bahasa Melayu, 中文 or Burmese for the whole worker app (stored on this phone)." },
    ],
    detail: "full",
    keywords: ["worker login", "PIN", "sign in", "forgot PIN", "员工登录", "密码", "忘记密码", "log masuk", "lupa PIN"],
  },
  {
    path: "/worker/scan",
    title: "Worker Portal — Scan Job Card",
    purpose: "Scan a department QR to say where you are working, scan a job-card / packing sticker to complete your department's step, put packed pieces on a rack, and see today's scanned work. Uses the worker's own PIN login.",
    sidebar: "Worker app (phone): tap Scan in the bottom bar (opens the camera directly) or SCAN JOB CARD on Home.",
    sections: ["Scan Job Card", "Department", "Status", "Production Time"],
    actions: [
      { label: "Scan QR / Barcode", kind: "button", does: "Opens the live camera; it reads a QR automatically or tap the code to scan (QR mode / Barcode mode switch)." },
      { label: "Upload photo", kind: "button", does: "Reads the QR from one or more photos instead of the live camera." },
      {
        label: "Manual entry",
        kind: "filter",
        does: "Type the number printed under the barcode (or PO / job card no) and tap search — looks it up via /api/worker/scan-lookup.",
      },
      {
        label: "Now working in",
        kind: "row-action",
        does: "Result of scanning a department QR poster (POST /api/worker/dept-scan, worker's own PIN login): your hours count to that department from now. Refused before you clock in.",
        sideEffects: "Starts timing your hours in that department until you scan another or punch out.",
      },
      {
        label: "Complete",
        kind: "button",
        does: "Completes the scanned job card with you as PIC (POST /api/production-orders/:id/scan-complete, or scan-complete-dept / scan-complete-shared for Fab Cut / Fab Sew / shared stickers) — worker's own PIN login.",
        sideEffects: "Credits the job's standard minutes to your production hours and moves the WIP to the next department; Fab Cut consumes raw material, Upholstery creates finished-goods stock. Cannot be undone by the worker. An item issued to an outsourced worker goes to the office instead (Sent to the office).",
      },
      { label: "This PO has multiple pieces — pick one", kind: "row-action", does: "When a sticker covers several pieces, tap the piece you finished." },
      {
        label: "Rack number",
        kind: "filter",
        does: "After completing a Packing sticker: pick the rack and tap Save (POST /api/worker/packing-rack).",
        sideEffects: "Records which rack the packed piece sits on.",
      },
      { label: "Save", kind: "button", does: "Saves the rack number for the packed piece." },
      {
        label: "Stock In",
        kind: "button",
        does: "After scanning a rack QR: keep scanning FG / packing stickers (each adds one), then Stock In posts them to /api/worker/rack-bulk-stock-in. Exit leaves the rack.",
        sideEffects: "Puts the scanned pieces onto that rack in stock.",
      },
      { label: "Cancel", kind: "button", does: "Discards the current scan result without completing anything." },
      { label: "Wrong department", kind: "row-action", does: "Message, not a button: the sticker belongs to another department — scan that department's QR first if you really moved, then scan the sticker again." },
    ],
    detail: "full",
    keywords: ["scan", "scan job card", "department QR", "rack", "complete", "扫码", "扫描工单", "完成", "货架", "imbas", "imbas kad kerja", "rak", "siap"],
  },
  {
    path: "/worker/tasks",
    title: "Worker Portal — My task",
    purpose: "For outsourced workers only: the items the office issued to you that are still to finish, those waiting for the office, and what was done in the last 30 days.",
    sidebar: "Worker app (phone): the My task tile on Home (shown only to outsourced workers).",
    sections: ["My task", "Done (last 30 days)"],
    actions: [
      {
        label: "Scan finished item",
        kind: "link",
        does: "Opens the camera scanner (/worker/scan?camera=1); scanning an issued item sends it to the office for approval (worker's own PIN login).",
        sideEffects: "The item shows as waiting for the office; the office Approve completes the job card.",
      },
      { label: "Done (last 30 days)", kind: "toggle", does: "Shows / hides the items completed in the last 30 days." },
      { label: "Try again", kind: "button", does: "Reloads the list when it failed to load." },
    ],
    detail: "full",
    keywords: ["my task", "outsource", "外包", "我的任务", "tugas saya", "kerja luar"],
  },
  {
    path: "/worker/issue",
    title: "Worker Portal — Report a Problem",
    purpose: "Report a shop-floor problem (material shortage, machine problem, quality defect, injury / safety, other) with a description and an optional photo to the office.",
    sidebar: "Worker app (phone): Report Problem on Home.",
    sections: ["Report a Problem", "What is the problem?", "Describe the problem", "Photo"],
    actions: [
      { label: "Material shortage", kind: "button", does: "Picks the category (also Machine problem, Quality defect, Injury / Safety, Other)." },
      { label: "Take photo", kind: "button", does: "Opens the camera to attach a photo (Tap to capture)." },
      {
        label: "Send",
        kind: "button",
        does: "Sends the report via POST /api/worker/issues (worker's own PIN login) and shows Problem reported.",
        sideEffects: "Creates a problem report for the office; the worker cannot withdraw it.",
      },
      { label: "Cancel", kind: "button", does: "Removes the attached photo." },
      { label: "Home", kind: "link", does: "After sending: back to Home." },
    ],
    detail: "full",
    keywords: ["report problem", "issue", "machine", "injury", "报告问题", "机器故障", "受伤", "lapor masalah", "kerosakan mesin", "kecederaan"],
  },
  {
    path: "/worker/qc",
    title: "Worker Portal — Quality Check",
    purpose: "Today's in-process quality checks for your current department: pick the job card you checked, answer PASS / FAIL / N/A per item (a FAIL needs a reason and a photo) and submit. Raw-material, finished-goods and older checks are done in the office.",
    sidebar: "Worker app (phone): Quality Check on Home (only shown when your department has a check due today).",
    sections: ["Quality Check", "Which job card did you check?"],
    actions: [
      { label: "PASS", kind: "button", does: "Answers one checklist item (FAIL and N/A beside it)." },
      { label: "What went wrong? (required)", kind: "filter", does: "Reason box shown for a FAIL item." },
      { label: "Take photo", kind: "button", does: "Photo of what failed (required for a FAIL; Retake replaces it, Remove photo deletes it)." },
      {
        label: "Submit check",
        kind: "button",
        does: "Submits via POST /api/worker/qc/:id/complete (worker's own PIN login). No Skip on the phone.",
        sideEffects: "Same as the office: each FAIL raises an issue tag and a WIP FAIL resets that job card to BLOCKED and removes its production minutes. Cannot be changed afterwards.",
      },
    ],
    detail: "full",
    keywords: ["quality check", "QC", "质检", "品检", "kawalan kualiti", "semakan kualiti"],
  },
  {
    path: "/worker/history",
    title: "Worker Portal — History",
    purpose: "Your daily attendance for a month: working hours, production hours, standard production duration, efficiency and late minutes per day.",
    sidebar: "Worker app (phone): History in the bottom bar.",
    sections: ["History", "Daily Attendance"],
    actions: [{ label: "Month", kind: "filter", does: "Chooses the month to show (loads /api/worker/history)." }],
    detail: "full",
    keywords: ["history", "attendance", "hours", "历史", "出勤", "工时", "sejarah", "kehadiran", "jam kerja"],
  },
  {
    path: "/worker/pay",
    title: "Worker Portal — My Pay",
    purpose: "Your pay per month: current-month estimate (basic or daily rate, piece wages, overtime, allowances, deductions, net pay), finalised payslips and penalties for that payroll month.",
    sidebar: "Worker app (phone): Pay in the bottom bar.",
    sections: ["My Pay", "Earnings", "Deductions", "Net pay", "Penalties"],
    actions: [
      { label: "Month", kind: "filter", does: "Chooses the payroll month (payslips from /api/worker/payslips, penalties from /api/worker/penalties)." },
      { label: "Save payslip as PDF", kind: "button", does: "Opens the payslip of that month (GET /api/worker/payslip/:period) in a printable window to save as PDF; allow pop-ups." },
      { label: "Late / short hours", kind: "row-action", does: "Rows with a chevron (late, absent, overtime, advances) expand to show the days behind the amount." },
    ],
    detail: "full",
    keywords: ["pay", "payslip", "salary", "wages", "penalty", "工资", "工资单", "薪水", "罚款", "gaji", "slip gaji", "denda"],
  },
  {
    path: "/worker/me",
    title: "Worker Portal — Me",
    purpose: "Your profile and requests: phone number, leave balances and leave applications, time adjustments (non-production hours or extra production time), standard times per WIP, language, past announcements and log out.",
    sidebar: "Worker app (phone): Me in the bottom bar.",
    sections: ["Me", "My Leaves", "Leave history", "Language", "Time adjustment", "My requests", "Standard Times", "Past announcements"],
    actions: [
      { label: "Phone", kind: "filter", does: "Edit your phone number and tap Save (PUT /api/worker/profile, worker's own PIN login)." },
      {
        label: "Apply for leave",
        kind: "button",
        does: "Opens the leave form: Type (Annual / Medical / Unpaid / Emergency), From, To, Reason, then Submit posts to /api/worker/leaves (worker's own PIN login).",
        sideEffects: "Creates a leave request for HR to approve.",
      },
      {
        label: "Apply hours",
        kind: "button",
        does: "Time adjustment: choose Non-production or Extra production time, department, date, minutes, optional job reference and reason, then Submit request posts to /api/worker/nonprod-requests (worker's own PIN login).",
        sideEffects: "Creates a request for the office to approve; approved extra production time counts toward your efficiency.",
      },
      { label: "Search product / WIP…", kind: "filter", does: "Standard Times: search the standard minutes per WIP of your department." },
      { label: "English", kind: "button", does: "Language buttons (English, Bahasa Melayu, 中文, Burmese) switch the worker app language on this phone." },
      { label: "Past announcements", kind: "toggle", does: "Shows the older announcements." },
      { label: "Log out", kind: "button", does: "Signs out of the worker app (POST /api/worker-auth/logout) and returns to sign-in." },
    ],
    detail: "full",
    keywords: ["profile", "leave", "time adjustment", "language", "log out", "我的", "请假", "补工时", "语言", "cuti", "profil", "bahasa", "log keluar"],
  },
  {
    path: "/worker/team",
    title: "Worker Portal — Department Performance",
    purpose: "Operator Leader only: working hours, production hours and efficiency of your department(s), with a daily breakdown and each worker's share.",
    sidebar: "Worker app (phone): Team in the bottom bar — shown only when your position is Operator Leader.",
    sections: ["Department Performance", "Daily Breakdown", "Per-worker share"],
    actions: [
      { label: "All my departments", kind: "filter", does: "Department filter (loads /api/worker/department-performance)." },
      { label: "All categories", kind: "filter", does: "Category filter." },
      { label: "From", kind: "filter", does: "Date range (From / To)." },
    ],
    detail: "full",
    keywords: ["team", "leader", "department performance", "团队", "组长", "部门表现", "pasukan", "ketua", "prestasi jabatan"],
  },

  // =========================================================================
  // PUBLIC QR PAGES — the token / rack id in the URL is the credential
  // =========================================================================
  {
    path: "/d/:token",
    title: "Delivery Status (DO / packing-list QR)",
    purpose: "Public page opened by scanning the QR on a delivery order or packing list. The driver marks the goods dispatched, then delivered (or delivered with returned items). No login — the token in the QR is the credential.",
    sidebar: "Not in the sidebar — scan the QR printed on the delivery order / packing list with any phone camera.",
    sections: ["Delivery Status"],
    actions: [
      {
        label: "Mark Dispatched",
        kind: "button",
        does: "Tap twice (tap again to confirm) to mark the DO(s) dispatched via POST /api/public/do-qr/:token/advance.",
        sideEffects: "The goods show as on the way.",
      },
      {
        label: "Mark Delivered",
        kind: "button",
        does: "Tap twice to confirm delivery (same endpoint).",
        sideEffects: "Delivery is recorded; the DO can then be invoiced.",
      },
      {
        label: "Delivered with Issue",
        kind: "button",
        does: "Tick the items with a problem that are coming back, then confirm; the rest deliver as normal.",
        sideEffects: "The ticked items are set aside as a delivery return for the office.",
      },
      {
        label: "Adjust load (add / remove items)",
        kind: "button",
        does: "Before dispatch (single DO only): tick what goes on the lorry and save (POST /api/public/do-qr/:token/edit).",
        sideEffects: "Changes the items on the delivery order.",
      },
      { label: "Cancel", kind: "button", does: "Backs out of the confirm / edit step." },
    ],
    detail: "basic",
    keywords: ["delivery", "DO QR", "dispatch", "driver", "送货", "司机", "出货", "penghantaran", "pemandu"],
  },
  {
    path: "/r/:rackId",
    title: "Rack Stock-In (rack QR)",
    purpose: "Public page opened by scanning a physical rack's QR: scan items into the rack and stock them in, and see what is in the rack now. No login.",
    sidebar: "Not in the sidebar — scan the QR label on the rack with a phone camera.",
    sections: ["Rack Stock-In", "Items to stock in", "In this rack now"],
    actions: [
      { label: "Scan items", kind: "button", does: "Opens the camera to scan item stickers into the list (GET /api/public/rack-qr/:rackId/item)." },
      { label: "Move here", kind: "button", does: "When a scanned item already sits on another rack: moves it to this rack (Skip leaves it)." },
      {
        label: "Stock In",
        kind: "button",
        does: "Tap twice to confirm; posts the list to /api/public/rack-qr/:rackId/stock-in.",
        sideEffects: "Puts the items on this rack in stock.",
      },
      { label: "Cancel", kind: "button", does: "Backs out of the confirm." },
    ],
    detail: "basic",
    keywords: ["rack", "stock in", "货架", "入库", "rak", "masuk stok"],
  },
  {
    path: "/p/:token",
    title: "Assign Rack (packing sticker QR)",
    purpose: "Public page opened by scanning a Packing sticker's QR: set (or clear) the rack that one packed piece is on. No login — the token is the credential.",
    sidebar: "Not in the sidebar — scan the QR on a packing sticker with a phone camera.",
    sections: ["Assign Rack", "Which rack did this go onto?"],
    actions: [
      {
        label: "Save rack",
        kind: "button",
        does: "Saves the chosen rack for this piece (POST /api/public/rack-write/:token/rack). Clear rack removes it after a second tap.",
        sideEffects: "Changes the piece's rack location; it can be changed again by rescanning.",
      },
      { label: "Cancel", kind: "button", does: "Backs out without saving." },
    ],
    detail: "basic",
    keywords: ["assign rack", "packing sticker", "货架", "放货架", "rak", "pelekat"],
  },
];
