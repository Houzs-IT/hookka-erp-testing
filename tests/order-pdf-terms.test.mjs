import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_asset-loader.mjs", pathToFileURL("./"));
const { salesOrderInputFromOrder, consignmentOrderInputFromOrder } = await import("../src/lib/unified-doc-download.ts");

test("sales and consignment orders print the customer's credit term", () => {
  for (const build of [salesOrderInputFromOrder, consignmentOrderInputFromOrder])
    for (const [customerTerms, said] of [["NET60", "NET 60"], ["NET30", "NET 30"], ["CASH", "CASH"], ["", "NET 30"], [undefined, "NET 30"], [null, "NET 30"]])
      assert.equal(build({ items: [], customerTerms }).terms, said, String(customerTerms));
});
