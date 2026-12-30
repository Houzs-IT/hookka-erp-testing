// ---------------------------------------------------------------------------
// mcp-new-feature-reach.test.mjs — something new must not miss the AI connector
// by being forgotten. Both lists below only shrink: an entry that is no longer
// needed fails too.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const access = await import("../src/api/lib/mcp-access.ts");

const HERE = "tests/mcp-new-feature-reach.test.mjs";

/** Mounted, but neither readable by the AI nor on its blocked list. */
const NOT_LISTED = {
  "/api/shell": "the menu badge numbers of the signed-in person, GET only: the notifications and mail they count are read through their own modules",
  "/.well-known": "the connector's own public sign-in discovery documents, outside /api: no ERP records",
  "/api/mcp-proactive": "the public unsubscribe link for a person's own notices, opened by a token: no ERP records",
  "/api/mcp-admin": "the connector's own administration (access, switches, question log, approvals): kept out of the AI's reads",
  "/api/mcp-admin/proactive": "the person's own morning brief and alert settings for the connector",
  "/api/mcp-admin/alerts": "the connector's own alert opt-outs and switches; a person's alerts are read by the my_alerts tool",
  "/api/work-orders": "Production Order reads (list, one order, what to make) are not opened to the AI yet: the module answers only on the test site, so opening it is the owner's decision",
  "/api/order-pieces": "the finished pieces list behind Swap and Damaged is not opened to the AI yet: opening it is the owner's decision",
  "/api/production/sync-jobcards-from-bom": "two repair actions, POST only: nothing to read",
  "/api/scan-supplier": "reads an uploaded supplier paper and saves the correction, POST only: nothing to read",
  "/api/scan-finance": "reads an uploaded bill or receipt to fill in a form, POST only: nothing to read",
};

/** Closed to the AI only because the handler, or a helper it calls, deletes rows; a person accepted that. */
const CLOSED_FOR_DELETING = {
  "POST /api/accounting/bank-reco/unmatch": "undoing a split match deletes the split records of the statement line",
  "POST /api/accounting/fixed-assets/depreciation-undo": "deletes the month's depreciation records",
  "POST /api/accounting/opening-balance/ap-exclude": "putting an invoice back deletes its exclusion mark",
  "POST /api/announcements/:id/remind": "Remind all deletes everyone's read receipts for the notice",
  "POST /api/org-chart/auto-wire-production": "replaces reporting lines across the factory, which is position data",
  "POST /api/stock-adjustments/fg-bulk": "taking finished goods off the shelf deletes their rack and unit records",
  "POST /api/stock-count/shelf": "a finished goods count that finds less deletes the rack and unit records",
  "POST /api/supplier-payments/un-knock": "the route only detaches a payment, but the scan also reads the deleting payment helpers written below it",
  "POST /api/work-orders/:id/complete": "deletes only the unfinished save marker; kept closed until the owner decides",
  "POST /api/work-orders/bulk": "deletes only the unfinished save marker; kept closed until the owner decides",
  "POST /api/workers/bulk-generate-pins": "makes new worker PINs and signs workers out: PINs never open to the AI",
};

test("every mounted prefix is readable by the AI, blocked, or named with a reason", () => {
  const worker = readFileSync("src/api/worker.ts", "utf8");
  const mounted = [...worker.matchAll(/^\s*app\.route\(\s*"([^"]+)"/gm)].map((m) => m[1]);
  assert.equal(mounted.length, worker.match(/^\s*app\.route\(/gm).length, `write each app.route prefix in src/api/worker.ts as a plain "..." string`);
  const known = [...access.MCP_BLOCKED_PREFIXES, ...Object.keys(access.MCP_PREFIX_RESOURCES)];
  const unknown = mounted.filter((p) => !known.some((k) => p === k || p.startsWith(`${k}/`)));

  const forgotten = unknown
    .filter((p) => !(p in NOT_LISTED))
    .map(
      (p) =>
        `${p} is new and the AI connector does not know it. In src/api/lib/mcp-access.ts, add "${p}": ["<permission resource>"] to MCP_PREFIX_RESOURCES so the AI can read it, ` +
        `or add it to MCP_BLOCKED_PREFIXES and MCP_BLOCKED_REASONS (always for passwords, PINs, sign-in, rights or payroll setup). If nobody can decide yet, add it to NOT_LISTED in ${HERE} with the reason.`,
    );
  assert.deepEqual(forgotten, []);
  const stale = Object.keys(NOT_LISTED).filter((p) => !unknown.includes(p));
  assert.deepEqual(stale, [], `no longer needed: delete these from NOT_LISTED in ${HERE}`);
});

test("every write closed to the AI only for deleting rows was accepted by a person", () => {
  const { routes } = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
  // The two reasons the generator gives when deleting rows is all that closes a route.
  const closed = new Map(
    routes.filter((r) => r.tier === "never" && /^(deletes rows|rewrites its own lines)/.test(r.reason)).map((r) => [`${r.method} ${r.path}`, r]),
  );

  const unreviewed = [...closed]
    .filter(([k]) => !(k in CLOSED_FOR_DELETING))
    .map(
      ([k, r]) =>
        `${k} is closed to the AI because it, or a helper it calls, deletes rows (${r.deletesRows?.tables.join(", ") || "soft delete"}). ` +
        `If it should stay closed, add "${k}": "<why>" to CLOSED_FOR_DELETING in ${HERE}. ` +
        `If the rows are only a cache or a marker and the owner wants the AI to use it, add "${k}": {"allowDelete": {"tables": [...], "why": "..."}} under routes in src/api/lib/mcp-write-overrides.json, then run: node scripts/gen-mcp-write-catalog.mjs`,
    );
  assert.deepEqual(unreviewed, []);
  const stale = Object.keys(CLOSED_FOR_DELETING).filter((k) => !closed.has(k));
  assert.deepEqual(stale, [], `no longer needed: delete these from CLOSED_FOR_DELETING in ${HERE}`);
});
