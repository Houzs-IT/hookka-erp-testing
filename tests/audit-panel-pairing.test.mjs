// ---------------------------------------------------------------------------
// audit-panel-pairing.test.mjs — a History panel must never be hollow.
//
// Found live on staging 2026-12-26: the customer page mounted
// AuditHistoryPanel, but no write to /api/customers/:id recorded anything,
// so the panel said "No audit events recorded for this record yet." forever.
// A panel without a recorder quietly teaches people the journal is broken.
//
// Rule: every resource a page mounts AuditHistoryPanel for must be journaled
// on its write path — either watched in entity-audit-routes.ts or emitting
// audit events inside its own route file.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(name)) out.push(p);
  }
  return out;
}

function panelResources() {
  const found = new Set();
  for (const f of walk(path.join(root, "src/pages")).concat(walk(path.join(root, "src/components")))) {
    const s = readFileSync(f, "utf8");
    if (!s.includes("AuditHistoryPanel")) continue;
    for (const m of s.matchAll(/AuditHistoryPanel[\s\S]{0,200}?resource="([a-z0-9-]+)"/g)) found.add(m[1]);
  }
  return found;
}

// Where each in-route journaler lives (resources NOT watched by the registry).
const IN_ROUTE = {
  "sales-orders": ["src/api/routes/sales-orders.ts"],
  "purchase-orders": ["src/api/routes/purchase-orders.ts"],
  grn: ["src/api/routes/grn.ts"],
  invoices: ["src/api/routes/invoices.ts"],
  "purchase-invoices": ["src/api/routes/purchase-invoices.ts"],
  "work-orders": ["src/api/routes/work-orders.ts"],
  "rd-projects": ["src/api/routes/rd-projects.ts"],
};

test("every AuditHistoryPanel resource has a journaled write path", () => {
  const registry = read("src/api/lib/entity-audit-routes.ts");
  const watched = new Set([...registry.matchAll(/resource: "([a-z0-9-]+)"/g)].map((m) => m[1]));
  for (const m of registry.matchAll(/rowWatch\(db\(c\), "([a-z0-9-]+)"/g)) watched.add(m[1]);

  const panels = panelResources();
  assert.ok(panels.size >= 8, `expected to find the panels, got ${panels.size}`);

  for (const r of panels) {
    if (watched.has(r)) continue;
    const files = IN_ROUTE[r];
    assert.ok(
      files,
      `AuditHistoryPanel mounts resource="${r}" but it is neither watched in entity-audit-routes.ts nor mapped to an in-route journaler in this test. Wire a watch (rowWatch) or add the route file here after confirming it emits audit events.`,
    );
    const emits = files.reduce((n, f) => n + (read(f).match(/emitAudit|writeChanges/g) ?? []).length, 0);
    assert.ok(emits > 0, `resource "${r}": ${files.join(", ")} no longer emits audit events — the History panel on its page would stay empty forever.`);
  }
});

test("customers, suppliers and consignment orders are watched", () => {
  const registry = read("src/api/lib/entity-audit-routes.ts");
  for (const line of [
    '"/api/customers/:id", watchWrites(["PUT", "DELETE"]',
    '"/api/suppliers/:id", watchWrites(["PUT", "DELETE"]',
    '"/api/consignment-orders/:id", watchWrites(["PUT", "DELETE"]',
    '"/api/consignment-orders/:id/hub", watchWrites(["PATCH"]',
    '"/api/customer-crm/onboarding", watchWrites(["PUT"]',
  ]) {
    assert.ok(registry.includes(line), `entity-audit-routes.ts lost: ${line}`);
  }
});
