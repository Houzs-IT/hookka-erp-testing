# Dashboard & Command Center — Module Guide

> **Last verified: 2026-10-19** (branch `fix/dashboard-dept-revenue-to-main` (to `main`, cherry-picked from staging #1003)): the Department Revenue JSX and `DeptRevenueChart` rows (anchors :1688 / :250 and the Day view). Nothing else re-checked.
> **Last verified: 2026-10-16** (branch `fix/po-list-cache-main`, to `main`): only the `src/api/worker.ts` / `production-orders.ts` line refs, shifted by the list ETag change and re-read at their new lines. Nothing else re-checked.
> **Last verified: 2026-08-14** (branch `docs/docs-vs-code-audit`) — corrected against the
> source by the prose audit; the row(s) touched here are itemised in
> [`docs/DOCS-VS-CODE-AUDIT.md`](../DOCS-VS-CODE-AUDIT.md). Only the claims listed there were
> re-verified; the rest of this file still carries its earlier stamp.

> **Last verified: 2026-08-13** against `src/pages/dashboard-b/{index,charts}.tsx`, `src/api/routes/dashboard-overview.ts`, `src/api/lib/dashboard-snapshot.ts`, `src/api/lib/dashboard-state-snapshot.ts`, `src/dashboard-routes.tsx`, `src/api/worker.ts`, and `tests/`.
> Corrected 2026-08-13: the `/api/dashboard/overview` mount is `worker.ts:1304` (was 1195); `dashboard-overview.ts` is 2,249 lines (was 2043) and its past-month / write-back anchors moved ~200 lines. Everything else (all page symbols, both snapshot libs, both named tests, the `/dashboard-b`→`/dashboard` redirect) verified correct.

> Self-navigating docs (L2). Repo-wide map: [[CODEBASE-MAP]]. Never grep the whole repo — use the file:line below.

## What it does
The homepage **Command Center** at `/dashboard`: a KPI rail (Sales · Invoices · Made, Not Yet Delivered · Outstanding) plus every operational widget — Daily Report exceptions, Revenue chart, Plant Load, Order Pipeline, Worker efficiency, Revenue by Customer, Top sellers, Fabric usage, Department backlog and Purchasing. The whole page is one file (`dashboard-b/index.tsx`); nearly all of its data is one server-aggregated GET (`dashboard-overview.ts`) that is snapshot-backed and 60s KV-cached. Naming trap: the folder is `dashboard-b` and the API is `dashboard-overview`, but this IS the production dashboard — the legacy `/dashboard` page was retired 2026-05-21. Month-awareness is snapshot-driven: point-in-time widgets (backlog, active jobs, headcount) serve a stored daily snapshot for a past month, else a live value tagged "live (no history)".

## Entry points
- Pages
  - `/dashboard` → `src/pages/dashboard-b/index.tsx:689` (`DashboardBPage` — the entire Command Center)
  - `/dashboard-b` → redirects to `/dashboard` (`src/dashboard-routes.tsx:233`)
  - Lazy recharts wrappers → `src/pages/dashboard-b/charts.tsx` (`RevenueChart:60`, `CustomerPieChart:149`)
  - Route + prefetch wiring → `src/dashboard-routes.tsx:20` (lazy import), `:572` (chunk prefetch map)
- API routes
  - Overview aggregate (single GET) → `src/api/routes/dashboard-overview.ts` (2249 lines), mounted at `/api/dashboard/overview` (`src/api/worker.ts:1312`)
  - Read-through snapshot lib → `src/api/lib/dashboard-snapshot.ts` (272)
  - Daily point-in-time state snapshot lib → `src/api/lib/dashboard-state-snapshot.ts` (148)
  - Nightly cron invalidation → `app.post("/api/internal/rebuild-dashboard-snapshot")` `src/api/worker.ts:395`

## Data model
- `dashboard_snapshot` — one row per `org_id`; the `built_from` column makes it data-change-aware (freshness Layer 1). `readSnapshot`/`writeSnapshot`, `ON CONFLICT (org_id)` upsert.
- `dashboard_state_snapshot` — daily point-in-time counts (backlog / active jobs / workforce); PK `(org_id, snap_date)`, idempotent UPSERT. Powers past-month history for state widgets.
- `kv_config` — the 60s KV cache layer (`cached(...)`, key `dashboard:overview:<org>:v23:<period>`).
- Read-only source tables (no writes from this module): `sales_orders` / `sales_order_items`, `invoices`, `delivery_orders` / `delivery_order_items`, `consignment_order_items`, `production_orders` / `job_cards`, `cost_ledger`, `purchase_orders` / `purchase_order_items` / `grns`, `products` / `raw_materials` / `workers`.
- The overview endpoint is READ-ONLY over business data — it only writes the two snapshot/cache tables.

## Core flows
1. **Overview read (three-layer freshness)** — `app.get("/")` `dashboard-overview.ts:81`. For `period=all`: (1) `readSnapshot` + `getMaxSourceUpdatedAt` in parallel (`:128`); if `isSnapshotFresh` (`:132`) serve the stored row. Else (2) 60s KV `cached(...)` (`:140`); else (3) the full ~27-query compute, written back via `writeSnapshot` near the tail of the handler.
2. **Daily state capture** — `captureTodayState` (`:78`) extracts backlog/activeJobs/headcount from the live payload and fire-and-forgets `writeStateSnapshot` via `waitUntil`. Called on a snapshot hit (`:137`) and after any live (non-past-month) compute (`:2243`). Guarded so a past-month payload is never written back as "today".
3. **Past-month reconstruction** — when `isPastMonth` (`:70`), the handler reads the stored state snapshot via `readStateSnapshotForMonth` (`:1931`) and overrides the live state widgets with that month's captured values (falling back to a reconstructed backlog when no snapshot exists).
4. **Frontend staged fetch** — `DashboardBPage` fires three parallel loads (`ovL`/`soL`/`pendingL`, see comment `:779`): overview drives the KPI rail + most sections, sales-orders/stats drives the Order Pipeline + Outstanding, and 4 heavy live fetches drive Made, Not Yet Delivered. Each section shows `SectionRowsSkeleton` until its own fetch lands. The overview fetch URL is `dashboard-overview.ts`-backed `index.tsx:713`.
5. **Nightly rebuild** — cron (`.github/workflows/rebuild-dashboard-snapshot.yml`, 02:00 SGT) POSTs `/api/internal/rebuild-dashboard-snapshot` (`worker.ts:387`, CRON_SECRET-gated) which DELETEs every `dashboard_snapshot` row so the next read recomputes — belt-and-braces vs silent drift.

## Key functions / sections (locate-to-function)
| Symbol / section | file:line | Role |
|---|---|---|
| `DashboardBPage` | `src/pages/dashboard-b/index.tsx:738` | Main component: staged fetches, useMemos, all JSX |
| `KTile` | `src/pages/dashboard-b/index.tsx:450` | The KPI card used by the four Command Center cards |
| `Spark` / `DeltaChip` | `src/pages/dashboard-b/index.tsx:405 / 432` | Sparkline + delta-% chip |
| `SectionRowsSkeleton` | `src/pages/dashboard-b/index.tsx:534` | Per-section loading placeholder |
| `Gauge` / `MiniTable` / `SectionTitle` | `src/pages/dashboard-b/index.tsx:663 / 591 / 638` | Presentational helpers |
| Delivery-month toggles (Backlog / Plant Load) | `src/pages/dashboards/backlog-months.ts` + `src/lib/delivery-bucket.ts` + `backlog-toggle-store.ts` (page-wide store: Operations mounts Backlog and Plant Load as separate instances) | Owner 2026-11-22: legend toggles per customer-delivery month beside Sofa / Bedframe; API sends `backlogByDept[].byMonth` + `production.activeJobsByMonth` (live only; past-month snapshots have no split, toggles hide) |
| KPI rail JSX | `src/pages/dashboard-b/index.tsx:1117` | Sales · Invoices · Made, Not Yet Delivered · Outstanding cards |
| Revenue chart + Plant Load JSX | `src/pages/dashboard-b/index.tsx:1374` | Area chart + backlog-vs-capacity gauge |
| Order Pipeline + Worker efficiency JSX | `src/pages/dashboard-b/index.tsx:1609` | |
| Revenue by Customer JSX | `src/pages/dashboard-b/index.tsx:1749` | Concentration exhibit (donut + category modes) |
| Top sellers / Fabric usage / Backlog+Purchasing JSX | `src/pages/dashboard-b/index.tsx:2062 / 2059 / 2427` | |
| Department Revenue JSX | `src/pages/dashboard-b/index.tsx:1688` | `DeptRevenueCard` (`DeptRevenueCard.tsx`): per-department revenue table (Today / Avg / day / Total / Sets) + line chart, All/Bedframe/Sofa; with `embed.day` the table shows that day (`dayBucketIndex`) and a chart click calls `onPickDay` |
| `DeptRevenueChart` | `src/pages/dashboard-b/charts.tsx:258` | One line per production department; `markDay` draws the picked day, `onPickDay` makes points clickable |
| `app.get("/revenue-split")` | `src/api/routes/dashboard-overview.ts:2240` | Department revenue + Revenue chart Bedframe/Sofa split, computed fresh for the running period, a closed one stored by `src/api/lib/closed-month.ts`, and its kept copy (up to a day old) is answered first and checked behind the answer; the Board Report waits for that check; rules in `src/api/lib/dept-revenue.ts` |
| `RevenueChart` / `CustomerPieChart` | `src/pages/dashboard-b/charts.tsx:68 / 149` | Lazy recharts wrappers (~357 KB chunk) |
| `app.get("/")` (overview) | `src/api/routes/dashboard-overview.ts:113` | Single ~2000-line aggregate handler; gated on `dashboard:read` or a dashboard tab (HK-0132) |
| `captureTodayState` | `src/api/routes/dashboard-overview.ts:149` | Extract + upsert today's state snapshot |
| `readSnapshot` / `writeSnapshot` / `isSnapshotFresh` | `src/api/lib/dashboard-snapshot.ts:100 / 211 / 187` | Read-through snapshot (Layer 1) |
| `getMaxSourceUpdatedAt` | `src/api/lib/dashboard-snapshot.ts:155` | Data-change probe for freshness |
| `writeStateSnapshot` / `readStateSnapshotForMonth` | `src/api/lib/dashboard-state-snapshot.ts:63 / 108` | Daily state UPSERT + past-month read |
| rebuild cron endpoint | `src/api/worker.ts:395` | Nightly force-invalidate all snapshots |

## Gotchas
- **The merged Dashboard (2026-10-17) is `/dashboard-experimental`** (`pages/dashboards/dashboard-prototype.tsx`); the sidebar's single "Dashboard" entry opens it and `/dashboard` redirects there. Command Center cards are embedded by section (`CommandCenterSections.tsx`). Figures and their sources, audited 2026-10-17 (BUG-HISTORY "overstated overdue production and money owed"): overdue = past date AND still being made (all-stages-done listed apart); payables = `/api/accounting/ap-control` (net of advances), never a sum of unpaid PIs; costing materials = the P&L raw-materials window (`/api/accounting/cost-structure`), labour = the Labor Cost rule (`src/lib/labor-day-cost.ts`, unrounded until display); department output = progressive revenue (`/api/working-hour-entries/production-revenue`); non-production hours = all-department minus production-department clocked minutes. Service defect rate = cases logged ÷ units delivered (finished-goods units scanned DELIVERED; sofa per set = SO), by the product category of each case's affected products (`service-issue-stats.ts` `defectRates`, feed `service.shipped`).
- **Who reads what (2026-12-27)**: never the bare `GET /api/dashboard/prototype`. The URLs are in `src/lib/dashboard-feed-urls.ts`, one per tab, shared by desktop and phone; the period picker and "Today's problems" read `?sections=summary`. Clear the feed with `invalidateCachePrefix`, never the exact URL. Forecast bars read `GET /api/invoices/monthly-totals` (every invoice except cancelled; the overview's `monthlyInvoiced` counts billed ones only).
- **`dashboard-b` IS the production dashboard.** The old `/dashboard` page was retired 2026-05-21; `/dashboard` lazy-loads `dashboard-b`, and `/dashboard-b` just redirects (`dashboard-routes.tsx:233`). There is no separate `dashboard` page.
- **The whole backend is ONE GET `/` handler** (~2000 lines, no sub-routes) — every dashboard number flows through it. It is **60s KV-cached on top of a data-change-aware snapshot**, so edits can take up to a minute to reflect live (bump the `v23` cache key or hit the rebuild cron to force a refresh).
- **Three-layer freshness, not just a cache.** Layer 1 = `dashboard_snapshot` (`built_from` vs `getMaxSourceUpdatedAt`); Layer 2 = 60s KV; Layer 3 = full compute. An admin script that UPDATEs a source table WITHOUT bumping its `updated_at` escapes Layer 1/2 — the nightly `rebuild-dashboard-snapshot` cron is the safety net. The snapshot path only runs for `period=all`; any month filter skips straight to KV + compute.
- **Never write a past-month state snapshot back as "today".** `captureTodayState` is guarded (`:137`, `:2243`) so only a live (`period=all`/current-month) payload is persisted; past-month reads override state widgets from stored history (`:1930`) and must not be re-captured.
- **KPI semantics are owner-pinned** (2026-06-12): Sales = confirmed-SO value; Invoices = Σ invoice totals by invoice date (excl. cancelled); Made, Not Yet Delivered = consolidated made-but-not-shipped; Outstanding = point-in-time/live. Don't redefine these card sources.
- **Sales/Delivery value figures are intentionally NOT recomputed live** — they come from the snapshot/cache (see header comment top of `dashboard-overview.ts`). The page cross-checks the live `/api/sales-orders/stats` endpoint for the Order Pipeline, so those two can momentarily diverge by design.
- **Frontend fetches are staged** (`ovL`/`soL`/`pendingL`, `index.tsx:779`) so KPI numbers paint before heavy sections — don't collapse them into one fetch.
- **recharts is lazy-loaded** via `./charts.tsx` (~357 KB). Keep chart code there, not in `index.tsx`, or you regress first-paint.
- **Only snapshot freshness is test-covered** — `tests/snapshot-freshness.test.mjs` + `tests/snapshot-freshness-latestts.test.mjs`. The KPI math itself has no unit tests; verify live on prod.

- **Department lists come from one place** (2026-10-18): Department Backlog uses `DEPT_REVENUE_ORDER` (`src/api/lib/dept-revenue.ts`) — add a production department there, not to a local list, or it silently goes missing from the backlog (Foam Cutting / Fibre did).
- **Purchasing "Raw material stock"** is the P&L closing stock from the last stock take (`/api/accounting/cost-structure`), never the live system RM balance — that balance is unreliable until BOMs are complete (owner ruling 2026-10-17).
- **Defect rate counts bedframe + sofa only** — accessories are excluded from both cases and units (owner 2026-10-18).

- **Sales forecast** (2026-10-18, owner): target = sales keyed in **Forecast P&L** (`GET /api/accounting/forecast`, kv `forecast_pnl`, months[ym].salesSen; quarter/year = sum of keyed months); actual = **invoiced** by invoice date. No rolling-average fallback — an unkeyed month shows no target. Viewers without Accounting read see actuals only.

- **Working day for production averages** (2026-10-20): a day any department produced something. Department Revenue's Avg / day and the Daily production revenue card both use it, so their averages match; a weekly view (quarter / year) counts Mon–Sat days elapsed.

- **Department Revenue sets** (HK-0148, Violet 2026-11-12): the Sets column counts over the same (production order, department) rows as the revenue (`countSets` in `src/api/lib/dept-revenue.ts`). Bedframe 1 set = 1 headboard + 1 divan: an order whose job cards carry both a `HEADBOARD` and a `DIVAN` wipType is `quantity` sets, read from all its cards because Fabric Cutting / Sewing only see headboard cards and Wood Cutting / Webbing only divan cards. Headboard-only, divan-only, or neither: not counted, listed in the cell's tooltip. Sofa 1 set = 1 sales / consignment order however many lines. Accessory: no sets. Covers the period, like Total. Phone (/m Operations, `HomeOpsA.tsx` Department Revenue, Violet 2026-11-12): each row shows its sets beside the amount, for the picked day or the period like the amount (`deptRevenueRows` in `ops-lib.ts`).
- **Phone Operations Overview, v3 (2026-11-23):** the Overview follows the design's order (Daily Report, Plant Load, Department Backlog, Department Revenue, Daily production revenue, Overdue, Due soon). Daily Report shows four fixed categories (`DR_FIXED` in `src/pages/m/screens/dashboard/ops-lib.ts`: Production overdue, DO pending dispatch, PO not received, Process skips), zero shown as 0 and a check that did not run as a dash; the headline total is the full report (every check, `N+` when some did not run), and the desktop link says how many more issue records and how many other checks it hides. Department Backlog and Plant Load share the desktop Sofa / Bedframe and delivery-month toggles (`dashboards/backlog-toggle-store.ts`, `backlogView` / `plantFiltered`). Daily production revenue is the desktop card's rule (`prodRevenueView`). Department Revenue Avg / day uses the desktop working-day rule (`deptWorkDays`). No API change.

- **Service report layout** (2026-11-04): Issues by category + Prevention are one card (`ServicePerformancePanel`); click a category to list its cases. `ServiceSlaBoard` reads `GET /api/dashboard/prototype/service-sla` (`api/lib/dashboard-service-sla.ts`): open cases on the Case Pipeline via `computeCasePipeline` (same as the Service Cases list), with one target per stage (`STAGE_TARGET_DAYS`, 75th percentile of 124 closed cases, measured 2026-11-04, table in the file). Built on the server because a tab-restricted role such as QA holds no delivery-orders:read. Its overdue count differs from the "Overdue now" tile on purpose: the tile is case age past the overdue setting, the board is time in the current stage past that stage's target.
- **Defect rate** defaults to "Our defects": cases whose causes are all Transport / Customer are left out (`NOT_OUR_FAULT_CAUSES`); "All cases" shows everything.

- **Tab-restricted roles** (`DASHBOARD_TABS_BY_ROLE`): QA = Service only (2026-11-04), PRODUCTION = Sales / Operations / Employees / Service. The feed opens to any such role and strips every section its tabs do not read, `sales` included. A new card on a tab must read something that role can reach, or go through `requireReadOrDashboardTab`.

- **One labour figure** (2026-11-06): every dashboard card reads `LabourMonth` (`GET /api/dashboard/prototype/labour`, `loadLabourMonth`, payroll:read). A finished month is the payroll (gross + employer EPF / SOCSO / EIS, outsource and piece wages inside); the running month is labour to date, the P&L's own figure. `useLabourCost` scales the logged hours to it per person (`lib/labour-to-payroll.ts`), so day, department and month all add up to payroll. Direct = the Reconciliation's Production Labor (incl. EPF): both count outsource as direct wherever it was logged (owner 2026-11-06), so the two agree to the sen (before 2026-11-17 the Reconciliation left it in Overhead: Aug 2026 RM 140.15, Sep 2026 RM 55.44). Non-production = Warehousing + Repair + R&D + Maintenance + Shortfall + paid hours not logged, listed by department. `Logged Hours Value` on the Labor Cost page is a costing rate, not what labour cost. Not the same thing: `cost_ledger` labour on a production order is a standard rate per minute, a job-card estimate.

## Common tasks (mini-playbook)
- **Add a KPI/widget** → compute it inside the single `app.get("/")` (`dashboard-overview.ts:81`) and add it to the returned payload; type it in the `Overview` type (`index.tsx:58`); render via `KTile`/`SectionTitle` in `DashboardBPage`. Bump the cache key `v23` if the payload shape changes, so stale snapshots don't serve the old shape.
- **Add a chart** → put the recharts component in `charts.tsx` and lazy-import it (keep recharts out of `index.tsx`); pass computed data + colors as props (parent owns the numbers).
- **Change a point-in-time (state) metric** → update the `DashboardStateMetrics` shape (`dashboard-state-snapshot.ts:37`), the `captureTodayState` extractor (`dashboard-overview.ts:78`), AND the past-month override (`:1930`) so history and live stay consistent.
- **Force a live refresh** → hit `POST /api/internal/rebuild-dashboard-snapshot` (`worker.ts:387`, CRON_SECRET) or bump the `v23` KV key; remember the 60s KV TTL.
- **Debug stale numbers** → check freshness order: `dashboard_snapshot.built_from` vs `getMaxSourceUpdatedAt` (`dashboard-snapshot.ts:155`), then the 60s KV key, then whether a source `updated_at` was bumped on the last write.

## Operations › Floor Live (2026-11-10)

Who is in which department right now, from department QR scans. `GET /api/dashboard/floor-live` (`src/api/routes/floor-live.ts`, read-only, today in Malaysia time) → shaping in `src/api/lib/floor-live.ts` (`buildFloorLive`, `piecesDoneByWorker`) → `src/pages/dashboards/FloorLiveView.tsx` + `floor-live-lib.ts` (owner's card order, filters, totals). Sub-tab key `floor` in `OPS_SUBS`.

- Where = department of the worker's last `dept_scan_events` row today; no scan = home department. Production Shortfall is hidden (falls back to home).
- Efficiency = earned job-card minutes ÷ production minutes worked so far — `buildPerfDays` (workforce-perf.ts) over today's working_hour_entries + `liveOpenPunchRows`, i.e. the Employees dashboard's own figure. Pieces = piece-PIC rows, else the card's qty to each PIC.
- Non-production rows show the scan-in time and turn red after 60 minutes while still punched in; they still show the day's pieces and efficiency.
- Colours (owner 2026-11-10): a whole red row only for the non-production 1-hour rule; the efficiency number is red only below 80%. Production rows show the last check-in to the department (last scan, else punch-in).
- Day picker (owner 2026-11-10): today / no day = live; a picked past day calls `?date=` and shows how the floor ended that day (hours from punch-out entries only, nobody red, no refresh). Column headings (In/Since · Done · Eff.) share the rows' grid so they line up.
- **Daily snapshots** (owner 2026-11-10: "每天存一份"): `floor_live_snapshots(org_id, date, data)` — each closed day saved once at 02:15 MYT, after the automatic clock-outs, by `POST /api/internal/floor-live-snapshot` (`agent-heartbeat-worker`; `.github/workflows/floor-live-snapshot.yml` is the second chance, CRON_SECRET). Each run also saves any of the last 7 days that was missed; the workflow's manual run back-fills an older from/to range, `ON CONFLICT DO NOTHING`, never overwritten. A picked past day reads its snapshot (`frozen: true`); a day before snapshots began is recomputed and labelled so. A closed day is red when the last non-production stay ran over an hour before punch-out; `nonProdMinutes` sums the non-production scan segments.
- **Month / Quarter / Year** → `GET /api/dashboard/floor-live/summary?from&to` sums the saved days per worker (`summarizeFloorLive`): days, pieces, efficiency, non-production hours, days over an hour in non-production. Floor Live opens on today (live); picking Month / Quarter / Year shows the summary, with a "Live now" button back.
- **Phone design (Claude Design handoff "Hookka Floor Live")**: `/m` Home renders `src/pages/m/screens/dashboard/FloorLivePhone.tsx`, not `FloorLiveView` (desktop only now). Design only: it calls the same endpoints and `floor-live-lib` functions (`floorLiveLayout`, `summaryLayout`, `periodRange`) and shows the completed numbers (pcs, 12-day usual, RM value) as the `CategoryStrip` in each department card (`FloorLiveCompleted.tsx`), which opens a full-screen monthly detail (Malaysia date for the month limit, Back / Escape / phone Back via one history entry, a Sunday with completions is shown; "this month" only on the current month, older months say "Latest 12-day avg" = the desktop baseline). Desktop keeps `DeptCompletedStrip`. The Issues badge counts issue rows matching the search, before the 6-row limit. Test `tests/floor-live-phone.test.mjs`.
- **Phone Output & Cost + Floor Live follow the Home Operations v3 HTML (2026-11-26, branch `redesign/mobile-dashboard-operations-v3`)**: `HomeOpsB.tsx` (Costing + Day-by-day + Materials used, Plan vs actual), `HomeOpsC.tsx` (Purchasing + four details, Fabric Usage, Material shortage), kit `ops-oc-kit.tsx` / `ops-oc-style.ts`; `FloorLivePhone.tsx` / `FloorLiveCompleted.tsx` are restyled only (same endpoints, rules, 3-minute refresh). Costing splits labour into Direct / Non-production at each month's own ratio (`directShare` from `useLabourCost().months`, desktop `CostingPanel`); a reader without payroll sees "Cost · materials only". Fabric cost per metre = FIFO cost ÷ PRICED metres (`pricedMeters`); per-row FIFO /M and cost come from `fifoPerMeterSen` / `costSen`; the "Next" forecast is metres only (no cost is invented). Day-by-day opens only from the real month cards. No API, permission or desktop change.
- On a phone the "Today's problems" strip is hidden under Floor Live (owner 2026-11-10: too narrow); desktop keeps it.
- **Helpers / 杂工** (owner 2026-11-11): the feed's `performance.byDay[]` carries `helperWorkingMinutes` / `helperProductionMinutes` and helper rows `isHelper` (workforce-perf `buildPerfDays({ helperIds })`); workers carry `isHelper`. Every efficiency figure = **production efficiency** (helpers left out; `efficiencyPair` / `prodEffOfDay` in dashboard-shared-lib, `poolEff` / `rowEff` in the phone `emp-lib`), with `HelperOverallLine` ("Overall xx% (incl. helpers X h)") only where helpers clocked time. Helpers are not ranked (listed as "Helpers · not ranked", "—"), never "low"/issues; Floor Live rows get the Helper tag. Production Hours still include them.
- The /m phone Home's Operations has the Floor Live sub-tab too (same `FloorLiveView`, opens on today; owner 2026-11-11).
- The /m phone app shows no "Today's problems" tiles on the phone Home (`HomeDashboard.tsx`) (owner 2026-11-11).
- UI: names only (no EMP no.), 6 rows per card then "+N more", cards keep their own height, one card per row on a phone, refresh every 5 min (`useInterval`, paused when hidden).

## Related modules
[[sales]] [[production]] [[delivery]] [[procurement]] [[accounting]] [[inventory]]
