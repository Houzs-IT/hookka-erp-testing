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

const row = (cat, po, so = "SO-1") => ({ itemCategory: cat, customerPOId: po, salesOrderNo: so });
const ids = (items, extras) => orderDoLines(items, extras).map((x) => x.it.id);

test("lines go BEDFRAME, SOFA, ACCESSORY, SERVICE, and one PO sits together inside its section", () => {
  const items = [{ id: "s1" }, { id: "b2" }, { id: "a1" }, { id: "s2" }, { id: "b1" }, { id: "v1" }, { id: "s3" }];
  const extras = {
    items: {
      s1: row("SOFA", "PO-9"), s2: row("SOFA", "PO-3"), s3: row("SOFA", "PO-9"),
      b1: row("BEDFRAME", "PO-1"), b2: row("BEDFRAME", "PO-2"),
      a1: row("ACCESSORY", "PO-77"), v1: row("SERVICE", "PO-1"),
    },
  };
  assert.deepEqual(ids(items, extras), ["b1", "b2", "s2", "s1", "s3", "a1", "v1"]);
  assert.equal(items[0].id, "s1", "the source list is not reordered");
});

test("a sofa's accessory goes under that PO's sofas, inside the SOFA section (owner 2026-12-21)", () => {
  const items = [{ id: "a9" }, { id: "s9a" }, { id: "s3" }, { id: "a-bed" }, { id: "b1" }, { id: "a3" }, { id: "s9b" }];
  const extras = {
    items: {
      a9: row("ACCESSORY", "PO-9", "SO-0"), s9a: row("SOFA", "PO-9"), s9b: row("SOFA", "PO-9"),
      s3: row("SOFA", "PO-3"), a3: row("ACCESSORY", "PO-3"),
      b1: row("BEDFRAME", "PO-5"), "a-bed": row("ACCESSORY", "PO-5"),
    },
  };
  const out = orderDoLines(items, extras);
  assert.deepEqual(out.map((x) => x.it.id), ["b1", "s3", "a3", "s9a", "s9b", "a9", "a-bed"]);
  assert.deepEqual(out.map((x) => x.category), ["BEDFRAME", "SOFA", "SOFA", "SOFA", "SOFA", "SOFA", "ACCESSORY"]);
});

test("with no customer PO the sofa's accessory follows by our SO", () => {
  const items = [{ id: "a" }, { id: "s" }, { id: "x" }];
  const extras = { items: { a: row("ACCESSORY", "", "SO-2"), s: row("SOFA", "", "SO-2"), x: row("ACCESSORY", "", "SO-8") } };
  assert.deepEqual(ids(items, extras), ["s", "a", "x"]);
});

test("the DO and the packing list both use it, and the manifest prints category bands", () => {
  const src = readFileSync(new URL("../src/lib/generate-do-pdf.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /const ordered = orderDoLines\(order\.items, extras\);/);
  assert.match(src, /const ordered = orderDoLines\(o\.items \|\| \[\], exDo\);/);
  assert.match(src, /content: catLabel\(ordered\[rowItem\[r \+ 1\] as number\]\?\.category\)/);
  const unified = readFileSync(new URL("../src/lib/build-unified-doc-data.ts", import.meta.url), "utf8");
  assert.match(unified, /orderDoLineKeys\(input\.items\.map\(\(it\) => it\.extra\)\)/);
  assert.match(src, /if \(doPagesFollow && y < pageH - 12\)/);
});
