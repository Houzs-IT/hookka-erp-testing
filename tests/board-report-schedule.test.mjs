import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { boardIsOld } from "../src/lib/board-report.ts";

// Owner 2026-12-30: old figures on the report, and Refresh did not help. Every open renews an old report behind the
// page (src/pages/board-report/renew.ts). The scheduled pre-build cannot finish a build (BUG-2026-11-17-531).
const wf = readFileSync(".github/workflows/board-report-prebuild.yml", "utf8");

test("a kept report of any month is old after ten minutes, or when a part was missing", () => {
  const now = Date.parse("2026-12-30T04:00:00Z");
  assert.equal(boardIsOld({ generatedAt: "2026-12-30T03:55:00Z" }, now), false);
  assert.equal(boardIsOld({ generatedAt: "2026-12-30T03:49:00Z" }, now), true);
  assert.equal(boardIsOld({ generatedAt: "2026-11-25T08:12:39Z" }, now), true, "a month long over changes too");
  assert.equal(boardIsOld({ generatedAt: "2026-12-30T03:55:00Z", incomplete: true }, now), true);
  assert.equal(boardIsOld({}, now), true);
});

test("the scheduled pre-build stays best-effort", () => {
  assert.match(wf, /cron: '30 16 \* \* \*'/);
  assert.doesNotMatch(wf, /FORCE=true/, "no forced scheduled builds — they cannot finish");
  assert.match(wf, /::warning::Board Report build for \$month did not finish/);
});

test("the pre-build builds in the background like Refresh, and the workflow polls", () => {
  const w = readFileSync("src/api/worker.ts", "utf8");
  const r = w.slice(w.indexOf('app.post("/api/internal/board-report-prebuild"'), w.indexOf('app.post("/api/internal/rebuild-dashboard-snapshot"'));
  assert.match(r, /c\.executionCtx\.waitUntil\(build\.catch/);
  assert.match(r, /if \(body\.check\) \{/);
  assert.match(wf, /check=\$\(jq -nc --arg m "\$month" '\{month:\$m, check:true\}'\)/);
});
