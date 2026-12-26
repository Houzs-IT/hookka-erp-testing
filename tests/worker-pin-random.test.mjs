// A PIN the system makes up comes from the secure generator, evenly.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const { generateRandomPin } = await import(pathToFileURL(resolve(process.cwd(), "src/api/routes/workers.ts")).href);

test("the PIN comes from crypto, with out-of-range draws thrown away", (t) => {
  const draws = [0xffffffff, 4_294_000_000, 4_293_999_999, 7];
  t.mock.method(crypto, "getRandomValues", (a) => {
    a[0] = draws.shift();
    return a;
  });
  t.mock.method(Math, "random", () => assert.fail("Math.random used for a PIN"));
  assert.equal(generateRandomPin(), "999999");
  assert.equal(generateRandomPin(), "000007");
  assert.equal(draws.length, 0);
});
