# Procurement — Module Guide

> **Last verified: 2026-10-21** (`claude/t006-idempotency-main-0d4efa`, T-006 R10): the four `purchase-invoices.ts` anchors (PI create :1212, edit :2111, `checkInvoicedQtyCeilingAfterEdit` :747, `mapPurchaseLinesToAccounts` :211) and the GRN create :1356 / arrival :2308 anchors re-derived after merging HK-0108 (#1055) and the R5/R8/R9 port with the `idempotent()` create routes. Nothing else re-checked.
> **Last verified: 2026-10-20** (`claude/t006-pi-caps-main-096a64`, main): the four `purchase-invoices.ts` anchors (PI create :1207, edit :2106, `checkInvoicedQtyCeilingAfterEdit` :742, `mapPurchaseLinesToAccounts` :206) re-derived after the T-006 R5 / R8 / R9 port. Nothing else re-checked.
> **Last verified: 2026-10-20** (`feat/fx-confirm-bank`, main): the `supplier-payments.ts` table anchors (POST / , /knock-off, /un-knock, `buildSupplierPaymentCreate`, `buildSupplierPaymentLifecycle`) re-derived after `CreateAllocation` gained the Confirm bank amount fields and `supplierPaymentBankAccount` was added (Currency & FX step 4).
> **Last verified: 2026-10-20** (`feat/doc-numbering-settings`, main): the two `purchase-invoices.ts` handler anchors (PI create / edit) re-derived after `generatePiNo` became one line (Document Numbering).
> **Last verified: 2026-10-17** (`feat/tf-repay-from-ap-payment`, main): `supplier-payments.ts` anchors re-derived after `validateTfRepayment` / `tfRepaymentStatements` were extracted above `buildSupplierPaymentCreate` (finance backlog item 17): POST `/` :149, `/knock-off` :681, `/un-knock` :842, `buildSupplierPaymentCreate` :473 (it now takes `extraLegs`, posted in the same entry chain), `buildSupplierPaymentLifecycle` :940. Nothing else re-checked.

> **Last verified: 2026-10-15** (`fix/hk0037-rm-uom-propagation`, HK-0037, after review): `purchase-orders.ts` anchors re-derived after the line-unit change: POST `/` :458, status default :548, PUT `/:id` :789, `ensurePendingMigrations` :1125. PO line unit defaults to the RM's base unit (`poLineUnit`) only when the client sent none or "pcs"; an explicit unit is kept. A (part-)received line keeps its stored unit on PUT, matched by id else by materialCode + order. Nothing else re-checked.

> **Last verified: 2026-10-14** (`fix/pi-revoid-legno-main`, main): `purchase-invoices.ts` `buildPiDeltaLegs` :2713 now numbers void / unvoid / re-sync legs on from `MAX(legNo)` (BUG-2026-10-14-286); void :2774, unvoid :2879, resync-gl :2986. Nothing else re-checked.

> **Last verified: 2026-09-28** (`feat/sp-bank-from-ledger`) — `supplier-payments.ts` anchors re-derived after `GET /` gained the ledger bank-leg lookup (+22 lines above them): POST `/` :146, `/knock-off` :643, `/un-knock` :804, `buildSupplierPaymentCreate` :432, `buildSupplierPaymentLifecycle` :898. `GET /api/supplier-payments` now returns `bankAccount` per payment (from the ledger's newest CR leg; the table has no bank column). Nothing else re-checked.
>
> **Last verified: 2026-09-24** (`feat/pi-line-discount-main`) — `purchase-invoices.ts` anchors re-derived (POST `/` :1085, PUT `/:id` :1939, `checkInvoicedQtyCeilingAfterEdit` :699) after the DEV-14 per-line discount added lines above them.
>
> **Last verified: 2026-09-22** (`ProcurementPage` anchor re-derived: `index.tsx:812`; grid search now covers line items; `supplier-payments.ts` anchors re-derived after the `buildSupplierPaymentCreate` extraction — `buildSupplierPaymentCreate` :410, `/knock-off` :621, `/un-knock` :782, `buildSupplierPaymentLifecycle` :876). Previously: **Last verified: 2026-08-19** against `src/api/routes/{purchase-orders,grn,purchase-invoices,three-way-match,supplier-payments,supplier-materials}.ts`,
> `src/lib/{convert-chain,purchase-edit-rules,pi-posting}.ts`, every page under `src/pages/procurement/`
> plus `src/pages/suppliers/detail.tsx`, `src/dashboard-routes.tsx`, `migrations-postgres/018{3,4}_*.sql`,
> `tests/db-schema.json`, and the five named test files.
>
> **Corrected 2026-08-19 — the big one: the PI lifecycle in this guide was a whole owner
> ruling out of date.** It described DRAFT + APPROVED with a PENDING_APPROVAL create state.
> The live lifecycle (owner ruling **2026-06-29**, stated at `purchase-invoices.ts:8-12`) is
> **DRAFT → CONFIRMED → PAID**; `PENDING_APPROVAL` and `APPROVED` were DROPPED and are
> backfilled to CONFIRMED by `ensurePiMigrations` (`purchase-invoices.ts:102`). Every
> "APPROVED" sentence below is corrected. Also fixed: **nine page anchors in Entry points**
> (`detail.tsx:111`→`:113`, `ThreeWayMatchPanel :1349`→`:1392`, `grn.tsx:347`→`:351`,
> `grn/create.tsx:103`→`:126`, `grn-detail.tsx:129`→`:136`, `pi.tsx:93`→`:96`,
> `pi/create.tsx:116`→`:135`, `PurchaseInvoiceDetail.tsx:137`→`:160`,
> `suppliers/detail.tsx:156`→`:157`); `fillBlankSupplierSku` `:172`→`:185`; and the
> effective-dated supplier-pricing migration is **0184**, not 0183 (0183 is the supplier
> reference numbers / `supplier_do_no` one). `purchase-orders.ts` is **1,190** lines.
> Every OTHER API-side anchor in this guide (all of `grn.ts`, `purchase-invoices.ts`,
> `supplier-payments.ts`, `three-way-match.ts`, `convert-chain.ts`, `purchase-edit-rules.ts`,
> `pi-posting.ts`) was re-derived and is **exact**.
>
> Re-verified 2026-08-13 (chore/dead-code-sweep) and still true 2026-08-19:
> `src/pages/procurement/in-transit.tsx` does not exist; `/procurement/in-transit` is a bare
> `<Navigate>` redirect (`src/dashboard-routes.tsx:378`) and `goods-in-transit.ts` is untouched.

> Self-navigating docs (L2). Repo-wide map: [[CODEBASE-MAP]]. Never grep the whole repo — use the file:line below.

## What it does
Owns the buy-side document chain: **Purchase Orders** (PO) → **Goods Receipt Notes** (GRN) → **Purchase Invoices** (PI), plus **Goods-in-Transit** (GIT/import tracking), **Suppliers** + effective-dated **Supplier Pricing** (material bindings), **Three-Way-Match** (PO↔GRN↔PI variance), supplier **Credit/Debit Notes**, and **Supplier Payments** (MYR + FX allocation). The convert-chain is per-line consumption-tracked (PO line `quantity − receivedQty`, GRN line `accepted_qty − invoiced_qty`). Receiving a GRN is a **cascade**: crossing the DRAFT/CONFIRMED→POSTED boundary posts stock/WIP + `cost_ledger` movements and flips the parent PO status — never a label change. A PI reaching CONFIRMED posts AP legs to the GL. Money is integer sen throughout.

## Entry points
- Pages
  - `/procurement` → `src/pages/procurement/index.tsx:812` (`ProcurementPage` — PO list, filters, grid; `POFormDialog` deep-link prefill at `:63`)
  - `/procurement/create` → `src/pages/procurement/create.tsx:71` (`CreatePurchaseOrderPage`, wrapper `:63`; full-page PO create)
  - `/procurement/:id` → `src/pages/procurement/detail.tsx:122` (`PurchaseOrderDetailPage`; status actions + 412-requiresGrn guard; `ThreeWayMatchPanel` defined at `:1392`, rendered at `:1341`)
  - `/procurement/grn` → `src/pages/procurement/grn.tsx:351` (`GRNPage` — GRN list; `GRNFormDialog` at `:49`)
  - GRN create → `src/pages/procurement/grn/create.tsx:126` (`GRNCreatePage`; manual default + "Convert from PO") behind the default-export wrapper `GRNCreatePageWrapper` (`:110`)
  - GRN detail → `src/pages/procurement/grn-detail.tsx:136` (`GRNDetailPage`; Edit Quantities → POSTED-line compensating cascade)
  - ~~`/procurement/in-transit`~~ — page **DELETED** (chore/dead-code-sweep). The route has been a bare `<Navigate to="/procurement/grn">` (`src/dashboard-routes.tsx:378`) with no sidebar entry and no importer, so `in-transit.tsx` (869 lines) was unreachable. The redirect stays for bookmarks; the `goods_in_transit` API (`src/api/routes/goods-in-transit.ts`) is untouched.
  - PI list/create/detail → `src/pages/procurement/pi.tsx:96` (`PurchaseInvoicesPage`), `pi/create.tsx:135` (`CreatePurchaseInvoicePage`, wrapper `:121`), `PurchaseInvoiceDetail.tsx:160` (`PurchaseInvoiceDetailPage`; editable DRAFT/CONFIRMED)
  - Bindings mgmt → `src/pages/procurement/maintenance.tsx:858` (`SupplierMaintenancePage`); SKU/supplier modals `sku-form-dialog.tsx` / `supplier-form-dialog.tsx`
  - Supplier profile/scorecard/price-history → `src/pages/suppliers/detail.tsx:157` (`SupplierDetailPage`)
  - `/procurement/reports` → `src/pages/procurement/reports.tsx:61` (`ProcurementReportsPage`; `SupplierDelayTab` `:87` — 0–100 delay score, last 90 days; `OutstandingLinesTab` `:186` — outstanding PO lines by days late). Read-only (review pass 2, H2-5 / H2-6)
- API routes
  - PO CRUD + status lifecycle → `src/api/routes/purchase-orders.ts` (1,190)
  - GRN CRUD + arrival + Post-to-Stock cascade → `src/api/routes/grn.ts` (2592)
  - PI CRUD + lifecycle + GL post → `src/api/routes/purchase-invoices.ts` (2869)
  - Suppliers → `src/api/routes/suppliers.ts`; bindings (autofill source) → `src/api/routes/supplier-materials.ts`
  - GIT → `src/api/routes/goods-in-transit.ts`; effective-date pricing → `src/api/routes/price-history.ts`
  - Three-Way-Match → `src/api/routes/three-way-match.ts`; supplier payments → `src/api/routes/supplier-payments.ts`
  - Supplier CN/DN → `src/api/routes/credit-notes.ts` / `debit-notes.ts`; scorecards (read-only) → `src/api/routes/supplier-scorecards.ts`; OCR extract → `src/api/routes/scan-supplier.ts`
  - Procurement reports (read-only, purchase-orders:read) → `src/api/routes/procurement-reports.ts`; rules `src/lib/procurement-reports.ts`

## Data model
- `purchase_orders` / `purchase_order_items` — PO header + lines (`receivedQty` per line drives convert-chain availability).
- `grns` / `grn_items` — GRN header + lines; `grn_items.invoiced_qty` = qty pulled into a PI off that line; `grns.supplier_do_no` (mig 0183 — supplier reference numbers). `grns.arrival_state` ∈ NOT_ARRIVED → IN_TRANSIT → AT_CUSTOMS → ARRIVED (forward jumps allowed; `grn.ts:191-193`).
- `goods_in_transit` — import/GIT tracking rows.
- `purchase_invoices` / `purchase_invoice_items` — PI header + lines; `supplier_do_no` + `supplier_invoice_no`; `grn_id` links source GRN.
- `suppliers` / `supplier_materials` / `supplier_material_bindings` — supplier master + per-supplier+material binding (one row; `effective_from` = date current price takes effect, mig **0184**, self-applied at `supplier-materials.ts:109`).
- `price_histories` — append-only supplier price-change audit trail (carries `effective_from`).
- `supplier_payments` — payment + per-allocation rows (KEPT on void for unvoid); `credit_notes` / `debit_notes` — supplier CN/DN.
- Cascade targets: `raw_materials.balanceQty`, `cost_ledger` (RM_RECEIPT/ADJUSTMENT), `ledger_journal_entries` (AP legs), stock/WIP movements.
- Relationships: PO→GRN keys lines to ONE parent PO by `poItemIndex` (`grns.poId` single column) — pickers are single-source; multi-source consolidation is a follow-up.

## Core flows
1. **Create PO** — `app.post("/")` `purchase-orders.ts:461`. Takes `body.status` (MANUAL create sends `CONFIRMED`; defaults DRAFT when omitted); anything other than DRAFT / SUBMITTED / CONFIRMED is a 400 (BUG-2026-12-01-662). Fills blank supplier SKUs from bindings (`fillBlankSupplierSku` `:185`); column self-apply in `ensurePendingMigrations` (`:1063`). The status literal is read at `:519` (`body.status ?? "DRAFT"`).
2. **Receive → Post-to-Stock cascade** — GRN status derives from ARRIVAL on create (`grn.ts:2389`): local-in-hand (arrival ARRIVED) is born POSTED and posts immediately; OCR/import → DRAFT. Crossing to POSTED calls `postGRNToStock` (`:521`, resolves RM via `resolveRmForGRNItem` `:473`, bumps `raw_materials.balanceQty`, writes `cost_ledger`) then `cascadePOStatusAfterGRNPost` (`:811`, flips PO → RECEIVED/PARTIAL_RECEIVED). `COMMITTED_STATUSES = {CONFIRMED,POSTED}` (`:305`).
3. **Edit a POSTED GRN line** — `app.put("/:id")` `grn.ts:1798`; when prev+new both committed, `buildPostedGRNStockAdjustment` (`:670`) posts only the DELTA via the same helpers, and `cascadePOReceivedQtyDelta` (`:1085`) moves the parent PO line. Blocked when `newAccepted < invoiced_qty` or lines added/removed (`checkGrnLineQtyEdit` in `purchase-edit-rules.ts:135`).
4. **PI create → convert-chain + GL post** — `app.post("/")` `purchase-invoices.ts:1226`; `ensurePiMigrations` is defined at `:49` and awaited inside. **Status on create is DRAFT** (`const status = body.status || "DRAFT"`, `:1127`) regardless of OCR vs manual — `ocrUsed` is still accepted in the body but is a **legacy no-op flag** (`:1090-1092`). `checkConvertAvailability` (`convert-chain.ts:81`) line-level 409 guard; increments `grn_items.invoiced_qty`. A PI **born CONFIRMED** (bulk import sending `status` directly) posts its AP legs right here (`:1558-1573`, guarded by `ledgerHasSource` so it is idempotent) via `mapPurchaseLinesToAccounts` (`:170`) → `buildPiApprovalLegs` (`pi-posting.ts:35`).
5. **Edit PI (DRAFT, CONFIRMED or legacy APPROVED)** — `app.put("/:id")` `purchase-invoices.ts:2128`, gated by `isPiEditable` (`purchase-edit-rules.ts:34`; `PI_EDITABLE_STATUSES = ["DRAFT","CONFIRMED","APPROVED"]` at `:32`) and by `VALID_TRANSITIONS` (`:319-325`: DRAFT→CONFIRMED, CONFIRMED→PAID, PAID terminal; the two legacy states map to CONFIRMED/PAID). Re-syncs `grn_items.invoiced_qty` (floored by `clampDecrement`, ceilinged by `checkInvoicedQtyCeilingAfterEdit` `:665`); a CONFIRMED edit posts a GL CORRECTION for the amount delta against a fresh sourceId (`:2246`).
5a. **PI confirm → auto stock-in** (owner 2026-10-27) — when a PI becomes CONFIRMED (create or PUT), `autoReceivePiStock` (`pi-auto-grn.ts:247`) posts one system GRN `grn-pi-<piId>` (POSTED, ARRIVED, receivedBy "System (purchase invoice)") for every matched line: STOCKED, not GRN-sourced, tied to a PO, same material code as a PO line, material resolves to `raw_materials`. Qty = what the PO line still has open, so a PO that already had a GRN adds nothing. Stock + PO counters go through `buildGRNStockStatements` / `buildPoReceiptStatements`. Unmatched lines come back in `stockIn.skipped`. PI void does not undo it — cancel the GRN. `GET /api/purchase-invoices/auto-grn-preview?from=` is the read-only backfill preview.
6. **Supplier payment allocation** — `app.post("/")` `supplier-payments.ts:124` (multi-allocation MYR/FX; unallocated = advance); `/knock-off` (`:572`) / `/un-knock` (`:733`) reattribute an advance with NO GL move; void/unvoid via `buildSupplierPaymentLifecycle` (`:827`).

## Key functions / sections (locate-to-function)
| Symbol / section | file:line | Role |
|---|---|---|
| `ProcurementPage` | `src/pages/procurement/index.tsx:812` | PO list, filters, banner, grid |
| `POFormDialog` | `src/pages/procurement/index.tsx:79` | Create/edit PO modal (deep-link prefill) |
| `PurchaseOrderDetailPage` | `src/pages/procurement/detail.tsx:131` | PO detail; status actions, 412-requiresGrn guard |
| `ThreeWayMatchPanel` | `src/pages/procurement/detail.tsx:1510` | PO↔GRN↔PI variance panel (derived) |
| `app.post("/")` (PO create) | `src/api/routes/purchase-orders.ts:545` | PO create; `body.status` limited to DRAFT / SUBMITTED / CONFIRMED |
| `app.put("/:id")` (PO edit) | `src/api/routes/purchase-orders.ts:885` | PO edit + status lifecycle |
| `ensurePendingMigrations` (PO) | `src/api/routes/purchase-orders.ts:1271` | Runtime column self-apply |
| `buildGRNStockStatements` | `src/api/routes/grn.ts:654` | Stock + cost_ledger statements for the post's own batch (T-006 R3) |
| `buildPoReceiptStatements` | `src/api/routes/grn.ts:1153` | Guarded PO counter bump + PO status → RECEIVED/PARTIAL_RECEIVED, in the post's batch |
| `buildPostedGRNStockAdjustment` | `src/api/routes/grn.ts:806` | Compensating DELTA for POSTED-line edit |
| `poCounterIncrements` | `src/api/routes/grn.ts:950` | PO line receivedQty += qty with the 110% ceiling in the UPDATE (T-006 R2) |
| `restorePOReceivedQtyForGRN` | `src/api/routes/grn.ts:1437` | Un-post/cancel/delete: give back PO qty |
| `resolveRmForGRNItem` | `src/api/routes/grn.ts:599` | Resolve GRN line → raw_material |
| `app.post("/")` (GRN create) | `src/api/routes/grn.ts:1627` | GRN create; status derived from arrival |
| `app.put("/:id/arrival")` | `src/api/routes/grn.ts:2703` | Arrival state transition (gate) |
| `app.post("/")` (PI create) | `src/api/routes/purchase-invoices.ts:1760` | PI create + convert-chain + GL post |
| `app.put("/:id")` (PI edit) | `src/api/routes/purchase-invoices.ts:2658` | PI edit (DRAFT/CONFIRMED/legacy APPROVED) + GL correction |
| `checkInvoicedQtyCeilingAfterEdit` | `src/api/routes/purchase-invoices.ts:947` | Ceiling on re-synced invoiced_qty |
| `mapPurchaseLinesToAccounts` | `src/api/routes/purchase-invoices.ts:221` | PI lines → GL account buckets |
| `autoReceivePiStock` | `src/api/lib/pi-auto-grn.ts:410` | PI confirm → system GRN → stock in |
| `planPiAutoGrn` | `src/api/lib/pi-auto-grn.ts:99` | Which PI lines match which PO line, how many |
| `buildPiApprovalLegs` | `src/lib/pi-posting.ts:35` | PI AP GL legs on CONFIRMED (DR mapped buckets · CR 400-0000) |
| `isPiEditable` / `checkGrnLineQtyEdit` | `src/lib/purchase-edit-rules.ts:34 / 135` | Shared FE+BE edit gates |
| `checkConvertAvailability` / `clampDecrement` | `src/lib/convert-chain.ts:81 / 138` | Line-level 409 guard + floor |
| `app.get("/by-po/:poId")` | `src/api/routes/three-way-match.ts:285` | PO-scoped variance read |
| `app.post("/")` / `/knock-off` / `/un-knock` | `src/api/routes/supplier-payments.ts:161 / 698 / 859` | Pay PIs, apply/reverse advance |
| `buildSupplierPaymentCreate` | `src/api/routes/supplier-payments.ts:485` | THE builder (rows + PI bumps + GL) shared by POST / and the Payment Vouchers AP road (2026-09-22) |
| `buildSupplierPaymentLifecycle` | `src/api/routes/supplier-payments.ts:971` | Void/delete/unvoid shared core (exported — the AP voucher's cancel delegates here) |

## Gotchas
- **Free-text length caps (2026-11-08).** PO and PI `POST /` + `PUT /:id` run `textCapError` (`src/api/lib/text-caps.ts`) right after parsing the body — PO notes ≤ 5000, supplier name / material name / supplier SKU ≤ 200; PI remarks and line notes ≤ 5000, supplier invoice / DO no. ≤ 200. Suppliers `POST /` + `PUT /:id` cap names / contacts / address lines (`SUPPLIER_CAPS`). A 400 names the field. The PO Notes textarea and PI Remarks input carry `maxLength={5000}`. Test: `tests/text-caps.test.mjs`.
- **GRN Post-to-Stock is a cascade, not a label.** Crossing DRAFT/CONFIRMED→POSTED in `grn.ts` writes stock/WIP + `cost_ledger` AND flips the parent PO. Never write stock outside this boundary. `COMMITTED_STATUSES = {CONFIRMED,POSTED}`; POSTED is never born before arrival = ARRIVED (gate structurally honoured).
- **POSTED GRN lines are editable via compensating cascade** (owner 2026-06-22). Edit Quantities posts only the DELTA (`buildPostedGRNStockAdjustment`); `invoiced_qty` untouched, status stays POSTED. Blocked when `newAccepted < invoiced_qty` (already billed) or lines added/removed. Edit-then-revert is a true no-op. Un-post / line-restructure still 409.
- **PI lifecycle is DRAFT → CONFIRMED → PAID** (owner ruling **2026-06-29**, `purchase-invoices.ts:8-12` and `:311-325`). `PENDING_APPROVAL` and `APPROVED` were DROPPED; `ensurePiMigrations` backfills them to CONFIRMED (`:89`) and `VALID_TRANSITIONS` keeps entries for both purely so an un-backfilled row can still reach CONFIRMED/PAID. **Anything that says a PI is "approved" means CONFIRMED.** DELETE is DRAFT-only.
- **PI editable in DRAFT *and* CONFIRMED** (plus legacy APPROVED rows), NOT PAID/CANCELLED — `PI_EDITABLE_STATUSES` (`purchase-edit-rules.ts:32`). A CONFIRMED edit moves AP: it posts a GL CORRECTION for the delta against a fresh sourceId — the ledger is append-only, never mutate existing legs. FE shows a Confirm dialog before saving.
  ⚠️ The route's own file header (`purchase-invoices.ts:10`) still says CONFIRMED is "treated as locked-for-editing (same as PAID)". That comment contradicts `PI_EDITABLE_STATUSES` and the PUT gate at `:1959-1969`, which DO allow it. **The code is the authority; the header comment is stale.** Left as-is — this is a docs pass, not a source change.
- **No-Draft on manual create — but this NO LONGER applies to PIs.** PO create takes `body.status` (DRAFT / SUBMITTED / CONFIRMED only) and defaults to DRAFT when omitted (`purchase-orders.ts:551`), and the manual PO form POSTs `status:"CONFIRMED"`. **PI create is now always DRAFT** — the 2026-06-29 simplification made `ocrUsed` a no-op (`purchase-invoices.ts:1111-1092`). GRN status still derives from ARRIVAL (local goods → born POSTED + posts at create; import in-transit → DRAFT, posts later when ARRIVED).
- **Convert-chain is per-line consumption-tracked** (mig 0182). Available = `quantity − receivedQty` (PO) / `accepted_qty − invoiced_qty` (GRN), exposed as `availableQty` (dual-keyed). A 2nd PI is allowed when qty remains — only the over-drawn line is rejected. Restore `invoiced_qty` on PI delete/replace/CANCEL and GRN un-post; `postGRNToStock` is NOT reversed by restores (availability only). GRN DELETE blocked while a non-CANCELLED PI references it.
- **Single-source pickers.** PO→GRN keys lines to ONE parent PO by `poItemIndex` (`grns.poId` single column), so one PO→one GRN, one GRN/PO→one PI. Multi-source consolidation needs schema work (follow-up).
- **Supplier pricing is effective-dated** (mig **0184** `supplier_binding_effective_from`; mig 0183 is the separate supplier-reference-numbers one). Binding stays one-row-per-supplier+material; a price change UPDATEs `price`+`effective_from` AND APPENDS a `price_histories` audit row (append-only). `effective_from` is in `column-rename-map.json`; legacy rows fall back to `price_valid_from`. Line autofill reads `supplier_material_bindings`, not a separate catalog; PI standalone excludes catalog autofill.
- **PO receiving must go through GRN.** PO detail returns 412 + `requiresGrn` when a transition needs a GRN first — no direct PO status flip to received.
- **Three-Way-Match variance is derived**, not persisted (panel `detail.tsx:1392` + standalone `three-way-match.ts`, `GET /` `:199`, `GET /by-po/:poId` `:303`). Don't store a second copy.
- **Money = integer sen** (`amountSen`, `unit_cost_sen`); use `MoneyInput`/`roundSen`, never float RM.
- **Migrations are inert** unless self-applied at runtime (`ensurePendingMigrations`/`ensureGrnMigrations`/`ensurePiMigrations` — `ALTER … ADD COLUMN IF NOT EXISTS`). **New columns = snake_case** + a `column-rename-map.json` entry or the route silently 400s; read dual-keyed `r.camelCase ?? r.snake_case`.
- **OCR (`scan-supplier.ts`) is a catalog-snap back-door** — verify status-snap before trusting OCR-written prices.
- **PO / PI PDF free text is cleaned before printing (FE batch A 2026-11-09).** `generate-purchase-order-pdf.ts` and `generate-purchase-invoice-pdf.ts` pass header values, supplier details, line code / SKU / description / unit and the notes / remarks through `pdfText` / `pdfTextOr` (`src/lib/pdf-text.ts`) — no "null" or ragged whitespace on a supplier's copy; layouts unchanged. Purchase Return delete (`purchase-returns/index.tsx`) now checks `res.ok` and shows the server's reason. Quantity inputs on PO create / detail, GRN create / detail and PI detail carry `inputMode`. Test: `tests/fe-quality-batch-a.test.mjs`.
- **A purchase return can have no PI / GRN in the ERP (owner 2026-11-30, old POs and invoices not in the ERP).** `POST /api/purchase-returns` with `manual: true` + `supplierId` (this org) + `oldDocRef` (kept in `pi_no`; `purchase_invoice_id` and `grn_id` stay empty). `resolveManualReturnLines` (`purchase-return-create.ts`) requires each line's material in this org's `raw_materials` and a typed unit cost > 0, and drops source-line ids, so there is no qty cap. It is stock-only like a GRN return (owner: "no need PI, standard GR"): Confirm takes stock out FIFO; `issuePurchaseReturnDebitNote` refuses it. No migration. Tests: `tests/purchase-return-no-invoice.test.mjs`.
- **A supplier debit note claims only from a live invoice** (BUG-2026-12-30-035915). `isPiLive` / `piReturnBlockedError` (`purchase-edit-rules.ts`) are shared by the picker and the API: no return from a DRAFT or CANCELLED PI. `createCheckedPurchaseReturn` locks the PI and the `grn_items` rows and checks every limit in the transaction of the save. `issuePurchaseReturnDebitNote` locks the return and its invoices; `invoiceToClaimFrom` (`purchase-return-claim.ts`) picks its own PI, or the single live PI that re-billed the same GRN lines in full, and moves the return there; in doubt it refuses and the return stays STOCK_OUT. `claimAgainst` caps units per GRN line and per material, and the price at that of the PI line the return names; once an edit or re-bill gave new line ids, the total at what the dearest units cost (BUG-2026-12-30-045353). Receipt line and material come from the stored PI line, never from the request. No posting on the PI: refused. `suppliers.outstandingSen` and the ledger move in the same transaction, and `rebuildApCounterSen` takes issued notes off. Once a note is out, PI void answers 409 and PI edit must keep charging for the returned goods. Confirm and delete lock the return (`withOpenReturn`). PI create, edit and unvoid lock the `grn_items` rows and re-check accepted less billed less returned off the receipt in their own batch (`receiptRoomStatements`), 409 when a return came first. A posted PI's `amountSen` moves only with its lines. Tests: `tests/pg/purchase-return-live-invoice.test.mjs`.
- **Billing a purchase order takes goods in once** (BUG-2026-12-30-060101, -060102). On confirm (POST as CONFIRMED, or PUT) `linkInvoiceToReceipts` (`pi-receipt-link.ts`) runs in the save's transaction, before the ledger: lines billed from a PO are linked to its receipt lines with units neither billed nor returned, and a line that spans receipts is split, its money adding up to the sen. Units returned from a cancelled invoice are linked again only by an invoice that bills at least what that one did, so its debit note finds it. `autoReceivePiStock` then receives only what no receipt holds; what a return reopened (`reopened` in `planPiAutoGrn`) is never received by billing, 409 asks for the replacement's goods receipt first. Invoice lines that name no receipt: `checkUnlinkedReturns` (`purchase-return-unlinked.ts`) counts their returns together with those off receipts. Tests: `tests/pg/purchase-invoice-receipts.test.mjs`.
- **A save of a purchase invoice goes through only on what it was worked out from** (BUG-2026-12-30-060103). Put `invoiceUnchangedStatements(db, row)` (`pi-save-guard.ts`) FIRST in the batch of anything that changes an existing PI: edit, confirm, mark paid, void, unvoid, delete and resync-gl do. The loser gets 409. Lock order everywhere: document number, invoice, `grn_items` through `lockReceiptLines` (one statement, by id), ledger. PI numbers are read under the numbering lock in the save (`doc-no-guard.ts`). Tests: `tests/pg/purchase-invoice-races.test.mjs`.
- **Money on a purchase invoice goes through the same guard** (BUG-2026-12-30-075906). Anything that records or takes off a payment (supplier payment, payment voucher, knock-off, un-knock, credit note, contra, restate, void and restore of a payment) starts its batch with `invoicesUnchangedStatements` for every invoice it touches and answers 409 `INVOICE_CHANGED` on `isInvoiceChanged`. Mark Paid passes `invoiceGuarded` because its own save has the guard. Tests: `tests/pg/purchase-invoice-payments.test.mjs`.
- **An order is billed once, for goods that are in** (BUG-2026-12-30-075905, -075907, -075908, -075909). `checkOrdersNotOverbilled` looks again at what the order allows (`poInvoiceCeiling`: ordered, or received when that is more) inside the save at confirm, create as CONFIRMED, restore and an edit of a confirmed PI. Its lock is per order, after the receipt lines and before the ledger. Restore needs every linked receipt still posted (`checkReceiptsPosted`). `autoReceivePiStock` holds the invoice row, links again, and moves `updated_at`. A save that throws `InvoiceRefused` in its transaction saves nothing and answers 409 with that text. `grns.posted_at` is when goods came in, for items without a stock lot. Tests: `tests/pg/purchase-invoice-order-limits.test.mjs`.
- **After an over-receipt, an edit or a return** (BUG-2026-12-30-091515, -091516, -091517, -091518). When `checkPoRemaining` is about to refuse, `returnedStillBilled` adds back goods that went back but are still billed, so the invoice stays correctable; a new bill gets no more room. `receiveOnce` splits an invoice line received over several receipt lines. An edit of a confirmed PI links what it adds to receipts (`linkAddedLines`) and refuses raw materials no receipt holds. Write `grn_items.invoiced_qty` only through `billReceiptLine`, and compare quantities after `roundQty` (`convert-chain.ts`). Tests: `tests/pg/purchase-invoice-over-receipt.test.mjs`.
- **Issued supplier debit notes come off open bills** (BUG-2026-12-30-060104) in `/ap-control`, `/aging`, `/ap-reconciliation`, the payments board and `rebuildApCounterSen`, all through `loadIssuedSupplierNotes` (`accounting.ts`).
- **A refusal names what is in the way** (BUG-2026-12-30-112645, -112646). A draft holds quantity until it is deleted: add `draftHold` (`pi-draft-holds.ts`) to a refusal that a billed quantity causes. A confirmed invoice already refused as stored (`voidAndBillAgain`) offers lowering the line at fault while some quantity is allowed, else voiding and billing again; with a debit note it says ask finance. The as-stored check counts a line in another unit by `po_qty`, as `poGuardRow` does.
- **Stock is only in the unit it is kept in, both ways** (BUG-2026-12-30-112648, -112649). Metres stocked by an invoice's own stock-in can't be relabelled rolls (`unitHeldByStock`, `pi-auto-grn-redo.ts`). A return line billed in another unit, or with no listed material code, moves no stock; confirm answers `stockNote` and the screen shows it. Tests: `tests/pg/purchase-follow-ups.test.mjs`.

## Common tasks (mini-playbook)
- **Add a field to a PO/GRN/PI** → snake_case column + runtime `ALTER … ADD COLUMN IF NOT EXISTS` in the route's `ensure*Migrations` before the first write; add a `column-rename-map.json` entry; persist in POST/PUT; surface in the `rowTo*` mapper; render in the page. Read dual-keyed.
- **Change the receive/stock cascade** → edit `postGRNToStock` (`grn.ts:527`) + `cascadePOStatusAfterGRNPost` (`:811`); keep `restorePOReceivedQtyForGRN` (`:992`) symmetric. Verify `tests/grn-arrival-state.test.mjs` + `tests/purchase-edit-cascade.test.mjs`.
- **Adjust a PI GL posting** → change legs in `buildPiApprovalLegs` (`pi-posting.ts:35`) / bucket mapping `mapPurchaseLinesToAccounts` (`purchase-invoices.ts:183`). There are FOUR call sites and they must stay identical: create-as-CONFIRMED (`:1573`), the DRAFT→CONFIRMED PUT transition (`:2246`), the backfill endpoint (`:1781`), and the void/unvoid delta path. Never mutate existing ledger legs.
- **Touch the convert-chain** → guard in `checkConvertAvailability` (`convert-chain.ts:81`); keep `invoiced_qty`/`receivedQty` increment+restore paired. Verify `tests/convert-chain.test.mjs` + `tests/purchasing-convert-flow.test.mjs`.
- **Change supplier pricing** → binding CRUD in `supplier-materials.ts`; append audit via `price-history.ts`; render the log in `suppliers/detail.tsx`. Verify `tests/supplier-effective-pricing.test.mjs`.

## Related modules
[[sales]] [[accounting]] [[inventory]] [[production]] [[delivery]]

## Which supplier a PO line defaults to

`src/lib/cheapest-binding.ts`: the lowest valid MYR price among suppliers with a PI or PO for that code in the last 4 months (`lastOrderedAt` on `GET /api/supplier-materials`). Older bindings stay in the dropdown but do not auto-select. With no such price, the Main supplier comes up. A row without a price never comes up before one with a price, unless it is Main.

A price nobody set is taken from the newest confirmed purchase invoice (`src/api/lib/supplier-invoice-price.ts`); saving the row in the supplier screens makes it a person's price, which no invoice changes.

One supplier can sell an Internal Code under two SKUs at two prices. PO dropdowns and the material picker key on the binding, one option per supplier + SKU (`uniqueSkuOptions`), so picking one brings its SKU and price.
