// mobile-so-open-by-number.test.mjs — BUG-2026-12-01-641 and BUG-2026-12-01-643.
//
// 641: a DO's "Sales Order" row opens /m/sales/<SO number>. The GET resolves the
// number, but every action endpoint only takes the real row id, so the lock check
// 404'd and an Edit button showed on a locked order. The detail page now swaps
// the address to the real id once the row loads.
//
// 643: mobile asked for a credit-override reason and retried, but the server never
// reads `creditOverride`, so the user hit the same error twice. The reason sheet now
// opens only when the server says an override is allowed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isCreditBlock, isOverridableCreditBlock } from "../src/pages/m/screens/delivery/credit-block.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("SO detail switches a number URL to the real id before any action runs (641)", () => {
  const src = read("src/pages/m/screens/SalesOrderDetail.tsx");
  assert.match(src, /if \(realId && realId !== id\) navigate\(`\/m\/sales\/\$\{encodeURIComponent\(realId\)\}`, \{ replace: true \}\)/);
  // The lock check waits until the address is the real id, so it never 404s on the number.
  assert.match(src, /useCachedJson<NonNullable<SoEligibility>>\(docId && docId === id && /);
});

test("credit override is offered only when the server allows it (643)", () => {
  const blocked = { code: "CREDIT_LIMIT_EXCEEDED", error: "Credit limit exceeded" };
  assert.equal(isCreditBlock(blocked), true);
  assert.equal(isOverridableCreditBlock(blocked), false);
  assert.equal(isOverridableCreditBlock({ ...blocked, overrideAllowed: true }), true);
  assert.equal(isOverridableCreditBlock(null), false);
  // The server today never sends overrideAllowed and never reads creditOverride.
  for (const f of ["src/api/routes/delivery-orders.ts", "src/api/routes/delivery-orders/_helpers.ts"]) {
    const api = read(f);
    assert.doesNotMatch(api, /overrideAllowed/);
    assert.doesNotMatch(api, /creditOverride/);
  }
  // Every mobile retry goes through the overridable guard.
  for (const f of ["src/pages/m/screens/delivery/actions.ts", "src/pages/m/screens/delivery/DeliverySheets.tsx"]) {
    assert.doesNotMatch(read(f), /\bisCreditBlock\(/, f);
  }
});
