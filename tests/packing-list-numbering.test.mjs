// ---------------------------------------------------------------------------
// Owner 2026-12-23: 「这些顺着123456789 item 不用新的DO 重新跳」. The container
// list numbers its lines 1..n through every DO and drop. Read from the PDF the
// real renderer produces.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_asset-loader.mjs", pathToFileURL("./"));
const { jsPDF } = await import("jspdf");
const { renderPackingSummary } = await import("../src/lib/generate-do-pdf.ts");

const line = (id) => ({ id, productCode: `X-${id}`, productName: `Item ${id}`, quantity: 1 });
const order = (n, address, ids) => ({ id: `do${n}`, doNo: `DO-${n}`, customerName: "Cust", hubName: "PG", deliveryAddress: address, items: ids.map(line) });
const extras = (ids, cat) => ({ items: Object.fromEntries(ids.map((i) => [i, { itemCategory: cat, customerPOId: "PO-1", salesOrderNo: "SO-1" }])) });

test("line numbers run on through every DO and drop", () => {
  const doc = new jsPDF({ unit: "mm", format: "a4", compress: false });
  renderPackingSummary(
    doc,
    [order(1, "1 Road A", ["a", "b"]), order(2, "1 Road A", ["c", "d", "e"]), order(3, "9 Road B", ["f"])],
    "PL-1",
    { do1: extras(["a", "b"], "SOFA"), do2: extras(["c", "d", "e"], "SOFA"), do3: extras(["f"], "BEDFRAME") },
  );
  const text = [...doc.output().matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1]);
  // The number is the cell printed just before the order cell.
  const numbers = text.flatMap((t, i) => (t.startsWith("Our SO:") ? [text[i - 1]] : []));
  assert.deepEqual(numbers, ["1", "2", "3", "4", "5", "6"]);
});
