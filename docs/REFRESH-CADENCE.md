# Refresh cadence - every data surface (2026-12-26 inventory)

> **Last verified: 2026-12-26 on branch `perf/dashboard-cadence` (to `main`)**: tiers approved by the owner; the four "Built" items read from this branch's code; the rest is the inventory's proposal, to be re-stamped as each tier lands.

Owner rules: SO & production orders LIVE; what you just did yourself shows INSTANTLY; reports tiered; locked periods frozen. 272 surfaces inventoried (workflow wf_3dda8a87, evidence per row in scratch cadence-rows.json; move to docs/data when implementing).

## Tier definitions
- **live**: Live - fetch fresh on open and after every own action; gentle refresh on focus. Sales orders, production orders, scanning, stock moves.
- **on-write**: Stored; rebuilt the moment a write lands (background). Viewer never waits.
- **5min**: Floor boards - poll every 5 minutes.
- **30min**: Capacity/loading style - poll or rebuild every 30 minutes.
- **hourly**: Heavy aggregates - hourly rebuild.
- **half-day**: Twice a day.
- **daily**: Nightly rebuild (2am MYT warm pass).
- **frozen-closed**: Months/years already locked - computed once, served from edge, no probe.

## Counts by tier

| tier | surfaces |
|---|---|
| live | 129 |
| on-write | 71 |
| 5min | 24 |
| 30min | 15 |
| daily | 16 |
| hourly | 9 |
| frozen-closed | 7 |
| half-day | 1 |

## Build queue - 45 surfaces whose machinery must change (proposed tier needs a store/poll it lacks)

| module | page | now | target | rebuild trigger |
|---|---|---|---|---|
| Production | Fab Cut cut lookups | on-mount fetch once (on tab open / manual tick) | on-write | PLT/CNC layout upload |
| Production | Shared print column layout | on-mount fetch once per tab | on-write | layout save |
| Production | Sequence unlock report | on-mount fetch once | hourly | unlock write |
| WIP | WIP times | on-mount fetch once (saved copy first; invalidated on own edits) | on-write | wip-times edit/import or BOM write |
| Outsource | Outsource issue - workers | on-mount fetch once (saved copy first) | on-write | workers write |
| Outsource | Enforce switch | on-mount fetch once (saved copy first) | on-write | setting write |
| Planning | Capacity overview tab | on-mount fetch once (saved copy first; no poll) | 30min | PO/job card, scheduling, workers writes |
| Planning | Daily capacity loading tab | on-mount fetch once (same data) | 30min | job card/schedule writes; past days frozen |
| Planning | Production lead times tab | on-mount fetch once | on-write | lead-time save |
| Planning | Schedule proposals tab | on-mount fetch once (invalidated on generate/approve) | on-write | generate/approve/reject |
| Planning | Department schedules (cutting, sewing, wood, framing, foam bonding, upholstery, packing, webbing) | on-mount fetch once, computed live, no cache; manual recalculate | half-day | nightly/midday build plus manual Recalculate |
| Planning | MRP raw materials | on-mount fetch once, full plan computed per request; manual refresh | 30min | PO/GRN/stock/BOM/SO write |
| Planning | MRP WIP by department | on-mount fetch once (30s TTL; staging only) | 5min | job card / work order / stock write |
| Sales Orders | SO list - late-to-customer drill | on-mount fetch once, only when drill active | daily | nightly; past months never (frozen-closed) |
| Sales Orders | SO create - catalog dropdowns | on-mount fetch once + refetch on window focus | on-write | catalog / customer write |
| Sales Orders | SO create - customer prices, combos, variants | on-mount fetch once per customer (plain fetch) | on-write | customer price / combo / kv-config write |
| Invoices | AR Aging tab | on-mount fetch once; computed live | hourly | invoice / payment / credit note write (on-write preferred) |
| Invoices | Invoice detail - customer's other invoices | on-mount fetch once of ALL invoices, filtered client-side | 5min | invoice write |
| Invoices | E-invoice | on-mount fetch once | 5min | e-invoice submit / invoice post |
| Receivables | Debtor List | on-mount fetch once | on-write | party / invoice / payment write |
| Receivables (mobile) | Debtor list and statement | on-mount fetch once | on-write | invoice / payment write |
| Customer pricing | Customer products and assign dialog | on-mount fetch once; invalidated on own save | on-write | customer_products / price write |
| Customer pricing | Customer maintenance surcharges and fabrics | on-mount fetch once per customer | on-write | kv-config save |
| Customer pricing | Sofa combos panel | on-mount fetch once | on-write | sofa_combos write |
| Customers (mobile) | Customer list and detail | on-mount fetch once | 5min | customer / SO / invoice write |
| Consignment | CO create and edit | on-mount fetch once | on-write | catalog / price write; the order itself live |
| Consignment | CN packing lists, 3PL and lookups | on-mount fetch once; vehicles/drivers per provider | on-write | packing list / provider write |
| Delivery Order | 3PL providers section | on-mount fetch once; details on dialog open | on-write | 3PL write |
| Inventory | Stock take - item list | on-mount fetch once (local-cache paint; TTL 300 is ignored by the hook | on-write | item/RM/product master write |
| Inventory | Stock value | on-mount fetch once (local-cache paint) | frozen-closed | save/post of open month only |
| Purchasing | Shortage forecast widget | on-mount fetch once; computed live | 30min | SO/production/PO/GRN write, or timed rebuild |
| Purchasing | Supplier detail + SKUs | on-mount fetch once | on-write | supplier/binding write |
| Purchasing | Supplier delay report | on-mount fetch once; computed live | daily | nightly or manual refresh |
| Purchasing | Outstanding PO lines report | on-mount fetch once; computed live | 5min | PO/GRN write |
| MRP | MRP plan (raw and WIP views, desktop + phone layout) | on-mount fetch once (local-cache paint) + manual Refresh; full plan co | 30min | timed rebuild plus on-write after SO/PO/GRN; manual Refresh stays |
| BOM/Costing | Product BOM | on-mount fetch once | on-write | BOM write |
| BOM/Costing | Component kits | on-mount fetch once, raw fetch with no cache paint | on-write | kit/RM write |
| BOM/Costing | Product costing | on-mount/tier-change fetch once; computed live | on-write | BOM/price/binding write; price effective-date daily |
| BOM/Costing | SKU master cost columns | on-view fetch once (local-cache paint); computed live across all produ | hourly | BOM/supplier price write, or hourly |
| Products | Documents | on-mount fetch once | on-write | upload/delete (api-client invalidates uploads) |
| Products | Customer assignments / customers | on-mount fetch once | on-write | customer price write |
| Products | Modular catalogue / photos | on-mount fetch once | on-write | photo upload |
| Finance dashboard | Cash flow forecast overlay | on-mount fetch once; reportSnapshot SWR (15min max age) | hourly | forecast input save or nightly |
| Finance dashboard | Forecast balance sheet overlay + past months | on-mount fetch once; reportSnapshot SWR; past months fetched one by on | daily | forecast save; nightly |
| Exec dashboard | Missed-target alert (desktop and phone) | on-mount fetch once; KV warmed by 5min cron | daily | next working day |

## Liveness gaps (66) - proposed live but fetch-once today
Mostly list pages: add refetch-on-focus + after-own-write invalidation (not aggressive polls). Full rows in cadence-rows.json.

## Already-right highlights
- Finance statements: SWR snapshot + closed-month stores (fingerprint) in place.
- Reference lists (customers/products): KV version-keyed on-write ✓.
- Presence banners poll 10s ✓. Floor live 5min ✓.

## Built on perf/dashboard-cadence (2026-12-26)
- pl-trend: closed months stored per line (closedReport), running month computes — stub proof: 2nd call computes 1 window; sen-identical parity.
- AR ageing: stored copy (accounting_report_snapshot, serve-then-refresh), MYT-day key; buckets turn at Malaysia midnight.
- POST /api/internal/warm-daily (+?only= per-report split) + 02:15 MYT workflow.
- Known limit to re-time on prod with the floor active: closed-month probe is table-level; busy-table writes rebuild closed copies in working hours. Next step if daytime disappoints: serve-then-refresh on the month stores.

## Built on feat/worker-packs (2026-12-26): the worker phone
- My Pay and History: one stored copy per worker. After 10 minutes it is still answered at once, made again behind the reply, and the page asks once more after three seconds. Never after midnight, after a release or after a change of his settings or the holidays: then it is worked out first. The five-minute job makes everybody's copies between 06:30 and 09:00. A write to that worker's punches, hours, docks, claims or job cards retires his copy at once and nobody else's (`src/api/lib/worker-pack-version.ts`). Pay rules, departments, a helper flag or a corrected name retire every copy at once, Team included. The KPI payout on My Pay is never stored: it is worked out on each opening.
- Team (`GET /api/worker/team-stats`, `/department-performance`): stored per scope (departments, categories, range, filters, today's date), 5min while the range includes today, 30min once it is over; past that, up to an hour old, answered at once and made again behind. Scans and punches do not clear it.
