// Swap: which finished piece each picked row is offered first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { suggestPairs } from "../src/lib/order-piece-suggest.ts";

const from = (...ids) => ids.map((id) => ({ jobCardId: id.replace("!", ""), reason: id.endsWith("!") ? "Delivers on 27 Dec" : "" }));

test("each row gets its own piece, never one that cannot be taken", () => {
  assert.deepEqual(suggestPairs([
    { to: { jobCardId: "a", reason: "" }, from: from("x!", "y", "z") },
    { to: { jobCardId: "b", reason: "" }, from: from("y", "z") },
    { to: { jobCardId: "c", reason: "" }, from: from("y", "z") },
    { to: { jobCardId: "d", reason: "The order is on hold" }, from: from("w") },
  ]), { a: "y", b: "z" });
});

test("a piece of an order delivered sooner or on the same day is not offered by itself", () => {
  const to = (id) => ({ jobCardId: id, reason: "", deliveryDate: "2027-01-17" });
  const piece = (jobCardId, deliveryDate) => ({ jobCardId, reason: "", deliveryDate });
  assert.deepEqual(suggestPairs([
    { to: to("a"), from: [piece("x", "2027-01-20"), piece("y", "2027-01-17"), piece("z", "2027-01-12")] },
    { to: to("b"), from: [piece("x", "2027-01-20"), piece("y", "2027-01-17"), piece("z", "2027-01-12")] },
    { to: to("c"), from: [piece("n", null)] },
  ]), { a: "x", c: "n" });
});
