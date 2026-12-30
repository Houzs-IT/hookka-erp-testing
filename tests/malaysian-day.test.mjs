// The factory's day begins at 00:00 in Malaysia, which is 16:00 UTC the day before.
// `new Date().toISOString().slice(0, 10)` is the UTC day: until 08:00 it is yesterday,
// and on the first of a month it is last month.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { reconcileCompletedAt } from "../src/api/lib/job-card-completed-at.ts";

test("the moment of a completion is compared with its date as a day in Malaysia", () => {
  const early = "2026-12-27T23:40:00.000Z"; // 07:40 on 28 Dec
  assert.equal(reconcileCompletedAt("2026-12-28", early), early, "saved again with its own date: kept");
  assert.equal(reconcileCompletedAt("2026-12-27", early), null, "dated to the day before: it is not that day's moment");
  const evening = "2026-12-27T11:28:50.220Z"; // 19:28 on 27 Dec
  assert.equal(reconcileCompletedAt("2026-12-27", evening), evening);
  assert.equal(reconcileCompletedAt("2026-12-28", evening), null);
  assert.equal(reconcileCompletedAt("2026-12-28", "no date"), null);
});

/** The month of an AI bill is counted from UTC stamps, on purpose. */
const UTC_ON_PURPOSE = new Set(["api/lib/agent-console.ts", "api/routes/agent-console.ts"]);

test("nothing takes the UTC day or month for today", () => {
  const src = new URL("../src/", import.meta.url);
  const found = [];
  for (const entry of readdirSync(src, { recursive: true })) {
    const file = String(entry).replaceAll("\\", "/");
    if (!/\.tsx?$/.test(file) || UTC_ON_PURPOSE.has(file)) continue;
    const text = readFileSync(new URL(file, src), "utf8");
    const code = text.split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
    for (const m of code.matchAll(/(new Date\(\)\.toISOString\(\)|\bnowIso)\.(split\("T"\)\[0\]|(slice|substring)\(0, ?(7|10)\))/g))
      found.push(`${file}: ${m[0]}`);
  }
  // schedule-proposals: the day beside `taken_at` in the plan log, which nobody reads.
  assert.deepEqual(found.filter((f) => !f.startsWith("api/lib/schedule-proposals.ts")), [], "use todayYmdMY() or monthYmdMY() from src/lib/utils.ts");
});
