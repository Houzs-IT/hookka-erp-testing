# Inventory — Module Guide

> **Last verified: 2026-10-16** (branch `fix/po-list-cache-main`, to `main`): only the `src/api/worker.ts` / `production-orders.ts` line refs, shifted by the list ETag change and re-read at their new lines. Nothing else re-checked.
> **Last verified: 2026-09-29** (branch `feat/rm-uom-options-main`, DEV-20): re-derived the `index.tsx` line anchors for `InventoryPage`, `deriveWIPFromPO`, `mergeSofaWIPSets` and the three column defs; nothing else re-checked.

> **Last verified: 2026-08-14** (branch `docs/docs-vs-code-audit`) — corrected against the
> source by the prose audit; the row(s) touched here are itemised in
> [`docs/DOCS-VS-CODE-AUDIT.md`](../DOCS-VS-CODE-AUDIT.md). Only the claims listed there were
> re-verified; the rest of this file still carries its earlier stamp.

> **Last verified: 2026-08-13** against `src/pages/inventory/*`, `src/api/routes/{inventory,inventory-wip,raw-materials,fg-units,fabric-tracking,fabrics,warehouse,stock-adjustments,stock-value,rm-batches,stock-accounts,_fabric-cascade}.ts`, `src/dashboard-routes.tsx`, `src/api/worker.ts`, and `tests/`.
> Corrected 2026-08-13: the route mounts are `worker.ts:1240-1241` (not 1135-1146/:1225); `fg-units.ts` is 1,216 lines (not 918) and its `/scan` handler is at :1047 (not :801); `dashboard-routes.tsx` registers `/inventory*` at :391-394. `GET /api/inventory/fg-source` confirmed **gone** from the tree. Every other anchor verified within ±30 lines.

> Self-navigating docs (L2). Repo-wide map: [[CODEBASE-MAP]]. Never grep the whole repo — use the file:line below.

## What it does
Read-mostly stock visibility across the three stages of manufacturing: **Finished Goods** (FG), **Work-In-Progress** (WIP), and **Raw Materials** (RM), plus the supporting sub-modules — RM master CRUD, FG unit lifecycle, fabric tracking, warehouse racks, stock adjustments, and month-end stock valuation snapshots. The headline `/inventory` page is a single 3-tab grid; almost nothing is a stored quantity. **FG stock is DERIVED** (server-side snapshot from `production_orders`/`fg_units`, not a `stock_qty` column), **WIP is DERIVED** (from `job_cards`/`production_orders`), and only RM carries a real perpetual `balanceQty` fed by GRN receipts and FIFO `rm_batches`. Mutations happen through the domain routes (raw-materials, fg-units, fabric-tracking, warehouse, stock-adjustments), never through the aggregate read.

## Entry points
- **Pages**
  - `/inventory` → `src/pages/inventory/index.tsx:1099` (`InventoryPage` — 3 tabs FG/WIP/RM off one `activeTab` state)
  - `/inventory/fabrics` → `src/pages/inventory/fabrics.tsx` (`FabricsPage` — fabric tracking)
  - `/inventory/stock-value` → `src/pages/inventory/stock-value.tsx` (`StockValuePage` — valuation snapshots)
  - `/inventory/adjustments` → `src/pages/inventory/adjustments.tsx` (`StockAdjustmentsPage`)
  - Routes registered in `src/dashboard-routes.tsx:391-394`
- **API routes** (mounted in `src/api/worker.ts:1248-1249`; `/wip` MUST mount before `/inventory`)
  - Aggregate read + drill-downs → `src/api/routes/inventory.ts` (661 lines)
  - WIP derived view → `src/api/routes/inventory-wip.ts` (906) — mounted at `/api/inventory/wip`; finished orders are added up in SQL by `src/api/lib/wip-finished-orders.ts`; the pages take the part finished more than three days ago from a kept copy, the stock take reads everything
  - RM CRUD + dup-code toggle → `src/api/routes/raw-materials.ts` (776)
  - FG lifecycle + backfills + scan → `src/api/routes/fg-units.ts` (1216)
  - Active fabric CRUD → `src/api/routes/fabric-tracking.ts` (466); DEPRECATED `fabrics.ts` (71, writes 410)
  - Warehouse racks + movements → `src/api/routes/warehouse.ts` (801)
  - Stock adjustments → `src/api/routes/stock-adjustments.ts` (583)
  - Valuation → `src/api/routes/stock-value.ts` (287); read-only `rm-batches.ts` (95), `stock-accounts.ts` (42)
  - Internal helper (NOT mounted) → `src/api/routes/_fabric-cascade.ts` (216)

## Data model
- `raw_materials` — RM master (itemCode, balanceQty, minStock, unitCostSen); the only stage with a stored perpetual qty.
- `rm_batches` — per-receipt FIFO layers (originalQty/remainingQty/unitCostSen, JOIN to `grns`). Read-only from here.
- `wip_items` — the WIP ledger (non-zero `stockQty` rows projected to the grid), fed by production cascades.
- `fg_units` — one row per produced/scanned finished piece; FG stock is COUNTED from these, never stored on `products`.
- `fg_batches` — FG FIFO layers (valuation side).
- `stock_adjustments` / `stock_movements` — manual RM/WIP/FG corrections + the physical-movement audit ledger (written together).
- `rack_locations` / `rack_items` — warehouse occupancy; denormalized scalars on the location, optional multi-item child rows.
- `stock_accounts` / `monthly_stock_values` — valuation snapshots; append-only, read from accounting.
- `fabric_trackings` — active fabric records (`fabrics` table is legacy/deprecated).
- Upstream feeders: `production_orders` / `job_cards` / `grns` / `cost_ledger` / `delivery_hubs`.

## Core flows
1. **3-tab aggregate read** — `GET /api/inventory` `inventory.ts:190` returns `{finishedProducts, wipItems, rawMaterials}`. `finishedProducts.stockQty` is deliberately **`null`** (`:215-227`) — NOT `0`. `0` asserts "nothing on hand"; `null` means "not computed by this endpoint". Consumers must render `—` and must NEVER coerce with `?? 0` (BUG-2026-08-13-014, which printed RM 0.00 on five screens). The real FG count comes from `/fg-stock`.
2. **FG stock derivation** — `GET /api/inventory/fg-stock` `inventory.ts:537` runtime-creates `inventory_fg_stock_snapshot` (`CREATE TABLE IF NOT EXISTS` at `:556`) then serves a cache-aside snapshot (`withSnapshot`, `../lib/snapshot`) computed from `production_orders`/`fg_units`. FE consumes it as deltas — this replaced the old client-side `deriveFGStock` (now in shared `@/lib/fg-stock`).
3. **WIP derivation** — `GET /api/inventory/wip` `inventory-wip.ts:209` projects non-zero `wip_items` rows, walking dept sequence. FE also derives its own view via `deriveWIPFromPO` (`index.tsx:333`) + `mergeSofaWIPSets` (`:556`, one synthetic row per SO+fabric for sofas).
4. **Shortage forecast** — `GET /api/inventory/shortage-forecast` `inventory.ts:225` walks CONFIRMED/IN_PRODUCTION SOs, sums per-RM BOM consumption via `collectBomMaterials` (`:205`), subtracts `balanceQty`, adds incoming-PO qty (≤ today+14d), returns `shortBy > 0`.
5. **Stock adjustment** — `POST /api/stock-adjustments` `stock-adjustments.ts:209` validates type (RM/WIP/FG) + reason, then writes `stock_adjustments` (`:392`) AND `stock_movements` (`:421`) in one batch; carries `unitCostSen`/`caseId`.
6. **Drill-downs** — `GET /rm-source/:rmId` (`inventory.ts:460` — which `rm_batches`/GRNs stock this RM). The FG equivalent `/fg-source/:productCode` was **deleted 2026-08-08** (confirmed absent 2026-08-13): the Stock Breakdown panel's Movements-in lists the same production orders off the cost ledger, which is the copy that reconciles.

## Key functions / sections (locate-to-function)
| Symbol / section | file:line | Role |
|---|---|---|
| `InventoryPage` | `src/pages/inventory/index.tsx:1107` | 3-tab grid host |
| `StockBreakdownDrawer` | `src/pages/inventory/StockBreakdownDrawer.tsx` | The per-item panel — opened by a ROW CLICK on any tab |
| `mergeRmReceipts` / `fgProductDetails` | `src/lib/stock-breakdown.ts` | RM lots+inbound-movements merge; the FG product-details field list |
| `deriveWIPFromPO` | `src/pages/inventory/index.tsx:346` | Client WIP derivation across dept stages |
| `mergeSofaWIPSets` | `src/pages/inventory/index.tsx:569` | Collapse sofa WIPs to one row per (SO, fabric) |
| `fgColumns` / `wipColumns` / `rmColumns` | `index.tsx:667 / 774 / 984` | Per-tab column defs |
| `BatchEditRMDialog` | `index.tsx:3509` | Bulk RM edit dialog |
| `GET /` (aggregate) | `src/api/routes/inventory.ts:198` | FG(0)/WIP/RM read |
| `GET /fg-stock` | `inventory.ts:537` | Server snapshot; runtime-creates snapshot table |
| `GET /shortage-forecast` | `inventory.ts:225` | SO-driven RM shortfall projection |
| `collectBomMaterials` | `inventory.ts:205` | Recursive BOM material roll-up |
| `GET /rm-source/:rmId` | `inventory.ts:460` | RM→batch drill-down (the FG twin was deleted 2026-08-08) |
| `GET /` (WIP view) | `src/api/routes/inventory-wip.ts:199` | Derived WIP grid rows |
| RM CRUD | `raw-materials.ts:180/195/250/355/515` | list/get/POST/PUT/DELETE |
| `_unlock` / `_relock-duplicate-codes` | `raw-materials.ts:707 / ~738` | One-shot dup-code index toggle |
| `ensureDupCodesUnlocked` | `raw-materials.ts:47` | Keeps dup-code index OFF at runtime |
| FG units list / scan | `fg-units.ts:563 / 1047` | Lifecycle; `backfill-*` one-shots `:670/:796` |
| Fabric tracking CRUD | `fabric-tracking.ts:133/278/358` | list/POST/DELETE; `wipeFabricSnapshot` `:22` |
| Warehouse racks + movements | `warehouse.ts:248/298/497` | `computeRackStatus` `:91`, `replaceRackItems` `:204` |
| `POST /` (adjustment) | `stock-adjustments.ts:209` | Writes adjustment + movement together |
| Spare WIP: `GET /spare-options`, `POST /wip-bulk` | `stock-adjustments.ts` | Models, parts and departments from the active BOMs; many lines, all or none. A WIP line on the single `POST /` goes the same way |
| Spare WIP history: `GET /wip/spare-history?code=` | `inventory-wip.ts` | Every in, out, use and return of one code |
| Finished dead stock: `GET /fg-options`, `GET /fg-shelf`, `POST /fg-bulk` | `stock-adjustments.ts` | Lists from the BOMs and Settings, what is on the shelf, many lines all or none |
| Floor count: `GET /shelf?kind=WIP\|FG`, `POST /shelf` | `stock-count.ts` | WIP and finished goods against the system; the differences become adjustments |
| Spare on hand: `GET /spare-on-hand` | `stock-adjustments.ts` | One row per spare piece, with the part id the form uses |
| Stock value snapshots | `stock-value.ts:58/72/185` | list/POST/PUT valuation |

## Gotchas
- **FG and WIP quantities are DERIVED, not stored.** Aggregate `GET /api/inventory` (`:190`) returns `stockQty: null` for FG (it was `0` until BUG-2026-08-13-014 — never re-introduce `?? 0`); the real count is the `/fg-stock` snapshot (server, `:537`) or `deriveFGStock` in shared `@/lib/fg-stock`. WIP comes from `job_cards`/`production_orders` (`inventory-wip.ts` + `deriveWIPFromPO`). Changing production status models moves these counts.
- **`fabrics.ts` is DEPRECATED** — POST/PUT/DELETE return HTTP 410 (`fabrics.ts:70-72`). All fabric mutation goes through `fabric-tracking.ts`. Don't add write logic to `fabrics.ts`.
- **Dup-code unique index is intentionally OFF.** `ensureDupCodesUnlocked` (`raw-materials.ts:47`) keeps it off for distinct items sharing a code (BO315-21/23, 9MM AA/AB). `_unlock`/`_relock` (`:707` and just below) are one-shots — don't relock without owner sign-off.
- **fg-units one-shots + public SINGLE-UNIT GET.** `backfill-dedupe-fg-units` (`:670`) / `backfill-hub` (`:796`) are migration endpoints. **Only `GET /:id` is auth-bypassed** — `FG_UNIT_PUBLIC_GET_RE = /^/api/fg-units/[^/]+$/` (`auth-middleware.ts:128`), whose comment says it outright: *"only the single-unit GET is public … otherwise anyone on the internet can dump inventory"*. It soft-auths to pick a stripped public shape vs the full one. `GET /` and every write require auth (`GET /` calls `getOrgId(c)`, which throws without a session). COMPLETED / non-PENDING `fg_units` are inviolate.
- **Spare WIP ("dead stock"): finished floor pieces no order owns (owner 2026-12-23).** WIP balance = what the job cards justify + spare, so `/wip/reconcile` and `/wip/reset` add spare and show it on its own. Rules (BOM picker, code, who fits whom) are pure in `src/api/lib/spare-wip.ts`; writes (`applySpareAdjustments`, `allocateSpareToOrder`, `planSpareReturn`) in `spare-wip-store.ts`; route glue in `spare-wip-hooks.ts`. A new order takes a fitting piece after its confirm: that step and every earlier step of the branch are completed with no worker, no minutes and no cost posting. Cancel, edit or undo returns the piece in the same transaction. **Never complete or re-open such a card with a plain status UPDATE: call `planSpareReturn` first.** `applySpareAdjustments` takes a `source { type, ref }` so a stock take can call it. Tables: `spare_wip`, `spare_wip_moves`, `spare_wip_uses`, `spare_wip_use_cards`, `spare_wip_posts` (runtime-created, record in migration 0269). At Wood Cut no sofa part has a size, left fits right and 1A fits 2A (`anySizeAtDept`, `cutModule`; owner 2026-12-26). A sofa without a seat size is saved as nothing or as DEFAULT: compare with `sizeToMatch`. The Order column of the Adjustment History (`wentTo` on `GET /api/stock-adjustments`, `src/api/lib/adjustment-orders.ts`) is worked out from the moves, first in first out, never stored.
- **Finished dead stock (owner 2026-12-24).** Finished goods found on the floor go in and out through Stock Adjustments (`/fg-options`, `/fg-shelf`, `/fg-bulk`; `src/api/lib/dead-stock-fg.ts`). Each piece is a stock order (SOH) with one finished production order, so `stock-allocations.ts` handles it like any stock order; `dead_stock_orders` (`dead-stock-marks.ts`, record in migration 0270) says it is dead stock. On confirm a piece of the exact same build (`deadStockFits`: product, size, fabric, heights, every special) is used without a tick; other stock orders still need one. Its steps have no date, worker or minutes and its lot costs zero, so no pay, efficiency or material is posted. Its order has no completion date and its lot an original quantity of 0, so the P&L (finished goods, completed goods, cost ratio, units) does not move. Two orders cannot take one piece: `in_use` has a CHECK that refuses the second. **An order is always covered by exactly its ordered quantity (`src/api/lib/order-stock.ts`):** confirm, a status set by `PUT /:id`, an edit and an undone cancel take fitting finished pieces first and build only the rest; release builds what is then missing and puts the order back to IN_PRODUCTION. A piece on a live delivery order cannot be released, cancelled away or edited away. **Do not edit its steps or its lot directly.** Marks: `fromSpare` on every card, `fromDeadStock` on the ready-to-deliver row.
- **Counting WIP and finished goods: `GET / POST /api/stock-count/shelf` (`src/api/lib/stock-take-shelf.ts`).** All lines or none; every difference is a Stock Adjustment (`applySpareAdjustments` / `applyDeadStockFg`), so a count has no stock movement of its own. More becomes dead stock, fewer comes off dead stock. Pieces an order owns are refused with the order numbers: undoing a step (`applyPoUpdate`) is one card per request and several writes, so it cannot be part of an all-or-none count. One WIP code with different specials shows one line per special (`<wip item id>#<special>`). `data.notes` names added pieces no order can be given automatically. 409 when the system quantity moved since the page was opened. `GET /api/stock-adjustments/spare-on-hand` lists spare pieces; `deadStockQty` on `/api/inventory/fg-stock` counts is read live, outside the snapshot.
- **Adjustments write two tables together.** `stock_adjustments` + `stock_movements` are inserted in one batch inside `POST /` (`stock-adjustments.ts:209`); keep `unitCostSen`/`caseId` on the adjustment. Runtime `ensureStockAdjustmentColumns` (`:89`) self-applies `caseid`.
- **`rack_items` has TWO writers.** The `/r/` rack-QR stock-in AND `applyPackingRack` (`src/api/lib/packing-rack-write.ts`) both mirror rows; they share `packingPieceIdentity` (`src/api/lib/packing-piece-identity.ts`) so they converge on ONE row. Don't introduce a third identity formula. Status recomputed on read/write via `computeRackStatus` (`warehouse.ts:91`).
- **`_fabric-cascade.ts` is not mounted** — underscore-prefixed internal helper, not a Hono router (covered by `tests/cascade-fc-aggregator.test.mjs`).
- **`fg-stock` snapshot table is runtime-created** — migration files are inert on deploy, so the `CREATE TABLE IF NOT EXISTS` at `inventory.ts:548` is awaited before `withSnapshot`.
- **`index.tsx` has a LOCAL `Product` type** differing from `@/types` Product — watch category typing under strict tsc.
- **camelCase columns need a `column-rename-map.json` entry** or they 400; prefer snake_case for new inventory columns.
- **ONE row click = ONE panel (owner 2026-08-08).** The Stock Breakdown drawer now also carries a finished good's own catalogue details, read-only, with an **Edit product** button that opens the existing dialog and reopens the drawer afterwards. The dialog's duplicate "Source Production Orders" table is deleted (the panel's inbound movements are the same production orders, from the cost ledger instead of `/api/inventory/fg-source` — which lost its last consumer and has since been deleted). The kebab lost "Stock breakdown" on all three tabs and "View" on FG/RM (it called the same handler as "Edit"); Edit / Delete / Refresh stay, and WIP keeps "View" because its dialog shows the GRID's own derivation, not the panel's server-side job cards.
- **The three item types are NOT the same panel.** RM merges its FIFO lots with its inbound movements into one "Receipts & stock lots" table (`mergeRmReceipts`, pure + tested — nothing is dropped from either side) and keeps a deliberately empty Movements out; FG has NO lots section and NO COGS, just Movements in / Movements out plus a collapsed "Pieces on hand" per-serial list; WIP is unchanged. Full column lists and the reasoning are in [[CODEBASE-MAP]] under Inventory.
- **Stock Value posting and month initialise report failures (BUG-2026-11-09-435).** `stock-value.tsx` `handlePostAll` used to fire one PUT per DRAFT row and ignore every response; it now counts the refused ones and toasts the first server reason. `handleInitializeMonth` checks `res.ok` too. The SKU delete on `inventory/index.tsx` shows the server's reason instead of "Delete failed (HTTP n)". Test: `tests/fe-quality-batch-a.test.mjs`.

## Common tasks (mini-playbook)
- **Add an RM field** → snake_case column (+ rename-map if camelCase); persist in `raw-materials.ts` POST (`:250`)/PUT (`:355`); surface in `rowToApi` (`:108`) and `rmColumns` (`index.tsx:976`).
- **Change how FG stock counts** → edit the `/fg-stock` snapshot source (`inventory.ts:537`) AND shared `@/lib/fg-stock` (kept byte-identical to the old client rule); verify with `tests/production-wip-producer-output.test.mjs`.
- **Change WIP derivation** → the server view (`inventory-wip.ts:209`) and the client `deriveWIPFromPO` (`index.tsx:333`) must stay in lockstep; sofa merge in `mergeSofaWIPSets` (`:556`).
- **Add an adjustment reason/type** → extend `VALID_TYPES`/`VALID_REASONS` and the POST handler (`stock-adjustments.ts:209`); keep the dual `stock_adjustments`+`stock_movements` write.
- **Touch warehouse racks** → `warehouse.ts` (racks POST `:298`, movements POST `:497`); go through `replaceRackItems` (`:204`) + `computeRackStatus` (`:91`); never bypass `packingPieceIdentity`.

## Related modules
[[production]] [[procurement]] [[accounting]] [[sales]] [[delivery]]

## Merging duplicate raw material codes

`POST /api/import-completion/merge-raw-material-codes` (dry run by default) folds rows whose codes match after dropping a HOK- or FABRIC prefix, spaces, dashes and leading zeros (`src/lib/rm-merge.ts`). The code used most on PIs, POs and orders stays, then the row with stock. Batches, cost ledger rows and bindings move to it. Retired rows stay inactive with `~MERGED~` in the code, and past PO and PI lines keep theirs. Rows in different item groups are never merged.
