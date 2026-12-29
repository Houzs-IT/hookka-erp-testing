// The department's count on the Scan screen is asked for again after a scan is
// saved (owner 2026-12-27): saves that follow each other closely make one question.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { COUNT_PATH, GATHER_MAX_MS, GATHER_MS, countSaved, countUrl, onCountDue } from "../src/pages/worker/dept-count-saves.ts";

test("one question for a save or a run of saves, saying how long ago the last one was", (t) => {
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pass = (ms) => { now += ms; t.mock.timers.tick(ms); };
  const asked = [];
  const stop = onCountDue(() => asked.push(countUrl()));

  assert.equal(countUrl(), COUNT_PATH, "nothing saved yet: the plain question");
  countSaved();
  pass(GATHER_MS - 1);
  assert.equal(asked.length, 0);
  pass(1);
  assert.deepEqual(asked, [`${COUNT_PATH}?saved=${GATHER_MS}`]);
  pass(60_000);
  assert.equal(asked.length, 1, "one question per save");

  for (let i = 0; i < 3; i++) { countSaved(); pass(400); }
  pass(GATHER_MS);
  assert.equal(asked.length, 2, "three saves close together are one question");

  // Saves that never pause do not hold the figure back for ever.
  asked.length = 0;
  const step = GATHER_MS - 500;
  for (let ms = 0; ms < GATHER_MAX_MS; ms += step) { countSaved(); pass(Math.min(step, GATHER_MAX_MS - ms)); }
  assert.equal(asked.length, 1);

  // A card that was off the screen at that moment asks with the save's age later.
  stop();
  countSaved();
  pass(90_000);
  assert.equal(asked.length, 1);
  assert.equal(countUrl(), `${COUNT_PATH}?saved=90000`);
});

test("every place that hears of a saved scan says so", () => {
  const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
  assert.match(read("src/pages/worker/scan.tsx"), /void loadToday\(\);\n\s+countSaved\(\);\n\s+if \(d\.fromStock\)/, "one scan, packing and the shared stickers");
  assert.match(read("src/pages/worker/use-scan-batch.ts"), /await list\[how\]\(async \(url, init\) => \{[^}]*if \(res\.ok\) countSaved\(\);/, "Scan many, also when the line is back");
  assert.match(read("src/pages/worker/work-order-scan.tsx"), /if \(res\.ok\) countSaved\(\);/, "work order paper");
  assert.match(read("src/pages/worker/dept-completed-card.tsx"), /useEffect\(\(\) => onCountDue\(again\), \[again\]\);/);
});
