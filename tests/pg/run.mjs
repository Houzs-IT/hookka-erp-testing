// npm run test:pg: builds the template databases on PG_TEST_URL, then runs
//   1. the tests in this folder,
//   2. the tests of the normal suite listed below, whose factories (_sqlite-d1.mjs,
//      _spare-wip-db.mjs) hand out Postgres databases when PG_TEST_URL is set.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { pgTestUrl } from "./_url.mjs";

pgTestUrl("postgres"); // refuses any other machine before anything starts

const SHARED = [
  // numbering, two saves at once
  "monthly-number", "number-race-same-job", "do-reinvoice-keeps-number",
  // scans, single and many in one save
  "scan-bulk", "scan-bulk-packing", "scan-batch", "scan-filled-step", "scan-shared-names", "complete-partial-scans", "worker-pack-scan-routes", "scan-without-punch", "scanned-without-punch", "fibre-with-packing",
  // the sales order list, its counts and pages
  "so-list-server-filters", "phone-lists-ask-few",
  // stock adjustments, dead stock
  "adjustment-orders", "dead-stock-fg", "dead-stock-audit", "dead-stock-first-use", "bulk-patch-dead-stock", "spare-wip-code", "spare-wip-flow", "spare-wip-routes", "fg-offer", "order-pieces", "order-pieces-out", "wip-source-orders", "wip-finished-orders",
  // work orders
  "work-orders", "work-orders-defects", "work-orders-features",
  // delivery orders and invoices
  "do-revive-draft", "do-pick-list", "do-all-returned", "cogs-integrity",
  // what a department finished per day
  "dept-count-light", "finished-orders-since",
  // what the WIP list reads of a finished order behind negative stock
  "wip-list-reads",
  // the lists of New stock production order, the change log of a day
  "stock-item-history", "audit-window", "history-follows-field-rules",
  // one supplier delivery order number on two receipts
  "grn-supplier-do",
  // the worker's phone
  "worker-pack-office-writes", "worker-pack-my-pay", "worker-replies-no-selfies", "worker-history-own-cards", "worker-history-own-efficiency", "worker-today-own-cards", "worker-team-stored-copy", "worker-pages-kept", "worker-server-small-fixes", "worker-private-fields", "worker-sign-in-rules", "punch-answers-first",
  // the daily check on stored material
  "stored-material-check",
  // how long a sign-in lasts
  "remember-me-sessions",
  // the nightly ledger posting
  "nightly-gl-post",
  // a save sent twice
  "t006-r10-idempotency",
  // non-production hours: what Remove gives back
  "nonprod-give-back",
  "production-card-columns",
  "rack-stock-in-record", "purchase-invoices-slim", "list-read-checks", "voucher-lists", "lists-ask-few-2",
  // a price nobody set, taken from the purchase invoice
  "supplier-invoice-price", "supplier-binding-learn",
  // AI Connector: several requests, people, apps or modules in one save
  "ai-connector-several",
];

const node = (args) => spawnSync(process.execPath, ["--import", "./tests/_tsx-own-cache.mjs", ...args], { stdio: "inherit" }).status;
const only = process.argv.slice(2);
if (node(["tests/pg/_build.mjs"]) !== 0) process.exit(1);
const files = only.length ? only : [
  ...readdirSync("tests/pg").filter((f) => f.endsWith(".test.mjs")).map((f) => `tests/pg/${f}`),
  ...SHARED.map((n) => `tests/${n}.test.mjs`),
];
// PG_TEST_PART=2/3: the second of three parts (postgres.yml); without it, everything.
const part = process.env.PG_TEST_PART;
process.exit(node(["--test", "--test-force-exit", "--test-concurrency=4", ...(part ? [`--test-shard=${part}`] : []), ...files]));
