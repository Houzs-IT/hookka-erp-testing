// The payment terms offered for a supplier (owner 2026-12-29 「这个term 要可以放到75，90 和120」).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }
const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { SUPPLIER_TERMS } = await load("src/lib/supplier-terms.ts");
const { parseTermMonths } = await load("src/lib/cashflow-forecast.ts");

test("75, 90 and 120 days are offered, and the Cash Flow forecast reads every term offered", () => {
  assert.deepEqual(SUPPLIER_TERMS.map((t) => t.value), ["COD", "NET15", "NET30", "NET45", "NET60", "NET75", "NET90", "NET120"]);
  for (const t of SUPPLIER_TERMS) assert.equal(parseTermMonths(t.value).flagged, false, t.value);
});

test("the supplier form, the batch edit and the phone take the one list", () => {
  for (const p of ["src/pages/procurement/supplier-form-dialog.tsx", "src/pages/procurement/maintenance.tsx", "src/pages/m/screens/suppliers/sup-lib.ts", "src/pages/m/config/forms.ts"]) {
    const src = readFileSync(p, "utf8");
    assert.match(src, /SUPPLIER_TERMS\.map/, p);
    assert.doesNotMatch(src, /<option value="NET\d+">/, p);
  }
});
