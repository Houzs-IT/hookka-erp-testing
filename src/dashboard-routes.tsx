// ---------------------------------------------------------------------------
// Dashboard route definitions — single source of truth shared between:
//   • src/router.tsx         → createBrowserRouter (top-level URL ↔ layout)
//   • TabbedOutlet           → keep-alive rendering of every open tab
//
// Each entry is also reused to build the <Route> JSX list that
// <Routes location={path}> consumes inside TabbedOutlet.
// ---------------------------------------------------------------------------
import { PRODUCTION_ORDERS_ON } from "@/lib/production-orders-switch";
import { Suspense } from 'react'
import { Navigate, Route, type RouteObject } from 'react-router-dom'
import { lazyPage as lazy, quietly } from './lib/missing-file'
import { onPrefetchRoute } from './lib/route-prefetch'
import { ErrorBoundary } from './components/ui/error-boundary'
import RequirePermission from './components/auth/RequirePermission'
import { resourceForNav } from './api/lib/nav-permissions'
import RequireRole from './components/auth/RequireRole'
import { PageNotFound } from './components/layout/page-not-found'
import { RouteLoading } from './components/layout/route-loading'

// ── Lazy-loaded pages ─────────────────────────────────────────────────────

// Dashboard — the old /dashboard page was retired 2026-05-21. Dashboard B
// is now the one and only dashboard, served at /dashboard.

// Experimental dashboard. Native React, reads the same real endpoints
// the Command Center uses (no dedicated backend route of its own).
const DashboardPrototype = lazy(() => import('./pages/dashboards/dashboard-prototype'))

// Sales
const Sales = lazy(() => import('./pages/sales'))
const SalesCreate = lazy(() => import('./pages/sales/create'))
const SalesDetail = lazy(() => import('./pages/sales/detail'))
const SalesEdit = lazy(() => import('./pages/sales/edit'))

// Service Order (0134) — aftersales SO module. Re-exports the Sales pages
// with route-derived mode switching (see src/lib/so-mode.ts). Same data
// model, same form, different list filter + ID prefix.
const ServiceOrder = lazy(() => import('./pages/service-order'))
const ServiceOrderCreate = lazy(() => import('./pages/service-order/create'))
const ServiceOrderDetailV2 = lazy(() => import('./pages/service-order/detail'))
const ServiceOrderEdit = lazy(() => import('./pages/service-order/edit'))

// Production
// The split-by-dept refactor introduced overview.tsx (/production) and
// dept.tsx (/production/:deptCode) as thin wrappers over the main
// ProductionPage component. Importing ./pages/production (the index) is
// still kept so any legacy direct consumer keeps working, but the active
// routes below point at the new wrappers.
const ProductionOverview = lazy(() => import('./pages/production/overview'))
const ProductionDeptPage = lazy(() => import('./pages/production/dept'))
const WipTimesPage = lazy(() => import('./pages/production/wip-times'))
const OutsourceIssuePage = lazy(() => import('./pages/production/outsource-issue'))
const ProductionOrders = lazy(() => import('./pages/work-orders'))
const NewProductionOrder = lazy(() => import('./pages/work-orders/new'))
const ProductionOrderDetail = lazy(() => import('./pages/work-orders/detail'))
const SequenceUnlocksPage = lazy(() => import('./pages/production/sequence-unlocks'))
const ProductionScan = lazy(() => import('./pages/production/scan'))
const FGScan = lazy(() => import('./pages/production/fg-scan'))
const NavigateToPoOwner = lazy(() => import('./pages/production/po-redirect'))

// Delivery
const Delivery = lazy(() => import('./pages/delivery'))
const DeliveryDetail = lazy(() => import('./pages/delivery/detail'))
const DeliveryReturns = lazy(() => import('./pages/delivery-returns'))
const PurchaseReturns = lazy(() => import('./pages/purchase-returns'))
const DeliveryReturnDetail = lazy(() => import('./pages/delivery-returns/detail'))

// Invoices
const Invoices = lazy(() => import('./pages/invoices'))
const InvoiceDetail = lazy(() => import('./pages/invoices/detail'))
const Payments = lazy(() => import('./pages/invoices/payments'))
const SupplierPayments = lazy(() => import('./pages/invoices/supplier-payments'))
const CreditNotes = lazy(() => import('./pages/invoices/credit-notes'))
const DebitNotes = lazy(() => import('./pages/invoices/debit-notes'))
const EInvoice = lazy(() => import('./pages/invoices/e-invoice'))
const InvoicePriceSummary = lazy(() => import('./pages/invoices/price-summary'))

// Procurement
const Procurement = lazy(() => import('./pages/procurement'))
const ProcurementCreate = lazy(() => import('./pages/procurement/create'))
const ProcurementDetail = lazy(() => import('./pages/procurement/detail'))
const GRN = lazy(() => import('./pages/procurement/grn'))
const GRNCreate = lazy(() => import('./pages/procurement/grn/create'))
const GRNDetail = lazy(() => import('./pages/procurement/grn-detail'))
const ProcurementMaintenance = lazy(() => import('./pages/procurement/maintenance'))
const ProcurementReports = lazy(() => import('./pages/procurement/reports'))
const PI = lazy(() => import('./pages/procurement/pi'))
const PICreate = lazy(() => import('./pages/procurement/pi/create'))
const PIDetail = lazy(() => import('./pages/procurement/PurchaseInvoiceDetail'))
const SupplierDetail = lazy(() => import('./pages/suppliers/detail'))

// Inventory
const Inventory = lazy(() => import('./pages/inventory'))
const Fabrics = lazy(() => import('./pages/inventory/fabrics'))
const StockValue = lazy(() => import('./pages/inventory/stock-value'))
const StockAdjustments = lazy(() => import('./pages/inventory/adjustments'))
const StockTake = lazy(() => import('./pages/inventory/stock-take'))

// BOM
const BOM = lazy(() => import('./pages/bom'))

// Products
const Products = lazy(() => import('./pages/products'))
const ProductBOM = lazy(() => import('./pages/products/bom'))
const ProductDocuments = lazy(() => import('./pages/products/documents'))
const ProductCosting = lazy(() => import('./pages/products/costing'))
const ProductCustomers = lazy(() => import('./pages/products/customers'))

// CNC Cutting Templates — fabric-cutting file library for the BUYI E-DIGIT
// cutter, grouped by product code.
const CncTemplates = lazy(() => import('./pages/cnc-templates'))

// Background scan queue — async OCR progress per batch. Linked to from the
// scan-supplier / scan-po modals when >2 files are dropped.

// Single-page modules
const Customers = lazy(() => import('./pages/customers'))
const Leads = lazy(() => import('./pages/leads'))
const Employees = lazy(() => import('./pages/employees'))
const Warehouse = lazy(() => import('./pages/warehouse'))

// Accounting
const Accounting = lazy(() => import('./pages/accounting'))
const CashFlow = lazy(() => import('./pages/accounting/cash-flow'))

// Planning
const Planning = lazy(() => import('./pages/planning'))
const MRP = lazy(() => import('./pages/planning/mrp'))
// Planning > department drill-in pages — one per production department,
// reached by clicking a department name on Capacity Overview / Capacity
// Loading. All four render the shared _DepartmentSchedulePage component.
const PlanningFabricCutting = lazy(() => import('./pages/planning/dept/fabric-cutting'))
const PlanningFabricSewing = lazy(() => import('./pages/planning/dept/fabric-sewing'))
const PlanningWoodCutting = lazy(() => import('./pages/planning/dept/wood-cutting'))
const PlanningFraming = lazy(() => import('./pages/planning/dept/framing'))
const PlanningFoamCutting = lazy(() => import('./pages/planning/dept/foam-cutting'))
const PlanningFoamBonding = lazy(() => import('./pages/planning/dept/foam-bonding'))
const PlanningFibre = lazy(() => import('./pages/planning/dept/fibre'))
const PlanningUpholstery = lazy(() => import('./pages/planning/dept/upholstery'))
const PlanningPacking = lazy(() => import('./pages/planning/dept/packing'))
const PlanningWebbing = lazy(() => import('./pages/planning/dept/webbing'))

// Quality
const Quality = lazy(() => import('./pages/quality'))

// Service Cases (parent — every customer-facing service log).
const ServiceCases = lazy(() => import('./pages/service-cases'))
const ServiceCaseDetail = lazy(() => import('./pages/service-cases/detail'))
// Service Orders (child — heavy rework/swap/repair flows under a case).
const ServiceOrders = lazy(() => import('./pages/service-orders'))
const ServiceOrderDetail = lazy(() => import('./pages/service-orders/detail'))

// R&D
const RD = lazy(() => import('./pages/rd'))
const RDDetail = lazy(() => import('./pages/rd/detail'))
const RDMaintenance = lazy(() => import('./pages/rd/maintenance'))

// Reports, Notifications, Maintenance
const Reports = lazy(() => import('./pages/reports'))
const ForecastPnl = lazy(() => import('./pages/forecast'))
const FinanceDashboard = lazy(() => import('./pages/finance-dashboard'))
const BoardReport = lazy(() => import('./pages/board-report'))
const DailyReport = lazy(() => import('./pages/daily-report'))
const ReportNotice = lazy(() => import('./pages/report-notice'))
const Notifications = lazy(() => import('./pages/notifications'))
// Announcements — office posts that every worker sees on their phone home
// screen (worker portal). Admin-gated by the API (requirePermission); the
// sidebar link is permission-filtered too.
const Announcements = lazy(() => import('./pages/announcements'))
const MailCenter = lazy(() => import('./pages/mail-center'))
const MailCenterDetail = lazy(() => import('./pages/mail-center/detail'))
const Maintenance = lazy(() => import('./pages/maintenance'))
const MaintenanceSofaCombos = lazy(() => import('./pages/maintenance/sofa-combos'))
const ComponentKits = lazy(() => import('./pages/component-kits'))

// Settings
const Settings = lazy(() => import('./pages/settings'))
const Organisations = lazy(() => import('./pages/settings/organisations'))
const SettingsUsers = lazy(() => import('./pages/settings/Users'))
const SettingsEmailReports = lazy(() => import('./pages/settings/EmailReports'))
const SettingsAiConnector = lazy(() => import('./pages/settings/AiConnector'))

// Admin (SUPER_ADMIN-only screens)
const AdminHealth = lazy(() => import('./pages/admin/health'))
const ChangeHistory = lazy(() => import('./pages/admin/change-history'))
// Agent Console (Production Agent Phase 3) — SUPER_ADMIN-only status +
// one-click controls for every agent (run-now / pause / kill-all / rollback).
const AgentConsole = lazy(() => import('./pages/agents'))
const KpiPage = lazy(() => import('./pages/kpi'))
const ItSupport = lazy(() => import('./pages/it-support'))
const Meetings = lazy(() => import('./pages/meetings').then((m) => ({ default: () => <m.Meetings erpName="Hookka ERP" /> })))

// 2FA setup (any authenticated user — soft-prompt destination from /login).
const Setup2FA = lazy(() => import('./pages/setup-2fa'))

// Consignment
const Consignment = lazy(() => import('./pages/consignment'))
const ConsignmentDetail = lazy(() => import('./pages/consignment/detail'))
const ConsignmentCreate = lazy(() => import('./pages/consignment/create'))
const ConsignmentEdit = lazy(() => import('./pages/consignment/edit'))
const ConsignmentNote = lazy(() => import('./pages/consignment/note'))
const ConsignmentReturn = lazy(() => import('./pages/consignment/return'))

// Analytics
const Forecast = lazy(() => import('./pages/analytics/forecast'))

// ── Loading fallback ──────────────────────────────────────────────────────
// One Suspense boundary per page component. Router updates are transitions, so
// a boundary shared by two pages keeps the OLD page on screen while the next
// one's code downloads and the click looks dead. Keyed by component, not by
// path, so /sales/1 to /sales/2 and the department sheets keep their state.
const pageKeys = new Map<unknown, number>()
function pageKey(page: React.ReactNode): number {
  const type = (page as React.ReactElement | null)?.type
  let key = pageKeys.get(type)
  if (key === undefined) pageKeys.set(type, (key = pageKeys.size))
  return key
}

// S() = Suspense + per-page ErrorBoundary. Any lazy page that throws (render,
// unhandled promise, ChunkLoadError) is caught and only that page shows the
// fallback UI — the dashboard shell + sidebar + other open tabs keep working.
// Without this a single page crash blanks the whole screen.
function S({ children }: { children: React.ReactNode }) {
  return (
    <ErrorBoundary key={pageKey(children)}>
      <Suspense fallback={<RouteLoading />}>{children}</Suspense>
    </ErrorBoundary>
  )
}

// ── Route entries ─────────────────────────────────────────────────────────
// IMPORTANT: each entry's `element` is rendered both from createBrowserRouter
// and from the TabbedOutlet. They reference the SAME lazy component refs so
// a chunk loaded by one is cached for the other (Vite caches lazy modules
// by import specifier).

export const DASHBOARD_ROUTES: RouteObject[] = [
  // Dashboard — Dashboard B is the canonical dashboard. The old
  // /dashboard-b URL redirects to /dashboard so existing links / bookmarks
  // keep working.
  // Owner 2026-08-05: "Dashboard VUCA report，除了 Management、Super Admin 可以
  // 看到，其他人都看不到." Hiding the menu link was never enough — /dashboard was
  // the post-login landing page AND the redirect target for every other denied
  // route, so it stayed one address bar away. Guarded on the same resource the
  // nav map uses, so the menu and the route cannot disagree.
  {
    path: '/dashboard',
    // Merged into /dashboard-experimental (owner 2026-10-17); old links land there.
    element: <Navigate to={`/dashboard-experimental${typeof window !== 'undefined' ? window.location.search : ''}`} replace />,
  },
  { path: '/dashboard-b', element: <Navigate to="/dashboard" replace /> },

  // Experimental dashboard. Its own resource, same as its menu link in
  // nav-permissions.ts: every dashboard:read holder has it, plus a role in
  // DASHBOARD_TABS_BY_ROLE (role-policy.ts), which the page limits to its tabs.
  {
    path: '/dashboard-experimental',
    element: (
      <RequirePermission resource="dashboard-experimental" action="read">
        <S><DashboardPrototype /></S>
      </RequirePermission>
    ),
  },

  // Sales
  { path: '/sales', element: <S><Sales /></S> },
  { path: '/sales/create', element: <S><SalesCreate /></S> },
  { path: '/sales/:id', element: <S><SalesDetail /></S> },
  { path: '/sales/:id/edit', element: <S><SalesEdit /></S> },

  // Service Order (0134) — aftersales SO. Same components as /sales/* but
  // the route prefix flips `useSOMode()` to "service-order", which switches
  // the list filter (?isServiceOrder=true), the POST body
  // (isServiceOrder: true), and every internal navigate(...) base path.
  { path: '/service-order', element: <S><ServiceOrder /></S> },
  { path: '/service-order/create', element: <S><ServiceOrderCreate /></S> },
  { path: '/service-order/:id', element: <S><ServiceOrderDetailV2 /></S> },
  { path: '/service-order/:id/edit', element: <S><ServiceOrderEdit /></S> },

  // Production
  // Order matters: specific literal child paths (scan, fg-scan, the 8 dept
  // codes, department/:code) must come BEFORE the `/production/:id` PO
  // detail wildcard, otherwise React Router matches the dynamic segment
  // first and swallows "/production/fab-cut" into the detail route.
  { path: '/production', element: <S><ProductionOverview /></S> },
  { path: '/production/scan', element: <S><ProductionScan /></S> },
  { path: '/production/fg-scan', element: <S><FGScan /></S> },
  { path: '/production/outsource-issue', element: <S><OutsourceIssuePage /></S> },
  // The Master Tracker page was retired into Planning's Master Tracker TAB;
  // the standalone src/pages/production/tracker.tsx is deleted. The redirect
  // STAYS — /production/tracker was a real page for months, so bookmarks and
  // printed links still point at it. ?tab=tracker matches the Production
  // page's own Master Tracker button; PlanningPage doesn't read it yet (see
  // the note in global-search.tsx), so today it lands on Capacity Overview.
  { path: '/production/tracker', element: <Navigate to="/planning?tab=tracker" replace /> },
  // Legacy per-dept route — superseded by /production/<dept> (the shared
  // ProductionPage). Redirect so old links/bookmarks land on the live page
  // instead of the orphaned department.tsx (2026-06-10).
  { path: '/production/department/:code', element: <Navigate to="/production" replace /> },
  // Sequence-unlock report (PRD T-013 R12) — literal prefix, above the dept routes.
  { path: '/production/sequence-unlocks', element: <S><SequenceUnlocksPage /></S> },
  // Production Folders removed 2026-12-24 (owner: unused). Old links land on
  // Production; without these, /folders would match /production/:id below.
  { path: '/production/folders', element: <Navigate to="/production" replace /> },
  { path: '/production/folders/:id', element: <Navigate to="/production" replace /> },
  ...(PRODUCTION_ORDERS_ON ? [
    { path: '/production/orders', element: <S><ProductionOrders /></S> },
    { path: '/production/orders/new', element: <S><NewProductionOrder /></S> },
    { path: '/production/orders/:id', element: <S><ProductionOrderDetail /></S> },
  ] : [
    { path: '/production/orders/*', element: <Navigate to="/production" replace /> },
  ]),
  // Per-department split routes — each renders the shared ProductionPage
  // with mode="dept" and narrows the backend fetch to that dept's JCs only.
  { path: '/production/fab-cut', element: <S><ProductionDeptPage /></S> },
  { path: '/production/fab-sew', element: <S><ProductionDeptPage /></S> },
  { path: '/production/foam-cutting', element: <S><ProductionDeptPage /></S> },
  { path: '/production/foam', element: <S><ProductionDeptPage /></S> },
  { path: '/production/wood-cut', element: <S><ProductionDeptPage /></S> },
  { path: '/production/framing', element: <S><ProductionDeptPage /></S> },
  { path: '/production/webbing', element: <S><ProductionDeptPage /></S> },
  { path: '/production/fibre', element: <S><ProductionDeptPage /></S> },
  { path: '/production/upholstery', element: <S><ProductionDeptPage /></S> },
  { path: '/production/packing', element: <S><ProductionDeptPage /></S> },
  // /production/:id PO-detail page deleted (2026-04-26, user request) — the
  // SO page is the canonical place to track an order. Links to
  // /production/<pord-id> still exist and rendered an EMPTY page (there is no
  // global 404), so this redirects them to the owning SO / CO. Literal paths
  // above outrank this dynamic one in React Router.
  { path: '/production/:id', element: <S><NavigateToPoOwner /></S> },

  // Legacy redirects
  { path: '/production-test', element: <Navigate to="/production" replace /> },
  { path: '/production-test/:id', element: <Navigate to="/production" replace /> },
  { path: '/production-test/department/:code', element: <Navigate to="/production" replace /> },
  { path: '/production-test/scan', element: <Navigate to="/production/scan" replace /> },
  { path: '/production-test/fg-scan', element: <Navigate to="/production/fg-scan" replace /> },

  // Delivery
  { path: '/delivery', element: <S><Delivery /></S> },
  { path: '/delivery-returns', element: <S><DeliveryReturns /></S> },
  { path: '/purchase-returns', element: <S><PurchaseReturns /></S> },
  { path: '/delivery-returns/:id', element: <S><DeliveryReturnDetail /></S> },
  { path: '/delivery/:id', element: <S><DeliveryDetail /></S> },
  { path: '/delivery-test', element: <Navigate to="/delivery" replace /> },
  { path: '/delivery-test/:id', element: <Navigate to="/delivery" replace /> },

  // Invoices (P3.6 — gated on invoices:read; non-Finance users redirect
  // to /dashboard rather than landing on a 403-everywhere shell).
  {
    path: '/invoices',
    element: (
      <RequirePermission resource="invoices" action="read">
        <S><Invoices /></S>
      </RequirePermission>
    ),
  },
  {
    path: '/invoices/:id',
    element: (
      <RequirePermission resource="invoices" action="read">
        <S><InvoiceDetail /></S>
      </RequirePermission>
    ),
  },
  {
    path: '/invoices/payments',
    element: (
      <RequirePermission resource="invoices" action="read">
        <S><Payments /></S>
      </RequirePermission>
    ),
  },
  {
    path: '/invoices/supplier-payments',
    element: (
      <RequirePermission resource="invoices" action="read">
        <S><SupplierPayments /></S>
      </RequirePermission>
    ),
  },
  {
    path: '/invoices/credit-notes',
    element: (
      <RequirePermission resource="invoices" action="read">
        <S><CreditNotes /></S>
      </RequirePermission>
    ),
  },
  {
    path: '/invoices/debit-notes',
    element: (
      <RequirePermission resource="invoices" action="read">
        <S><DebitNotes /></S>
      </RequirePermission>
    ),
  },
  {
    path: '/invoices/e-invoice',
    element: (
      <RequirePermission resource="invoices" action="read">
        <S><EInvoice /></S>
      </RequirePermission>
    ),
  },
  {
    path: '/invoices/price-summary',
    element: (
      <RequirePermission resource="invoices" action="read">
        <S><InvoicePriceSummary /></S>
      </RequirePermission>
    ),
  },

  // Procurement
  { path: '/procurement', element: <S><Procurement /></S> },
  // /procurement/create must come before the :id wildcard so React Router
  // matches the literal path first (otherwise "create" is captured as :id).
  { path: '/procurement/create', element: <S><ProcurementCreate /></S> },
  // Procurement › Reports (review pass 2, H2-5 / H2-6) — also before :id.
  { path: '/procurement/reports', element: <S><ProcurementReports /></S> },
  { path: '/procurement/:id', element: <S><ProcurementDetail /></S> },
  { path: '/procurement/grn', element: <S><GRN /></S> },
  // /procurement/grn/create must precede /procurement/grn/:id so React Router
  // matches the literal "create" segment first (otherwise "create" is captured
  // as the :id wildcard and opens the GRN detail for a non-existent record).
  { path: '/procurement/grn/create', element: <S><GRNCreate /></S> },
  { path: '/procurement/grn/:id', element: <S><GRNDetail /></S> },
  { path: '/procurement/in-transit', element: <Navigate to="/procurement/grn" replace /> },
  { path: '/procurement/maintenance', element: <S><ProcurementMaintenance /></S> },
  { path: '/procurement/pi', element: <S><PI /></S> },
  // /procurement/pi/create must come before /procurement/pi/:id so React
  // Router matches the literal "create" path first (same pattern as /procurement/create).
  { path: '/procurement/pi/create', element: <S><PICreate /></S> },
  { path: '/procurement/pi/:id', element: <S><PIDetail /></S> },
  { path: '/procurement/pricing', element: <Navigate to="/procurement/maintenance" replace /> },

  // Suppliers — Phase 4.1 supplier scorecard panel
  { path: '/suppliers/:id', element: <S><SupplierDetail /></S> },

  // Inventory
  { path: '/inventory', element: <S><Inventory /></S> },
  { path: '/inventory/fabrics', element: <S><Fabrics /></S> },
  { path: '/inventory/stock-value', element: <S><StockValue /></S> },
  { path: '/inventory/adjustments', element: <S><StockAdjustments /></S> },
  { path: '/inventory/stock-take', element: <S><StockTake /></S> },

  // BOM
  { path: '/bom', element: <S><BOM /></S> },
  // WIP catalog — unique-per-WIP production time reference, sourced from
  // job_cards.estMinutes aggregated by (wipLabel × dept). Sibling to /bom
  // because BOM is the canonical recipe — operators use this page as a
  // flat dedup'd view of every wipLabel that's ever run, with its avg time.
  { path: '/bom/wip-times', element: <S><WipTimesPage /></S> },

  // Products
  { path: '/products', element: <S><Products /></S> },
  { path: '/products/:id/bom', element: <S><ProductBOM /></S> },
  { path: '/products/:id/documents', element: <S><ProductDocuments /></S> },
  { path: '/products/:id/costing', element: <S><ProductCosting /></S> },
  { path: '/products/:id/customers', element: <S><ProductCustomers /></S> },

  // CNC Cutting Templates — fabric-cutting file library (BUYI E-DIGIT cutter).
  { path: '/cnc-templates', element: <S><CncTemplates /></S> },

  // Single-page modules
  { path: '/customers', element: <S><Customers /></S> },
  { path: '/leads', element: <S><Leads /></S> },
  { path: '/employees', element: <S><Employees /></S> },
  { path: '/warehouse', element: <S><Warehouse /></S> },

  // Accounting (P3.6 — gated on accounting:read; non-Finance users redirect
  // to /dashboard rather than landing on a 403-everywhere shell).
  {
    path: '/accounting',
    element: (
      <RequirePermission resource="accounting" action="read">
        <S><Accounting /></S>
      </RequirePermission>
    ),
  },
  {
    path: '/accounting/cash-flow',
    element: (
      <RequirePermission resource="accounting" action="read">
        <S><CashFlow /></S>
      </RequirePermission>
    ),
  },

  // Planning
  // Literal child paths (mrp, dept/*) come before any future /planning/:id
  // wildcard so the matcher resolves them first.
  { path: '/planning', element: <S><Planning /></S> },
  { path: '/planning/mrp', element: <S><MRP /></S> },
  { path: '/planning/dept/fabric-cutting', element: <S><PlanningFabricCutting /></S> },
  { path: '/planning/dept/fabric-sewing', element: <S><PlanningFabricSewing /></S> },
  { path: '/planning/dept/wood-cutting', element: <S><PlanningWoodCutting /></S> },
  { path: '/planning/dept/framing', element: <S><PlanningFraming /></S> },
  { path: '/planning/dept/foam-cutting', element: <S><PlanningFoamCutting /></S> },
  { path: '/planning/dept/foam-bonding', element: <S><PlanningFoamBonding /></S> },
  { path: '/planning/dept/fibre', element: <S><PlanningFibre /></S> },
  { path: '/planning/dept/upholstery', element: <S><PlanningUpholstery /></S> },
  { path: '/planning/dept/packing', element: <S><PlanningPacking /></S> },
  { path: '/planning/dept/webbing', element: <S><PlanningWebbing /></S> },

  // Quality
  { path: '/quality', element: <S><Quality /></S> },

  // Service Cases — top-level (parent). Sidebar links here.
  { path: '/service-cases', element: <S><ServiceCases /></S> },
  { path: '/service-cases/:id', element: <S><ServiceCaseDetail /></S> },
  // Service Orders — child detail pages, reachable from a case detail.
  // Not in sidebar anymore; the list page stays for direct linking.
  { path: '/service-orders', element: <S><ServiceOrders /></S> },
  { path: '/service-orders/:id', element: <S><ServiceOrderDetail /></S> },

  // R&D
  { path: '/rd', element: <S><RD /></S> },
  { path: '/rd/maintenance', element: <S><RDMaintenance /></S> },
  { path: '/rd/:id', element: <S><RDDetail /></S> },

  // Reports, Notifications, Maintenance
  { path: '/reports', element: <S><Reports /></S> },
  // Forecast P&L — owner-keyed sales + % lines (2026-07-29).
  { path: '/forecast', element: <S><ForecastPnl /></S> },
  { path: '/finance-dashboard', element: <S><FinanceDashboard /></S> },
  // Board Report — monthly, live from the ERP, prints as A4 (owner 2026-11-10).
  { path: '/board-report', element: <S><BoardReport /></S> },
  // Daily Report — process / SOP exceptions ("what needs attention today").
  { path: '/daily-report', element: <S><DailyReport /></S> },
  { path: '/reports/daily', element: <S><ReportNotice /></S> },
  { path: '/notifications', element: <S><Notifications /></S> },
  // Announcements — post a notice that shows on every worker's phone.
  { path: '/announcements', element: <S><Announcements /></S> },
  { path: '/mail-center', element: <S><MailCenter /></S> },
  { path: '/mail-center/:id', element: <S><MailCenterDetail /></S> },
  { path: '/maintenance', element: <S><Maintenance /></S> },
  { path: '/maintenance/sofa-combos', element: <S><MaintenanceSofaCombos /></S> },
  { path: '/bom/component-kits', element: <S><ComponentKits /></S> },

  // Settings
  { path: '/settings', element: <S><Settings /></S> },
  { path: '/settings/organisations', element: <S><Organisations /></S> },
  // AI Connector (MCP, docs/plans/mcp-connector.md): every login sees its own
  // connections; the server decides who sees the admin parts (Super Admin).
  { path: '/settings/ai-connector', element: <S><SettingsAiConnector /></S> },
  // User Management is SUPER_ADMIN only — coarsest gate, role-based.
  {
    path: '/settings/users',
    element: (
      <RequireRole role="SUPER_ADMIN">
        <S><SettingsUsers /></S>
      </RequireRole>
    ),
  },

  // Report Notices (BUG-36) — daily report PICs. SUPER_ADMIN: the lists are staff emails.
  {
    path: '/settings/email-reports',
    element: (
      <RequireRole role="SUPER_ADMIN">
        <S><SettingsEmailReports /></S>
      </RequireRole>
    ),
  },

  // Who changed what, company-wide. SUPER_ADMIN only, checked here and by the
  // server (/api/admin/health/audit-feed and /security-events).
  {
    path: '/admin/change-history',
    element: (
      <RequireRole role="SUPER_ADMIN">
        <S><ChangeHistory /></S>
      </RequireRole>
    ),
  },

  // System Health moved to IT Support: this only says where, for old links.
  {
    path: '/admin/health',
    element: (
      <RequireRole role="SUPER_ADMIN">
        <S><AdminHealth /></S>
      </RequireRole>
    ),
  },

  // Agent Console — SUPER_ADMIN only, same defense-in-depth as /admin/health
  // (RequireRole here + requireSuperAdmin on every /api/agents route).
  {
    // Owner 2026-08-05: everyone has the console; each role sees only its own
    // agents (AGENTS_BY_ROLE in src/api/lib/role-policy.ts, applied by
    // /api/agents/status). The CONTROLS behind it are still SUPER_ADMIN.
    // KPI — every login's own card, so no gate (DEV-37: "open the module for
    // them to view, but only their own KPI"). /api/kpi/me never takes a user
    // id, and every cross-user route re-checks SUPER_ADMIN on the server.
    path: '/kpi',
    element: <S><KpiPage /></S>,
  },
  {
    // IT Support: every login reports issues and sees only its own tickets,
    // so no gate, same as /kpi. /api/it-support reads the reporter off the
    // session and never takes a user id from the request.
    path: '/it-support',
    element: <S><ItSupport /></S>,
  },
  {
    // Meetings: every login books rooms and sees the shared calendar (the Houzs
    // IT Hub holds it). Changing rooms is gated on the server (meeting-rooms).
    path: '/meetings',
    element: <S><Meetings /></S>,
  },
  {
    path: '/agents',
    element: (
      <RequirePermission resource="agent-console" action="read">
        <S><AgentConsole /></S>
      </RequirePermission>
    ),
  },

  // 2FA setup — any authenticated user (RequireAuth on the parent layout
  // already gates it). The page reads location.state.severity to decide
  // whether to show the "Skip for now" link (omitted when severity = "hard").
  { path: '/setup-2fa', element: <S><Setup2FA /></S> },

  // Consignment
  { path: '/consignment', element: <S><Consignment /></S> },
  { path: '/consignment/:id', element: <S><ConsignmentDetail /></S> },
  { path: '/consignment/create', element: <S><ConsignmentCreate /></S> },
  { path: '/consignment/:id/edit', element: <S><ConsignmentEdit /></S> },
  { path: '/consignment/note', element: <S><ConsignmentNote /></S> },
  { path: '/consignment/return', element: <S><ConsignmentReturn /></S> },

  // Analytics
  { path: '/analytics/forecast', element: <S><Forecast /></S> },
]

// JSX array usable inside <Routes> — same refs as DASHBOARD_ROUTES
// Every dashboard route is guarded from the SAME map the sidebar filters with
// (NAV_RESOURCE in api/lib/nav-permissions.ts), rather than by remembering to
// wrap each one by hand. <RequirePermission> covered 11 of 117 routes before
// this; the other 106 rendered for anyone who typed the URL — QA could open
// /employees, and /api/attendance answered with 3,560 rows (RBAC audit
// 2026-09-11).
//
// Deriving it from the nav map is what keeps the two from drifting: a link the
// sidebar hides is now a page the router refuses, by construction.
//
// A path with NO mapping stays open, matching that file's documented choice
// ("hiding by omission is how a menu quietly loses a page"). Making unmapped
// routes fail closed is a separate decision for the owner.
export const DASHBOARD_ROUTE_ELEMENTS = DASHBOARD_ROUTES.map((r) => {
  const resource = resourceForNav(r.path!)
  const element = resource ? (
    <RequirePermission resource={resource} action="read">
      {r.element}
    </RequirePermission>
  ) : (
    r.element
  )
  return <Route key={r.path!} path={r.path!} element={element} />
}).concat(<Route key="*" path="*" element={<PageNotFound />} />)

// ── Route chunk prefetch ──────────────────────────────────────────────────
// Lazy route chunks only download on first navigation, so the first click on
// a sidebar link pays the full network cost of the JS bundle before the page
// can even start fetching its data. To hide that latency we prefetch a
// route's chunk on sidebar-link HOVER (the user has signalled intent ~200ms
// before they click).
//
// The map below uses the SAME `import('./pages/...')` specifiers as the
// lazy() calls above. Vite/ESM caches a dynamic import by specifier, so
// calling import() here and again inside lazy() loads the chunk exactly
// once — whichever fires first wins, the other is a cache hit.
//
// Keyed by the sidebar's top-level `href`. Only the routes the sidebar
// actually links to need an entry; anything missing simply isn't prefetched
// (safe no-op).
const ROUTE_CHUNK_LOADERS: Record<string, () => Promise<unknown>> = {
  '/dashboard': () => import('./pages/dashboards/dashboard-prototype'),
  '/dashboard-experimental': () => import('./pages/dashboards/dashboard-prototype'),
  '/daily-report': () => import('./pages/daily-report'),
  '/notifications': () => import('./pages/notifications'),
  '/announcements': () => import('./pages/announcements'),
  '/mail-center': () => import('./pages/mail-center'),
  '/analytics/forecast': () => import('./pages/analytics/forecast'),
  '/sales': () => import('./pages/sales'),
  '/delivery': () => import('./pages/delivery'),
  '/invoices': () => import('./pages/invoices'),
  '/invoices/credit-notes': () => import('./pages/invoices/credit-notes'),
  '/invoices/debit-notes': () => import('./pages/invoices/debit-notes'),
  '/invoices/payments': () => import('./pages/invoices/payments'),
  '/invoices/supplier-payments': () => import('./pages/invoices/supplier-payments'),
  '/invoices/e-invoice': () => import('./pages/invoices/e-invoice'),
  '/invoices/price-summary': () => import('./pages/invoices/price-summary'),
  '/consignment': () => import('./pages/consignment'),
  '/consignment/note': () => import('./pages/consignment/note'),
  '/consignment/return': () => import('./pages/consignment/return'),
  '/customers': () => import('./pages/customers'),
  '/production': () => import('./pages/production/overview'),
  '/production/fab-cut': () => import('./pages/production/dept'),
  '/production/fab-sew': () => import('./pages/production/dept'),
  '/production/foam-cutting': () => import('./pages/production/dept'),
  '/production/foam': () => import('./pages/production/dept'),
  '/production/wood-cut': () => import('./pages/production/dept'),
  '/production/framing': () => import('./pages/production/dept'),
  '/production/webbing': () => import('./pages/production/dept'),
  '/production/fibre': () => import('./pages/production/dept'),
  '/production/upholstery': () => import('./pages/production/dept'),
  '/production/packing': () => import('./pages/production/dept'),
  '/production/scan': () => import('./pages/production/scan'),
  '/production/orders': () => import('./pages/work-orders'),
  '/production/sequence-unlocks': () => import('./pages/production/sequence-unlocks'),
  '/planning': () => import('./pages/planning'),
  '/planning/mrp': () => import('./pages/planning/mrp'),
  '/planning/dept/fabric-cutting': () => import('./pages/planning/dept/fabric-cutting'),
  '/planning/dept/fabric-sewing': () => import('./pages/planning/dept/fabric-sewing'),
  '/planning/dept/wood-cutting': () => import('./pages/planning/dept/wood-cutting'),
  '/planning/dept/framing': () => import('./pages/planning/dept/framing'),
  '/planning/dept/foam-cutting': () => import('./pages/planning/dept/foam-cutting'),
  '/planning/dept/foam-bonding': () => import('./pages/planning/dept/foam-bonding'),
  '/planning/dept/fibre': () => import('./pages/planning/dept/fibre'),
  '/planning/dept/upholstery': () => import('./pages/planning/dept/upholstery'),
  '/planning/dept/packing': () => import('./pages/planning/dept/packing'),
  '/planning/dept/webbing': () => import('./pages/planning/dept/webbing'),
  '/products': () => import('./pages/products'),
  '/cnc-templates': () => import('./pages/cnc-templates'),
  '/bom': () => import('./pages/bom'),
  '/bom/wip-times': () => import('./pages/production/wip-times'),
  '/bom/component-kits': () => import('./pages/component-kits'),
  '/maintenance/sofa-combos': () => import('./pages/maintenance/sofa-combos'),
  '/inventory': () => import('./pages/inventory'),
  '/inventory/fabrics': () => import('./pages/inventory/fabrics'),
  '/inventory/stock-value': () => import('./pages/inventory/stock-value'),
  '/inventory/adjustments': () => import('./pages/inventory/adjustments'),
  '/inventory/stock-take': () => import('./pages/inventory/stock-take'),
  '/warehouse': () => import('./pages/warehouse'),
  '/procurement': () => import('./pages/procurement'),
  '/procurement/grn': () => import('./pages/procurement/grn'),
  '/procurement/grn/create': () => import('./pages/procurement/grn/create'),
  '/procurement/pi': () => import('./pages/procurement/pi'),
  '/procurement/maintenance': () => import('./pages/procurement/maintenance'),
  '/procurement/reports': () => import('./pages/procurement/reports'),
  '/rd': () => import('./pages/rd'),
  '/rd/maintenance': () => import('./pages/rd/maintenance'),
  '/quality': () => import('./pages/quality'),
  '/service-cases': () => import('./pages/service-cases'),
  '/accounting': () => import('./pages/accounting'),
  '/accounting/cash-flow': () => import('./pages/accounting/cash-flow'),
  '/reports': () => import('./pages/reports'),
  '/forecast': () => import('./pages/forecast'),
  '/finance-dashboard': () => import('./pages/finance-dashboard'),
  '/board-report': () => import('./pages/board-report'),
  '/employees': () => import('./pages/employees'),
  '/maintenance': () => import('./pages/maintenance'),
  '/settings': () => import('./pages/settings'),
  '/settings/organisations': () => import('./pages/settings/organisations'),
  '/settings/users': () => import('./pages/settings/Users'),
  '/settings/email-reports': () => import('./pages/settings/EmailReports'),
  '/settings/ai-connector': () => import('./pages/settings/AiConnector'),
  '/admin/change-history': () => import('./pages/admin/change-history'),
  '/agents': () => import('./pages/agents'),
}

// Per-path dedupe — once a chunk has been requested we never request it
// again (the browser caches it, but skipping the call avoids churn).
const prefetched = new Set<string>()

/**
 * Prefetch the lazy JS chunk for a route. Safe to call repeatedly and for
 * unknown paths (no-op). Errors are swallowed — a failed prefetch just means
 * the chunk loads normally on click.
 */
function prefetchRoute(href: string): void {
  if (prefetched.has(href)) return
  const loader = ROUTE_CHUNK_LOADERS[href]
  if (!loader) return
  prefetched.add(href)
  quietly(loader()).catch(() => {
    // Network error / chunk 404 — drop the dedupe mark so a later
    // navigation can retry via lazy()'s own import.
    prefetched.delete(href)
  })
}
onPrefetchRoute(prefetchRoute)
