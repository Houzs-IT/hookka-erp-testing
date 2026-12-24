// Child rows as single history fields (BUG-2026-12-25-975).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on Node 22+.
}

const { lineFields } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/audit-lines.ts")).href);

test("lineFields: one field per line value, repeats numbered, empties left out, dots do not split", () => {
  const rows = [
    { code: "ABC", qty: 1, note: "" },
    { code: "ABC", qty: 2, note: null },
    { code: "X.1", qty: 0 },
  ];
  assert.deepEqual(lineFields(rows, (r) => r.code, ["qty", "note"]), {
    "ABC.qty": 1,
    "ABC (2).qty": 2,
    "X 1.qty": 0,
  });
});
