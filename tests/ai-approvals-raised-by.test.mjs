// The Everyone view names who raised a change, and says so when the account was never stored.
import test from "node:test";
import assert from "node:assert/strict";

const { raisedByParts } = await import("../src/lib/ai-approvals.ts");

test("a named owner shows the name and the sign-in", () => {
  assert.deepEqual(raisedByParts("Violet", "violet@example.com"), { name: "Violet", login: "violet@example.com" });
});

test("no display name falls back to the sign-in, shown once", () => {
  assert.deepEqual(raisedByParts("", "violet@example.com"), { name: "violet@example.com", login: "" });
});

test("a change stored with no owner reads as not recorded (both empty)", () => {
  assert.deepEqual(raisedByParts("", ""), { name: "", login: "" });
  assert.deepEqual(raisedByParts("  ", undefined), { name: "", login: "" });
});
