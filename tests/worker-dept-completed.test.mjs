// Worker portal › "Department completed today" on the Scan screen (owner 2026-11-12).
import { missingLangs } from "./worker-words.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

test("route: worker-authenticated, the scanned-into department first, leaders see all, holidays show the last working day", () => {
  const r = read("src/api/routes/worker.ts");
  const i = r.indexOf('app.get("/dept-completed"');
  assert.ok(i > 0, "route registered");
  const body = r.slice(i, r.indexOf("\n});\n", i));
  assert.match(body, /const auth = await getWorker\(c\);\n\s+if \(!auth\.ok\) return auth\.response;/);
  assert.match(body, /add\(now\);\n\s+own\.forEach\(add\);/, "current department first, then the worker's own set");
  assert.match(body, /\(auth\.worker\.position \?\? ""\) === "Operator Leader"/);
  assert.match(body, /getUTCDay\(\) === 0 \|\| holidays\.has\(d\)/, "Sunday or public holiday = not a working day");
  assert.match(body, /deptCompletedByDay\(c, DEFAULT_ORG_ID, \{ notBefore \}\)/, "Floor Live's own kept copy");
  assert.match(body, /Date\.now\(\) - Number\(saved\)/, "the age of the save is measured on the server's clock");
  assert.match(body, /production\.size === 0 \|\| production\.has\(d\)/, "non-production departments never listed (owner: nonprod 不需要show)");
  assert.doesNotMatch(body, /\b(INSERT|UPDATE|DELETE)\b/);
});

test("Scan screen carries the card; history pages through months; every string in four languages", () => {
  // On top when Scan opens, under the green card after each Complete, one card
  // that stays on the page (it reads once).
  const scan = read("src/pages/worker/scan.tsx");
  assert.match(scan, /<div className=\{calm && !rack \? "order-first" : result\.kind === "success" \? "" : "hidden"\}>\n\s+<DeptCompletedCard \/>/);
  assert.equal((scan.match(/<DeptCompletedCard \/>/g) ?? []).length, 1);
  const card = read("src/pages/worker/dept-completed-card.tsx");
  assert.match(card, /\/api\/worker\/dept-completed/);
  assert.match(card, /shiftMonth\(month, -1\)/);
  assert.match(card, /disabled=\{busy \|\| !canNext\}/, "no paging into the future");
  const keys = [...card.matchAll(/t\("(deptDone\.[a-zA-Z]+)"\)/g)].map((m) => m[1]);
  assert.ok(keys.length >= 10);
  for (const k of new Set(keys)) assert.deepEqual(missingLangs(k), [], k);
});
