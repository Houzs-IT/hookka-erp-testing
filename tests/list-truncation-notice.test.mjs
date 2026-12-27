import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { capList, LIST_TRUNCATED_HEADER } from "../src/api/lib/list-cap.ts";

function fakeCtx() {
  const headers = {};
  return { headers, header: (k, v) => { headers[k] = v; } };
}

test("a list that fits is returned whole and unflagged", () => {
  const c = fakeCtx();
  assert.deepEqual(capList(c, [1, 2, 3], 3), [1, 2, 3]);
  assert.equal(c.headers[LIST_TRUNCATED_HEADER], undefined);
  assert.deepEqual(capList(c, null, 3), []);
});

test("the N+1th row means the list was cut: N rows back, header set", () => {
  const c = fakeCtx();
  assert.deepEqual(capList(c, [1, 2, 3, 4], 3), [1, 2, 3]);
  assert.equal(c.headers[LIST_TRUNCATED_HEADER], "3");
});

// Every capped list route fetches one extra row and passes through capList,
// so the cut is reported instead of silent.
const ROUTES = {
  "accounting.ts": 3,
  "agent-console.ts": 1,
  "assistant-history.ts": 1,
  "credit-notes.ts": 1,
  "delivery-agent.ts": 1,
  "files.ts": 1,
  "raw-materials.ts": 1,
  "schedule-proposals.ts": 1,
  "qc-inspections.ts": 1,
  "warehouse.ts": 1,
  "worker-penalties.ts": 1,
  "outsource-piece.ts": 1,
};

test("capped list routes ask for N+1 and report the cut", () => {
  for (const [f, n] of Object.entries(ROUTES)) {
    const src = readFileSync(`src/api/routes/${f}`, "utf8");
    const calls = src.match(/capList\(\s*c,/g) ?? [];
    assert.equal(calls.length, n, `${f}: capList calls`);
    assert.doesNotMatch(src, /DESC LIMIT (200|500|1000)["`]/, `${f}: a silent LIMIT is left`);
  }
});

// The lists with a way past the cap report it through cutPage (older-list.ts).
test("lists with older pages report the cut through cutPage", () => {
  assert.match(readFileSync("src/api/lib/older-list.ts", "utf8"), /capList\(c, all, OLDER_PAGE\)/);
  for (const f of ["delivery-returns.ts", "stock-adjustments.ts", "service-orders.ts", "service-cases.ts"]) {
    assert.match(readFileSync(`src/api/routes/${f}`, "utf8"), /cutPage\(c, ask, /, f);
  }
});

test("the browser turns the header into a one-time warning", () => {
  const client = readFileSync("src/lib/api-client.ts", "utf8");
  assert.match(client, /X-List-Truncated/);
  assert.match(client, /hookka:list-truncated/);
  const toast = readFileSync("src/components/ui/toast.tsx", "utf8");
  assert.match(toast, /addEventListener\("hookka:list-truncated"/);
  assert.match(toast, /warnedTruncated/);
});
