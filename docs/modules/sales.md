# Sales — Module Guide

> **Last verified: 2026-10-07** (branch `fix/bug06-do-duplicate-guard-main`, BUG-2026-09-30-223): "Transfer to Delivery Order" sends the SO's ready production orders (`/api/delivery-orders/ready-planning`), not hand-built `items`. Anchors shifted: `SalesPage` :195, `aggregateServiceOrderProgress` :98, `soStageLabel` :165. Nothing else re-checked.
> **Last verified: 2026-10-05** (branch `feat/so-empty-wip-flag-main`): Create SO warns on a line whose product has an empty BOM WIP tab, and confirm is blocked for it (`findEmptyWipProducts` `sales-orders/_helpers.ts:489`, wrapped by `findIncompleteBomProducts`; `GET /empty-wip`). Anchors re-derived: `CopyFromSourceModal` :2409, `LineItemCard` :3037, `app.post("/")` :1732, `/:id/confirm` :2517, `app.put("/:id")` :3119, `_helpers.ts` :591 / :788 / :1298. Nothing else re-checked.

> **Last verified: 2026-09-29** (CopyFromSourceModal / LineItemCard anchors moved to 2390 / 3016 by BUG-2026-09-29-211; the sales-orders.ts line count below is stale, it measured 5,853 on 2026-09-29. Other create.tsx anchors as re-derived 2026-09-23 after BUG-2026-09-23-183; rest as of 2026-08-19) against `src/api/routes/sales-orders.ts` (**5,733** lines),
> `src/api/routes/sales-orders/_helpers.ts` (1,462), `src/api/routes/{consignment-orders,consignment-notes}.ts`,
> `src/api/lib/{sofa-combo,sofa-combo-pass}.ts`, `src/pages/sales/{index,create,detail}.tsx`,
> `src/pages/consignment/note.tsx`, `src/pages/maintenance/sofa-combos.tsx`, `tests/db-schema.json`.
> Corrected 2026-08-19 — **eight call-site offsets were stale and are re-derived**:
> `runSofaComboPass` is called at `:2133` (POST) and `:3679` (PUT), not `:2043`/`:3589`;
> `createProductionOrdersForSO` is called at `:2547`, not `:2457`; `copy-for-service-order`
> is `:5201`, not `:5094`; `ensurePendingMigrations` is `_helpers.ts:1298`,
> not `:1273`; `seatHeightOf` is `sofa-combo-pass.ts:64`, not `:46`; the snapshot
> invalidation config lines are `:374 / 452 / 522 / 574 / 601` (five, not four, and three of
> the four listed were wrong) and the rationale comment is `:5706`, not `:5599`;
> `SalesOrderDetailPage` is `:338`; CO confirm is `:1700` (was `:1578`) and CO edit `:1817`
> (was `:1695`). The three top-level handler anchors (SO create `:1593`, confirm `:2374`,
> edit `:2976`) and every `_helpers.ts` / `sofa-combo.ts` symbol re-verified **exact**.
> All 18 tables named in Data model exist in `tests/db-schema.json`.>
> ⚠️ **`sales-orders.ts` was being edited by another session WHILE this audit ran**, three
> times — 5,704 → 5,716 (19:10) → **5,733** (19:14, again 19:16:49). Every
> `sales-orders.ts` offset in this guide is re-derived against the **5,733-line** file and was
> re-asserted against the live source at the end of the pass. **If
> `wc -l src/api/routes/sales-orders.ts` does not say 5,733, treat every offset into that ONE
> file as suspect and re-derive** — the other anchors in this guide are in files that did not move.

> Self-navigating docs (L2). Repo-wide map: [[CODEBASE-MAP]]. Never grep the whole repo — use the file:line below.

## What it does
Owns the customer-facing order lifecycle: **Sales Orders** (SO) and their line items, plus the **consignment** track (Consignment Orders, and Consignment Notes = the consignment DO-equivalent). Confirming an SO fans out into production orders / job cards, and status transitions cascade downstream (production_orders, job_cards, fg_units, DOs, invoices) rather than being pure label changes. **Sofa-combo pricing** (renegotiating matched sofa sets down to a combo total) is applied on the backend on every SO create/edit. Service-repair SOs (`caseId`) ride the same tables but price 0 by default.

## Entry points
- Pages
  - `/sales` → `src/pages/sales/index.tsx:195` (`SalesPage` — SO list, dual-mode SO vs service-order)
  - `/sales/create` → `src/pages/sales/create.tsx:213` (`CreateSalesOrderPage`; OCR/scan-PO lands here)
  - `/sales/:id` → `src/pages/sales/detail.tsx:585` (`SalesOrderDetailPage`; linked POs/JCs/DOs/invoices)
  - `/sales/:id/edit` → `src/pages/sales/edit.tsx` (Edit SO; re-runs sofa-combo on save)
  - `/consignment` list/create/edit/detail/return → `src/pages/consignment/{index,create,edit,detail,return}.tsx`
  - `/consignment/note` → `src/pages/consignment/note.tsx:462` (`ConsignmentNotePage`; 3 inline tabs)
  - Sofa combo grid → `src/pages/maintenance/sofa-combos.tsx:370` (`SofaCombosPage`)
- API routes
  - SO **handlers** → `src/api/routes/sales-orders.ts` (5,733 lines); shared helpers in
    `src/api/routes/sales-orders/_helpers.ts` (1,462). Mounted `worker.ts:1195`.
  - Consignment Orders + `co_status_changes` → `src/api/routes/consignment-orders.ts` (2,998)
  - Consignment Notes (dispatch/delivered) → `src/api/routes/consignment-notes.ts` (2152)
  - Sofa combo rule CRUD → `src/api/routes/sofa-combos.ts`
  - Combo pricing engine → `src/api/lib/sofa-combo.ts` + wrapper `src/api/lib/sofa-combo-pass.ts`

## Data model
- `sales_orders` — SO header (status, parties, totals). `caseId` links a service-repair SO to a service_case.
- `sales_order_items` — SO line items (productCode, sizeCode, pricing in integer sen).
- `so_status_changes` — status-transition audit; `autoActions` is a JSON blob describing the cascade fired.
- `sales_orders_list_snapshot` — cache-aside precomputed list rows (filtered fetches bypass it).
- `sales_orders_archive` / `sales_order_items_archive` — soft-delete/archive copies.
- `consignment_orders` / `consignment_order_items` / `co_status_changes` — consignment mirror of the SO trio.
- `consignment_notes` / `consignment_items` — CN = consignment DO-equivalent (dispatch → delivered).
- `sofa_combo_rules` — per-baseModel combo definitions (component sizes + tiered combo price + effectiveFrom).
- Cascade targets: `production_orders`, `job_cards`, `fg_units`, `delivery_orders`, `invoices` (+ `cost_ledger`, `price_overrides`).
- Relationships: confirming an SO writes `so_status_changes` and inserts one `production_orders` row per SO item; production locks (COMPLETED job_cards / non-PENDING fg_units / cost_ledger refs) are inviolate.

## Core flows
1. **Create SO** — `app.post("/")` `sales-orders.ts:1839`. Validates/normalizes items → item-catalog-snap enrich (import at `:53`) → sofa-combo repricing via `runSofaComboPass` at `:2362` (guarded by `if (!isServiceOrder)` at `:2361`) → insert SO + items (`:2500`) → invalidate list snapshot.
2. **Confirm / status cascade (DRAFT/PENDING → IN_PRODUCTION)** — `app.post("/:id/confirm")` `sales-orders.ts:2604`. Idempotent; flips status, writes `so_status_changes` (autoActions JSON), and calls `createProductionOrdersForSO` (`_helpers.ts:612`, called at `sales-orders.ts:2839`; a second call site for the PUT path sits at `:4539`) to insert one PO per item. Further transitions cascade via `cascadeSOStatusToPOs` (`_helpers.ts:788`).
3. **Sofa-combo pricing** — `runSofaComboPass` `sofa-combo-pass.ts:76` (resolves base prices via `resolveLineBasePriceSen` `:76`, `seatHeightOf` `:64`) → calls `applySofaCombos` `sofa-combo.ts:209` which subset-matches lines (`findComboSubset` `:98`, module-private) and returns `newBaseByKey` + total discount; per-unit split via `distributeComboUnitPrices` (`:165`). Called from SO POST (`sales-orders.ts:2362`) and PUT (`:4173`) — those are the ONLY two call sites.
4. **Edit SO** — `app.put("/:id")` `sales-orders.ts:3409`. Re-resolves items, re-runs `runSofaComboPass` at `:4173` (old full-price combo SOs re-price down here), re-cascades status/locks.
5. **Copy-from-source (draft picker)** — `CopyFromSourceModal` `create.tsx:2435` (2-step) + backend `app.post("/copy-for-service-order")` `sales-orders.ts:6596`.

## Key functions / sections (locate-to-function)
| Symbol / section | file:line | Role |
|---|---|---|
| `SalesPage` | `src/pages/sales/index.tsx:205` | SO list main; service-order-mode flag, filters, tabs |
| `aggregateServiceOrderProgress` | `src/pages/sales/index.tsx:119` | Rolls linked-PO progress into a service-order stage |
| `soStageLabel` | `src/pages/sales/index.tsx:175` | Maps SO status → display stage label |
| `CreateSalesOrderPageWrapper` | `src/pages/sales/create.tsx:213` | Default export; providers shell |
| `CreateSalesOrderPage` | `src/pages/sales/create.tsx:213` | Main create form (parties, items, totals) |
| `CopyFromSourceModal` | `src/pages/sales/create.tsx:2429` | 2-step copy-draft picker |
| `LineItemCard` | `src/pages/sales/create.tsx:3077` | Per-line item editor |
| `SalesOrderDetailPage` | `src/pages/sales/detail.tsx:550` | SO detail; linked POs/JCs/DOs/invoices |
| `app.post("/")` (create) | `src/api/routes/sales-orders.ts:1847` | SO create + combo pass + snapshot invalidation |
| `app.put("/:id")` (edit) | `src/api/routes/sales-orders.ts:3440` | SO edit + re-run combo pass |
| `app.post("/:id/confirm")` | `src/api/routes/sales-orders.ts:2612` | DRAFT/PENDING → IN_PRODUCTION, cascade to POs |
| `app.patch("/:id/prices")` | `src/api/routes/sales-orders.ts:6469` | Price-only edit (HK-0156): changes line base prices after the PUT production lock; items/qty/specs untouched. Blocked from INVOICED / CLOSED / CANCELLED or once a non-cancelled invoice exists (`soPriceEditBlock` `src/api/lib/so-price-edit.ts:12`, `soHasLiveInvoice` `src/api/lib/so-price-writeback.ts`); GET `/:id` returns `pricesLockReason`. After invoicing, sales edit the invoice price instead: `PUT /api/invoices/:id { priceEdits }` writes the new unit price back onto the SO line on days 1-15 MYT only (`siEditFeedsRevenue`, HK-0221, Mr Lim 2026-12-14). Production revenue reads the live invoice line's price itself (HK-0222, `PRODUCTION_ORDER_UNIT_PRICE_SQL` in `src/api/lib/production-revenue.ts`), so an invoice price edit on any day changes it. UI: "Edit Prices" → `PricesEditModal` on SO detail |
| `app.patch("/:id/dates")` | `src/api/routes/sales-orders.ts:6163` | Customer DD / Hookka Expected DD pencil (HK-0121); bypasses the PUT production lock. Frozen at CLOSED / CANCELLED, and at DELIVERED / INVOICED once no production order is still owed (HK-0215, `soDatesLockReason` `:6094`, also sent as `datesLockReason` by `GET /:id`); re-dates POs/JCs via `redateProductionFromSODates` (`:5965`), except on DELIVERED / INVOICED, where the open lines are already in production (YH 2026-12-09) |
| `app.patch("/:id/fabric")` | `src/api/routes/sales-orders.ts:6287` | Fabric swap (HK-0211) on a CONFIRMED / IN_PRODUCTION SO after the PUT lock: every line with the old fabric, its POs and the fabric text on their job cards (wipKey/wipCode/wipLabel), in place, no rebuild. Only while every fabric-carrying JC is WAITING (`fabricWorkStarted` `src/api/lib/so-fabric-swap.ts`), same price tier, not on a DO. UI: "Change Fabric" → `FabricSwapModal` on SO detail |
| `app.patch("/:id/specials")` | `src/api/routes/sales-orders.ts:6547` | Special order option of ONE line (HK-0234) on a CONFIRMED / IN_PRODUCTION SO after the PUT lock: the line's text, surcharge and price, the order total and `production_orders.special_order`, in place, no rebuild (`changeLineSpecials` `src/api/lib/so-specials-change.ts`). Only while every job card of that line, and the sofa cutting card it shares, is WAITING; not once invoiced, once any part of the order has left, on a DO, or on a printed work order; on a sofa set sold at a combo price the option is charged on top; "Headboard Only" can't change here. Price rule: `changeSpecials` `src/lib/specials-change.ts`. UI: "Change Special Order" → `SpecialsChangeModal` on SO detail |
| `createProductionOrdersForSO` | `sales-orders/_helpers.ts:591` | One production_orders row per SO item |
| `cascadeSOStatusToPOs` | `sales-orders/_helpers.ts:788` | Propagate SO status change to POs/JCs |
| `rowToSO` / `rowToSOList` | `sales-orders/_helpers.ts:251 / 326` | Row → API shape (dual-keyed) |
| `ensurePendingMigrations` | `sales-orders/_helpers.ts:1298` | Runtime column self-apply |
| `runSofaComboPass` | `src/api/lib/sofa-combo-pass.ts:76` | Wrapper: resolve prices → applySofaCombos → write back |
| `createLinePricer` | `src/api/lib/line-pricer.ts:75` | Tier-aware line base price for SO/CO POST+PUT (BUG-2026-11-30-640) |
| `applySofaCombos` | `src/api/lib/sofa-combo.ts:209` | Pure combo matcher/renegotiator |
| `findComboSubset` | `src/api/lib/sofa-combo.ts:98` | Subset-match lines against a combo rule (module-private) |
| `app.post("/")` (CO create) | `src/api/routes/consignment-orders.ts:644` | Consignment Order create |
| `app.get("/status-changes")` (CO) | `src/api/routes/consignment-orders.ts:1136` | co_status_changes read |
| `ConsignmentNotePage` | `src/pages/consignment/note.tsx:462` | CN workspace, all 3 tabs inline |

## Gotchas
- **Free-text length caps (2026-11-08).** `POST /` and `PUT /:id` run `textCapError(body, SO_HEADER_CAPS, SO_ITEM_CAPS)` (`src/api/lib/text-caps.ts`) right after parsing the body: notes / status notes / hold reason ≤ 5000, references (customer PO / SO, company SO, Hookka DO) ≤ 200, line notes / repair scope ≤ 5000, product name / line suffix ≤ 200 — a 400 names the field. `customerPOImageB64` and `customSpecials` are deliberately NOT capped. The Notes and Hold-reason textareas carry `maxLength={5000}`. Test: `tests/text-caps.test.mjs`.
- **A company-wide combo is a reference price.** `keepCustomerComboPrices` (`src/api/lib/own-combo-prices.ts`) runs BEFORE every write to a rule without a customer: it copies the prices in force to each customer (`from_company = 1`, ranked where the company rule ranked) and sets `customers.own_combo_prices`; from then on the company's rules do not price that customer. Read rules through `comboRulesFor` / `ownComboCustomers`, never straight from the table.
- **Combo pricing is backend-unified.** Never re-implement it in the frontend. Note the map's `applySofaCombos`-in-sales-orders wiring is now **indirect**: sales-orders imports `runSofaComboPass` (`sofa-combo-pass.ts`, moved 2026-06-11), which calls `applySofaCombos`. Piece code = productCode (stored sizeCode is the SEAT size); a null tier disqualifies the group; `discount <= 0` is an idempotent no-op. Old full-price combo SOs re-price down on next edit.
- **Status changes are cascades, not labels.** `so_status_changes` / `co_status_changes` carry an `autoActions` JSON blob and drive fan-out to production_orders / job_cards / fg_units / DO / invoices.
- **item-catalog-snap OCR back-door.** SO POST enriches via `_shared/item-catalog-snap` (import at `sales-orders.ts:53`); SO PUT + CO POST/PUT are historically less covered — a scan/OCR path can inject un-snapped items.
- **Snapshot is cache-aside.** `sales_orders_list_snapshot` is only used for unfiltered list fetches; any filtered fetch bypasses the cache. Five `withSnapshot(...)` configs name it — `sales-orders.ts:373 / 452 / 522 / 574 / 601` — each keyed on a different `cache_key` over the same table; the invalidation rationale comment is at `:5501`.
- **Service orders price 0.** `sales_orders.caseId` marks a service-repair SO; auto-pricing is skipped by design — do not reintroduce it for service orders.
- **A CN locks only its own CO.** `checkConsignmentOrderLocked` / `checkProductionOrderLocked` key on `consignment_notes.consignmentOrderId`; the old customerId proxy locked every CO of a customer once any CN existed (HK-0123). CO lines carry `custom_specials` ("Other (custom)") like SO lines, folded into `specialOrder` / `specialOrderPriceSen` the same way. CO edit follows SO's Option D (editable while every job card is WAITING / CANCELLED); the CO's 2-day due-date lock is gone.
- **Consignment Notes never carry invoices.** Owner ruling: CN = DO-equivalent; 3PL stays DO-side; amount on CN/CO lists is derived from CO value, not stored. Dispatch/delivered emails are idempotent via folded-lowercase `dispatchemailat` / `deliveredemailat`.
- **Production locks are inviolate.** COMPLETED job_cards / non-PENDING fg_units / cost_ledger references must not be overridden for cosmetic edits.
- **camelCase columns need a rename-map entry** (`column-rename-map.json`) or they 400 "Invalid request body"; read folded-lowercase cols dual-keyed (`r.camelCase ?? r.snake_case`). Prefer snake_case for new columns.
- **A refused save says why (BUG-2026-11-09-435, FE batch A 2026-11-09).** Leads (`src/pages/leads/index.tsx`: add / edit / move stage / delete / convert / catalogue SKUs) and Consignment (`consignment/detail.tsx` delete, `consignment/note.tsx` in-transit / delivered / acknowledged) check `res.ok` and toast the server's `error` via `responseErrorMessage` (`src/lib/response-error.ts`). The SO / DO / Invoice PDFs share `src/api/lib/unified-do-invoice-pdf.ts`, whose `wrap` / `wrapHard` now run every string through `pdfText` (`src/lib/pdf-text.ts`): null-ish values and stray "null" / "undefined" parts print as nothing, whitespace is tidied. Quantity inputs on `sales/create.tsx` / `sales/edit.tsx` / `consignment/edit.tsx` carry `inputMode`. Test: `tests/fe-quality-batch-a.test.mjs`.

## Common tasks (mini-playbook)
- **Add a field to the SO** → column self-apply in `ensurePendingMigrations` (`sales-orders/_helpers.ts:1298`); persist in `app.post("/")` (`sales-orders.ts:1839`) and `app.put("/:id")` (`:3409`); surface in `rowToSO` (`_helpers.ts:243`) / `rowToSOList` (`:307`); render in `create.tsx:213` and `detail.tsx:585`. New column = snake_case (+ rename-map if camelCase).
- **Change the status cascade** → edit `cascadeSOStatusToPOs` (`sales-orders/_helpers.ts:788`) and the confirm handler (`sales-orders.ts:2604`); keep the `so_status_changes` autoActions JSON write in sync.
- **Adjust sofa-combo pricing** → change the engine in `applySofaCombos` (`sofa-combo.ts:209`) / `findComboSubset` (`:98`); never touch the frontend. Rule data via `sofa-combos.ts` + grid `maintenance/sofa-combos.tsx:370`. Verify with `tests/sofa-combo.test.mjs`.
- **Touch consignment flow** → CO in `consignment-orders.ts` (create `:663`, confirm `:1703`, edit `:1825`, cancel `:2503`, hub `:2648`); CN dispatch/delivered in `consignment-notes.ts`.

## Related modules
[[procurement]] [[delivery]] [[production]] [[accounting]]
