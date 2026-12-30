import assert from "node:assert/strict";
import test from "node:test";
import { dayMY } from "../src/lib/utils.ts";

test("the day of a stored moment is the day in Malaysia", () => {
  for (const [at, day] of [
    ["2026-12-27T23:40:00.000Z", "2026-12-28"], ["2026-12-27T15:59:59Z", "2026-12-27"], ["2026-12-27T16:00:00Z", "2026-12-28"],
    ["2026-12-28T07:40:00+08:00", "2026-12-28"], ["2026-12-31T23:00:00Z", "2027-01-01"],
    ["2026-12-27", "2026-12-27"], ["2026-12-27T21:30", "2026-12-27"], ["2026-12-27 21:30:00", "2026-12-27"],
    ["", ""], [null, ""], [undefined, ""], ["Tbc T99Z", ""],
  ]) assert.equal(dayMY(at), day, String(at));
});
