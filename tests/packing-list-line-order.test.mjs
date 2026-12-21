// ---------------------------------------------------------------------------
// packing-list-line-order.test.mjs — owner 2026-12-21: "packing list 没有跟着DO
// 和跟着category ... 很难上货". The packing list now prints each DO's lines in the
// DO's own order (category, then customer PO) with a category band. One shared
// function, so the two papers cannot drift apart again.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_asset-loader.mjs", pathToFileURL("./"));
const { orderDoLines } = await import("../src/lib/generate-do-pdf.ts");

test("lines go BEDFRAME, SOFA, ACCESSORY, SERVICE, and one PO sits together inside its category", () => {
  const items = [{ id: "s1" }, { id: "b2" }, { id: "a1" }, { id: "s2" }, { id: "b1" }, { id: "v1" }, { id: "s3" }];
  const row = (cat, po) => ({ itemCategory: cat, customerPOId: po, salesOrderNo: "SO-1" });
  const extras = {
    items: {
      s1: row("SOFA", "PO-9"), s2: row("SOFA", "PO-3"), s3: row("SOFA", "PO-9"),
      b1: row("BEDFRAME", "PO-1"), b2: row("BEDFRAME", "PO-2"),
      a1: row("ACCESSORY", "PO-9"), v1: row("SERVICE", "PO-1"),
    },
  };
  assert.deepEqual(orderDoLines(items, extras).map((i) => i.id), ["b1", "b2", "s2", "s1", "s3", "a1", "v1"]);
  assert.equal(items[0].id, "s1", "the source list is not reordered");
});

test("the DO and the packing list both use it, and the manifest prints category bands", () => {
  const src = readFileSync(new URL("../src/lib/generate-do-pdf.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /const ordered = orderDoLines\(order\.items, extras\);/);
  assert.match(src, /const items = orderDoLines\(o\.items \|\| \[\], exDo\);/);
  assert.match(src, /content: catLabel\(exDo\?\.items\?\.\[next\?\.id \?\? ""\]\?\.itemCategory\)/);
  assert.match(src, /if \(doPagesFollow && y < pageH - 12\)/);
});
