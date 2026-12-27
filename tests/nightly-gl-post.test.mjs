// The nightly ledger posting asked the ledger once per purchase invoice, so the
// caller gave up after 60 seconds and the two sweeps behind it might not run.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { needsSqlite } from "./_sqlite-d1.mjs";
import { world, imp } from "./_nightly-gl-world.mjs";

globalThis.fetch = async () => {
  throw new Error("network disabled");
};

const { runNightlyGlPostings } = await imp("src/api/lib/nightly-gl-post.ts");
const { sweepCancelledInvoiceReversals } = await imp("src/api/routes/invoices.ts");
const { backfillPiGlPostings } = await imp("src/api/routes/purchase-invoices.ts");

const MANY = process.env.PG_TEST_URL ? 20 : 300;
/** "sourceType sourceId legNo account dr cr", in a fixed order. */
const legs = (w) => w.written()
  .map((r) => `${r.sourceType ?? r.source_type} ${r.sourceId ?? r.source_id} ${r.legNo ?? r.leg_no} ${r.accountCode ?? r.account_code} ${Number(r.debitSen ?? r.debit_sen)} ${Number(r.creditSen ?? r.credit_sen)}`)
  .sort();
const expected = [
  "invoice_void inv-miss-0001 1 300-0000 0 7000",
  "invoice_void inv-miss-0001 2 500-0000 7000 0",
  "purchase_invoice pi-miss-0001 1 601-0000 10000 0",
  "purchase_invoice pi-miss-0001 2 706-0000 600 0",
  "purchase_invoice pi-miss-0001 3 400-0000 0 10600",
];

test("nothing missing: nothing written, and the questions do not grow with the invoices", needsSqlite, async () => {
  const w = world({ posted: MANY });
  const r = await runNightlyGlPostings(w.DB, "hookka");
  assert.deepEqual([r.ok, r.piBackfillRan, r.cancelSweepRan, r.opbSweepRan], [true, true, true, true]);
  assert.deepEqual([r.scanned, r.alreadyPosted, r.openingSkipped, r.posted, r.failed], [MANY + 2, MANY + 1, 1, 0, 0]);
  assert.deepEqual([r.cancelSweep.scanned, r.cancelSweep.needingReversal], [MANY + 2, 0]);
  assert.deepEqual([r.opbSweep.scanned, r.opbSweep.missingGl, r.opbSweep.skipped], [MANY + 1, 0, [{ billNo: "OB-EMPTY", reason: "no line items" }]]);
  assert.deepEqual(legs(w), []);
  // Two questions for the invoices, two for the cancelled ones, four for the bills (one has no lines), one for the due dates.
  assert.ok(w.asked.count <= 9, `asked ${w.asked.count}`);
});

test("some missing: only those are posted, with the same legs; a second run adds nothing", needsSqlite, async () => {
  const w = world({ posted: 5, missing: 3 });
  const r = await runNightlyGlPostings(w.DB, "hookka");
  assert.deepEqual([r.posted, r.alreadyPosted, r.openingSkipped, r.failed, r.postedRm], [3, 6, 1, 0, 318]);
  assert.deepEqual(r.samples.map((s) => s.piNo), ["PI-MISS-0001", "PI-MISS-0002", "PI-MISS-0003"]);
  assert.equal(r.cancelSweep.needingReversal, 3);
  assert.deepEqual(r.opbSweep.fixed.map((f) => [f.billNo, f.totalSen]).sort(), [["OB-MISS-0001", 5000], ["OB-MISS-0002", 5000], ["OB-MISS-0003", 5000]]);
  const after = legs(w);
  for (const e of expected) assert.ok(after.includes(e), e);
  assert.equal(after.length, 3 * 3 + 3 * 2 + 3 * 2);
  assert.ok(!after.some((l) => /opening|draft|cancelled|hidden|never|voided|empty/i.test(l)));

  const again = await runNightlyGlPostings(w.DB, "hookka");
  assert.deepEqual([again.posted, again.cancelSweep.needingReversal, again.opbSweep.missingGl], [0, 0, 0]);
  assert.deepEqual(legs(w), after);
});

test("the button's dry run and limit answer as before", needsSqlite, async () => {
  const w = world({ posted: 2, missing: 3 });
  const dry = await backfillPiGlPostings(w.DB, "hookka", { dry: true });
  assert.deepEqual([dry.dry, dry.posted, dry.alreadyPosted], [true, 3, 3]);
  const one = await backfillPiGlPostings(w.DB, "hookka", { limit: 1 });
  assert.equal(one.posted, 1);
  assert.deepEqual(Object.keys(one).sort(), ["alreadyPosted", "dry", "failed", "failures", "from", "openingSkipped", "posted", "postedRm", "samples", "scanned"]);
  assert.equal(w.written().length, 3);
});

test("two runs at the same moment post each document once", needsSqlite, async () => {
  const w = world({ posted: 2, missing: 2 });
  const both = await Promise.all([runNightlyGlPostings(w.DB, "hookka"), runNightlyGlPostings(w.DB, "hookka")]);
  assert.ok(both.some((r) => r.ok));
  await runNightlyGlPostings(w.DB, "hookka");
  const keys = w.written().map((r) => `${r.sourceType ?? r.source_type} ${r.sourceId ?? r.source_id} ${r.accountCode ?? r.account_code}`);
  assert.equal(new Set(keys).size, keys.length, "no document has a leg twice");
  assert.equal(keys.length, 2 * 3 + 2 * 2 + 2 * 2);
});

test("a second run that reverses an invoice while the first is reading it does not reverse it twice", needsSqlite, async () => {
  const w = world({ posted: 0, missing: 1 });
  // The other run does its whole work after the first of the two reads about the invoice.
  let other = null;
  const slow = (s) => new Proxy(s, {
    get: (t, k) => {
      if (k === "bind") return (...a) => slow(t.bind(...a));
      if (k !== "all" && k !== "first") return typeof t[k] === "function" ? t[k].bind(t) : t[k];
      return async (...a) => {
        const out = await t[k](...a);
        if (!other) await (other = sweepCancelledInvoiceReversals(w.DB, true));
        return out;
      };
    },
  });
  const DB = {
    ...w.DB,
    prepare: (sql) => (/FROM ledger_journal_entries\s+WHERE source(Id|Type) = .*(sourceId = \?|'invoice%')/s.test(sql) ? slow(w.DB.prepare(sql)) : w.DB.prepare(sql)),
  };
  await sweepCancelledInvoiceReversals(DB, true).catch(() => {});
  assert.equal((await other)?.needingReversal, 1, "the other run did its work in between");
  assert.equal(w.written().length, 2, "one reversal, two legs");
});

for (const [broken, sql, ran] of [
  ["invoice backfill", "FROM purchase_invoices", [false, true, true]],
  ["cancel sweep", "FROM invoices WHERE status", [true, false, true]],
  ["bill sweep", "FROM other_party_bills", [true, true, false]],
]) {
  test(`a failing ${broken} does not stop the other parts, and the reply says so`, needsSqlite, async () => {
    const w = world({ posted: 1, missing: 1 });
    const DB = {
      ...w.DB,
      prepare: (s) => {
        if (s.includes(sql)) throw new Error("boom");
        return w.DB.prepare(s);
      },
    };
    const quiet = console.error;
    console.error = () => {};
    const r = await runNightlyGlPostings(DB, "hookka").finally(() => (console.error = quiet));
    assert.deepEqual([r.piBackfillRan, r.cancelSweepRan, r.opbSweepRan], ran);
    assert.equal(r.ok, ran[0]);
    const types = new Set(w.written().map((l) => l.sourceType ?? l.source_type));
    assert.deepEqual(["purchase_invoice", "invoice_void", "other_party_bill"].map((t) => types.has(t)), ran);
  });
}

test("the nightly caller waits 180 s and tries once more", () => {
  const yml = readFileSync(".github/workflows/nightly-pi-gl-backfill.yml", "utf8");
  assert.match(yml, /--max-time 180\b/);
  assert.match(yml, /for try in 1 2; do/);
});
