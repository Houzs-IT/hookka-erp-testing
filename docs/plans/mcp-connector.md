# Hookka ERP MCP connector — plan

> **Last verified: 2026-12-25** — plain words for staff: every card, refusal and result is worded in `src/api/lib/mcp-words.ts` (the stored proposal, audit log and machine fields keep their codes); `tests/mcp-plain-words.test.mjs` walks every open change. Before that, 2026-12-17: PR D proactive alerts to the person responsible + `my_alerts` (§3i). Before that, 2026-12-13: every file the connector hands out (get_pdf, get_document, get_file, get_sticker_pdf, export_excel, show_me's annotated picture) is the file itself in the reply, never a link; over 10 MB in parts (§ Files, below). Before that, 2026-11-27: round 4d (morning brief email, urgent alerts, `data_gaps`) on `feat/mcp-4d` (§3f). Before that: v1 live (#1610); actions with confirmation, document flow and the SO PDF (§3b); round 3 quick answers, daily brief, Excel export, rate limit (§3c); round 4 Hookka K1–K12 + `company_report` (§3d); round 4b write actions + 4c platform quality on `feat/mcp-4bc` (§3e).

Owner 2026-11-25: 「我的全套系统都要有mcp」, staff (non-IT) should ask Claude / ChatGPT
questions about the ERP the way the owner asks in this session; 「按员工自己的权限」 —
what a person cannot see in the ERP, the AI cannot see either; the owner must be able to
see who connected and what they asked.

## 1. What it is

A remote MCP server at `https://<erp host>/api/mcp` (Streamable HTTP, JSON-RPC, stateless).
Any MCP client that supports custom connectors with OAuth (Claude Team / Enterprise / Pro,
ChatGPT plans with connectors) adds that URL; the person signs in with **their own ERP
account**; every question is answered by calling the ERP's existing read endpoints **as that
person**, so the existing RBAC (`requirePermission`, per-user overrides, tenant scope,
customer scope) decides what comes back. Nothing is re-implemented, so the AI's figures are
the page's figures.

## 2. Rules (non-negotiable)

1. **Read-only, except two confirmed actions.** An MCP token can only make `GET` requests
   (plus `POST /api/mcp` itself) — enforced in `auth-middleware.ts`, not in the tools, so no
   tool bug can write. The one exception (owner 2026-11-26, §3b): a meeting booking or an email
   the person confirmed, through the two routes in `ACTION_ALLOWLIST` (`mcp-inner.ts`), only
   while the admin switch is on.
2. **Own permissions.** The token carries the user's identity; role / override changes apply
   on the next call; a deactivated user or a password reset kills every MCP token.
3. **Opt-in per person.** New resource `ai-connector` (held back from every wildcard, like
   `meeting-rooms`): only admins, or people ticked in the per-user permission editor, may
   connect.
4. **Everything logged.** Each tool call writes `mcp_calls` (who, which client, tool, path,
   status, ms, when). Admin page shows it.
5. **Revocable.** Admin can disconnect a person (all their tokens) or one connection; a person
   can disconnect themselves.
6. **No secrets through the AI.** Auth/session/user-admin/internal/cron/MCP endpoints are
   blocked from the generic reader even for admins.

## 3. Tools (v1)

| Tool | What | Backed by |
| --- | --- | --- |
| `list_modules` | The ERP's modules and the read endpoints in each, with a one-line meaning | curated catalog + `app.routes` (GET only, blocklist removed) |
| `erp_get` | Read any allowed endpoint (`path` + `query`) and return its JSON (trimmed to a safe size) | in-process `app.fetch` with the caller's MCP token |
| `search` | Global search across SO / customers / products / POs … | `GET /api/search` |
| `whoami` | Who I am connected as, my role, what I may read | `/api/auth/me/permissions` |

**Quick answers (2026-11-25, owner: "search 资料有点慢").** `sales_summary {period}` and
`production_summary {from, to}` answer the commonest questions in ONE call with a summary of a
few hundred characters (before: list_modules → list_endpoints → erp_get, and a 24–60k-character
reply). They read the same endpoints the Dashboard reads, as the person, through `readValue`, so
the module gate and redaction are unchanged. `erp_get` also takes `fields` to keep only the keys
needed, and its cap dropped to 30k. The instructions now tell the AI to try a quick answer first.

**More quick answers (2026-11-26):** `order_backlog` (sales-orders/stats + the Dashboard's production block: orders and RM by status, not yet delivered, backlog days, overdue by customer), `receivables_summary` (accounting/aging, AR only: owed by age, top debtors, oldest unpaid), `material_shortages` (mrp/plan: short materials soonest-needed first, BOM gaps). Same `readValue` path, so each is refused for a role that may not open its source page.

**search / fetch (2026-11-25).** ChatGPT outside Developer Mode only accepts a connector with a
`search` and a `fetch` tool, and deep research uses only those two
(https://developers.openai.com/api/docs/mcp). `search {query}` returns `{results:[{id,title,url}]}`
from `/api/search` (id = `<kind>:<row id>`); `fetch {id}` opens the record at the kind's detail
endpoint (`FETCH_API`) through `readValue`. **Prompts:** `prompts/list` offers three ready-made
questions (monthly sales review, production vs last month, find a document).

## 3b. Actions with confirmation, document flow, SO PDF (2026-11-26)

Owner 2026-11-26: the connector may DO a few ordinary things for the signed-in person —
「等等一些普通功能」 — **book a meeting** and **send an email**, designed as 「先确认再做」
(confirm first, then do). Never orders, money, stock, approvals or deletes.

| Tool | What |
| --- | --- |
| `propose_meeting {title, start, end?, attendees[], room?, notes?}` | Reads `/api/meetings/bootstrap` as the person, resolves colleagues by name / email (an outside email becomes an emailed guest), the room by name, Malaysia times; warns early about clashes from `/api/meetings/calendar`. Stores a pending action, answers a summary + `confirmationId`. Nothing is booked. |
| `propose_email {to[], cc?[], subject, body, from_mailbox?}` | Checks `mail-center:create`, the compose route's recipient rules (`parseAddressList` / `invalidAddresses`), and that the From is one of the person's own mailboxes (`/api/mail-center/addresses`, already scoped). Stores a pending action. Nothing is sent. |
| `confirm_action {confirmationId}` | Switch on → under 30 confirmed actions today (Malaysia day) → single-use claim (`UPDATE … WHERE used_at IS NULL AND cancelled_at IS NULL AND expires_at > now AND token_id = ? AND user_id = ? RETURNING`) → ONE in-process POST to `POST /api/meetings/meetings` or `POST /api/mail-center/compose` **as the person** (`innerAction`), so the route's own permission check, mailbox scope, hub conflict check and audit trail apply. A hub 409 comes back as "it clashes: …". |
| `cancel_action {confirmationId}` | Drops a pending action. |
| `document_flow {number_or_id}` | Anchor from `/api/search` (or `kind:id`): sales / service order, production order, delivery order, invoice → its sales order(s) (a consolidated DO lists one per line) → `GET /api/sales-orders/:id` (`linkedPOs` + job cards, `linkedDOs`, `linkedInvoices`, `linkedPayments`) + `/:ref/footprint` (open job cards). Each link: type, number, status, date, amount (RM; null when redacted), ERP URL. All reads through `readValue`. |

**The write fence** (`mcp-inner.ts`, checked in `auth-middleware.ts`): a non-GET with an
`hkmcp_` token passes ONLY when (1) the per-isolate inner secret header is present, (2) the
`x-hookka-mcp-action` header names an action, (3) that action was armed by `confirm_action`
for this token + method + path within 30 s, right after it consumed the pending row in this
same request — one-shot, deleted on first use — and (4) method + path is in
`ACTION_ALLOWLIST` = `POST /api/meetings/meetings`, `POST /api/mail-center/compose`. Anything
else stays 403 "The AI connector is read-only" (unit test: a plain MCP-token POST is refused).

**Owner control:** Settings › AI Connector › "Allow AI actions (meetings, email)", default OFF,
stored in `kv_config['mcp_actions_enabled']`; while off, `propose_*` / `confirm_action` answer
"AI actions are switched off by your admin". Every proposal / confirmation / cancel is a row in
`mcp_calls` (target = kind + recipients / title + subject — never the email body) and shows in
Recent questions as "Proposed … / Confirmed …".

**Storage:** `mcp_pending_actions` (runtime self-apply, snake_case; `lib/mcp-actions.ts`):
id, token_id, user_id, kind, payload_json, summary, created_at, expires_at (10 min), used_at,
cancelled_at, result_status, result_note. `payload_json` is blanked as soon as the action ran,
was cancelled or expired, so an email body is kept only while it waits for the yes.

**PDFs:** `get_pdf` now renders **sales orders** server-side too — the SO page's Download PDF
already uses the same pdf-lib generator (`generate-so-pdf.ts` → `renderUnifiedSalesOrderBytes`
= `buildUnifiedSalesOrderData(salesOrderInputFromOrder(order, customer.companyAddress))`), and
the server calls those same functions with `GET /api/sales-orders/:id` and the customer's
company address (`GET /api/customers/:id`). **Purchase orders** (2026-12-12) render on the
Worker through the page's own jsPDF template (`generate-purchase-order-pdf.ts`, `returnDoc`), fed
`GET /api/purchase-orders/:id`, the supplier's Purchase Company and `/api/organisations` (the
letterhead); `pdf-utils.ts` now takes the logo from `hookka-logo-base64.ts` (same PNG) instead of
a Vite `?inline` import. **Job card stickers:** `get_sticker_pdf {code, department?}` draws the
Production page's 100x150mm (Fab Cut / Fab Sew) and 50x75mm stickers with pdf-lib, from the same
`buildBaseRows` pass and `src/lib/jobcard-stickers.ts` builder the page uses; Upholstery / Packing
(FG stickers) and Fibre stickers are not included. **Any document by number** (owner 2026-12-12): `get_document {number, attachments?}` finds the
exact number through `/api/search` as the person, reads the record as the person, and replies with
its key data, its PDF as an embedded `application/pdf` resource (SO / DO / invoice / PO; a
production order gives its job-card stickers), and a LIST of its uploaded files and originals
(name, type, size, fileId) - never their bytes (owner correction 2026-12-12: obtainable, not all
at once). `get_file {id}` returns one: the id names the owning record, which is re-read as the
person and its file list rebuilt; only a file on that list is served, through its own route
(images as MCP `image` content, anything else as an embedded resource, over 10 MB in parts).
Sources: file_assets of the record's types and its lines' own files, DO POD photos, data-URL
photos / signatures on the record (`lib/mcp-document.ts`).

**Files, never links (owner 2026-12-13, same as Houzs PR 6513):** every tool that hands out a
file returns the file itself in the reply (`lib/mcp-file-parts.ts` `filePart`): an image as an MCP
`image` item, anything else as a `resource {uri: hookka-file://<kind>/<id>/<name>, mimeType, blob}`
(the uri is a name, not something anyone can open). Every file name, part name and uri segment is `safeName`d: only letters, digits, `-` `_` `.`; any other run (space, `%`, `/`, Chinese) becomes one `-`, never percent-encoded, extension kept, base at most 120 characters, empty is `file` (a `%20` in a name broke the download in the iPhone Claude app). One reply carries at most 10 MiB of file;
bigger files take `part` (1..N) and the reply says `{fileName, mimeType, size, parts, part}` plus
the call for the next part. A PDF is cut by pages into whole PDFs (pdf-lib), named
`<name> (pages a-b of N).pdf`; anything else (or a PDF pdf-lib cannot read) into 10 MiB byte
ranges `<name>.part<k>of<N>` to join in order (`copy /b`). Over 100 MiB nothing is sent; the reply
names the file and its size. No temporary copy is stored any more (the `mcp-exports/` uploads and
their 15-minute signed links are gone). Each part is a fresh read as the person (get_file has no
Range support on `/api/files/:id/stream`, so it reads the file and slices). `erp_link` stays: it
is a link to the record's page, not to a file. Tests: `tests/mcp-file-parts.test.mjs`.

**Untested live:** confirm against the real IT Hub and the real mail provider (only mocks /
unit tests so far); the SO PDF from a real order on prod.

## 3c. Round 3 — more quick answers, daily brief, Excel export, rate limit, speed (2026-11-26)

Owner-approved shared spec (Hookka / Houzs / Conts) + the owner's FAQ (one tool call per
question). Branch `feat/mcp-round3`. **RBAC rule unchanged:** every new tool reads ONLY
through `readValue` (module gate → inner GET as the person → `makeRedactor`); a 403 becomes
"You don't have access to X" and the rest of the answer still comes back. No connector-only
permission rules.

| Tool | Reads (all as the person, in parallel) | Notes |
| --- | --- | --- |
| `inventory_summary` | `/api/inventory?buckets=rawMaterials`, `/api/inventory/fg-stock` (optional) | negative / below own minimum / zero raw materials; FG units in stock + reserved |
| `purchasing_summary {view, days}` | `/api/purchase-orders/stats`, `/api/grn/stats` (overview / awaiting only) | views `overview`, `overdue` (P1), `awaiting` (P4), `suppliers` (P2: received date vs expected date over `days`, default 90) — open/overdue = the Procurement page's `isOverdue` incl. billed-in-full |
| `payables_summary` | `/api/accounting/aging` (AP half) | needs `accounting:read` (the ERP's finance permission); ERP ageing is by invoice month; past due + due in 7 days use the PI due dates |
| `so_overdue` | `/api/sales-orders?fields=orders-due&top=50` | Hookka SOs have no salesperson field — the answer says so; capped at the 50 soonest-due (`atLeast` flag) |
| `deliveries_due {range}` | `/api/delivery-orders?status=DRAFT,LOADED,DISPATCHED,IN_TRANSIT&page=1&limit=500`, orders-due | DOs by delivery date + SOs by Hookka expected date |
| `production_late` | `/api/production-orders/board` (snapshot, ~125 KB) | live orders past target end date, by current department / customer |
| `receivables_summary` (extended) | `/api/accounting/aging` + `/api/delivery-orders?status=LOADED,…,DELIVERED&page=1&limit=500` | adds "shipped but not invoiced" (newest 500 shipped DOs) |
| `attendance_today` | `/api/attendance?date=today`, `/api/leaves?status=APPROVED`, `/api/workers` | HR endpoints only; staff without attendance/leave read get "no access (HR only)" |
| `daily_brief` + prompt `daily-brief` | orders-due, PO stats, `/api/mail-center/threads?status=open&limit=100`, `/api/service-cases/approvals` (only with `service-cases:approve`), `/api/leaves?status=PENDING` (only with `leaves:update`) | ≤ 5 reads at once; each section = count + top 5 with links |
| `export_excel {list, search, status, from, to, fields}` | the list's own GET, `page/limit=500`, page 1 then the rest in parallel, cap 5,000 rows | lists: sales-orders, delivery-orders, invoices, purchase-orders, grn, production-orders, customers, suppliers, products, raw-materials, service-cases |
| `document_flow` (extended) | PO + `/api/grn?poId=` at once, then `/api/purchase-invoices?supplierId=` | P5: purchase order → GRNs → purchase invoices |

Decisions worth knowing:
- **Mail Center in the brief** reads `/api/mail-center/threads` through a FIXED read
  (`MAIL_THREADS_READ`, gate `mail-center:read`) — `/api/mail-center` is NOT added to the
  readable-module map, so `erp_get` still cannot read mail bodies. "Waiting for me" =
  open, last message inbound, and unread-for-me or assigned to me (first 100 open threads).
  The Mail Center PR's dedicated `/waiting-count` can replace this later.
- **Pending acknowledgements**: Hookka's announcement acks are worker-portal only (no ERP
  user list), so the brief has no acknowledgement section.
- **Ownership**: Hookka SOs / POs have no personal owner; the brief shows what the person's
  role can read.
- **export_excel**: SheetJS `xlsx` (already a dependency, already in the Worker bundle via
  `lib/assistant-exports.ts`); `…Sen` columns → "(RM)" ÷ 100 with `#,##0.00`; nested lines
  are left out; filters run on the fetched rows (newest 5,000 when truncated). The .xlsx
  itself goes back in the reply (no stored copy, no link; over 10 MB in parts). Logged in `mcp_calls` as `export:<list> rows=N [truncated]`.
- **Rate limit** (`lib/mcp-limits.ts`): `tools/call` only, 60 / minute and 3,000 / Malaysia
  day per person, one indexed count on `mcp_calls (user_id, created_at)` (the index
  `mcp_calls_user_idx` already self-applies in `ensureMcpTables`, so no new migration).
  Refused calls (status 429) and the leak check (`mcpc_leak_check`, which uses `runToolAs`
  and never hits the limit) are not counted. Over → ordinary tool result with `isError`.
  If the count query fails the call goes through (fail open).
- **Speed**: the six redactor permission checks are asked once per request + person
  (was once per read, sequential); quick answers read in parallel and use the narrow
  projections the pages already have (`buckets=rawMaterials`, `fields=orders-due`, `/board`,
  `/stats`); successful quick answers / daily brief are cached 30 s per person + role +
  arguments in the isolate (door still checks the token every request). The admin page's
  "Answer speed" card shows median / p95 per tool for the last 24 h against the 7 days before
  (from `mcp_calls.ms`, logged since launch) — the before/after for this release.

### FAQ → tool (owner 2026-11-26; Hookka)

| # | Question | Tool |
| --- | --- | --- |
| P1 | Which POs are overdue? | `po_overdue` (round 4; also `purchasing_summary {view: "overdue"}`) |
| P2 | Which suppliers are late most often? | `supplier_lateness {period}` (round 4; also `purchasing_summary {view: "suppliers"}`) |
| P3 | How much do we owe suppliers? | `payables_summary` (accounting permission) |
| P4 | What is still waiting to be received? | `purchasing_summary {view: "awaiting"}` |
| P5 | Show the flow of PO X | `document_flow` (purchase order → GRN → purchase invoice) |
| S1 | Which SOs are overdue? | `so_overdue` (no salesperson field in Hookka) |
| S2 | What is due for delivery today / this week / next week, and what is overdue? | `deliveries_due {range: "today" \| "week" \| "next_week"}` |
| S3 | Delivered not invoiced (with age); invoiced not paid? | `uninvoiced_deliveries`; `receivables_summary` |
| S4 | Sales by salesperson / outlet | not in Hookka (no salesperson / outlet data); totals and by customer: `sales_summary` |
| S5 | Show the flow of SO X | `document_flow` |
| M1 | Which production orders are late? | `production_late` |
| M2 | Which materials are short? | `material_shortages` |
| M3 | What is low or negative in stock? | `inventory_summary` |
| H5 | Who is on leave or absent today? | `attendance_today` (HR only) |
| E1 | What do I need to look at today? | `daily_brief` / prompt `daily-brief` |
| E2 | Export X to Excel | `export_excel` |
| K4 | Do we have stock of X? | `stock_check {query}` |
| K5 | What does product X cost to make? | `product_cost {product}` (costing permission) |
| K6 | What did each department / worker produce today / this week? | `production_output {period}` |
| K8 | Raw materials: low, short, price changes | `raw_material_summary {period}` |
| K9 | Gross profit by product / customer / invoice | `gross_profit {period, by}` (cost needs costing permission) |
| K10 | How long does product X take to make? | `production_lead_time {product, period}` |
| K11 | Who / which department is least efficient, and the labour cost? | `worker_efficiency {period}` |
| R1 | The company's management report for a month / quarter / year | `company_report {period, month}` (accounting permission) |

**Untested live (round 3):** every new tool against prod data and a real Claude / ChatGPT
client; the xlsx download through the signed link; the rate limit under real traffic.

"The whole system" = every module's GET endpoints, through `erp_get`; the catalog tells the
model which endpoint answers which question (production revenue, department output, MRP /
stock status, orders, delivery, invoices, payroll for those allowed, …).

## 3d. Round 4 — complete the connector (owner 2026-11-26)

Branch `feat/mcp-round4`. Code: `src/api/lib/mcp-round4.ts` (pure summaries), `routes/mcp.ts`
`round4Tool` (the reads), tests `tests/mcp-round4.test.mjs`. Same rule as before: every read
goes through `readValue` as the person (module gate → inner GET → `makeRedactor`); a refused
read becomes "You don't have access to X"; a money field the person may not see comes out as
`null` (never 0). At most 5 reads per answer, in parallel.

**Period** (every period tool): `period` = `today` | `week` (Monday → today) | `month` (to date)
| `last_month` | `quarter` (to date) | `year` (to date) | `custom` with `from` / `to`; the answer
carries the period before (same days of the previous week / month / quarter / year, or the
same length before a custom range) — `resolvePeriod`.

| Tool | Reads (as the person) | ERP permission that gates it (module gate → route) |
| --- | --- | --- |
| `po_overdue` (K1) | `/api/purchase-orders/stats` | `purchase-orders:read` → same. Houzs output shape. |
| `supplier_lateness {period \| days}` (K2) | `/api/purchase-orders/stats` | `purchase-orders:read`. Received date = set by the GRN that completed the PO. Default last 90 days. |
| `uninvoiced_deliveries` (K3) | `/api/delivery-orders?status=SIGNED,DELIVERED` (500 a page, ≤ 4 pages) | `delivery-orders:read` → same. |
| `stock_check {query}` (K4) | `/api/inventory?buckets=rawMaterials`, `/api/products?search=`, `/api/inventory/fg-stock`, `/api/procurement-reports/outstanding-lines` | `inventory:read` / `products:read` / `purchase-orders:read`, each optional. `balanceQty` is a "balance" key, so it is hidden for roles without pricing / accounting (existing redaction rule — reported, not changed). |
| `product_cost {product, tier}` (K5) | `/api/products?search=`, `/api/product-costing/:id` | gate `cost-ledger:read` OR `product-pricing:read` (route: `products:read`) — the connector is stricter than the page. Inside the gate costing money is shown (cost-ledger is a money module). |
| `production_output {period}` (K6) | `/api/dashboard/floor-live/completed` (period + period before), `/api/dashboard/floor-live/summary`, `/api/dashboard/floor-live` (live today) | gate `dashboard` / `dashboard-experimental` / `production-orders` read (route: `production-orders:read` or the Operations dashboard tab). Production value (`…Sen`) hidden without pricing. |
| `worker_efficiency {period}` (K11) | as K6 + `/api/accounting/dashboard` (whole-month periods, labour cost by department) | as K6; labour cost needs `accounting:read`, refused → left out. |
| `raw_material_summary {period}` (K8) | `/api/inventory?buckets=rawMaterials`, `/api/mrp/plan`, `/api/price-history` | `inventory:read` (needed), `mrp:read`, `price-history:read` (optional). |
| `gross_profit {period, by}` (K9) | `/api/invoices/line-summary` (period + period before), `/api/product-costing/summary` | `invoices:read` (needed); cost needs `cost-ledger` / `product-pricing` read, else revenue only. |
| `production_lead_time {product, period}` (K10) | `/api/production-orders?status=COMPLETED&include=none` (500 a page, ≤ 4 pages, newest first) | `production-orders:read`. |
| `deliveries_due {range}` (K12, extended) | unchanged reads; `range` adds `next_week`; adds `overdueDeliveryOrders` | `delivery-orders:read`, `sales-orders:read`. |
| `company_report {period, month}` | `/api/accounting/dashboard?granularity=month&from&to` (the Board Report's source rows), `/api/accounting/aging` | `accounting:read` → same. |

Decisions worth knowing:
- **K7 PO server PDF: done 2026-12-12** (see §3b).
- **K8 consumption this month: skipped** — the only source is `GET /api/cost-ledger?type=RM_ISSUE`,
  which returns the whole history (no date filter). Not read.
- **No warehouse split** in K4 / K8: Hookka has one balance per raw material and counts finished
  goods from production orders (`RmLot.warehouse` is always null).
- **GP cost** = today's BOM costing (labour + priced materials, first fabric tier) × quantity — a
  standard cost, flagged `costUnderstated` when the BOM has unpriced lines. Invoice lines carry no
  SO number, so "GP per document" is per invoice.
- **Efficiency** = Floor Live's earned ÷ clocked minutes, helpers left out; past days from Floor
  Live's saved copies + today live. Merging today into the saved days recomputes earned ÷ clocked
  (a helper-only day keeps the person unrated).
- **company_report** uses the Finance dashboard's monthly rows rather than the cached Board
  Report itself: the Board Report is one month at a time and may answer "building" (202).
- **Leak check** now also runs every round-4 tool as the chosen account (`LEAK_CHECK_TOOLS`,
  rows `tool:<name>`); RM fields left in a tool that is not a money module are flagged.

**Untested live (round 4):** every tool against prod data through a real client; the leak check
as a low-privilege account.

## 3e. Round 4b write actions + round 4c platform quality (owner 2026-11-26)

Branch `feat/mcp-4bc`. Code: `src/api/lib/mcp-write-actions.ts` (propose → confirm, pure + deps),
`src/api/lib/mcp-visibility.ts` (role-aware list, structured output, links + RM), fence in
`mcp-inner.ts`, switches in `mcp-actions.ts`, wiring in `routes/mcp.ts`; tests
`tests/mcp-4bc.test.mjs`.

**4b — write actions.** Same mechanism as §3b: `propose_*` stores one pending action (10 minutes,
single use, same token + person) and writes nothing; `confirm_action` → main switch → 30-a-day cap →
the action's own switch (peeked, so a switched-off action is refused without using up the id) →
single-use claim → **body fence** (`actionBodyAllowed`) → ONE in-process call to the ERP's own route as
the person (`innerAction`, armed one-shot). The route's own permission check, validation, reply guard /
stale-edit check and audit decide. Every proposal / confirmation is a row in `mcp_calls` (target = kind +
record, never the message or note text).

| Tool (args) | ERP endpoint (existing) | ERP permission the route checks | Switch | Audit trail |
| --- | --- | --- | --- | --- |
| `propose_mail_reply {thread_id, body, from_mailbox?}` | `POST /api/mail-center/threads/:id/reply` with `{text, afterMessageId, fromAddress?}` — `force` is never sent, so the reply guard refuses if a colleague replied after the proposal | `mail-center:create` + the thread must be in the person's mailbox scope | `mcp_action_mail_reply` | route's own `emitAudit` (mail-center reply) |
| `propose_note {target_type: purchase_order, number_or_id, note}` | `PUT /api/purchase-orders/:id` with `{notes, expectedUpdatedAt}` — one `[Note <date> <name> (via AI Connector): …]` line appended to the notes read at confirm time (the PO page's own annotation style) | `purchase-orders:update` | `mcp_action_note` | route's own `emitAudit` (PO update, before/after) |
| `propose_note {target_type: service_case, number_or_id, note}` | `PUT /api/service-cases/:id` with `{actionLog}` — one "Action taken" entry appended to the log read at confirm time (the case page's own body) | `service-cases:update` | `mcp_action_note` | the route writes none, so the connector writes one `audit_events` row (`emitAudit`, source `api`) |
| `propose_po_approval {number_or_id}` | `PUT /api/purchase-orders/:id` with `{status: "CONFIRMED", expectedUpdatedAt}` = the PO page's "Mark Confirmed"; only offered for a `SUBMITTED` PO; carries the stamp the person saw, so a PO changed since is refused (409) | `purchase-orders:update` + `purchase-orders:approve` | Purchase Orders + High-risk (since #1776; no own switch) | route's own `emitAudit` |

- **Switches:** Settings › AI Connector › "AI write actions", one per row above, default OFF
  (`kv_config['mcp_action_<name>']`), Super Admin only (`POST /api/mcp-admin/admin/write-actions`),
  effective only while "Allow AI actions" (the main switch) is on.
- **Skipped — no note endpoint:** sales orders (only the full edit `PUT /api/sales-orders/:id`, which
  locks once production starts and rewrites the header + BOM check) and production orders (their
  `PUT` / `PATCH` has no notes field). Not a new write path, so not built.
- **The fence:** `ACTION_ALLOWLIST` is now six patterned routes (`:ref` = one safe id segment); the body
  per kind may carry only the keys the ERP screen sends for that action — a PO note can never carry
  items, prices, supplier or status; a PO approval only `status: "CONFIRMED"`. Payments, stock,
  prices, payroll and deletes stay unreachable.
- **Race handling:** notes are appended to what is stored at confirm time (a colleague's note added in
  between survives); the PO note carries that read's `updatedAt`.

**4c — quality.**
- **P1 role-aware tools/list:** each read tool lists the endpoints it reads (`TOOL_NEEDS`); it is
  listed only when the person passes the SAME module gate `readValue` applies (`classifyPath` →
  resources → `read`). E.g. `payables_summary` / `company_report` need `accounting`, `product_cost`
  needs `products` + (`product-costing` or `cost-ledger`). Write tools: switch on + the route's
  permission. A hidden tool called directly answers "You don't have access to this in the ERP".
- **P2 prompts per role:** `owner_morning_report`, `finance_review`, `purchasing_review`,
  `production_review`, `warehouse_review`, `sales_review` (plus the four before); `prompts/list` shows a
  prompt when one of its tools is listed (`PROMPT_TOOLS`).
- **P3 structured output:** the 24 quick answers carry an open `outputSchema`; their result carries
  `structuredContent` (the same JSON as the text, which stays).
- **P4 cache:** 60 s per person + role + arguments (was 30 s); `payables_summary`, `so_overdue`,
  `deliveries_due`, `production_late` added.
- **P5 links + RM:** every quick answer gets `erpLink` (its ERP page); a row with a record id but no
  link gets `url`; any `…Sen` key left in an answer becomes `…Rm` (a hidden figure stays null).
  Rows keyed only by a name (supplier in `supplier_lateness`, stock items) have no record page to point
  at and rely on `erpLink`.

**Untested live (4b / 4c):** every write action against prod through a real client (unit tests use a
faked ERP that applies the route's permission gate); `structuredContent` against Claude / ChatGPT's
validators; the filtered tools/list in a real client.

## 3f. Round 4d — morning brief email, urgent alerts, data gaps (owner 2026-11-26)

Owner: 「加 全部一起做」. Branch `feat/mcp-4d`. Code: `src/api/lib/mcp-proactive.ts` (pure: config, due
rules, alerts, debounce, data gaps, email HTML), `src/api/lib/mcp-proactive-store.ts` (tables),
`src/api/routes/mcp-proactive.ts` (tick, unsubscribe, the person's settings),
`src/pages/settings/AiBriefSettings.tsx` + `useAiBriefSettings.ts`; tests `tests/mcp-proactive.test.mjs`.
D3 (group monthly report) is built in IT Hub, not here.

**As the person, always.** Each run issues the person a connector token of their own (client
`mcpc_morning_brief`, "Morning brief" in the connections list for the seconds it lives) and revokes it in
`finally`. The brief is the `daily_brief` tool through `runToolAs`; Monday adds the `data_gaps` tool the
same way; the alert reads go through `readManyAsPerson` (`routes/mcp.ts`) — the same `readValue` path
(module gate, then the route's own permission check, then `makeRedactor`). No service account. A PO / SO
whose value the person's role hides is never value-alerted (a hidden figure cannot pass a threshold), so an
alert never reveals a figure they cannot see. The brief / test runs are tool calls in `mcp_calls` (client
"Morning brief"), excluded from the person's rate limit; the 30-minute alert reads are not logged as calls
(only the emails they send are).

**Who:** a person approved for AI Connector (or a Super Admin), active, with an email, who opted in on
Settings > AI Connector > "Morning brief & urgent alerts by email". Defaults: both OFF, 08:00, weekdays.

**Schedule.** No new cron infrastructure: `POST /api/internal/agents/heartbeat` (every 30 min from the
`hookka-agent-heartbeat` Cron Worker `*/30`, with the hourly GitHub `agent-heartbeat.yml` as fallback)
fires `POST /api/internal/mcp-proactive/tick` (CRON_SECRET) as a same-origin sub-request on its own
invocation, before the agents' kill-switch check (it is not an agent). Each tick:
- **briefs**: people whose time (Malaysia, half-hour steps) has come today and who have not had today's
  brief, within 4 h of their time; at most 15 a tick;
- **alerts**: 07:00-20:00 Malaysia time, people with alerts on, least recently checked first, none checked
  in the last 25 min; at most 15 a tick;
- a 20 s budget; people one at a time (the identity sits on the request context).
`?dryRun=1` answers the counts (subscribers, briefs due, alert checks due) and sends nothing.

**Idempotent.** `mcp_proactive_keys (user_id, alert_key, day)` is the ledger: the key `brief` is claimed
(`INSERT ... ON CONFLICT DO NOTHING RETURNING`) before the brief is built, so a second tick that day gets
nothing back and sends nothing; a build that fails gives the claim back so a later tick can retry. Alert
keys (`po:<id>`, `so:<id>`, `prod:<id>`, `mat:<code>`) are claimed before sending and dropped when sent
within their window (newly overdue: once; shortages: again after 7 days), never twice a day.

**Alert rules** (`PROACTIVE_CONFIG`, the one place; shown read-only on the settings page):

| Alert | Read (as the person) | Rule |
| --- | --- | --- |
| PO newly overdue | `GET /api/purchase-orders/stats` | open (not received / closed / cancelled / delivered in full), 1-2 days past its expected date, value >= RM 5,000 (500,000 sen) |
| SO newly overdue | `GET /api/sales-orders?fields=orders-due&top=50` | open, 1-2 days past its Hookka expected date, value >= RM 5,000 |
| Production newly late | `GET /api/production-orders/board` | live, 1-2 days past its target end date |
| Material newly short | `GET /api/mrp/plan` | short > 0 and first needed within 7 days |

One email per tick with every new alert (max 10 lines, the rest counted). Known limit: `orders-due`
returns the 50 sales orders due soonest, so with more than 50 older overdue orders a newly overdue one can
fall outside the read.

**Email.** Through the ERP's outbox (`enqueueEmail` into `outbox_emails`, drained to Brevo / Resend).
Clean English HTML + plain text: each brief section with its count and top 5, every line a link into the
ERP; Monday appends "data gaps to fill". Footer: settings link + unsubscribe link. Each send is a row in
`mcp_proactive_sends` (kind, items, outbox id, status), never the body or subject.

**Unsubscribe.** `GET /api/mcp-proactive/unsubscribe?t=<token>` shows one button; the `POST` turns brief
and alerts off. GET does nothing on purpose: mail scanners (Outlook Safe Links, Gmail) pre-open links. The
32-character random token is the only credential; no user id in the link.

**The person's own page:** `GET/PUT /api/mcp-admin/proactive/me` (settings), `GET /me/preview` (the brief
built as you, shown in a sandboxed frame, NOT sent), `POST /me/test` (a `[Test]` brief with data gaps to
your own email; at most once per 10 minutes).

**`data_gaps` tool (D4).** Read-only quick answer, listed when the person may read any of its lists; each
list they cannot read is left out (`noAccess`). Counts and the first five with links, no money:

| Gap | Read |
| --- | --- |
| products without a BOM / selling price | `GET /api/products/setup-incomplete` |
| BOMs with no material besides the fabric line (`otherLines = 0`); products whose BOM has lines without a price, or a zero cost | `GET /api/product-costing/summary` |
| open sales orders without a Hookka expected delivery date | `GET /api/sales-orders?page=1&limit=500` (the 500 newest) |
| active workers without a department | `GET /api/workers` |
| active suppliers with no material binding | `GET /api/suppliers` + `GET /api/supplier-materials` |

**Untested live:** a real brief / alert email on prod (no email was sent while building); the heartbeat
sub-request reaching the tick on prod; the unsubscribe page through a real mail client.

## 3g. Process help — how-to guides, flows, modules, glossary, errors (owner 2026-11-27)

Owner ask: staff who don't know how to do something (open a service case, create a PO…) ask
Claude and get click-by-click guidance. All read-only, no external AI, keyword scoring only.
Index of every guide / flow / module / term: [`docs/how-to/README.md`](../how-to/README.md).

| Tool | What it returns | Data |
| --- | --- | --- |
| `how_to {question?, topic?, company?}` | top 1–3 SOP guides (or one end-to-end flow, every step expanded click by click): sidebar path, exact labels, fields (required / rule / example), checks, result, warnings, undo, approvals, common mistakes, worked example, `?highlight=` step links, and `canDo` from the person's ERP permissions (false → "You don't have permission for this in the ERP — ask your supervisor or admin.") | `src/api/lib/howto/guides-*.ts`, `flows.ts` |
| `module_overview {module?}` | per sidebar section: purpose, key pages (link + `canOpen` from `nav-permissions.ts`), who uses it, links to other modules; no module → one line each | `howto/modules.ts` |
| `glossary {term?}` | plain-English definitions (SO, PO, GRN, DO, job card, WIP, FG, BOM, variant, fabric tier, MRP, QC, service case, delivery return, credit note, AR / AP aging, sen vs RM, Floor Live, efficiency %, PIC, ETA, MOQ, …) | `howto/glossary.ts` |
| `explain_error {text}` | meaning, cause and fix for real ERP error messages (each `match` is a verbatim string from `src/`) | `howto/errors.ts` |
| `onboarding {role}` | first-week reading path (sales, purchasing, production, warehouse, finance, after-sales) | `howto/flows.ts` `ONBOARDING` |

Prompts: `how_do_i`, `explain_module`, `what_does_it_mean`, `explain_this_error`, `my_first_week`.
Gap log: a help call with no match is logged in `mcp_calls` with note `no-guide` and the question
(emails / document numbers / phone numbers stripped, `scrubQuestion`); SYSTEM → AI Connector shows
"Questions with no guide yet" (last 30 days) so we know what to write next.
Companies: one tenant org; HOOKKA / OHANA etc. are letterhead / purchase-company / sales-org
choices and no flow is company-specific in the code, so every guide is tagged `ALL` and the
real differences (consignment, customer hubs, per-customer prices, purchase company) are
`variants`. Honesty tests: `tests/mcp-howto.test.mjs`.

### Screen map — explain_screen, where_is, ?highlight= (owner 2026-11-27, PR 2)

Owner: every screen and button must be explainable, including "where do I open an SO / a
maintenance log"; staff can send Claude a photo or screenshot of the ERP and get it explained.

- **Screen map** `src/api/lib/howto/screens-*.ts` (shape `screen-types.ts`): one entry per router
  page (157), each with purpose, sidebar path, sections / tabs and every button / menu / row
  action — label, what the handler does, the permission the route checks, side effects. Full
  detail on the high-traffic pages (SO, PO, GRN, DO, invoice, payments, production, department
  pages, worker `/worker/*`, service cases, products / BOM, inventory, MRP, Mail Center,
  maintenance, settings), purpose + main buttons elsewhere.
- **`explain_screen {path?, visible_text?, company?}`** (`src/api/lib/mcp-screens.ts`): the page
  from a URL (most specific router pattern, `?tab=` kept) or from labels read off a screenshot
  (label overlap, with alternatives when close); returns the page guide and `canDo` per action
  (page read gate + the action's permission).
- **`where_is {thing, company?}`**: sidebar path + link for "where do I open X"; abbreviations
  expanded from the glossary (SO → Sales Order); the link carries `?highlight=` for the button
  named, or the page's create button for "open / create / new / 开 X".
- **Server instructions:** on a screenshot, read the URL bar and the visible labels, then call
  `explain_screen`.
- **`?highlight=<label>` helper** (`src/hooks/use-highlight-param.ts` + `src/lib/highlight-match.ts`,
  mounted once per layout via `<HighlightFromUrl />` in DashboardLayout, MobileLayout and
  WorkerLayout): finds the visible element whose text matches (trimmed, case-insensitive; exact
  > aria-label / title > starts-with > contains, shortest wins), retries ~3 s, scrolls it into
  view, draws a pulsing gold outline + "Here" tag for ~6 s as a pointer-events:none overlay,
  then removes the param with `replaceState`. Never clicks or changes anything; no param → no-op.
- Prompts `explain_my_screen`, `where_do_i_open`. Tests `tests/mcp-screen-map.test.mjs` (every
  path in the router, every label in `src/`, every router page covered, matcher unit test).

### show_me — annotated screenshots (owner 2026-11-27, PR 3)

Owner: Claude sends back a picture of the real ERP screen with a RED BOX around the button to
press; the `?highlight=` link stays alongside it.

- **Capture** `scripts/capture-help-shots.mjs` (`npm run help:shots`, with `npm run dev`
  running): Playwright opens every screen-map page that needs no record id at 1280×800 and
  finds each screen-map action / guide-step label with the same matcher as the `?highlight=`
  helper; saves a WebP (quality 50) to `public/help/shots/` and the boxes to
  `src/api/lib/howto/help-shots.ts` (page, label, x/y/w/h, viewport).
  **Safety:** every `/api/*` call is answered inside the script with empty demo data (the dev
  server's proxy points at production, so nothing is allowed through) and every request to
  another host is aborted; nothing is typed into a sign-in form — the page is opened as a
  made-up "Demo Admin" by seeding the client's own session blob, and the mocked permissions
  answer shows every button. No real names, money or credentials.
- **Storage:** in the repo under `public/help/shots/` (served as static assets), not R2 —
  uploading to R2 needs credentials from a terminal; the set stays under 8 MB (test-enforced).
- **`show_me {path?, label?, guide_id?, step?, company?}`** (`src/api/lib/mcp-show-me.ts`):
  returns the plain WebP screenshot as the MCP `image` item, the red-box coordinates in the text,
  and the annotated SVG (red rectangle, arrow, caption) attached as a `resource` file, never a link,
  the real-page `?highlight=` link and the note that the screenshot uses test data.
  `how_to` / `where_is` / `explain_screen` answers mention it.
- **Freshness:** `tests/mcp-help-shots.test.mjs` (no Playwright in CI) fails with
  "re-capture screenshots" when a recorded label is gone from `src/`, a file is missing or the
  set passes 8 MB.

### FAQ → tool (process help)

| Staff ask | Tool |
| --- | --- |
| "How do I create a PO?" / "开PO" / "macam mana buat PO" | `how_to` |
| "How do I open a service case?" / "开售后case" | `how_to` |
| "How do I receive goods?" / "收货" / "terima barang" | `how_to` |
| "What is the whole process from order to payment?" | `how_to` (returns the order-to-cash flow) |
| "What is the Procurement module for?" | `module_overview {module: "procurement"}` |
| "What does GRN / WIP / fabric tier mean?" | `glossary` |
| "I got 'You're not allowed to do that…' — what now?" | `explain_error` |
| "I'm new in purchasing, what should I read first?" | `onboarding {role: "purchasing"}` |
| "Where do I open a maintenance log?" / "SO 在哪里开?" | `where_is` |
| (a screenshot of an ERP page) "What is this screen? What does this button do?" | `explain_screen {path, visible_text}` |
| "Show me where to click" / "给我看在哪里按" | `show_me {path, label}` or `{guide_id, step}` |

### Round 5 — any write through a route catalog (owner 2026-12-13)

- Catalog: `scripts/gen-mcp-write-catalog.mjs` scans every mounted POST/PUT/PATCH/DELETE route into `src/api/lib/mcp-write-catalog.json` (method, path, module, permission, body keys, the GET that shows the record, own audit, tier). Hand corrections in `mcp-write-overrides.json`. `--check` fails when stale (tested); `--csv` for review.
- Tiers: `never` (every delete — see below; sign-in, passwords, uploads, worker app, internal / webhook, the connector's own settings, the in-app assistant chat); `high` (cancel / void / reverse, money and payroll modules, users / roles / settings, bulk / import / backfill / sync, routes with no permission check found); `normal` (the rest).
- **No delete, ever (owner 2026-12-15).** Every DELETE route, and every route with delete / remove / purge / destroy / erase / wipe / trash / discard / cleanup / prune / archive in its path, is `never`. The generator applies it after the overrides, and `mcp-change.ts enforceCatalogRoute` applies it again at run time, so no override, stale JSON or switch can turn one on. A delete hidden in an edit body (`deletedHubIds`, …) is refused, and a list setting can only grow. Cancel / void (the record stays) keeps its tier. `tests/mcp-write-coverage.test.mjs` fails if a delete becomes callable, and if any registered non-GET route (Hono's own route table) is missing from the catalog.
- Settings (kv-config): the generic `PUT /api/kv-config/:key` is `never` (that table also holds the connector's own switches, and the route itself now refuses `mcp_*` keys). Each key an ERP screen writes is catalogued on its own (`kvKeys` in the overrides: public holidays, departments, company details, numbering, work calendar, lead times, surcharges, GST, COA stock map, PV footer, daily report, variants-config incl. a customer's copy), with its own tier and value shape.
- **Review 2026-12-15 (#1753 request changes):**
  - *Rows deleted without a delete word:* the generator scans each handler and the helpers it calls (same file + relative imports, 3 levels) for `DELETE FROM` / soft deletes (`SET deleted_at / trashed`). A hit is `never`, unless a PUT / PATCH deletes only tables it also inserts into (a whole-record edit rewriting its own lines): those are `high`, and `childDropError` refuses any call that would drop a line (matched by id against the read; a list the read does not show is refused). Bookkeeping tables (snapshots, caches, presence, push endpoints, in-transit projection, rack slots, worker sessions, acks) are not records. `/api/import/*` is `never`. Delete words now also: dedupe, merge, clear, zero-out, rebuild, revoke, scrap, hide.
  - *Per-call tier:* `callTier` raises a normal route to `high` for any money key at any depth (*Sen, rate, price, cost, amount, salary, bank, credit …), a cancel / void / reverse / reopen / deactivate value, or a list of lines. Money modules (workers, outsource-piece, kpi, cash-flow, fx, stock-value, stock-adjustments, price-history, employee-advances, customer-products, worker-penalties, drivers) are `high`. confirm and the in-app Approve refuse a stored proposal whose call is now higher than its tier.
  - *Bodies, at any depth:* no delete / hide / trash flag (`isActive:false` where it hides: customers, suppliers, R&D team, QC templates, products, raw materials, fabrics, drivers), no identity / tenant key, no password / PIN / `mustChangePassword`, no `*Base64` file, no prototype keys. `approve` / `reject` by path take only reason / note / notes / comment / remarks / action and never widen the fence. A query string in a path is refused (it would be dropped).
  - *Never:* `*/set-pin`, `customer-crm/send-quote`, agents kill-all / pause. (`PUT /api/user-permissions/:id` and `POST /api/users` were never here; since 2026-12-15 they are high, see User management.)
  - *Settings objects:* an AI-connector write (MCP token, or the in-app Approve) to a kv object is merged into the stored value by `routes/kv-config.ts`, never overwriting the other fields; the key is the document id, so before / after and the 409 work. Company details are `high`.
  - *In-app Approve:* the page shows the full change and the exact request bodies; the write is armed one-shot for that user + method + path (`x-hookka-mcp-approved`, `mcp-inner.ts armApprovedWrite`) so the ERP's own audit says `ai-connector`; no 30 s client cut-off. Approval decisions re-read their source list when they run (decided elsewhere = 409).
- **Re-review 2026-12-15 (#1753 at cc6d6350f):**
  - *Which tables a route may clear is named per route:* only pure caches (`*_snapshot`, `*_cache`, `*_presence`, `*_replying`, `*_mirror_log`) are ignored everywhere. Any other table a route deletes from must be listed for that route in `mcp-write-overrides.json` `allowDelete {tables, why}` (why = own lines / internal recompute / rollback of its own create); a table not listed still makes the route never, at generation and at run time (`enforceCatalogRoute`). The scan ignores comments.
  - *Reopened (owner: every feature except delete), high:* SO / consignment-order / DO whole edits, new worker, worker edit, new worker penalty, PV / OR / other-party / supplier-payment restate, supplier-payment void + lifecycle, PV lifecycle + confirm-bank, purchase CN void, GRN cancel, new credit note, COA rename, bank statement import, working hours bulk, salary history, payroll hour deductions, payslip generation, packing-list-first (it deletes only the DOs the same call created, as a rollback), consignment return (marks lines RETURNED; the earlier hit was a helper named in a comment). Normal: planning proposals generate, agents run-now, Mail Center thread PATCH (`trashed` is refused at any depth), new announcement (clears dead push endpoints). Still never: depreciation undo, un-knock, bank-reco unmatch / finalize, cash-position tick, AP exclude, announcement remind (resets acks), admin archive / rebuild, remove-jcs, user invite, org-chart auto-wire, bulk PINs.
  - *Keep-lines (`lib/keep-lines.ts`):* rows match on the id key the existing rows use (an alias or a row without it is new); id-less rows match as a multiset on code / productCode / materialCode / itemCode / sku / name (rows with none are refused); plain-value lists are multisets; nested lists are checked inside each matched row.
  - *Settings objects:* an AI write is deep-merged into the stored value, and refused if the result would hold fewer fields or entries at any level.
  - *Hide flags:* every off value (false, 0, "", null, "0", "false", "no", "off") of `isActive` / `active` / `enabled` is refused where it hides a record; `trashed` / `hidden` / `archived` with any on value. Money words now include duty, customs, valuation. `PUT /api/dashboard/finance/valuation` is high and `valuationRm` can't be emptied (`noClear`).
- **Round 3 (#1753 at 59e843d0e):**
  - *noClear:* a field the ERP clears when it is absent or empty must be sent with a value; `{}`, no body, null / 0 / "" / "0" are refused for `PUT /api/dashboard/finance/valuation`, at propose and again when it runs.
  - *"Own lines" routes* (`allowDelete.why` "own lines": the route deletes the record's lines and inserts the ones sent) check every call, `:param` or not, against a read (`allowDelete.ownLines {read, pick, sub, body, key, positive}`, `mcp-change.ts ownLinesError`), at propose and just before the write; every line there now must be sent again (a line the ERP skips, e.g. amount 0, counts as dropped). With no read-back the generator makes the route never and the run time refuses it. Working hours bulk (read by worker + date; `attendanceId` not taken), other-party payment restate and PV restate have read-backs; the bank statement import, OR restate and supplier-payment restate are never. New credit note / new worker penalty (lines of a fresh id) and salary history (upsert of one row) are not "own lines".
  - *Keep-lines:* rows matched by code have their sub-lists checked pairwise; the generic list check runs only on lists of objects, so a list of plain ids the read cannot show (`lineFgBatches`) is not refused for that alone.
  - *Scan:* `DELETE FROM ${table}` counts as table "(dynamic)", a delete unless the route's override names "(dynamic)" (SO / consignment hub-change routes and pay-rules: snapshot-cache wipes).
  - *Tier:* RETIRED / BLOCKED / DISCONTINUED / SUSPENDED / TERMINATED status values are high on any route (a lorry retired is high).
- **Round 4 (#1753 at 2009e7d49):** the line checks read values the way the routes do. Own-lines keys are `String()`, never trimmed, and a key with spaces around it is refused (the route would store `" B1 "` as a new line and drop B1); an amount counts only if `Math.round(Number(x)) > 0` (0.4 rounds to 0 and the route skips the line); the working-hours category is upper-cased like `validateEntry`. Keep-lines compares ids and codes with `String()` on both sides, as the handlers do (`grn.ts String(ex.id) === String(r.id)`), so a numeric id sent back as text is the same line; nothing is trimmed, and a sent key with spaces around it is refused.
- **User management (owner 2026-12-15: every function, including inviting users; `lib/mcp-user-admin.ts`):** high tier (the in-app Approve), Super Admin only in the ERP as before.
  - `POST /api/users/invite`: the summary names the address and the role (STAFF when none is sent). The route's `DELETE FROM user_invites` only clears the same email's expired or already-used invite row (a pending one is a 409), named for that route as an upsert.
  - `POST /api/users/invites/:token/resend`; `PUT /api/users/:id` (role, active, profile; a role change is listed).
  - `POST /api/users`: `password` / `pin` / `mustChangePassword` are refused; with no password the route gives the account a random password no one knows and emails the person a set-password link (`password_reset_tokens`, 72 hours, the `/reset-password` page).
  - `PUT /api/user-permissions/:userId`: read first; the summary lists every permission added and removed (wildcards expanded against the catalog); a shorter list is an access change, not a deleted record (`revokes`).
  - Never more access than the approving person holds: a role above their own (Super Admin only by a Super Admin, Admin by Admin / Super Admin, a code role only if they hold all its permissions, a custom role only by Admin / Super Admin) or a permission they lack is refused, at propose and again just before the write.
  - Still never: reset-password, accept-invite, sign-in / 2FA / sessions / impersonation, role-level permissions (`/api/role-permissions`), every DELETE.
  - *Security review (#1764):*
    - A sign-in identifier of an existing account is refused at any depth: users `email` / username (password login, Google sign-in, forgot-password) and workers `empNo` (worker-app login) / `phone` / `mobile` (the reset-PIN proof). An injected change of a Super Admin's email followed by "forgot password" would be an account takeover. A new account (invite, create) is given its own address, shown to the approver.
    - A disable through the connector archives the account's mailbox grants (`email_address_access_archive`) before they leave the live table, and a connector re-enable restores them; an ERP re-enable settles the archive without handing grants back (unchanged behaviour). The delete scan follows `await import(...)` now.
    - `password_reset_tokens` holds the token's SHA-256 (`lib/reset-token.ts`); legacy raw rows still work until they expire. Set-password links last 24 hours, and the outbox fallback carries no link (it points to "Forgot password").
    - The invite clears only an expired / used row of the same email, in one statement.
    - The access ceiling is defence in depth behind `requireSuperAdmin`.
  - *Follow-ups (after #1764):*
    - Before-reads: `/api/users` and `/api/user-permissions` stay blocked for `erp_get`. A propose / in-app approve of `PUT /api/users/:id` or `PUT /api/user-permissions/:userId` reads exactly that one record (`mcp-access.ts userAdminBeforeRead`), cut to its safe fields (no email). The invite list (plaintext tokens), the user list and the catalog are never reachable.
    - A connector re-enable lists, in the approval summary, the mailboxes it gives back and those it does not (closed, or assigned to someone else since); the restore skips the same ones and marks them "not restored (…)".
    - The mailbox close (archive + grant delete + mailbox close) is one all-or-nothing batch. If it fails, the disable is undone and reported, so a disabled account never keeps mailbox access. The archive keeps every cycle (`<grant id>@<archived at>`, `grant_id`, `address_owner`), indexed on `user_id`.
    - Every route that can open a mailbox to someone is high: `POST /api/mail-center/access`, `PUT /api/mail-center/scope-level`, `POST /api/mail-center/addresses`, `PATCH /api/mail-center/addresses/:id` (with user create / invite / edit, already high). Every Mail Center read through the connector has password-reset / invite links masked; in the ERP, a thread shows them only to the person the mailbox is assigned to, and list previews never.
    - Create / invite: the email is lower-cased and must be plain ASCII (no look-alike letters, no punycode domain); a role is upper-cased and must be one the ERP knows (`lib/user-input.ts`). Two invites at once get a clear 409.
    - An invite token in a path shows as `[invite token]` in titles, summaries, the "Done" text, audit `calls` and targets.
    - A reset link is claimed in one conditional statement before the password is written (released if that write fails).
    - The delete scan follows namespace imports (`import * as m`, `const m = await import(...)`, then `m.fn(`).
    - Review of #1765:
      - A disable or re-enable writes the account row in the same batch as the mailbox change, so it is all or nothing. A mailbox failure saves no field and purges no sessions. It is audited (`disable-failed` / `enable-failed`) and returns 500, naming the mailboxes a re-enable was giving back.
      - Thread previews (`email_threads.last_snippet`, which the search matches with LIKE) are stored with sign-in links masked. Old rows are masked once by `lib/mail-snippet-backfill.ts`. It runs on the first thread list after deploy and is guarded by the `mail_snippet_links_masked_v1` flag in `kv_config`. Message bodies are never changed.
      - An archive row with no recorded mailbox owner is not handed back, and is named.
      - The archive DDL is in migration 0263 plus a once-per-isolate guarded self-apply.
      - An email edit in the ERP gets the create / invite check.
      - A used reset / set-password link always answers 410 ("already used — if you just set your password, sign in with it"). It never checks the password, so it can't be used to test guesses. `/api/auth/reset-password` and `/api/auth/accept-invite` are capped at 5 a minute.
      - A failure audit row holds an error class (SQLSTATE or the error's name), never the DB message. An email UNIQUE race returns 409.
      - The snippet backfill saves its cursor in its `kv_config` flag, so the page cap never restarts it.
      - The archive migration is 0263.
- Approvals (`lib/mcp-approvals.ts`): `pending_approvals` (read) lists what waits for this person — time adjustments, POs to confirm, leave, worker penalties, service-case requests, payment vouchers to check / approve — only the kinds their permissions decide. `approve` / `reject {kind, id}` (or `{path}` of any approve / reject route), `approve_time_adjustment {id, approved_minutes?}` (fewer minutes than asked, never more → `approvedHours`), `reject_time_adjustment {id, reason}`, `propose_public_holiday_add {date | dates}`.
- Switches (kv_config, default OFF): main "Allow AI actions" → `mcp_module_<module>` → for high tier also `mcp_module_high_<module>`. Admin: Settings → AI Connector → "AI changes by module".
- Tools: `propose_change {method, path, body}` and the named ones (`lib/mcp-change-wrappers.ts`): production dates, SO dates (lists the POs that move), draft SO, SO confirm, customer price, SO line prices (reason required), service case fields + status, PO supplier date, draft DO. Propose reads the record as the person (a record they cannot read cannot be changed) and shows each field before -> after; writes nothing.
- Confirm (`lib/mcp-change.ts runChange`): switches again → the record unchanged since the proposal (409 otherwise) → body fence → the person's permission → one armed in-process call per request (`<cid>`, `<cid>.1`…) → read again → one audit row per document (before, after, via ai-connector, confirmationId). High tier: confirm_action does not write. The change waits (`mcp_pending_actions.awaiting_since`, self-applied, 60 minutes) for the person's own Approve in Hookka — Settings → AI Connector → "AI changes waiting for your approval" (`/api/mcp-admin/me/approvals`, their normal session; an MCP token is refused there and the catalog never reaches it). Approve runs the same `runChange` (switches, 409, fence, permission, audit); Reject drops it. The old second code (`second_code`) is no longer used.
- Audit source: any write made with an MCP token is logged with source `ai-connector` (`audit.ts viaConnector`). Service-case PUT / status and customer price POST now journal field diffs (`entity-audit-routes.ts`).
- Not used: `/api/production-orders/bulk-patch` (it re-calls PATCH over the network with the caller's token, which the fence refuses); bulk dates are sequential PATCHes.
- **Coverage gaps (owner brief 2026-12-16, after #1768's read gates):**
  - *Body schema:* an override may carry `body {key: type}` (string, number, integer, boolean, ymd, ym, array, string[], object, json, or a list of allowed values). The generator makes its keys the route's only keys and copies the types (`bodyTypes`); `changeRequestAllowed` refuses a wrong type (`lib/mcp-body-schema.ts`). Lifecycle routes take `action` "void" | "unvoid" only, never "delete". A status / action value that deletes or hides (delete, deleted, remove, purge, trash, hide, archive …) is refused on every route.
  - *Before-read from a list:* `beforePath` + `beforePick {field: ":param"}` reads the person's own list and picks the row; a record not on that list (another company's, or not theirs) is refused at propose. `subjectKeys` lets a route take an identity key that names the subject, not the actor (KPI rating / survey / link `userId`). `noBody` marks a route that reads no body.
  - *Opened (high unless noted):* fund-transfer / OR / other-party / PV / supplier-payment / journal / payment lifecycle (void / unvoid), OR create and restate (lines read back from the receipts list), PV confirm-bank, section maps, cash-flow inputs, payment restate, consignment-note edit, edit-lock overrides, DO customer notice (high: it goes to the customer), employee advances, payroll hour deductions, payslip generation, salary history, KPI rules / rating / survey / assignees, org-chart reporting, organisations (high: legal and tax details), announcements (high: a broadcast), meeting rooms create and guest links (high), working hours (high), fabric price tiers (high); normal: production folders, scan-complete, lead times, WIP minutes, QC skip / generate, forecasts, fabric tracking, raw material create, party aliases, maintenance config, notifications read, board notes, scan sample confirm, IT Support ticket / reply / confirm. Worker penalty revoke is high: it puts the penalty back to DRAFT and keeps every line (`NOT_A_DELETE`, generator and run time).
  - *Never, with the reason:* admin backfills / fixes and PO-number resync (repair scripts), agents gate / phase / config decide (automation control), datagrid layouts (screen layout), presence, sheets-sync backfill, report email recipients (company reports to a new address), product / raw-material spreadsheet imports, master BOM template replace-all, meeting room PATCH (replaces closures, no read-back), production-order bulk-patch (re-sends each patch outside the fence), cash-position tick, AP exclude and bank-reco finalize stay never (the same route deletes its marker row on untick / un-exclude / reopen), supplier-payment restate (no line read-back).
  - *Reads:* `/api/agents`, `/api/cnc-cut-list`, `/api/cs-agent`, `/api/delivery-agent`, `/api/dashboard/prototype`, `/api/it-support` (the person's own tickets), `/api/mail-center` (sign-in links masked), `/api/mdm`, `/api/ocr-accuracy`, `/api/party-aliases`, `/api/rd-team-members`, `/api/scan-po`, `/api/scan-queue`, `/api/maintenance-config` are readable behind a module read (`mcp-access.ts`); every blocked prefix has a stated reason (`MCP_BLOCKED_REASONS`). Reads go through the app's routes, so #1768's read gates apply.
  - *Files behind a module route (`lib/mcp-route-files.ts`):* erp_get of a meeting, an outbox email or an IT Support ticket adds `filesForGetFile`; `get_file` reads that record first, the file must be on it, then the module's download route runs as the person.

## 3h. Wrong-answer reports + call-log fields (phase 2, owner 2026-12-16)

- `report_wrong_answer {question, call_id?, metric_id?, mcp_value, staff_value, note?}` (`lib/mcp-wrong-answer.ts`): staff use it when a number they can see in the ERP disagrees with the AI's number. Read tier, no confirm, always listed; it changes no ERP data.
- It files ONE IT Hub ticket (`POST /api/v1/sys/tickets`) with the same `IT_HUB_URL` / `IT_HUB_API_KEY` and `X-Reporter-Id` (the ERP user id) as IT Support (`routes/it-support.ts`), plus `X-Person-*`. Body: type bug, priority medium, `source_kind=mcp_error`, `idempotency_key` = sha256(call_id or question | metric_id | person | Malaysia day), `meta` {system HK, question, call_id, mcp_version, metric_id, metric_definition (glossary term or alias, else null, until the metric registry lands), mcp_value, staff_value}. Defaults are the `WRONG_ANSWER` constant.
- Local record `mcp_feedback` (self-applied in `ensureMcpTables`). The row is inserted `pending` BEFORE counting, so concurrent calls cannot pass the limit together; then `filed`, `refused` (over the limit), `hub_not_configured`, `hub_failed` (network, 5xx, 429: "try again later") or `hub_rejected` (any other 4xx: the hub's own message, no retry advice). All of the person's `filed` and `pending` rows of the last 24 hours count toward the 20 a day, the new row included, with no ordering: concurrent calls always see each other, so the limit is never exceeded (near the limit one extra call may be refused). A `pending` row left by a cancelled request holds its place for the 24 hours. Failed, rejected, refused and not-configured rows never count, so a hub failure never locks a person out. The same report twice a day returns the ticket already filed. No hub key: "IT must set the hub key", and the attempt is logged.
- Text sent to the hub has no NUL or other C0 control character (tab and newline stay), no lone surrogate, and is cut by code point (question 300, values 120). Values keep only number formatting (digits, `,` `.` `-`, RM / MYR / $, %, pcs / kg / m / days / hrs). Everywhere, phones (leading 0 or +60 with spaces or dashes, or 60 + 9-10 digits with none), runs of 8+ digits not grouped by commas, passports (letter + 7-8 digits), IC numbers, emails and tokens are replaced.
- `mcp_calls` gains `question_redacted` (the tool's own question / query / text argument, secrets AND values scrubbed, at most 300 code points), `metric_ids` (JSON text), `error_class` and `client_version` (User-Agent). The DDL goes through `runSelfApply`, which reads the catalog first, so a warm database runs no `ALTER` (BUG-2026-11-21: an `ALTER ... IF NOT EXISTS` still takes an ACCESS EXCLUSIVE lock).
- The proactive tick clears, after 180 days (`QUESTION_RETENTION_DAYS`), `mcp_calls.question_redacted` and `mcp_feedback.question_redacted` / `mcp_value` / `staff_value`, in bounded batches over partial indexes of rows that still hold text (cleared rows are never rescanned). No row is deleted.
- `explain_error` with no match offers `report_wrong_answer`.
- Tests: `tests/mcp-wrong-answer.test.mjs` (fake hub, concurrency, 4xx handling, control characters and code-point cuts, redaction cases, warm/cold self-apply, the purge).

## 3i. Approval delegation — "Away? Let someone approve for you" (PR C, owner 2026-12-17)

> **Last verified: 2026-12-17** against `src/api/lib/mcp-delegation.ts`, `src/api/routes/mcp-admin.ts` (`/me/delegation*`, `/me/delegated/:id/:decision`), `src/pages/settings/AiDelegationPanel.tsx`.

- **Start:** a person picks one colleague (an active account of the same company), a last day at most 30 days ahead (the delegation ends at the end of that day, Malaysia time) and an optional note. One active delegation at a time. Tables: `mcp_approval_delegations` and `mcp_delegated_decisions`. Both are self-applied; `migrations-postgres/0266` is the record. Rows are never deleted.
- **While it is active:** the delegate sees the owner's waiting high-risk AI changes in their own Approvals tab, tagged "for &lt;owner&gt;" (desktop and /m), and can Approve or Reject them. The change runs in the delegate's own session.
- **Rules, checked again at decision time:**
  - the delegation is still active;
  - the change can be handed over (payroll / payslips / pay rules / penalties / advances / hour deductions, payment vouchers and salary/payroll-tier routes never can; a call that is not in the catalog never can);
  - the delegate holds the ERP permission of every call. This is checked before the owner's row is claimed, so a refusal leaves the change waiting.
- **Stop and expiry:** the owner's Stop takes effect at once, and an expired delegation stops working on its own.
- **No chains:** one hop only. Someone who is away themselves cannot be picked.
- **AI tokens** can never start, stop, list or decide a delegation.
- **Audit:** start and stop each write an audit row. Each decision writes an audit row and a decision row, both with the owner and the approver.
- **Approve all / Reject all** cover only the person's own changes.
- **What the delegate sees** goes through their own access (`viewForDelegate`). The owner's before-read and request body were taken with the owner's access, so:
  - if the delegate is blocked, or cannot read the module, they see only the title (RM amounts masked), the owner and the reason;
  - otherwise money, cost and salary values their role may not read show as "hidden (no access)", and the free-text lines and notes are left out.
- **Super Admin "Everyone" view** (`lib/mcp-approval-oversight.ts`) shows every person's AI changes from the last 7 days, with who decided them: the person, their stand-in, or the Super Admin who stopped one.
  - A Super Admin can **Stop** (reject) someone else's waiting change. It is audited with both people, and the owner gets an in-app notification.
  - A Super Admin can never approve someone else's change. The in-app Approve claims only the caller's own rows, and the delegated route needs an active delegation.
  - The bulk buttons are hidden in this view.
## 3i. Proactive alerts to the person responsible (PR D, 2026-12-17)

> **Last verified: 2026-12-25** (who each alert goes to) against `src/api/lib/mcp-alerts.ts` and `src/api/lib/mcp-alerts-store.ts`.

Code: `src/api/lib/mcp-alerts.ts` (rules, pure), `src/api/lib/mcp-alerts-store.ts` (tables, read-only loaders, delivery), `src/api/routes/mcp-alerts.ts`; UI `src/pages/settings/AiConnectorAlerts.tsx` (AI permissions › Alerts, Connect › My alerts). Tests `tests/mcp-alerts.test.mjs`.

- Types (Super Admin switch each, `kv_config['mcp_alert_types']`, default OFF): SO overdue → customer's salesperson, else (none named) the SALES role, or OFFICE when the named salesperson is switched off (Sales cannot open another salesperson's customer); PO late from supplier → the PO's creator (audit trail), else PROCUREMENT; stock below minimum → PROCUREMENT; invoices unpaid 30+ days → salesperson + FINANCE; service case past stage target → case owner, else the QA role. A desk is the active people of that role in the same company. Each person can opt out (`mcp_alert_prefs`).
- `POST /api/internal/mcp-alerts/run` (CRON_SECRET) on every heartbeat; works once per Malaysia day from 08:00 (`mcp_alert_runs` claim). Delivery = in-app notifications only, never email / WhatsApp.
- Dedupe per person + item on `type|id|status` (`mcp_alert_sent`); 10 per person per day. Scoped as the person: same org only, module read, customer scope, money via `makeRedactor`.
- `my_alerts` MCP tool (read-only): the person's alerts live, narrowed to their org in SQL.
## 3k. Weekly AI report (PR F, owner 2026-12-17)

> **Last verified: 2026-12-17** against `src/api/lib/mcp-weekly-report.ts`, `src/api/worker.ts` (`/api/internal/mcp-weekly-report`), `.github/workflows/mcp-weekly-report.yml` and `src/pages/settings/AiWeeklyReportCard.tsx`.

- **When:** every Monday at 09:00 Malaysia time, the workflow runs the golden exam (`tests/mcp-exam.test.mjs`) and lists the AI-connector PRs merged that week.
- **How:** the workflow POSTs both to `/api/internal/mcp-weekly-report`, using the existing `CRON_SECRET` (no new secret). curl reads the `x-cron-secret` header from stdin (`--header @-`), so the secret is never on its argv.
- **What the server adds:** the questions asked (`mcp_calls`, without leak-check runs or rate-limited calls), the wrong answers reported (`mcp_feedback`) and the top unanswered topics (no guide found), by tool with a count only.
- **Report:** a short Chinese report for the last full Monday–Sunday week, stored in `mcp_weekly_reports`. It is self-applied, and `migrations-postgres/0267` is the record.
  - One row per week; a re-run keeps the first one. Rows are never deleted.
  - A missed week can be filled later: run the workflow by hand with the optional `week` input, that week's Monday (`YYYY-MM-DD`, Malaysia time). The server re-checks it: a real Monday of a week that is already over, else 422 and nothing stored. The fixes are the PRs merged that week; the exam is measured on today's `main`, since a past score cannot be re-run.
  - Rows are kept for good, so no question text is stored: unanswered topics are the tool plus a count, and a reported wrong answer is the person, the metric or kind, and the ticket. The questions themselves stay in the call log and feedback tables, which clear them on their own schedule.
  - A measured exam score is required. If the exam fails or gives no score, the workflow stops before the POST and fails, and the server refuses a body without a score (422). Nothing is stored for that week, so a later run, scheduled or manual, can fill it.
- **Who sees it:** Settings › AI Connector › Activity › Wrong answers › "Open last report" (`GET /api/mcp-admin/me/weekly-report`, never an AI token).
  - Super Admin reads the full text, including names, the reported metric or kind and tickets, the fix PRs and the unanswered topics by tool.
  - Everyone else reads counts only.
- **Nothing is sent outside the company:** no email, no WhatsApp.

## 4. OAuth (what Claude / ChatGPT need)

- `/.well-known/oauth-protected-resource[/api/mcp]` and
  `/.well-known/oauth-authorization-server` (Pages Functions under `functions/.well-known/`).
- `POST /api/mcp/oauth/register` — dynamic client registration (public clients, PKCE).
- `GET /api/mcp/oauth/authorize` — uses the normal ERP login (redirects to `/login?next=…`),
  checks `ai-connector`, shows a consent page ("<client> will be able to READ Hookka ERP as
  <you>"), double-submit CSRF on Allow.
- `POST /api/mcp/oauth/token` — `authorization_code` (S256 PKCE) and rotating
  `refresh_token`. Access token `hkmcp_…` 24 h; refresh 90 days. Only SHA-256 hashes stored.
- Tables (runtime self-apply, snake_case): `mcp_oauth_clients`, `mcp_oauth_codes`,
  `mcp_tokens`, `mcp_calls`.

## 5. Admin + staff UI

`Settings › AI Connector` (`/settings/ai-connector`):
- the connector URL to copy + step-by-step "how to connect" for Claude and ChatGPT;
- admin: who is connected, which app, connected on, last used, calls; recent questions;
  Disconnect (one / all of a person);
- everyone else: their own connections + Disconnect.

Layout since 2026-12-16 (owner: "the switches are confusing"; UI, text and links
only — what each switch does is unchanged):
- top of the page, for **every** signed-in person: "AI changes waiting for your
  approval" (anchor `#ai-approvals`), with an empty state that says what it is
  for. confirm_action's answer for a high-risk change now carries the direct link
  `<origin>/settings/ai-connector#ai-approvals` and the sentence "Open this link
  and press Approve; nothing changes until you do." (`awaitingApprovalText`). It waits three hours (`APPROVAL_TTL_MS`, owner 2026-12-27; it was one hour); a record somebody changed meanwhile is still refused.
- top bar: "N AI changes waiting for your approval" badge (hidden at 0), linking
  there; it polls `GET /api/mcp-admin/me/approvals/count` once a minute (own
  session only, never an AI token). The AI Connector menu link is always shown.
- (Superseded by the redesign below: main switch, AI changes by module and
  Built-in actions are now the AI permissions tab.)

Redesign 2026-12-16 (owner approved Claude Design `Main.dc.html` / `Phone.dc.html`;
PR A of A–F):
- header chips: "AI changes on" / "Read-only" and "N of M modules can change"
  (staff: "You can change: …" from `/me` `myChangeModules` — modules switched on
  where the person's own permission passes at least one route).
- tabs (hash-linked): **Approvals** `#ai-approvals` (count bubble) · **AI
  permissions** `#ai-permissions` (Super Admin only) · **Connect** `#ai-connect`
  · **Activity** `#ai-activity`. On a phone `#ai-approvals` and the top-bar badge
  open `/m/ai-approvals` instead; the phone header shows a shield with the count.
- Approvals: per row tag (HIGH-RISK / NORMAL), module · age · time left, title,
  before → after (`/me/approvals` `pairs`, from the stored before-read), a
  collapsed "Exactly what runs", Reject / Approve. Filter Waiting (default) /
  Done / Rejected / Expired. **Approve all (n)** / **Reject all** only on Waiting
  with more than one row, each behind an inline confirm that says how many and how
  many are high-risk: `POST /api/mcp-admin/me/approvals/bulk {action, ids ≤ 50}`
  (AI token → 403; only the caller's own waiting rows, others → per-row 404; each
  row runs the single Approve path — claim, stale re-read (409), run, audit — one
  after another; the result of every row is returned and shown).
- Several at once (owner 2026-12-27): every list has ticks (on a phone after "Select") and one bar of actions, asked
  once with how many and what changes. Modules (also "Select all shown" of a search) go to Off / Normal / + High-risk
  in one `/admin/switches` call; `POST /admin/requests/decide {ids, decision}`, `POST /admin/access/remove {userIds}`,
  `/admin/revoke` and `/me/revoke` `{tokenIds}`: ≤ 200, all or none, one audit entry each (`lib/mcp-people-lists.ts`).
  Everyone › Waiting: Stop; Done and Expired: Retry, for rows that offer it. Rejected has no Retry, so no ticks.
- AI permissions: presets Read-only (all Off) / Everyday (all Normal) / Full
  access (High where the module has high-risk; asks first), with "Current" or
  "Custom"; Everyday and Full also switch the main switch on, Read-only leaves it.
  Main switch as before; the list dims while it is off. Per module Off / Normal /
  + High-risk (= the existing pair; High implies Normal); per group All off / All
  Normal / All + High-risk; search and "Only modules that are on". The built-in
  actions are rows of the list: PO approve (`po_approval`) has no switch of its
  own any more — `writeActionSwitch` derives it from Purchase Orders normal +
  High-risk (the old `mcp_action_po_approval` row is ignored; the legacy
  `/admin/write-actions` po_approval sets those two module switches), so the
  AI can never approve POs while Purchasing shows Off; "Notes & tags" = `mcp_action_note`; group
  "Email & meetings" = Mail Center replies (`mcp_action_mail_reply`) and
  **Meetings & email** (`mcp_action_meetings_email`, NEW, **default ON**:
  `propose_meeting` / `propose_email` need it and the main switch). One call:
  `POST /api/mcp-admin/admin/switches` (Super Admin; `{preset}` or `{switches:
  [{module, normal, high}]}` ≤ 200) → `lib/mcp-switch-plan.ts applySwitchList`
  writes only what changes in ONE `db.batch` (one transaction), with one audit
  row per changed switch (`ai-connector`, `switch:<key>`) in the same batch.
  `/admin/overview` returns `plan` (rows, preset, main). The old single-switch
  endpoints stay.
- Connect: URL + Copy, how to connect, my connected apps, request access, morning
  brief; Super Admin: Access requests (approve / reject / turn on), Connected
  people (Disconnect) and Allowed to connect (Remove).
- Activity: **AI changes** (what the AI looked up and did; own rows, Super Admin
  everyone's with a Person filter), **Wrong answers** (`GET
  /api/mcp-admin/me/wrong-answers`: own; Super Admin everyone's; AI token 403),
  **Usage & checks** (Super Admin: stats cards, speed, leak check, questions with
  no guide).
- The approval link in confirm_action's answer is built from `APP_URL` (else the
  request origin); `waitingApprovalCount` is one `SELECT COUNT(*)`.

Undo by reversal (owner 2026-12-16, PR B; `lib/mcp-undo.ts`):
- every AI change that ran (confirm_action or the in-app Approve) gets a row in
  `mcp_ai_changes` (self-applied): who, when, title, tier and — when it can be
  put back — its plan: the route and each field's value before (the stored
  before-read) and after (read back right after the change).
- put back automatically only: ONE PUT / PATCH of ONE existing record with a
  read-back, plain top-level fields with a known before value. A create, several
  steps, lines / lists, access changes, a field the route may not clear, or no
  read-back → "Can't undo automatically" with the reason (do it in the ERP).
- Activity › AI changes lists the last 30 days (`GET /api/mcp-admin/me/ai-changes`:
  own rows; Super Admin everyone's or `?userId=`), each with Undo or its state:
  "Undo window passed" (7 days), "Undo waiting for your Approve", "Undone",
  "Undo of an earlier change".
- `POST /api/mcp-admin/me/ai-changes/:id/undo` (session only; AI token 403): the
  person who made it or a Super Admin, within 7 days → the main switch and the
  module switch for the HIGHER of the original's tier and the reverse's own
  tier (`gateTier`; putting CANCELLED / VOID / isActive false / a money field
  back is high even when the original was normal) → the person's own permission for the
  route → the record read now must still hold what the AI set (else 409 stale) →
  ONE reverse change, tier high, stored already waiting (`token_id = "in-app"`,
  so no AI token can confirm it) in the caller's Approvals; audit
  `undo-requested`. It runs only on their Approve (approveInApp → runChange:
  stale re-read, fence, permission, its own audit row) and then marks the
  original "Undone". Nothing is deleted; the original and its audit row stay.
- every change (not only undo), at confirm and at Approve, is gated on
  `switchTierOf`: the stored tier and the tier of each call worked out again
  from the body actually sent — whichever is higher.

Bulk changes with preview (owner 2026-12-16, PR E; `lib/mcp-bulk.ts`):
- MCP tool `propose_bulk_change {title?, changes: [{method, path, body}] ≤ 200}`
  (offered like propose_change: main switch + any module on). Each row is built
  and checked exactly like propose_change (catalog, never-delete, fence, lines
  rules, read as the person); existing records only (no creates), one row per
  record; each row needs its module switch for its own tier (at propose, at
  confirm and when it runs) and the person's permission for its route.
- The whole proposal is ALWAYS high: confirm_action never runs it; it waits for
  the person's Approve. The approval card lists every row before -> after
  (scrollable table) with **Download Excel** (`src/lib/ai-approvals-excel.ts`,
  xlsx loaded on click).
- On Approve each row runs on its own through runChange (`<id>.r<n>`): its own
  stale re-read (a changed row is skipped, the rest still run), switch, fence,
  permission, write and audit row. Per row in `mcp_bulk_row_results`
  (self-applied; a new name — an older canary table `mcp_bulk_results` had
  another shape) → `/me/approvals` `rowResults`; status 200 all / 207 some /
  409 none. Each row that ran is its own entry in Activity › AI changes, with
  its own Undo.
- Review 2026-12-17:
  - One row per **document**, not per path (the record's read-back path and
    module + id: `/x/so-1/dates` and `/x/so-1` are the same record).
  - **Daily cap:** a bulk counts `ceil(rows / 10)` actions against
    `ACTIONS_PER_DAY` (500 for everyone since 2026-12-22, was 200, before that 30; a bulk change holds up to 500 rows): a 200-row bulk is 20. Stored as
    `mcp_pending_actions.weight` (set at propose; `confirmedSince` counts each
    used row `weight` times); an Approve over the cap is refused (429) and the
    change keeps waiting.
  - **Runs in parts, can be continued** (owner 2026-12-22; before that a bulk ran
    in one request and was cut off part way). A part runs about `BULK_SLICE_MS`
    (18 s), then answers `more` and the page asks for the next
    (`POST /me/approvals/:id/continue`, owner only, never an AI token). The same
    route is the **Continue** button on one that stopped. It is the same approval:
    no second claim, not counted again. A stand-in's Approve runs to the end.
  - **Retry** (`POST /me/approvals/:id/retry`, `lib/mcp-retry.ts`) on an expired or
    failed change makes a NEW change, read and checked again, waiting for a new
    Approve. Its body is kept 7 days for this (rejected and done ones are blanked
    at once). Refused for an Undo, for a multi-step change that partly ran, and
    when a whole list changed in the ERP meanwhile.
    A row that started with no result saved (its request was cut off) is read
    again by Retry: already holding the new values = marked done; otherwise it
    goes into the new change, its before read fresh (owner 2026-12-22).
  - The approvals list shows a price per seat height (`{"24": 210000}` in sen) as `24" RM 2,100.00` on price fields.
  - A row gets a
    "started" mark BEFORE it runs and its result right after; if either cannot
    be written the batch stops there (500, nothing after it runs). A row with a
    started mark is never run again; started with no result = **uncertain**.
  - An approved bulk with no finish shows "running"; after `BULK_STALL_MS`
    (5 min) with no row activity it shows **interrupted**: rows that ran,
    uncertain rows, rows that did not run. "Propose the remaining rows again"
    (`POST /me/approvals/:id/repropose-remaining`, owner only, never an AI
    token, audited `bulk-reproposed`) builds a NEW bulk proposal of the
    not-run rows only, checked again as the person, waiting for a new Approve;
    each of those rows is claimed in the old batch first (so it can never run
    there), then the old one is closed (status 0, "interrupted"). Uncertain
    rows are never proposed again or re-run: check them in the ERP.

### Most used changes, opened 2026-12-22 (from the 90-day change log)

Preview tests found that the most used changes were refused. Now open, each
without the part that deletes (`tests/mcp-top-used-actions.test.mjs`):

- **Job card** (`PATCH /api/production-orders/:id` with `jobCardId`): Sent tick,
  due date, rack, people, minutes. Many cards of one order may go in one bulk.
  Completing a card stays with `propose_job_card_complete`.
- **Delivery order**: other fields without sending every line (`omitKeeps`).
- **Raw material** details; its code, group, unit, balance and hiding stay in the ERP.
- **Daily cash tick** and **bank month close**; untick and re-open delete a row, so they stay in the ERP.
- **Supplier payment edit**: every invoice line there now must be sent.
- **BOM template** (`GET /api/bom/templates/:id` is its read-back): minutes, materials, new lines; none may be dropped.
  Its ids carry brackets (`bom-tpl-1003-(K)`), so the path check takes `(` and `)` inside a segment; `%28` stays refused.
- An **empty list** in an edit is refused when it would clear stored lines, or when what is there cannot be read.
- A list edit shows **what changed inside it**, one line per value (`lib/mcp-list-diff.ts`); the exact body stays under "Exactly what runs".
- **Month-end stock take**, **outsource piece rates** (`upsertLists`: an entry not sent stays; 0 is refused), **stock count**, draft **payment voucher** edit.
- `ids` / `reason` / `notes` of planning and delivery proposals, hold / cancel, MDM dismiss.

Still closed: every delete, sign-in and PINs, customer notices, uploads other
than `propose_attachment`.

### Before values (2026-12-22)

Every edit should show what the record holds now. 27 edits that had no read-back now have one:
new one-record reads (`GET /:id`: customer products, attendance, working hours, leaves, sales leads),
a list read picked by id (departments, sofa combos, vouchers, bills, mail addresses and labels, ...),
or by a field the body names (`beforePick` `{code}`: chart of accounts, lorries, leaves, wip times).
A sales lead edit no longer clears the fields it does not send. The approvals list names fields in words
and shows a working bar while a decision runs; a second click is not sent.

The last edits read their record too (2026-12-22): fixed assets (list pick), CRM contacts, company valuation,
KPI rules / ratings / assignees, organisations (active org), board notes, stock-count unit factors; small GET
routes were added where none existed. KPI assignees are a valueList. Still none (3, by design): `PUT /api/bom/templates`
(a whole-list import), `PATCH /api/meetings/links/:id` (the booking hub is outside the ERP), `PUT /api/notifications`
(marks your own notifications read).

A setting with no record id in its path (valuation, board notes by month, unit factors, by-month settings) is read too:
`readFields` skipped every doc with an empty id, so these showed "(not shown to you)" (seen on production 2026-12-22).
If such a read fails the change is offered without its before value, never refused for that alone; a record that
cannot be read is still refused. `GET /api/accounting/stock-take` takes `?ym` (it returned every month).

An upsert list (stock-take rows, outsource rates) is compared on its key (`required[0]`: itemGroup, itemCode), only
the rows sent: a production preview listed the other 13 groups as "(removed)" though the ERP keeps them.

23 more read their record: `beforePath` may carry `{key}` from the body (`?ym={ym}`, `?providerId={providerId}`),
and `beforeFields` names where a body field sits in the read (`sources[accountCode={accountCode}].limitSen`).
Still none (12): fixed assets, BOM templates bulk, CRM contacts, company valuation, KPI assignees / ratings / rules,
meeting links, notifications, organisations, board notes, stock-count unit factors.

`valueLists`: list fields that are one value replaced whole (a sofa combo's size groups, a worker's departments,
an announcement's audience, a meeting's people, a packing list's DOs). Regrouping or removing an entry was refused
as a "dropped line" once these edits had a read-back (owner 2026-12-22, 17 sofa combos).

Job cards: the AI may set a completion (date + PIC, COMPLETED) or take it off (null + WAITING), as the production page
does, in bulk too; high, with the WIP stock effect in the summary. A customer price shows the price in force today.

## 6. Phases

1. **v1 (this branch):** server, OAuth, tools, logging, admin page, how-to. Verify end to end
   on prod with a real client before telling staff.
2. **v1.1:** richer catalog descriptions per module from what staff actually ask (read
   `mcp_calls`).
3. **Later, only if the owner asks:** any write tool (each one separately approved). The
   first two — meeting and email, with confirmation — were approved 2026-11-26 (§3b).

## 6b. Leak check (before any staff use)

`POST /api/mcp-admin/admin/leak-check` (Super Admin; `src/api/lib/mcp-leak-check.ts`, card on the AI Connector page): runs `tools/call erp_get` through the real `/api/mcp` as a chosen APPROVED staff account over every GET list endpoint of every readable module (side-effect-looking GETs skipped), 20 per request, 4 at a time, with a token issued for the run and revoked after. Reports only outcomes and field NAMES: opened / refused, the families hidden, and money / people keys still present (flagged unless the module is a money document). Never values.

## 7. Known limits / decisions

- A client's chat text stays on the AI vendor's side; we log only the ERP calls it made.
- Response size is trimmed (~60 KB per call); the model is told to narrow with query params.
- Binary endpoints (PDF / files) return a note, not bytes.
