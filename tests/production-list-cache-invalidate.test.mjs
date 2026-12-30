// ---------------------------------------------------------------------------
// production-list-cache-invalidate.test.mjs
//
// Lock test for the 2026-06-24 "WOOD_CUT invisible" incident.
//
// Symptom: a dept-grid cell edit with NO PO-status change (a PIC assignment or
// a completion-date set) was written to job_cards (proven via ?fresh=1 reads)
// but stayed INVISIBLE on the operator grid for a full day across many
// refreshes — SO-2606-160/161/152 WOOD_CUT showed COMPLETED + a PIC in the DB
// yet the grid showed WAITING / blank.
//
// Root cause: a write only marked the stored list as old and relied on a refresh
// behind the answer. When that refresh failed, the old list was shown for ever.
//
// Since 27 Dec 2026 there is one stored list (production-orders/kept-list.ts) and two
// guards: every write gives the list a new version (here), and a copy that was not
// compared with the database for five minutes is never shown, however often the
// refresh behind the answer fails (tests/kept-list.test.mjs, "when the renewals fail"
// and "a change nobody announced").
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { invalidateProductionListCaches } from "../src/api/lib/po-list-cache.ts";

const SRC =
  readFileSync(
    resolve(process.cwd(), "src/api/routes/production-orders.ts"),
    "utf8",
  ) +
  "\n\n" +
  readFileSync(
    resolve(process.cwd(), "src/api/routes/production-orders/_helpers.ts"),
    "utf8",
  );

test("a write gives the list a new version, for everybody and for the one who saved", async () => {
  const kept = new Map([["pos:version:org-1", "100"]]);
  const c = {
    env: { SESSION_CACHE: { put: async (k, v) => void kept.set(k, v) } },
    get: (k) => (k === "userId" ? "editor" : undefined),
  };
  await invalidateProductionListCaches(c, "org-1");
  const version = kept.get("pos:version:org-1");
  assert.ok(Number(version) > 100, "a stored list would still pass for up to date");
  assert.equal(kept.get("pos:wrote:org-1:editor"), version, "the editor could be shown the list from before the save");
});

// ---------------------------------------------------------------------------
// 2026-07-22 — the same class of bug, one module over.
//
// SO-2607-120 went ON_HOLD at 14:22:26Z and cascadeSOStatusToPOs flipped all 6
// downstream production_orders to ON_HOLD in the same batch. The Fab Sew sheet
// still rendered 11 plain PENDING rows: its snapshot had been built at 06:19Z
// and NOTHING in sales-orders.ts invalidated it. The owner read that as "the
// hold didn't run in the backend".
//
// The SO/CO status cascade writes production_orders.status from OUTSIDE
// production-orders.ts, so it must tell the dept sheets itself. (The other
// lists and the dashboard have snapshots of their own, wiped next to it.)
// ---------------------------------------------------------------------------
const CASCADE_SOURCES = [
  // stockPieceCount: finished stock pieces the cancel sent back to the shelf.
  ["src/api/routes/sales-orders.ts", "sales", "cascade && (cascade.affectedPoCount > 0 || cascade.stockPieceCount > 0)"],
  ["src/api/routes/consignment-orders.ts", "consignment", "cascadedPoCount > 0"],
];

for (const [file, kind, gate] of CASCADE_SOURCES) {
  test(`${kind} status cascade (ON_HOLD / CANCELLED / RESUME) tells the dept sheets and the order lists`, () => {
    let src = readFileSync(resolve(process.cwd(), file), "utf8");
    // sales-orders.ts keeps its module-level helpers in a sibling
    // sales-orders/_helpers.ts (moved verbatim); include it so the source-grep
    // guards still see the moved code. consignment-orders.ts was NOT split.
    if (file === "src/api/routes/sales-orders.ts") {
      src +=
        "\n\n" +
        readFileSync(
          resolve(process.cwd(), "src/api/routes/sales-orders/_helpers.ts"),
          "utf8",
        );
    }
    assert.match(
      src,
      new RegExp(`invalidateOrderCascadeSnapshots\\(c\\.var\\.DB, orgId, "${kind}"\\)`),
      `${file} must wipe the snapshot rows after a status cascade — the freshness ` +
        `probe is documented as unreliable.`,
    );
    assert.match(
      src,
      /invalidateProductionListCaches\(c, orgId\)/,
      `${file} must tell the stored production list — a hold stayed invisible on the ` +
        `Fab Sew sheet (SO-2607-120, 2026-07-22), and whoever set it looks there next.`,
    );
    assert.ok(
      src.includes(gate),
      `${file} must gate the invalidation on the cascade actually touching POs ` +
        `(\`${gate}\`) so an ordinary field edit pays nothing.`,
    );
  });
}

test("po-list-cache lib stays the single home of the KV version key", () => {
  const lib = readFileSync(
    resolve(process.cwd(), "src/api/lib/po-list-cache.ts"),
    "utf8",
  );
  assert.match(lib, /export async function bumpPoListCacheVersion/);
  assert.match(lib, /pos:version:\$\{orgId\}/);
  // production-orders.ts must import it, not redeclare a second copy that
  // could drift from the key format the read path uses.
  assert.doesNotMatch(
    SRC,
    /async function bumpPoListCacheVersion/,
    "production-orders.ts must import bumpPoListCacheVersion from ../lib/po-list-cache " +
      "rather than keeping a private duplicate.",
  );
  assert.match(SRC, /from "\.\.\/lib\/po-list-cache"/);
});

test("applyPoUpdate invalidates the production list caches on every edit", () => {
  const start = SRC.indexOf("async function applyPoUpdate");
  assert.ok(start >= 0, "applyPoUpdate must exist");
  const after = SRC.slice(start + 1);
  const end = after.search(/\n(?:async )?function /);
  const body = end < 0 ? after : after.slice(0, end);
  assert.match(
    body,
    /invalidateProductionListCaches\(c, orgId\)/,
    "applyPoUpdate (the single-PATCH write path, also reused by the bulk-patch " +
      "loopback) must call invalidateProductionListCaches so a PIC / completion " +
      "edit refreshes the grid cache.",
  );
});
