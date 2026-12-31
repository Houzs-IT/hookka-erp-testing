# Reports & Analytics — Module Guide

> **Last verified: 2026-10-02** (branch `feat/schedule-summary-email-to-main`): `schedule-overdue-report.ts` line count (804) and the Schedule email / full list page notes only. Nothing else re-checked.

> **Last verified: 2026-10-02** (branch `feat/email-reports-to-main`): `reports.ts` and report-lib line counts and every `reports.ts` anchor in this file re-derived, plus the Email Reports settings / due-trigger / phone-layout notes. Nothing else re-checked.

> **Last verified: 2026-08-14** (branch `docs/docs-vs-code-audit`) — corrected against the
> source by the prose audit; the row(s) touched here are itemised in
> [`docs/DOCS-VS-CODE-AUDIT.md`](../DOCS-VS-CODE-AUDIT.md). Only the claims listed there were
> re-verified; the rest of this file still carries its earlier stamp.

> **Last verified: 2026-08-13** against `src/pages/{reports,daily-report}.tsx`, `src/pages/analytics/forecast.tsx`, `src/api/routes/{reports,forecasts,dashboard-overview}.ts`, `src/api/lib/{compliance-report,efficiency-report,schedule-overdue-report,operations-report,production-brief}.ts`, `src/lib/{print-report,export-report}.ts`, and `src/api/worker.ts`.
> Corrected 2026-08-13: `ReportsPage` is at `reports.tsx:1855`, not :1315, and all five tab components had drifted 108–428 lines. `reports.ts` handler anchors shifted ~108 lines (mount is `worker.ts:1431`, internal `:1432`; `/api/forecasts` `:1345`; `/api/dashboard/overview` `:1304`). All five `src/api/lib/*-report.ts` collectors verified within ±15 lines.

> Self-navigating docs (L2). Repo-wide map: [[CODEBASE-MAP]]. Never grep the whole repo — use the file:line below.

## What it does
Two unrelated report worlds share the name **Reports**:
1. **Reports hub** (`/reports`) — a 5-tab client-side page (Sales / Production / Inventory / Financial / Employee). Each tab fetches the *source module's own* list API and computes its summaries in the browser; it does NOT call `/api/reports/*`.
2. **Scheduled reports (notices, not email)** (`src/api/routes/reports.ts` + `src/api/lib/*-report.ts`) — server-rendered HTML report pages, announced by an in-app notice on a schedule or on demand: **Efficiency** (worker piece-rate efficiency), **Schedule** & **Overdue** (production schedule / late orders), **Operations** (daily/weekly/monthly ops rollup), **Production Brief** (morning CNC/cut brief, LLM-assisted), and the **Compliance / Daily Report** exception engine (`/daily-report`). Route handlers are thin shims; the real logic lives in `src/api/lib/`. Plus a small **Forecasts** CRUD route and the consolidated **Dashboard Overview** payload.

## Entry points
- Pages
  - `/reports` → `src/pages/reports.tsx:2039` (`ReportsPage` — tab router, `?tab=` URL sync)
  - `/daily-report` → `src/pages/daily-report.tsx:1009` (`DailyReportPage` — newspaper-style compliance exceptions; consumes `/api/reports/compliance.json`)
  - `/analytics/forecast` → `src/pages/analytics/forecast.tsx:50` (`ForecastPage` — demand forecast vs historical sales)
  - `/dashboard-b` → `src/pages/dashboard-b/index.tsx` (the production dashboard; `/dashboard-b` redirects to `/dashboard` — `dashboard-routes.tsx:233`. See [[dashboard]].)
- API routes (mounted in `src/api/worker.ts`)
  - `/api/reports/*` → `src/api/routes/reports.ts` (1080 lines) — mount `worker.ts:1431`
  - `/api/internal/reports/*` → `internal` export of `reports.ts` (cron triggers) — mount `worker.ts:1432`
  - `/api/forecasts` → `src/api/routes/forecasts.ts` (155) — mount `worker.ts:1346`
  - `/api/dashboard/overview` → `src/api/routes/dashboard-overview.ts` (2316) — mount `worker.ts:1304`
- Report engines (logic lives here, not in the route)
  - `src/api/lib/compliance-report.ts` (1519) · `efficiency-report.ts` (669) · `schedule-overdue-report.ts` (804) · `operations-report.ts` (1248) · `production-brief.ts` (742)
- Shared client engines: `src/lib/print-report.ts` (351, WYSIWYG print) · `src/lib/export-report.ts` (146, CSV/XLSX/PDF export)

## Data model
- `forecast_entries` — the ONLY table `forecasts.ts` reads/writes (mig 0013; camelCase cols `productId`, `forecastQty`, `actualQty`).
- Compliance / Daily Report reads across the whole order→delivery→invoice + procurement chain: `sales_orders` / `sales_order_items` / `delivery_orders` / `invoices` / `purchase_orders` / `purchase_invoices` / `grns` / `production_orders` / `job_cards` (exception detectors, not one owned table).
- Efficiency: `workers` / `departments` / `working_hour_entries` / `piece_pics` / `attendance_records` (piece-rate efficiency vs allowance).
- Schedule / Overdue: `production_orders` / `job_cards` (+ delivery promise dates).
- Recipients: `kv_config` (`daily_report_recipients`) with fallback to active SUPER_ADMIN `users` / `roles`.
- Reports hub tabs own no tables — they read `/api/sales-orders`, `/api/invoices`, `/api/production-orders`, `/api/products`, `/api/purchase-orders`, `/api/workers` and aggregate client-side.

## Core flows
1. **Daily Report (compliance)** — `GET /compliance.json` `reports.ts:620` → `buildComplianceCached` (`:672`, SWR snapshot cache, serve-stale + background refresh) → `collectComplianceData` (`compliance-report.ts:1412`) returns `ComplianceData` (`:360`: grouped exception rows + counts). `daily-report.tsx:1009` renders it.
2. **Report notice dispatch** — cron `POST /api/internal/reports/{efficiency,schedule,overdue,brief}-trigger` (`reports.ts:866/872/878/884`) → `cronGate` (`:836`, `authCron` shared-secret + skip Sun/PH) → `dispatchReport` (`:783`) resolves date + `resolveRecipients` (`:183`) → `runAndSendReport` (`:994`) collects the figures and writes one notice per listed account (`lib/app-notice.ts`), linking to `/reports/daily?kind=&date=`. An address with no active account is reported back, not mailed.
3. **Manual send-now** — UI buttons hit `POST /efficiency/send` (`:374`), `/schedule/send` (`:875`), `/overdue/send` (`:880`), `/brief/send` (`:532`); all funnel into the same `dispatchReport` path but bypass the cron working-day gate.
4. **Production Brief** — `brief-trigger` (`:854`) is Agent-Console-gated (`isAgentPaused("PRODUCTION")`) and wrapped in `recordAgentRun` for token accounting; LLM budget via `llmKeyIfBudgetAllows`.
5. **Reports hub tab** — e.g. `SalesReportTab` (`reports.tsx:428`) fetches `/api/sales-orders` + `/api/invoices` and computes summaries in-browser; print via `printReport`, export via `exportReportCsv`/`Xlsx`/`Pdf`.

## Key functions / sections (locate-to-function)
| Symbol / handler | file:line | Role |
|---|---|---|
| `ReportsPage` | `src/pages/reports.tsx:2059` | Tab router + `?tab=` sync (default export) |
| `SalesReportTab` … `EmployeeReportTab` | `reports.tsx:428 / 663 / 922 / 1090 / 1552` | The 5 client-side tabs (Sales/Prod/Inv/Fin/Emp) |
| `TABS` | `reports.tsx:406` | Tab definitions |
| `DailyReportPage` | `src/pages/daily-report.tsx:1032` | Compliance exceptions page |
| `ForecastPage` | `src/pages/analytics/forecast.tsx:50` | Forecast vs historical-sales view |
| `GET /compliance.json` | `src/api/routes/reports.ts:782` | Daily Report JSON (cached) |
| `buildComplianceCached` | `reports.ts:672` | SWR snapshot wrapper (serve-stale) |
| `collectComplianceData` | `src/api/lib/compliance-report.ts:1448` | Daily Report exception engine |
| `dispatchReport` | `reports.ts:783` | Shared send path (cron + Agent Console + manual) |
| `resolveRecipients` | `reports.ts:183` | kv_config → SUPER_ADMIN fallback |
| `cronGate` / `runAndSendReport` | `reports.ts:836 / 994` | Working-day gate · collect+render+send |
| `internal` (Hono) | `reports.ts:762` | `/api/internal/reports/*` cron triggers |
| `GET /operations.json` | `reports.ts:369` | Ops rollup (daily/weekly/monthly) |
| `collectEfficiencyData` / `renderEfficiencyHtml` | `efficiency-report.ts:133 / 439` | Worker efficiency data + HTML |
| `collectScheduleData` / `collectOverdueData` | `schedule-overdue-report.ts:113 / 229` | Schedule + overdue data |
| `collectOperationsReport` | `operations-report.ts:1117` | Ops report builder |
| `collectBriefData` / `renderBriefHtml` | `production-brief.ts:386 / 467` | Morning production brief |
| `GET /` (list) / `POST /` (create) | `src/api/routes/forecasts.ts:55 / 80` | `forecast_entries` CRUD |
| `GET /` (overview) | `src/api/routes/dashboard-overview.ts:113` | Consolidated dashboard payload |
| `buildReportHTML` / `printReport` | `src/lib/print-report.ts:218 / 339` | Shared WYSIWYG print engine |
| `exportReportCsv/Xlsx/Pdf` | `src/lib/export-report.ts:27 / 41 / 82` | Shared export helpers |

## Gotchas
- **The Reports hub and `/api/reports/*` do NOT share data.** `reports.tsx` tabs fetch source-module list APIs and aggregate client-side; only `daily-report.tsx` consumes `/api/reports/compliance.json`. Don't expect matching shapes.
- **Logic lives in `src/api/lib/*`, not the route.** `reports.ts` (1080) is a thin shim over `compliance-report.ts` (1519), `efficiency-report.ts` (669), `schedule-overdue-report.ts` (804), `operations-report.ts` (1248), `production-brief.ts` (742). Edit the lib, not the handler.
- **The overdue report follows the customer rule** (`overdueFor` in `reports.ts`), and so does the overdue part of the morning brief (`briefFor`): a salesperson gets own and unassigned customers only; order values need `sales-orders:read` or `product-pricing:read`.
- **`/send` endpoints write notices** — they resolve recipients from `kv_config` + `users`; not a pure read. Nothing is emailed. The cron `-trigger` variants add `authCron` (`x-cron-secret`) + `cronGate` (skip Sunday / public holidays).
- **Daily Report is expensive → snapshot-cached.** `collectComplianceData` cold-computes ~6s across the whole order/delivery/invoice/procurement chain; `buildComplianceCached` (`reports.ts:672`) serves last-good instantly and refreshes in the background. Numbers are byte-identical.
- **Production Brief is Agent-Console-gated.** A paused `PRODUCTION` agent (or global kill switch) silences the automatic brief; manual `/brief/send` still works. It also runs under `recordAgentRun` for token accounting.
- **`forecasts.ts` reads only `forecast_entries`.** The forecast *page* additionally pulls `/api/historical-sales` and `/api/promise-date`; the route itself is a plain CRUD over one table (camelCase cols).
- **`dashboard-b/` IS the production dashboard** (it is not experimental — the legacy `/dashboard` page was retired 2026-05-21); `/dashboard-b` redirects to `/dashboard`. `charts.tsx` is lazy-loaded to defer the ~357KB recharts/d3 bundle — don't import recharts eagerly into `index.tsx`. See [[dashboard]].
- **Reuse the shared print/export engines** (`print-report.ts`, `export-report.ts`) — don't hand-roll print or CSV/XLSX/PDF.

## Common tasks (mini-playbook)
- **Add a Reports-hub tab** → new entry in `TABS` (`reports.tsx:406`) + a `<XReportTab/>` component following the existing tab pattern (fetch source API, aggregate client-side, `printReport`/`exportReport*`). No `/api/reports/*` route needed.
- **Change a Daily-Report exception rule** → edit the detector in `compliance-report.ts` and the `ComplianceData` shape (`:360`); the route + cache wrapper stay untouched. Grace windows are in `GraceDays` (`compliance-report.ts:80`).
- **Add / change a scheduled report** → add a collect+render pair (and its title and message in `runAndSendReport`, its kind in `pages/report-notice.tsx`) in a `src/api/lib/*-report.ts`, wire a `ReportKind` into `dispatchReport` (`reports.ts:783`) + a `-trigger` on the `internal` Hono (`:762`) + a manual `/send`. Recipients via `resolveRecipients` (`:183`).
- **Change report recipients / schedule** → `kv_config['daily_report_recipients']` (fallback SUPER_ADMINs); cron workflows drive the `-trigger` endpoints. Working-day skip logic is `cronGate`/`nonWorkingDayReason` (`reports.ts:836 / 154`).
- **Report Notices (Settings → Report Notices, SUPER_ADMIN; route `/settings/email-reports`)** → `GET/PUT /api/reports/settings` (`reports.ts:950 / 960`) read and write `kv_config['daily_report_settings']` through `lib/report-settings.ts`. A report with a saved entry uses its OWN recipient list (an empty list sends to nobody, it never falls back to SUPER_ADMINs); a report with no entry keeps the old shared list and its old time. `agent-heartbeat-worker/` calls `due-trigger` (`reports.ts:912`) every 15 minutes (`daily-reports.yml` is the late fallback); `dueSlot` decides what is due and `daily_report_last_sent` records what went out. `DEFAULT_TIMES` are the old fixed times (brief 07:00, schedule 08:00, efficiency 12:00, overdue 17:00 SGT); change them only on purpose. The first due-trigger run on a database calls `seedLastSent` so times already passed that day are marked handled, not re-sent.
- **Every report page has a phone layout; keep it screen-only, and keep it presentation only.** The same template serves the page and the A4 print. Schedule + Overdue share `PHONE_CSS` in `schedule-overdue-report.ts` (below 900px rows become cards); Efficiency has its own block (below 640px, employee rows become cards and the department table's name column wraps so the Efficiency % column stays on screen, BUG-2026-10-02-248); the Brief only has a viewport tag and tighter padding. The Schedule page is the summary (four top boxes and a Departments table), a department filter (plain links, `?dept=<code>`) and every job row. Put new phone rules inside `@media screen` so print is unchanged (tests `overdue-email-mobile`, `report-emails-mobile`, `schedule-department-share`, `report-settings`, `report-notices`).
- **Touch forecasts** → `forecasts.ts` CRUD (`:55 / :80`) over `forecast_entries`; the page composes it with historical-sales + promise-date.

## Related modules
[[sales]] [[production]] [[procurement]] [[delivery]] [[accounting]] [[inventory]]

## Board Report — built once, in the background (2026-11-10)

`GET /api/reports/board?month=` keeps the built report in kv_config `board_report_cache:<YYYY-MM>` and serves it at once; `&rebuild=1` (the page's Refresh) builds again. One build per month at a time: an atomic lock row `board_report_build:<YYYY-MM>` (taken over after 3 min if a build crashed); a request that finds a build running answers `{ building: true }` (202) and the page polls every 5 s, telling the reader they can leave. The build runs under `waitUntil`, so closing the page does not stop it. Finance's notes are overlaid fresh on every read. Why: concurrent builds of the same month blocked each other and the page sat on "Building…" for minutes (owner 2026-11-10). Helper: `src/api/lib/board-report-cache.ts`; test `tests/board-report-background.test.mjs`.

**Renewed on every open (2026-12-30):** the kept report is shown at once. If it is older than ten minutes (`boardIsOld`), any month, the page (`src/pages/board-report/renew.ts`) asks for each of `BOARD_PARTS` with `GET /api/reports/board/part?month=&part=`, then `&rebuild=1`, and swaps the new report in. A part sets `freshCopy` on the request: the finance and dashboard copies are then rebuilt before the answer instead of behind it. This replaces the renewal on the 1st, 7th, 10th and 15th.

**Month-start pre-build:** `POST /api/internal/board-report-prebuild` (CRON_SECRET) runs daily at 00:30 MYT (`.github/workflows/board-report-prebuild.yml`) and keeps the last closed month's report if it is not kept yet — on the 1st it builds the month that just closed, so the first open is instant. It runs as a system super-admin for the default org (read-only). Manual run takes an optional month and "force".

**Owner review 2026-11-10 (layout):** cover letterhead (logo + company name); labour page prints department names (`deptName` in `src/pages/board-report/format.ts`); cash flow stops at the report month and drops the empty months before the books opened; customers page adds a share donut; operations highest/lowest efficiency as ranked lists; trend stars the best revenue month; automatic notes list only the last three months' losses. Second pass: the income statement page fills its lower half with a revenue / gross / net by-month chart; the labour page lists non-production departments (Warehousing, Repair, Maintenance, R&D — not Production Shortfall) under the production table with an "All labour" total, and the forecast tile says it is production only; the raw-materials table has a Total row.

**Owner review 2026-11-15 (October report, 13 items):** months before `BOARD_DATA_FROM` (Jun 2026, incomplete data) are off the cover chart and the cash flow table; the running month is drawn from its Forecast P&L on the cover and trend pages (labelled "(forecast)" / "F"); page 2's donut splits revenue into COGS / operating expenses / net profit with GP and NP stated; the labour forecast tile adds the non-production forecast; raw materials gets a "Carriage inwards & SST" row (the P&L materials line = categories + carriage 700-1015 + SST 706-0000) so the table total equals the tile; the balance-sheet chart drops all-zero months (no balance-sheet forecast exists — none drawn); the cash flow page adds up to three forecast months and page 8 lists operating / investing / financing per month (both from the Cash Flow forecast via `cashFlowCardMonth`, P&L column first, else Docs); customers gets a bedframe-vs-sofa chart; operations names every ranked worker and counts headcount as workers with a production-department payslip (new `headcount` source, `productionHeadcount`); outlook adds GP %, a Difference column and a gross-profit line; page 13 is not rendered (notes API kept); the P&L and cash flow appendices drop detail lines deeper than L2 (`APPENDIX_MAX_LINE_DEPTH`). A report kept in `board_report_cache` before this change shows the old layout until Refresh. Tests `tests/board-report-review-1115.test.mjs`.
