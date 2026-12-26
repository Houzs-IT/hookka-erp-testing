// Only one unit is readable without sign-in: every named GET under
// /api/fg-units stays behind it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("named fg-units reads are not on the no-sign-in path", () => {
  const src = readFileSync("src/api/lib/auth-middleware.ts", "utf8");
  const re = new RegExp(src.match(/const FG_UNIT_PUBLIC_GET_RE = \/(.+)\/;/)[1]);
  const named = [...readFileSync("src/api/routes/fg-units.ts", "utf8").matchAll(/^app\.get\("\/([a-z][^"/:]*)"/gm)].map((m) => m[1]);
  assert.ok(named.includes("ledger-reconciliation"));
  for (const n of named) assert.equal(re.test(`/api/fg-units/${n}`), false, n);
  assert.equal(re.test("/api/fg-units/fgu-po1-1-1"), true);
});
