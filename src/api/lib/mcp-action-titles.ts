// The first line of an AI card, written by hand for every action Claude / ChatGPT may prepare.
// Words come from the button and screen that do the same thing. A new action needs one line here
// (tests/mcp-plain-words.test.mjs fails until it has one).
//
// Writing a line:
// - `{who}` is the record's number or name. It can be empty (a new record), so put the words that
//   only make sense with it inside [ ], as in "Add a delivery hub[ for {who}]".
// - No full stop, no code words. A function is used when one address does different things.

type Obj = Record<string, unknown>;
type Title = string | ((sent: Obj, before: Obj | null, path: string) => string);

const BANK = "Bank reconciliation: ";

/** void / unvoid / delete, sent as `action` to a document's own address. */
const voidOrBack = (what: string): Title => (sent) =>
  sent.action === "unvoid" ? `Bring back voided ${what} {who}` : sent.action === "delete" ? `Delete ${what} {who}` : `Void ${what} {who}`;

const approvalStep = (action: unknown, what: string): string =>
  action === "prepare" ? `Send ${what} for checking`
  : action === "check" ? `Mark ${what} as checked`
  : action === "approve" ? `Approve ${what}`
  : action === "reject" ? `Reject ${what}`
  : action === "withdraw" ? `Withdraw ${what} from approval`
  : `Move ${what} along its approval`;

const leaveDecision: Title = (sent) =>
  sent.status === "APPROVED" ? "Approve leave[ for {who}]"
  : sent.status === "REJECTED" ? "Reject leave[ for {who}]"
  : "Change a leave record[ for {who}]";

const monthStatus = (what: string): Title => (sent) =>
  sent.status === "APPROVED" ? `Approve the month's ${what}`
  : sent.status === "PAID" ? `Mark the month's ${what} as paid`
  : sent.status === "DRAFT" ? `Put the month's ${what} back to draft`
  : `Change the status of the month's ${what}`;

const productionOrderChange: Title = (sent) => {
  if (!sent.jobCardId) return "Change production order {who}";
  if ("completedDate" in sent) return sent.completedDate ? "Complete job card {who}" : "Undo the completion of job card {who}";
  if ("distributedAt" in sent) return sent.distributedAt ? "Mark job card {who} as sent out to the floor" : "Untick the sent mark on job card {who}";
  if ("dueDate" in sent) return "Change the due date of job card {who}";
  if ("rackingNumber" in sent) return "Change the rack number of job card {who}";
  return "Change job card {who}";
};

const newLeadTimes = "Change the production lead times";
const recalcDue = "Work out all job card due dates again from the lead times";
const scheduleRun = "Work out the production schedule from the lead times";
const autoSchedule: Title = (sent) =>
  sent.autoScheduleEnabled === false ? "Switch automatic production scheduling off" : "Switch automatic production scheduling on";

/** A repair job that only counts unless it is sent with apply. */
const fixOnApply = (fix: string, check: string): Title => (sent) => (sent.apply === true ? `IT job: ${fix}` : `IT job: ${check} (nothing changes)`);

export const ACTION_TITLES: Record<string, Title> = {
  // Accounting
  "POST /api/accounting/bank-reco/automatch": `${BANK}match bank lines automatically`,
  "POST /api/accounting/bank-reco/book-line": `${BANK}record a bank line in the accounts and match it`,
  "POST /api/accounting/bank-reco/finalize": (sent) => (sent.reopen ? `${BANK}re-open a finalised month` : `${BANK}finalise the month`),
  "POST /api/accounting/bank-reco/ignore": (sent) => (sent.ignored === false ? `${BANK}stop ignoring a bank line` : `${BANK}ignore a bank line`),
  "POST /api/accounting/bank-reco/import": `${BANK}import a bank statement`,
  "POST /api/accounting/bank-reco/match": `${BANK}match a bank line to an entry`,
  "POST /api/accounting/bank-reco/match-group": `${BANK}match several bank lines to several entries`,
  "POST /api/accounting/bank-reco/match-split": `${BANK}match one bank line to several entries`,
  "PUT /api/accounting/bank-reco/strict-lock": (sent) => (sent.strict === false ? `${BANK}switch the strict month lock off` : `${BANK}switch the strict month lock on`),
  "PUT /api/accounting/bs/section-map": "Change which balance sheet section each account sits in",
  "POST /api/accounting/cash-position/planned": "Add a planned payment to the cash position",
  "POST /api/accounting/cash-position/planned/:id/paid": (sent) => (sent.paid === false ? "Mark planned payment {who} as not paid" : "Mark planned payment {who} as paid"),
  "POST /api/accounting/cash-position/tick": (sent) => (sent.cleared === false ? "Cash position: untick a payment as not yet seen in the bank" : "Cash position: tick a payment as seen in the bank"),
  "PUT /api/accounting/cashflow-forecast-inputs": "Change the figures typed into the cash flow forecast",
  "PUT /api/accounting/cashflow/map": "Change which cash flow line each account goes to",
  "POST /api/accounting/coa": "Add an account to the chart of accounts",
  "PUT /api/accounting/coa": "Change an account in the chart of accounts",
  "POST /api/accounting/coa/rename": "Change an account's code or name",
  "POST /api/accounting/contra": "Contra what a customer owes against what we owe them",
  "PUT /api/accounting/doc-number-prefixes": "Change the document numbering letters",
  "PUT /api/accounting/fg-valuation-mode": "Change how finished goods stock is valued",
  "POST /api/accounting/fiscal-years/close": "Close the financial year",
  "POST /api/accounting/fiscal-years/reopen": "Re-open a closed financial year",
  "PUT /api/accounting/fiscal-years/year-end": "Change the financial year end",
  "POST /api/accounting/fixed-assets": "Add a fixed asset",
  "PUT /api/accounting/fixed-assets/:id": (sent) =>
    sent.dispose ? "Dispose of fixed asset {who}" : sent.restore ? "Restore disposed fixed asset {who}" : "Change fixed asset {who}",
  "POST /api/accounting/fixed-assets/depreciation-run": "Run depreciation for the month",
  "PUT /api/accounting/forecast": "Change the forecast figures",
  "POST /api/accounting/fund-transfers": "Record a fund transfer between bank accounts",
  "PUT /api/accounting/fund-transfers/:no/description": "Change the description of fund transfer {who}",
  "POST /api/accounting/fund-transfers/:no/lifecycle": voidOrBack("fund transfer"),
  "POST /api/accounting/journals": "Add a journal entry",
  "PUT /api/accounting/journals/:id": "Change journal entry {who}",
  "POST /api/accounting/journals/:id/lifecycle": voidOrBack("journal entry"),
  "PUT /api/accounting/labor/map": "Change which account each department's labour cost goes to",
  "POST /api/accounting/labor/post": "Post the month's labour cost to the accounts",
  "POST /api/accounting/labor/unpost": "Take the month's labour cost back out of the accounts",
  "POST /api/accounting/landed-cost": "Add freight, duty or other landed cost to received goods",
  "PUT /api/accounting/material-opening-stock": "Change the opening stock of materials",
  "POST /api/accounting/official-receipts": "Add an official receipt",
  "POST /api/accounting/official-receipts/:id/lifecycle": voidOrBack("official receipt"),
  "POST /api/accounting/official-receipts/:id/restate": "Correct official receipt {who}",
  "POST /api/accounting/opening-balance/ap": "Add an opening supplier invoice we still owe",
  "POST /api/accounting/opening-balance/ar": "Add an opening customer invoice still owed to us",
  "POST /api/accounting/opening-balance/ar-include": (sent) =>
    sent.isOpening === false ? "Stop counting invoice {who} in the opening balance" : "Count invoice {who} in the opening balance",
  "PUT /api/accounting/opening-balance/pnl-prior-cum": "Change the profit and loss totals brought forward",
  "POST /api/accounting/opening-balance/post": "Post the opening balance to the accounts",
  "PUT /api/accounting/opening-date": "Change the accounts' opening date",
  "POST /api/accounting/other-parties": "Add another debtor or creditor",
  "PUT /api/accounting/other-parties/:id": "Change other debtor or creditor {who}",
  "POST /api/accounting/other-party-bills": "Add a bill for another debtor or creditor",
  "PUT /api/accounting/other-party-bills/:billNo": "Change other party bill {who}",
  "POST /api/accounting/other-party-bills/:billNo/lifecycle": voidOrBack("other party bill"),
  "POST /api/accounting/other-party-bills/backfill-gl": "IT job: check other party bills not in the accounts (nothing changes)",
  "POST /api/accounting/other-party-payments": "Record a payment with another debtor or creditor",
  "POST /api/accounting/other-party-payments/:paymentNo/lifecycle": voidOrBack("other party payment"),
  "POST /api/accounting/other-party-payments/:paymentNo/restate": "Correct other party payment {who}",
  "POST /api/accounting/other-party-payments/:paymentNo/void": "Void other party payment {who}",
  "POST /api/accounting/payment-vouchers": "Prepare a payment voucher",
  "PUT /api/accounting/payment-vouchers/:id": "Change payment voucher {who}",
  "POST /api/accounting/payment-vouchers/:id/approval": (sent) => approvalStep(sent.action, "payment voucher {who}"),
  "POST /api/accounting/payment-vouchers/:id/confirm-bank": "Confirm the bank has paid voucher {who}",
  "POST /api/accounting/payment-vouchers/:id/lifecycle": voidOrBack("payment voucher"),
  "POST /api/accounting/payment-vouchers/:id/remind": "Send a reminder to the approver of voucher {who}",
  "POST /api/accounting/payment-vouchers/:id/restate": "Correct payment voucher {who}",
  "POST /api/accounting/payment-vouchers/:id/settle": "Settle payment voucher {who}",
  "POST /api/accounting/payment-vouchers/approval-batch": (sent) => approvalStep(sent.action, "several payment vouchers"),
  "PUT /api/accounting/pnl/section-map": "Change which cost or expense class each account sits in",
  "POST /api/accounting/purchase-credit-notes": "Add a supplier discount note",
  "PUT /api/accounting/purchase-credit-notes/:id": "Change supplier discount note {who}",
  "POST /api/accounting/purchase-credit-notes/:id/restate": "Correct supplier discount note {who}",
  "POST /api/accounting/purchase-credit-notes/:id/restore": "Bring back voided supplier discount note {who}",
  "POST /api/accounting/purchase-credit-notes/:id/void": "Void supplier discount note {who}",
  "PUT /api/accounting/rm-valuation-mode": "Change how raw material stock is valued",
  "PUT /api/accounting/stock-take": "Change the stock take figures used in the accounts",
  "POST /api/accounting/stock-take-item-alias-seed": "IT job: load the starting list of stock take item names",
  "POST /api/accounting/stock/close-post": "Post the month's closing stock to the accounts",
  "PUT /api/accounting/trade-finance/draw-bank-charge": "Change the bank charge on a trade finance drawing",
  "PUT /api/accounting/trade-finance/draw-due": "Change the due date of a trade finance drawing",
  "PUT /api/accounting/trade-finance/draw-interest": "Change the interest on a trade finance drawing",
  "POST /api/accounting/trade-finance/interest-account-repoint": "IT job: move old interest entries to the interest account",
  "PUT /api/accounting/trade-finance/line": "Change the limit or term of a trade finance line",
  "POST /api/accounting/trade-finance/setup": "Set up a trade finance account",
  "POST /api/accounting/year-close": "Close the accounts for the year",

  // IT jobs and agents
  "POST /api/admin/backfill-invoice-prices": "IT job: list invoices missing height charges (nothing changes)",
  "POST /api/admin/backfill-so-prices": "IT job: list sales orders missing height charges (nothing changes)",
  "POST /api/admin/ensure-perf-indexes": "IT job: add the database speed-up indexes",
  "POST /api/admin/health/db-fix-superking-2038": fixOnApply("correct the size of the CELENE 2038 super king products", "check CELENE 2038 super king sizes"),
  "POST /api/admin/health/db-size-code-backfill": fixOnApply("fill in missing size codes on sales order lines", "check SO lines with no size code"),
  "POST /api/agents/rollback-last-batch": "Undo the last approved batch of planning suggestions",

  // Announcements and attendance
  "POST /api/announcements": "Post an announcement",
  "POST /api/content-reports": "Report a message or a person to the management",
  "PATCH /api/announcements/:id": "Change announcement {who}",
  "POST /api/attendance": "Clock a worker in or out",
  "PUT /api/attendance/:id/times": "Correct the clock in and out times[ of {who}]",
  "POST /api/attendance/punch": "Record a clock punch for a worker",

  // BOM
  "POST /api/bom": "Add a BOM",
  "PUT /api/bom-master-templates/:id": "Change BOM master template {who}",
  "PUT /api/bom/:id": "Change BOM {who}",
  "POST /api/bom/audit-contamination": "Look up BOMs holding parts that do not belong (nothing is changed)",
  "POST /api/bom/resync-job-card-times": "IT job: reset job card times from the current production times",
  "POST /api/bom/templates": "Add a BOM template",
  "PUT /api/bom/templates": "Replace all BOM templates",
  "PUT /api/bom/templates/:id": "Change BOM template {who}",
  "POST /api/bom/templates/bulk-activate": "Activate several draft BOMs",
  "POST /api/bom/templates/bulk-process-edit": "Change a process on several BOMs at once",

  // Cash flow, CNC, consignment
  "POST /api/cash-flow": (sent) => (sent.action === "reconcile" ? "Reconcile a cash flow entry" : "Add a cash flow entry"),
  "POST /api/cn-packing-lists": "Create a consignment note packing list",
  "POST /api/cnc-cut-list/markers": "Add a fabric marker to the CNC cut list",
  "PATCH /api/cnc-cut-list/markers/:id": "Change fabric marker {who} on the CNC cut list",
  "POST /api/cnc-templates": "Add a CNC template",
  "PATCH /api/cnc-templates/:id": "Change CNC template {who}",
  "POST /api/cnc-templates/import": "Import CNC templates",
  "PUT /api/component-boms/:parentCode": "Change the parts that make up {who}",
  "PATCH /api/consignment-notes": "Change a consignment note[ {who}]",
  "POST /api/consignment-notes": "Create a consignment note",
  "PUT /api/consignment-notes/:id": "Change consignment note {who}",
  "POST /api/consignment-notes/:id/convert-to-invoice": "Make an invoice from consignment note {who}",
  "POST /api/consignment-notes/:id/return": "Record goods returned on consignment note {who}",
  "POST /api/consignment-orders": "Create a consignment order",
  "PUT /api/consignment-orders/:id": "Change consignment order {who}",
  "POST /api/consignment-orders/:id/cancel": "Cancel consignment order {who}",
  "POST /api/consignment-orders/:id/confirm": "Confirm consignment order {who}",
  "PATCH /api/consignment-orders/:id/hub": "Change the delivery hub of consignment order {who}",
  "POST /api/consignment-orders/:id/override-edit-lock": "Unlock consignment order {who} for editing",
  "POST /api/consignments": "Add a consignment record",
  "PUT /api/consignments/:id": "Change consignment record {who}",

  // Credit notes, customers
  "POST /api/credit-notes": "Add a credit note",
  "PUT /api/credit-notes/:id": (sent) =>
    sent.status === "APPROVED" || sent.status === "POSTED" ? "Issue credit note {who}" : "Change credit note {who}",
  "POST /api/credit-notes/:id/unpost": "Put credit note {who} back to draft",
  "POST /api/customer-crm/activities": "Add a follow-up note on a customer",
  "POST /api/customer-crm/contacts": "Add a customer contact person",
  "PUT /api/customer-crm/contacts/:id": "Change customer contact {who}",
  "PUT /api/customer-crm/onboarding": "Change a customer's set-up checklist",
  "POST /api/customer-maintenance/:customerId/copy-from-master": "Copy the standard options and surcharges to customer {who}",
  "POST /api/customer-products": "Add a product to a customer's product list",
  "POST /api/customer-products/:customerProductId/prices": "Set a new customer price[ for {who}]",
  "PUT /api/customer-products/:id": "Change customer product {who}",
  "POST /api/customer-products/bulk-assign": "Add several products to customers",
  "POST /api/customer-products/copy-from-master": "Copy the standard products to a customer",
  "POST /api/customers": "Add a customer",
  "PUT /api/customers/:id": "Change customer {who}",
  "POST /api/customers/_backfill-snapshot-names": "IT job: update old documents to the customers' current names",
  "PUT /api/dashboard/finance/valuation": "Change the finance dashboard valuation figures",
  "POST /api/dashboard/overview/missed-target/seen": "Mark the missed target notice as seen",

  // Debit notes, deliveries
  "POST /api/debit-notes": "Add a debit note",
  "PUT /api/debit-notes/:id": (sent) =>
    sent.status === "APPROVED" || sent.status === "POSTED" ? "Issue debit note {who}" : "Change debit note {who}",
  "PUT /api/debit-notes/:id/edit": "Edit the details of debit note {who}",
  "POST /api/debit-notes/:id/unpost": "Put debit note {who} back to draft",
  "POST /api/delivery-agent/proposals/approve": "Approve suggested deliveries",
  "POST /api/delivery-agent/proposals/generate": "Work out suggested deliveries",
  "POST /api/delivery-agent/proposals/reject": "Reject suggested deliveries",
  "POST /api/delivery-agent/run": "Run the delivery planning assistant",
  "POST /api/delivery-orders": "Create a delivery order (DO)",
  "PUT /api/delivery-orders/:id": "Change DO {who}",
  "POST /api/delivery-orders/:id/resolve-incomplete": "Close the delivery problem on DO {who}",
  "POST /api/delivery-orders/:id/reverse-to-dispatched": "Put delivered DO {who} back to dispatched",
  "POST /api/delivery-orders/:id/revive": "Bring cancelled DO {who} back as a draft",
  "POST /api/delivery-orders/packing-list-first": "Create DOs and a packing list together",
  "POST /api/delivery-returns": "Create a delivery return",
  "POST /api/delivery-returns/:id/cancel": "Cancel delivery return {who}",
  "POST /api/delivery-returns/:id/mark-redelivered": "Mark delivery return {who} as delivered again",
  "POST /api/delivery-returns/:id/return-to-stock": "Put the goods of delivery return {who} back into stock",
  "POST /api/delivery-returns/:id/set-outcome": (sent) =>
    sent.returnType === "PURE_RETURN" ? "Set delivery return {who} as a return only" : "Set delivery return {who} to be repaired and delivered again",

  // Departments, documents, staff records
  "POST /api/departments": "Add a department",
  "PUT /api/departments/:id": "Change department {who}",
  "POST /api/doc-import/:docType": "Import documents from a spreadsheet",
  "POST /api/drivers": "Add a driver",
  "PUT /api/drivers/:id": "Change driver {who}",
  "POST /api/e-invoices": "Create an e-invoice record",
  "PUT /api/e-invoices/:id": (sent) =>
    sent.action === "mark-submitted" ? "Mark e-invoice {who} as sent to LHDN"
    : sent.action === "record-result" ? "Record LHDN's answer on e-invoice {who}"
    : sent.action === "cancel" ? "Cancel our record of e-invoice {who}"
    : "Change e-invoice {who}",
  "POST /api/employee-advances": "Add a salary advance",
  "PUT /api/employee-advances/:id": "Change salary advance {who}",
  "POST /api/equipment": "Add a machine or equipment",
  "PUT /api/equipment/:id": (sent) => (sent.logMaintenance ? "Record maintenance done on equipment {who}" : "Change equipment {who}"),
  "POST /api/fabric-tracking": "Add a fabric tracking record",
  "PUT /api/fabric-tracking/:id": "Change fabric tracking record {who}",

  // Finished goods, files, forecasts, FX
  "POST /api/fg-units/backfill-batch-link": "IT job: check pieces with no cost batch (nothing changes)",
  "POST /api/fg-units/backfill-hub": "IT job: check pieces with a wrong delivery hub (nothing changes)",
  "POST /api/fg-units/generate-batch": "Make the piece stickers for several production orders at once",
  "POST /api/fg-units/generate/:poId": "Make the piece stickers for production order {who}",
  "POST /api/fg-units/scan": (sent) =>
    sent.action === "PACK" ? "Scan a finished piece as packed"
    : sent.action === "LOAD" ? "Scan a finished piece as loaded"
    : sent.action === "DELIVER" ? "Scan a finished piece as delivered"
    : sent.action === "RETURN" ? "Scan a finished piece as returned"
    : "Record a scan of a finished piece",
  "POST /api/fg-units/seed-stock-events": "IT job: check FG opening stock entries (nothing changes)",
  "PATCH /api/files/:id/cover": "Set a file as the cover photo",
  "POST /api/forecasts": "Add a sales forecast",
  "PUT /api/fx/accounts": "Change the accounts used for exchange gains and losses",
  "POST /api/fx/currency": "Add a foreign currency",
  "PUT /api/fx/rate": "Set the month's exchange rate",

  // Receiving
  "POST /api/goods-in-transit": "Add goods on the way",
  "PUT /api/goods-in-transit/:id": "Change goods on the way {who}",
  "POST /api/grn": "Create a goods received note (GRN)",
  "PUT /api/grn/:id": (sent) =>
    sent.status === "POSTED" || sent.status === "CONFIRMED" ? "Post GRN {who} into stock" : "Change GRN {who}",
  "PUT /api/grn/:id/arrival": "Update the arrival status of GRN {who}",
  "POST /api/grn/:id/cancel": "Cancel GRN {who}",
  "POST /api/inventory/raw-materials": "Add a raw material to inventory",

  // Invoices
  "POST /api/invoices": "Create an invoice",
  "PUT /api/invoices/:id": (sent) =>
    sent.status === "CANCELLED" ? "Cancel invoice {who}" : sent.status === "SENT" ? "Post invoice {who} and mark it sent" : "Change invoice {who}",
  "PUT /api/invoices/:id/invoice-date": "Change the date of invoice {who}",
  "POST /api/invoices/backfill-cancel-reversals": "IT job: check cancelled invoices still in accounts (nothing changes)",
  "POST /api/invoices/backfill-customer-fields": "IT job: fill in missing customer address and phone on invoices",
  "POST /api/invoices/backfill-date-from-delivery": "IT job: set invoice dates to the delivery date",
  "POST /api/invoices/backfill-po-links": "IT job: check invoices not linked to production (nothing changes)",
  "POST /api/invoices/backfill-so-item-links": "IT job: check invoices not linked to SO lines (nothing changes)",

  // IT support, KPI
  "POST /api/it-support/tickets": "Report a problem to IT support",
  "POST /api/it-support/tickets/:code/confirm": "Confirm IT ticket {who} is fixed",
  "POST /api/it-support/tickets/:code/replies": "Reply on IT ticket {who}",
  "PUT /api/kpi/checklist/:kpiKey": "Tick the KPI checklist",
  "PUT /api/kpi/kpi/:kpiKey/assignees": "Change who is measured on a KPI",
  "PUT /api/kpi/payout/:id": "Change the KPI payout[ for {who}]",
  "PUT /api/kpi/rating/:kpiKey": "Give a KPI rating",
  "PUT /api/kpi/rules/:kpiKey": "Change how a KPI is scored",
  "POST /api/kpi/survey/:kpiKey": "Key in a KPI survey reply",
  "POST /api/kpi/survey/:kpiKey/link": "Make a KPI survey link",

  // Settings
  "PUT /api/kv-config/:key{variants-config(?::|%3A)[A-Za-z0-9._~-]+}": "Change a customer's own options and surcharges[: {who}]",
  "PUT /api/kv-config/coa_stock_map": "Change which accounts each stock group posts to",
  "PUT /api/kv-config/daily-report-config": "Change the daily report grace days",
  "PUT /api/kv-config/finance_print_footer": "Change the footer printed on payment vouchers",
  "PUT /api/kv-config/gst_rate_pct": "Change the GST rate",
  "PUT /api/kv-config/org-departments": "Change the list of department names",
  "PUT /api/kv-config/outsource_issue.enforce": "Switch the issue-before-work rule for outsourced workers on or off",
  "PUT /api/kv-config/public_holidays": "Change the public holidays",
  "PUT /api/kv-config/settings-company-hookka": "Change the Hookka company details",
  "PUT /api/kv-config/settings-company-ohana": "Change the Ohana company details",
  "PUT /api/kv-config/settings-departments": "Change the department settings",
  "PUT /api/kv-config/settings-lead-times": "Change the department lead times",
  "PUT /api/kv-config/settings-numbering": "Change the document numbering rules",
  "PUT /api/kv-config/settings-surcharges": "Change the special surcharges",
  "PUT /api/kv-config/settings-work-calendar": "Change the work calendar",
  "PUT /api/kv-config/variants-config": "Change the product options and surcharges",

  // Leave, lorries
  "POST /api/leaves": "Add a leave record",
  "PUT /api/leaves": leaveDecision,
  "PUT /api/leaves/:id": leaveDecision,
  "POST /api/lorries": "Add a lorry",
  "PUT /api/lorries": "Change a lorry[ {who}]",
  "PUT /api/lorries/:id": "Change lorry {who}",

  // Mail Center
  "POST /api/mail-center/access": "Change who can use a mailbox",
  "POST /api/mail-center/addresses": "Add a mailbox address",
  "PATCH /api/mail-center/addresses/:id": "Change mailbox address {who}",
  "POST /api/mail-center/compose": "Send a new email",
  "POST /api/mail-center/outbox/:id/handled": "Mark as dealt with: an email that did not go out",
  "POST /api/mail-center/labels": "Add an email label",
  "PATCH /api/mail-center/labels/:id": "Change email label {who}",
  "PUT /api/mail-center/scope-level": "Change how much mail a person can see",
  "PATCH /api/mail-center/threads/:id": (sent) =>
    sent.trashed === true ? "Move an email to the trash"
    : sent.trashed === false ? "Take an email out of the trash"
    : sent.status === "closed" ? "Mark an email as done"
    : sent.status === "open" ? "Move an email back to the inbox"
    : "assignedToUserId" in sent || "assignedToName" in sent ? "Assign an email to someone"
    : "Update an email's status, star or labels",
  "POST /api/mail-center/threads/:id/messages/:mid/acknowledge": "Acknowledge an email",
  "POST /api/mail-center/threads/:id/reply": "Reply to an email",

  // Maintenance, duplicates, meetings
  "POST /api/maintenance-config/changes": "Change a product maintenance setting",
  "POST /api/maintenance-logs": "Add a maintenance log",
  "POST /api/mdm/detection/run": "Look for duplicate customers and suppliers",
  "POST /api/mdm/review-queue/:id/dismiss": "Dismiss a possible duplicate",
  "POST /api/meetings/links": "Add a meeting booking link",
  "PATCH /api/meetings/links/:id": "Change meeting booking link {who}",
  "POST /api/meetings/meet-link": "Make a new Google Meet link",
  "POST /api/meetings/meetings": "Create a meeting",
  "PATCH /api/meetings/meetings/:id": "Change meeting {who}",
  "POST /api/meetings/meetings/:id/:act{cancel|start|end}": (_sent, _before, path) =>
    path.endsWith("/cancel") ? "Cancel meeting {who}"
    : path.endsWith("/start") ? "Start meeting {who}"
    : path.endsWith("/end") ? "End meeting {who}"
    : "Cancel, start or end meeting {who}",
  "POST /api/meetings/notifications/read": "Mark meeting notifications as read",
  "POST /api/meetings/rooms": "Add a meeting room",

  // MRP, notifications, organisation
  "POST /api/mrp": "Run material planning (MRP)",
  "PUT /api/mrp/lead-times": "Change supplier lead times in material planning",
  "POST /api/mrp/proceed-po": "Make purchase orders from material planning",
  "PUT /api/notifications": "Mark notifications as read",
  "POST /api/order-pieces/candidates": "Look up finished pieces that could be swapped (nothing is changed)",
  "POST /api/order-pieces/swap": "Swap finished pieces between orders",
  "PUT /api/org-chart/reporting": "Change who a person reports to",
  "POST /api/organisations": "Add a company",
  "PUT /api/organisations": (sent) => (sent.interCompanyConfig ? "Change the settings for dealings between our companies" : "Switch the active company"),
  "PATCH /api/organisations/:id": "Change company {who}",

  // Outsourced work, packing, pay
  "POST /api/outsource-issues": "Give a piece of work to an outsourced worker",
  "POST /api/outsource-issues/:id/send-back": "Send outsourced work {who} back to be done again",
  "POST /api/outsource-piece/import": "Add piece work to an outsourced worker's pay month",
  "PUT /api/outsource-piece/rates": "Change outsource piece rates",
  "POST /api/packing-lists": "Create a packing list",
  "PUT /api/packing-lists/:id": "Change packing list {who}",
  "POST /api/party-aliases": "Add another name for a customer or supplier",
  "POST /api/pay-rules": "Change the pay rules",
  "POST /api/payments": "Record a customer payment",
  "PUT /api/payments/:id": "Change customer payment {who}",
  "POST /api/payments/:id/lifecycle": voidOrBack("customer payment"),
  "POST /api/payments/:id/restate": "Correct customer payment {who}",
  "PUT /api/payroll": monthStatus("payroll"),
  "POST /api/payroll-hour-deductions": "Add a short-hours deduction",
  "POST /api/payroll-hour-deductions/auto-from-punch": "Work out short hours from the clock punches",
  "POST /api/payroll-hour-deductions/settle-period": "Settle the month's short-hours deductions",
  "POST /api/payslips": "Generate payslips",
  "PUT /api/payslips": monthStatus("payslips"),

  // Planning, prices, product costing
  "POST /api/planning/proposals/approve": "Approve production schedule suggestions",
  "POST /api/planning/proposals/generate": "Work out production schedule suggestions",
  "POST /api/planning/proposals/reject": "Reject production schedule suggestions",
  "POST /api/price-history": "Record a supplier price change",
  "POST /api/product-costing/:productId/rd-entry": "Record an R&D costing sheet for product {who}",
  "POST /api/product-costing/:productId/rd-scan": "Read a filled costing sheet for product {who}",
  "POST /api/product-costing/:productId/standard": "Keep today's cost as the standard cost of product {who}",
  "PUT /api/product-costing/fabric-tiers": "Change the fabric price levels used in costing",
  "POST /api/product-costing/preview": "Look up a product's cost (nothing is changed)",

  // Production lead times and production orders
  "PUT /api/production-leadtimes": newLeadTimes,
  "POST /api/production-leadtimes/recalc-all": recalcDue,
  "POST /api/production-leadtimes/schedule": scheduleRun,
  "PUT /api/production-leadtimes/settings": autoSchedule,
  "PATCH /api/production-orders/:id": productionOrderChange,
  "PUT /api/production-orders/:id": productionOrderChange,
  "POST /api/production-orders/:id/cancel": "Cancel production order {who}",
  "POST /api/production-orders/:id/hold": "Put production order {who} on hold",
  "POST /api/production-orders/:id/resume": "Resume production order {who}",
  "POST /api/production-orders/:id/scan-complete": "Scan production order {who} as completed",
  "POST /api/production-orders/:id/scan-complete-dept": "Scan a department's work as done on order {who}",
  "POST /api/production-orders/:id/scan-complete-shared": "Scan shared work as done on order {who}",
  "POST /api/production-orders/:id/uncancel": "Bring back cancelled production order {who}",
  "POST /api/production-orders/packing-rack-tokens": "Make rack links for packing stickers",
  "POST /api/production-orders/stock": "Create a production order to build stock",
  "PUT /api/production/leadtimes": newLeadTimes,
  "POST /api/production/leadtimes/recalc-all": recalcDue,
  "POST /api/production/leadtimes/schedule": scheduleRun,
  "PUT /api/production/leadtimes/settings": autoSchedule,
  "POST /api/production/order-lines/backfill-source-lines": "IT job: link each production line to its order line",
  "POST /api/production/sync-jobcards-from-bom": "IT job: update job cards to match the current BOMs",
  "POST /api/production/sync-jobcards-from-bom/fill-zero-minutes": "IT job: fill in missing minutes on completed job cards",

  // Products
  "POST /api/products": "Add a product",
  "PUT /api/products/:id": "Change product {who}",
  "POST /api/products/:productId/prices": "Set a new price from a date for product {who}",

  // Purchasing
  "POST /api/purchase-invoices": "Add a purchase invoice (PI)",
  "PUT /api/purchase-invoices/:id": "Change PI {who}",
  "PUT /api/purchase-invoices/:id/received-date": "Change the date PI {who} was received",
  "POST /api/purchase-invoices/:id/resync-gl": "IT job: check the accounts entry of PI {who} (nothing is changed)",
  "POST /api/purchase-invoices/:id/source-document": "Attach the supplier's document to PI {who}",
  "POST /api/purchase-invoices/:id/unvoid": "Bring back voided PI {who}",
  "POST /api/purchase-invoices/:id/void": "Void PI {who}",
  "POST /api/purchase-invoices/auto-grn-link-backfill": "IT job: link automatic GRNs to their purchase invoices",
  "POST /api/purchase-invoices/backfill-gl-postings": "Post unposted purchase invoices to the accounts",
  "POST /api/purchase-invoices/repair-gl-visibility": "IT job: repair a purchase invoice entry hidden from the accounts",
  "POST /api/purchase-orders": "Create a purchase order (PO)",
  "PUT /api/purchase-orders/:id": "Change PO {who}",
  "POST /api/purchase-orders/:id/mark-emailed": "Mark PO {who} as emailed to the supplier",
  "POST /api/purchase-orders/:id/supplier-date": "Record the supplier's delivery date on PO {who}",
  "POST /api/purchase-returns": "Create a purchase return",
  "POST /api/purchase-returns/:id/confirm": "Confirm purchase return {who} and take the goods out of stock",
  "POST /api/purchase-returns/:id/issue-dn": "Issue the debit note to the supplier for purchase return {who}",

  // Quality
  "POST /api/qc-inspections": "Record a QC inspection",
  "PUT /api/qc-inspections/:id": "Change QC inspection {who}",
  "POST /api/qc-pending/:id/complete": "Complete QC check {who}",
  "POST /api/qc-pending/:id/skip": "Skip QC check {who}",
  "POST /api/qc-pending/:id/start": "Start QC check {who}",
  "POST /api/qc-pending/bulk-skip": (sent) =>
    sent.confirm === true ? "Skip many waiting QC checks at once" : "Count the QC checks that would be skipped (nothing is changed)",
  "POST /api/qc-pending/generate-now": "Create the due QC checks now",
  "POST /api/qc-templates": "Add a QC checklist template",
  "PUT /api/qc-templates/:id": "Change QC checklist template {who}",

  // Raw materials and R&D
  "POST /api/raw-materials": "Add a raw material",
  "PUT /api/raw-materials/:id": "Change raw material {who}",
  "POST /api/raw-materials/_relock-duplicate-codes": "IT job: block repeated raw material codes again",
  "POST /api/raw-materials/_unlock-duplicate-codes": "IT job: allow repeated raw material codes for now",
  "POST /api/rd-projects": "Add an R&D project",
  "PUT /api/rd-projects/:id": "Change R&D project {who}",
  "POST /api/rd-projects/:id/complete": "Complete R&D project {who}",
  "POST /api/rd-projects/:id/hold": "Put R&D project {who} on hold",
  "POST /api/rd-projects/:id/issuances": "Issue material to R&D project {who}",
  "POST /api/rd-projects/:id/issuances/batch": "Issue several materials to R&D project {who}",
  "POST /api/rd-projects/:id/issue-material": "Take raw material from stock for R&D project {who}",
  "PATCH /api/rd-projects/:id/labour-cost": "Change the labour cost of R&D project {who}",
  "POST /api/rd-projects/:id/labour-hours": "Record labour hours on R&D project {who}",
  "POST /api/rd-projects/:id/labour-log": "Add a labour log to R&D project {who}",
  "POST /api/rd-projects/:id/move-to-draft": "Move R&D project {who} back to draft",
  "POST /api/rd-projects/:id/reopen": "Re-open R&D project {who}",
  "POST /api/rd-projects/:id/resume": "Resume R&D project {who}",
  "POST /api/rd-projects/:id/start": "Start R&D project {who}",
  "POST /api/rd-team-members": "Add an R&D team member",
  "PUT /api/rd-team-members/:id": "Change R&D team member {who}",

  // Reports and sales leads
  "PUT /api/reports/board/notes": "Change the notes on the board report",
  "POST /api/reports/brief/send": "Send the daily brief as a notice in Hookka",
  "POST /api/reports/efficiency/send": "Send the efficiency report as a notice in Hookka",
  "POST /api/reports/overdue/send": "Send the overdue report as a notice in Hookka",
  "POST /api/reports/schedule/send": "Send the schedule report as a notice in Hookka",
  "POST /api/sales-leads": "Add a sales lead",
  "PUT /api/sales-leads/:id": "Change sales lead {who}",
  "POST /api/sales-leads/:id/convert": "Turn sales lead {who} into a customer",
  "PUT /api/sales-leads/:id/stage": "Move sales lead {who} to another stage",
  "POST /api/sales-leads/import": (sent) => (sent.dryRun === true ? "Check a list of sales leads before importing (nothing is changed)" : "Import sales leads"),
  "POST /api/sales-leads/lead-products": "Change the products a sales lead is interested in",

  // Sales orders and scanning
  "POST /api/sales-orders": "Create a sales order (SO)",
  "PUT /api/sales-orders/:id": "Change SO {who}",
  "POST /api/sales-orders/:id/confirm": "Confirm SO {who}",
  "PATCH /api/sales-orders/:id/customer": "Change the customer on SO {who}",
  "PATCH /api/sales-orders/:id/dates": "Change the dates on SO {who}",
  "PATCH /api/sales-orders/:id/fabric": "Change the fabric on SO {who}",
  "PATCH /api/sales-orders/:id/hub": "Change the delivery hub on SO {who}",
  "POST /api/sales-orders/:id/override-edit-lock": "Unlock SO {who} for editing",
  "PATCH /api/sales-orders/:id/prices": "Change the prices on SO {who}",
  "PATCH /api/sales-orders/:id/specials": "Change the special order of a line on SO {who}",
  "POST /api/sales-orders/backfill-hub-by-state": "IT job: check sales orders missing a delivery hub (nothing is changed)",
  "POST /api/sales-orders/batch-company": "Move several sales orders to another company",
  "POST /api/sales-orders/check-customer-pos": "Look up if customer PO numbers are used (nothing is changed)",
  "POST /api/sales-orders/copy-for-service-order": "Look up order lines to copy into a service order (nothing is changed)",
  "POST /api/scan-finance/extract": "Read a finance document from a file",
  "POST /api/scan-finance/petty-cash-listing": "Read a petty cash listing from a file",
  "PUT /api/scan-po/customer-rules/:customerId": "Change how a customer's PO files are read",
  "POST /api/scan-po/customer-rules/:customerId/distill": "Learn PO reading rules from past corrections for a customer",
  "POST /api/scan-po/extract": "Read a customer PO file",
  "POST /api/scan-po/samples/:id/confirm": "Save the corrected reading of a customer PO",
  "PATCH /api/scan-po/samples/by-po/:poIdentifier": "Mark a PO reading as a good example",
  "POST /api/scan-queue/:id/consume": "Mark a scanned file as used",
  "POST /api/scan-queue/:id/retry": "Try reading a failed scan again",
  "POST /api/scan-queue/batch/:batchId/work": "Read the next file in a scanned batch",
  "POST /api/scan-supplier/extract": "Read a supplier document file",
  "POST /api/scan-supplier/samples/:id/confirm": "Save the corrected reading of a supplier document",
  "POST /api/scheduling": (sent) => (sent.apply ? "Save the production dates for an order" : "Look up production dates for an order (nothing is changed)"),

  // Service cases and orders
  "POST /api/service-cases": "Open a service case",
  "PUT /api/service-cases/:id": "Change service case {who}",
  "POST /api/service-cases/:id/approval/approve": "Approve the request on service case {who}",
  "POST /api/service-cases/:id/approval/reject": "Reject the request on service case {who}",
  "POST /api/service-cases/:id/approval/request": (sent) =>
    sent.kind === "EXCHANGE" ? "Ask for approval to exchange goods on service case {who}" : "Ask for approval on service case {who}",
  "PUT /api/service-cases/:id/status": "Change the status of service case {who}",
  "PUT /api/service-cases/stage-targets": "Change the target days for each service case stage",
  "POST /api/service-orders": "Create a service order",
  "PUT /api/service-orders/:id": "Change service order {who}",
  "PUT /api/service-orders/:id/mode": (sent) =>
    sent.mode === "REPRODUCE" ? "Make replacement goods for service order {who}"
    : sent.mode === "STOCK_SWAP" ? "Swap in goods from stock for service order {who}"
    : sent.mode === "REPAIR" ? "Set service order {who} to be repaired"
    : "Choose how to solve service order {who}",
  "POST /api/service-orders/:id/returns": "Record a returned item on service order {who}",
  "PUT /api/service-orders/:id/returns/:rid": "Update the condition of a returned item on service order {who}",
  "POST /api/service-orders/:id/returns/:rid/scrap": "Scrap a returned item on service order {who}",
  "PUT /api/service-orders/:id/status": (sent) =>
    sent.status === "CANCELLED" ? "Cancel service order {who}" : "Change the status of service order {who}",

  // Sofa sets and stock
  "POST /api/sofa-combos": "Add a sofa combo",
  "PUT /api/sofa-combos/:id": "Change sofa combo {who}",
  "POST /api/sofa-combos/copy-from-master": "Copy the company sofa combos to a customer",
  "POST /api/stock-adjustments": "Adjust stock",
  "POST /api/stock-adjustments/wip-bulk": "Adjust WIP stock",
  "POST /api/stock-adjustments/wip-out-orders": "Look up which orders WIP stock would come from (nothing is changed)",
  "POST /api/stock-allocations": "Hold finished goods stock for an SO line",
  "POST /api/stock-allocations/release": "Release finished goods stock held for an SO line",
  "PUT /api/stock-count/count": "Save stock take counts",
  "PUT /api/stock-count/uom-factor": "Change the unit conversion used in stock take",
  "POST /api/stock-value": "Add a month's stock value",
  "PUT /api/stock-value/:id": "Change stock value record {who}",

  // Suppliers and supplier payments
  "POST /api/supplier-materials": "Link a material to a supplier with a price",
  "POST /api/supplier-materials/price-gaps/fill": "Fill supplier prices nobody set from the purchase invoices",
  "PUT /api/supplier-materials/:id": "Change a supplier's material price {who}",
  "POST /api/supplier-payments": "Record a supplier payment",
  "POST /api/supplier-payments/:paymentNo/lifecycle": voidOrBack("supplier payment"),
  "POST /api/supplier-payments/:paymentNo/restate": "Correct supplier payment {who}",
  "POST /api/supplier-payments/:paymentNo/void": "Void supplier payment {who}",
  "POST /api/supplier-payments/knock-off": "Use a supplier advance to pay off a purchase invoice",
  "POST /api/supplier-payments/recompute-pi-paid": "IT job: work out again how much of each purchase invoice is paid",
  "POST /api/suppliers": "Add a supplier",
  "PUT /api/suppliers/:id": "Change supplier {who}",
  "POST /api/suppliers/_backfill-snapshot-names": "IT job: update old documents to the suppliers' current names",

  // Transport, three-way match
  "POST /api/three-pl-drivers": "Add a transport company driver",
  "PUT /api/three-pl-drivers/:id": "Change transport company driver {who}",
  "PUT /api/three-pl-state-rates/bulk": "Change transport rates by state",
  "POST /api/three-pl-vehicles": "Add a transport company vehicle",
  "PUT /api/three-pl-vehicles/:id": "Change transport company vehicle {who}",
  "POST /api/three-way-match": "Match a PO, GRN and purchase invoice",

  // Users
  "PUT /api/user-permissions/:userId": "Change what user {who} is allowed to do",
  "POST /api/users": "Add a user",
  "PUT /api/users/:id": (sent) =>
    sent.isActive === false ? "Switch off user {who}" : sent.isActive === true ? "Switch user {who} back on" : "Change user {who}",
  "POST /api/users/backfill-org-from-aliases": "IT job: check which users have no company set (nothing is changed)",
  "POST /api/users/invite": "Invite a new user by email",
  "POST /api/users/invites/:token/resend": "Send a user invitation again",

  // Warehouse and WIP times
  "POST /api/warehouse": "Put an item on a warehouse rack",
  "PUT /api/warehouse/:id": "Change warehouse rack {who}",
  "POST /api/warehouse/movements": "Record a warehouse stock movement",
  "POST /api/warehouse/racks": "Add a warehouse rack",
  "PUT /api/wip-times": "Change WIP production times",
  "POST /api/wip-times/bulk-import": (sent) => (sent.dryRun === true ? "Check a list of WIP times before importing (nothing is changed)" : "Import WIP times"),

  // Production Orders screen
  "POST /api/work-orders": "Create a production order",
  "POST /api/work-orders/:id/cancel": "Cancel production order {who}",
  "POST /api/work-orders/:id/reduce": "Reduce the quantity on production order {who}",
  "POST /api/work-orders/:id/send": "Mark production order {who} as sent",
  "POST /api/work-orders/details": "Look up production order details (nothing is changed)",
  "POST /api/work-orders/materials": "Look up materials needed for production orders (nothing is changed)",
  "POST /api/work-orders/numbers": "Look up production order numbers (nothing is changed)",

  // Worker penalties, workers, working hours
  "POST /api/worker-penalties": "Add a worker penalty",
  "PUT /api/worker-penalties/:id": "Change worker penalty {who}",
  "POST /api/worker-penalties/:id/approve": "Approve worker penalty {who}",
  "POST /api/worker-penalties/:id/reject": "Reject worker penalty {who}",
  "POST /api/worker-penalties/:id/revoke": "Cancel approved worker penalty {who}",
  "POST /api/worker-penalties/:id/submit": "Send worker penalty {who} for approval",
  "POST /api/workers": "Add a worker",
  "PUT /api/workers/:id": "Change worker {who}",
  "POST /api/workers/:id/salary-history": "Set a new salary from a date for worker {who}",
  "POST /api/working-hour-entries": "Record working hours",
  "PUT /api/working-hour-entries/:id": "Change working hours record {who}",
  "POST /api/working-hour-entries/bulk": "Record working hours for several workers",
  "POST /api/working-hour-entries/nonprod-requests/:id/approve": "Approve a request for non-production hours",
  "POST /api/working-hour-entries/nonprod-requests/:id/reject": "Reject a request for non-production hours",
};

/** The hand-written first line, or null for an action nobody has written one for yet. */
export function actionTitle(method: string, routePath: string, who: string, sent: unknown, before: Obj | null, path: string): string | null {
  const t = ACTION_TITLES[`${method} ${routePath}`];
  if (t === undefined) return null;
  const body = sent && typeof sent === "object" && !Array.isArray(sent) ? (sent as Obj) : {};
  const text = typeof t === "function" ? t(body, before, path) : t;
  const shown = who ? text.replace(/[[\]]/g, "") : text.replace(/\[[^\]]*\]/g, "").replace(/ ?\{who\}/g, "");
  return shown.replace("{who}", () => who);
}
