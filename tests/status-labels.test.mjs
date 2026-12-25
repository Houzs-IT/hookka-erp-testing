// Stored codes are shown as words (one dictionary, src/lib/status-labels.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on Node 22+.
}

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { statusLabel, deptLabel, docNoOrDash } = await load("src/lib/status-labels.ts");
const { humanizeError } = await load("src/lib/humanize-error.ts");

test("known codes use the house words", () => {
  assert.equal(statusLabel("so", "READY_TO_SHIP"), "Pending Delivery");
  assert.equal(statusLabel("delivery", "LOADED"), "Dispatched");
  assert.equal(statusLabel("payment", "BANK_TRANSFER"), "Bank Transfer");
  assert.equal(statusLabel("role", "SUPER_ADMIN"), "Super Admin");
  assert.equal(deptLabel("FAB_SEW"), "Fabric Sewing");
});

test("an unknown code is title-cased, never shown raw", () => {
  assert.equal(statusLabel(null, "READY_TO_SHIP"), "Ready To Ship");
  assert.equal(statusLabel("so", "SOME_NEW_STATE"), "Some New State");
  assert.equal(statusLabel(null, "CN_ISSUED"), "CN Issued");
  assert.equal(statusLabel(null, "Already words"), "Already words");
  assert.equal(statusLabel(null, null), "");
  assert.equal(deptLabel(""), "—");
  assert.equal(docNoOrDash("  "), "—");
});

test("the two house badges default to the dictionary", () => {
  const badge = readFileSync("src/components/ui/badge.tsx", "utf8");
  const chip = readFileSync("src/components/ui/status-badge.tsx", "utf8");
  assert.ok(badge.includes("statusLabel(null, status)"));
  assert.equal(chip.split("label ?? statusLabel(kind, value)").length, 3);
});

test("an aborted request never reaches the screen as browser text", () => {
  const line = "That took too long. Please try again.";
  assert.equal(humanizeError(new Error("signal is aborted without reason")), line);
  assert.equal(humanizeError("signal is aborted without reason"), line);
  assert.equal(humanizeError({ name: "AbortError", message: "The user aborted a request." }), line);
  assert.equal(humanizeError(new Error("This operation was aborted"), "Couldn't load"), "Couldn't load");
});
