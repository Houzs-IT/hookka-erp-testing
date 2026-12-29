// An option list ({value, priceSen}) is known by the option's name (BUG-2026-12-29-164448).
import test from "node:test";
import assert from "node:assert/strict";
import { linesDropError } from "../src/api/lib/keep-lines.ts";

const now = { specials: [{ value: "Cover", priceSen: 5000 }, { value: "Backrest", priceSen: 0 }] };

test("an option's price may change and an option may be added; none may be left out or renamed", () => {
  assert.equal(linesDropError(now, { specials: [{ value: "Cover", priceSen: 5000 }, { value: "Backrest", priceSen: 5000 }] }), null);
  assert.equal(linesDropError(now, { specials: [...now.specials, { value: "Drawer", priceSen: 1 }] }), null);
  assert.match(linesDropError(now, { specials: [{ value: "Cover", priceSen: 5000 }] }), /would drop .*Backrest/);
  assert.match(linesDropError(now, { specials: [{ value: "Cover", priceSen: 5000 }, { value: "Back rest", priceSen: 0 }] }), /would drop .*Backrest/);
  assert.match(linesDropError(now, { specials: [{ value: "Cover", priceSen: 5000 }, { value: "Backrest ", priceSen: 0 }] }), /spaces around it/);
});

test("a value that is an amount, or is there twice, does not tell lines apart", () => {
  const amounts = { rates: [{ value: 1 }, { value: 2 }] };
  assert.match(linesDropError(amounts, { rates: [{ value: 1 }, { value: 2, note: "x" }] }), /nothing to tell them apart/);
  const twice = { specials: [{ value: "Cover", priceSen: 1 }, { value: "Cover", priceSen: 2 }] };
  assert.match(linesDropError(twice, { specials: [{ value: "Cover", priceSen: 1 }, { value: "Cover", priceSen: 3 }] }), /nothing to tell them apart/);
});
