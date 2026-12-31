// The tests of scan-saved-whole-*.test.mjs. Each way of finishing a card is broken at
// every statement, which takes minutes, so the ways are spread over files that run
// side by side; the first file checks that none is left out.
import test from "node:test";
import assert from "node:assert/strict";
import { everyBreak, WAYS } from "./_scan-whole.mjs";

export const PARTS = [
  ["the Packing sticker that finishes the order, its Fibre with it"],
  ["a schedule barcode", "Foam Bonding, with its cutting", "the sticker of a whole department"],
  ["the sewing sticker", "the sewing sticker, its material in two batches", "the upholstery sticker of the last part"],
  ["the carton of pillows", "one date typed in the office", "the clean-up of a half scanned card"],
  ["a schedule barcode, on their phone", "the sticker of a whole department, on their phone", "the sewing sticker, on their phone", "the sewing sticker, its material in two batches, on their phone", "the upholstery sticker of the last part, on their phone"],
];

export function testPart(n) {
  if (n === 0) test("every way of finishing a card is in one of the files", () => assert.deepEqual(PARTS.flat().sort(), Object.keys(WAYS).sort()));
  for (const way of PARTS[n]) {
    // Compared per batch (quantity, cost, what is left), with the cards in both orders.
    const twoBatches = way.includes("two batches");
    test(`${way}: broken at every statement and tried again, every table ends as if nothing had happened`, async () => {
      const { wrong, broken, statements, state } = await everyBreak(way, twoBatches ? { modes: ["lost"], every: 3 } : {});
      // Said at once: the report at the end can be cut off with the process.
      if (wrong.length > 0) console.log(`${wrong.length} wrong`, JSON.stringify(wrong.slice(0, 4), null, 1).slice(0, 6000));
      assert.deepEqual(wrong, []);
      // The run says something: it did break, and it did post.
      assert.ok(broken >= statements / (twoBatches ? 6 : 2), `${broken} of 2 x ${statements}`);
      // A pillow is packed in no minutes of its own: goods and material, no labour.
      const carton = way === "the carton of pillows";
      for (const t of [carton ? "fg_units" : "labor_post_marks", "wip_cascade_log", twoBatches ? "taken" : "cost_ledger"]) assert.ok(state[t]?.length, t);
      if (twoBatches) assert.equal(state.taken.filter((b) => b.qty > 0).length, 2, JSON.stringify(state.taken));
    });
  }
}
