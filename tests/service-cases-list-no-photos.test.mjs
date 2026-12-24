import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync("src/api/routes/service-cases.ts", "utf8");
const renames = JSON.parse(readFileSync("src/api/lib/column-rename-map.json", "utf8"));
const columns = src.match(/const LIST_COLUMNS_WITHOUT_PHOTOS = `([^`]+)`/)[1].split(",").map((c) => c.trim());
const rowToApi = src.slice(src.indexOf("function rowToApi("), src.indexOf("const LIST_COLUMNS_WITHOUT_PHOTOS"));
const map = renames.columns ?? renames;

test("the case list does not select the photos", () => {
  assert.ok(!columns.includes("issue_photos"));
  assert.match(src, /SELECT \$\{LIST_COLUMNS_WITHOUT_PHOTOS\} FROM service_cases/);
});

test("the case list selects every column rowToApi reads", () => {
  const read = [...rowToApi.matchAll(/\brow(?: as \{[^}]*\}\))?\.([A-Za-z_]+)/g)].map((m) => m[1]);
  assert.ok(read.length > 20);
  for (const key of new Set(read)) {
    // preCancelStatus is the camel half of a dual-key read; pre_cancel_status covers it.
    if (key === "issuePhotos" || key === "preCancelStatus") continue;
    const column = map[key] ?? key.toLowerCase();
    assert.ok(columns.includes(column), `${key} (${column}) is read but not selected`);
  }
});
