// A scan that lost the database half way left its card finished without its WIP stock,
// and the second try said "already done". Now the card and all it posts are stored
// together or not at all, on every way a card is finished.
import test from "node:test";
import assert from "node:assert/strict";
import { everyBreak, WAYS } from "./_scan-whole.mjs";

for (const way of Object.keys(WAYS)) {
  // Compared per batch (quantity, cost, what is left), with the cards in both orders.
  const twoBatches = way.includes("two batches");
  test(`${way}: broken at every statement and tried again, every table ends as if nothing had happened`, async () => {
    const { wrong, broken, statements, state } = await everyBreak(way, twoBatches ? { modes: ["lost"], every: 3 } : {});
    assert.deepEqual(wrong, []);
    // The run says something: it did break, and it did post.
    assert.ok(broken >= statements / (twoBatches ? 6 : 2), `${broken} of 2 x ${statements}`);
    for (const t of ["labor_post_marks", "wip_cascade_log", twoBatches ? "taken" : "cost_ledger"]) assert.ok(state[t]?.length, t);
    if (twoBatches) assert.equal(state.taken.filter((b) => b.qty > 0).length, 2, JSON.stringify(state.taken));
  });
}
