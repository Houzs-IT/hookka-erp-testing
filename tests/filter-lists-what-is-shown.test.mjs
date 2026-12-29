// Owner 29 Dec 2026: "customer cannot choose". The Customers column of the delivery
// orders shows a name its row holds under another name, so its filter offered only
// "(blank) 50" (sorting, the text filter and the export read the same nothing). A
// column whose cell is worked out says what its filter lists, or has no filter arrow.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Fields of a row whose type is declared in another file.
const FIELDS = new Set(["src/pages/invoices/price-summary.tsx unitPriceSen"]);

/** The object literal that starts at `from`. */
function literal(src, from) {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(from, i + 1);
  }
  return "";
}

function columnsThatFilterNothing(file, src) {
  const out = [];
  for (const m of src.matchAll(/\{(?:\s*\/\/[^\n]*\n)*\s*key:\s*"([^"]+)"/g)) {
    const column = literal(src, m.index);
    const key = m[1];
    if (!/label/.test(column) || !/render/.test(column) || /filterAccessor|noFilter/.test(column)) continue;
    const render = column.slice(column.indexOf("render"));
    if (new RegExp(`\\.${key.replace(/\./g, "\\.")}\\b`).test(render)) continue;
    const value = render.match(/render:\s*\(\s*(\w+)/)?.[1];
    if (value && render.match(new RegExp(`\\b${value}\\b`, "g")).length > 1) continue;
    if (new RegExp(`(?<![\\w"])${key.replace(/\./g, "\\.")}\\??\\s*:\\s*(?!")`).test(src.replace(column, ""))) continue;
    if (!FIELDS.has(`${file} ${key}`)) out.push(`${file}: ${key}`);
  }
  return out;
}

test("every grid column with a filter arrow has something to list", () => {
  const files = execFileSync("git", ["grep", "-l", "DataGrid", "--", "src/pages"], { encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".tsx"));
  assert.ok(files.length > 20);
  assert.deepEqual(files.flatMap((f) => columnsThatFilterNothing(f, readFileSync(f, "utf8"))), []);
});

test("the check sees the fault it is for", () => {
  const col = (extra) => `[{ key: "customerCount", label: "Customers",${extra} render: (_v, row) => <b>{row.customerName}</b> }]`;
  assert.deepEqual(columnsThatFilterNothing("x", col("")), ["x: customerCount"]);
  assert.deepEqual(columnsThatFilterNothing("x", col(" filterAccessor: (row) => row.customerName,")), []);
});

test("the delivery orders list filters by the customer's name and the state shown", () => {
  const src = readFileSync("src/pages/delivery/index.tsx", "utf8");
  assert.match(src, /key: "customerCount",[\s\S]{0,140}filterAccessor: \(row\) => row\.customerName,/);
  assert.match(src, /filterAccessor: statesOfRow,\s*sortAccessor: statesOfRow,/);
});

test("sorting and the text filter read the same value when the row has no such field", () => {
  const grid = readFileSync("src/components/ui/data-grid.tsx", "utf8");
  assert.match(grid, /matchesFilter\(getNestedValue\(row, key\) \?\? columns\.find\(\(c\) => c\.key === key\)\?\.filterAccessor\?\.\(row\), val\)/);
  assert.match(grid, /getNestedValue\(a, sortKey\) \?\? sortCol\?\.filterAccessor\?\.\(a\)/);
});
