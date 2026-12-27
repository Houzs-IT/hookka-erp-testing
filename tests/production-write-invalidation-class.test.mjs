// ---------------------------------------------------------------------------
// production-write-invalidation-class.test.mjs
//
// A CLASS test, not an instance test. This is the difference that matters.
//
// The dept sheets are answered from a stored list (production-orders/kept-list.ts)
// that does not notice a write by itself for up to five minutes, so EVERY route
// that writes production_orders has to announce it. That
// rule was written down — PLAYBOOKS.md P5, "Fix all instances of the same
// class, not just the flagged one" — and then broken three times, because
// prose does not fail a build:
//
//   2026-06-06  scan completion left the dept sheet on the pre-scan status
//   2026-06-24  a PIC / completion-date edit stayed invisible for a full day
//   2026-07-22  an SO went ON_HOLD and the Fab Sew sheet showed no hold at all
//
// Each fix repaired the one file someone was looking at. Rather than add a
// fourth instance test, this enumerates the writers FROM DISK: any route file
// that writes production_orders must reference an invalidation helper. Add a
// new writer and this test fails until it is wired — which is the whole point.
//
// If a writer legitimately does not need to invalidate, add it to EXEMPT with
// the reason. Silence is not an option; an explicit exemption is.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const ROUTES = resolve(process.cwd(), "src/api/routes");
const WRITE = /UPDATE\s+production_orders|INSERT\s+INTO\s+production_orders|DELETE\s+FROM\s+production_orders/i;
const INVALIDATES = /invalidateProductionListCaches|invalidateProductionCachesAfterScan/;

// file -> why it is allowed to write without invalidating
const EXEMPT = {
  // Creates the POs for a brand-new SO/CO inside the same request that already
  // invalidates for its own cascade; the rows cannot be on a cached sheet yet.
};

function routeFiles() {
  return readdirSync(ROUTES)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => ({ f, src: readFileSync(resolve(ROUTES, f), "utf8") }))
    .filter(({ src }) => WRITE.test(src));
}

test("every route that writes production_orders invalidates the dept-sheet caches", () => {
  const missing = [];
  for (const { f, src } of routeFiles()) {
    if (f in EXEMPT) continue;
    if (!INVALIDATES.test(src)) missing.push(f);
  }
  assert.deepEqual(
    missing,
    [],
    `These routes write production_orders but never invalidate the dept-sheet caches, so ` +
      `their change stays invisible to the shop floor until a TTL expires:\n  ` +
      missing.join("\n  ") +
      `\n\nCall invalidateProductionListCaches(c, orgId) from src/api/lib/po-list-cache.ts ` +
      `after the write commits (wrapped in try/catch — a failed cache write must not roll back the ` +
      `business write). If a writer genuinely does not need it, add it to EXEMPT with a reason.`,
  );
});

test("routes that write cards or orders through a helper are announced as a group", async () => {
  const worker = readFileSync(resolve(process.cwd(), "src/api/worker.ts"), "utf8");
  const [, groups] = worker.match(/for \(const group of \[([^\]]+)\]\) \{\s+app\.use\(`\/api\/\$\{group\}\/\*`, sheetsLookAfterSave\);/) ?? [];
  assert.ok(groups, "the groups are gone from worker.ts");
  for (const g of ["warehouse", "public/rack-qr", "public/rack-write", "outsource-issues", "worker/outsource-issues", "order-pieces", "planning",
    "agents", "service-orders", "production-leadtimes", "production/leadtimes", "production/sync-jobcards-from-bom", "bom", "qc-pending"]) {
    assert.ok(groups.includes(`"${g}"`), g);
    assert.ok(worker.indexOf("sheetsLookAfterSave);") < worker.indexOf(`app.route("/api/${g}"`), `${g}: mounted before the group is watched`);
  }

  assert.match(worker, /app\.on\("DELETE", "\/api\/workers\/:id", sheetsLookAfterSave\)/);
  const racks = worker.indexOf('app.on("POST", ["/api/worker/packing-rack", "/api/worker/rack-bulk-stock-in"], sheetsLookAfterSave)');
  assert.ok(racks > 0 && racks < worker.indexOf('app.route("/api/worker", workerPortal)'), "a rack set on the phone is not announced");

  const { Hono } = await import("hono");
  const { sheetsLookAfterSave } = await import("../src/api/lib/po-list-cache.ts");
  const kept = new Map();
  const app = new Hono();
  app.use("/r/*", sheetsLookAfterSave);
  app.all("/r/:status", (c) => c.text("", Number(c.req.param("status"))));
  const ask = (method, status) => app.request(`/r/${status}`, { method }, { SESSION_CACHE: { put: async (k, v) => void kept.set(k, v) } });
  await ask("GET", 200);
  await ask("POST", 409);
  assert.equal(kept.size, 0, "nothing was saved");
  await ask("POST", 200);
  assert.deepEqual([...kept.keys()], ["pos:version:hookka"]);
});

test("confirming an order tells the sheets after its dead stock parts are handed out", () => {
  const src = readFileSync(resolve(ROUTES, "sales-orders.ts"), "utf8");
  const confirm = src.slice(src.indexOf('app.post("/:id/confirm"'));
  const given = confirm.indexOf("await giveSpareToOrder(");
  const told = confirm.indexOf("await invalidateProductionListCaches(");
  assert.ok(given > 0 && told > given, "a sheet renewed in between would miss the parts, and the second notice can be refused");
});

test("the class is not empty — the enumeration is actually finding writers", () => {
  // Guards against a regex that silently stops matching and turns this whole
  // file into a no-op that passes forever.
  assert.ok(
    routeFiles().length >= 5,
    `Expected the sweep to find several production_orders writers, found ${routeFiles().length}. ` +
      `If the SQL was refactored (a helper, a query builder), update WRITE to match it — ` +
      `do not let this test pass by finding nothing.`,
  );
});

test("BUG-899: after dead stock, Swap and Damaged the one who saved gets the new sheet too", () => {
  for (const f of ["src/api/lib/spare-wip-hooks.ts", "src/api/routes/stock-adjustments.ts", "src/api/routes/stock-count.ts"]) {
    const src = readFileSync(resolve(process.cwd(), f), "utf8");
    assert.match(src, /await invalidateProductionListCaches\(/, f);
    assert.doesNotMatch(src, /bumpPoListCacheVersion/, `${f}: whoever saved would still be shown the old sheet`);
  }
});

test("BUG-899: after a Swap the sheet reads the swapped orders fresh, not only the list", () => {
  const page = readFileSync(resolve(process.cwd(), "src/pages/production/index.tsx"), "utf8");
  const call = page.split("<SwapPieces ")[1]?.split("/>}")[0] ?? "";
  assert.match(call, /mergeFreshPOs\(/, "the list answers with the old body while it rebuilds");
});
