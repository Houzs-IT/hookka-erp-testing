// The factory's day begins at 00:00 in Malaysia, which is 16:00 UTC the day before.
// The moment of a completion is stored in UTC, its date as the day in Malaysia.
import assert from "node:assert/strict";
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
