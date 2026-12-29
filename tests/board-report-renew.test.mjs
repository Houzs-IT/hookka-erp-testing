import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { BOARD_PARTS } from "../src/lib/board-report.ts";
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { newestReport, keptReport } = await import("../src/pages/board-report/renew.ts");

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noWait = async () => {};

/** Answers the page's requests; `board` = the replies of the report itself, in order. */
function server(board, part = async () => json({ success: true })) {
  const asked = [];
  let open = 0;
  let most = 0;
  globalThis.fetch = async (url) => {
    asked.push(String(url).replace("/api/reports/board", ""));
    if (!String(url).includes("/part?")) return json(board.shift());
    most = Math.max(most, ++open);
    await new Promise((r) => setImmediate(r));
    open--;
    return part(url);
  };
  return { asked, most: () => most };
}
const report = (generatedAt) => ({ success: true, data: { generatedAt } });

test("every part is brought up to date first, three at a time, then the report is built and waited for", async () => {
  const s = server([{ success: true, building: true }, { success: true, building: true }, report("new")]);
  const r = await newestReport("2026-10", "old", () => true, noWait);
  assert.equal(r.generatedAt, "new");
  const parts = s.asked.slice(0, BOARD_PARTS.length).map((u) => new URLSearchParams(u.split("?")[1]).get("part"));
  assert.deepEqual([...parts].sort(), [...BOARD_PARTS].sort());
  assert.deepEqual(s.asked.slice(BOARD_PARTS.length), ["?month=2026-10&rebuild=1", "?month=2026-10&poll=1", "?month=2026-10&poll=1"]);
  assert.equal(s.most(), 3);
});

test("a part that fails does not stop the report", async () => {
  server([report("new")], async () => { throw new Error("no answer"); });
  assert.equal((await newestReport("2026-10", null, () => true, noWait)).generatedAt, "new");
});

test("the report on the screen coming back means the build did not finish, and is said", async () => {
  server([{ success: true, building: true }, report("old")]);
  await assert.rejects(newestReport("2026-10", "old", () => true, noWait), /could not be collected/);
  server([{ success: true, building: true }, { success: true, none: true }]);
  await assert.rejects(newestReport("2026-10", null, () => true, noWait), /could not be collected/);
});

test("leaving the page does not stop the build, only the waiting", async () => {
  const s = server([{ success: true, building: true }]);
  assert.equal(await newestReport("2026-10", "old", () => false, noWait), null);
  assert.equal(s.asked.at(-1), "?month=2026-10&rebuild=1");
});

test("a month without a report says so", async () => {
  server([{ success: true, none: true }]);
  assert.equal(await keptReport("2026-12"), null);
});
