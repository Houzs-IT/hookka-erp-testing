// Owner 2026-12-26 「很多人 scan 不到 job card」: one-scan-whole-card made
// "already yours / already full" daily in every department, and outside
// PACKING + FAB_SEW/UPHOLSTERY those codes still landed on the red dead-end
// screen. Pin: EVERY department routes the ALREADY codes to the amber
// already-done card; the specials (rack picker, own-dept stamp) survive.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const s = readFileSync(new URL("../src/pages/worker/scan.tsx", import.meta.url), "utf8");

test("ALREADY codes reach the amber card in every department", () => {
  assert.match(s, /\} else if \(isAlreadyCode\) \{/);
  assert.ok(!s.includes("isPackingAlready"), "no packing-only gate left");
  // the three codes still classified
  for (const code of ["ALREADY_PIC1", "ALREADY_PIC2", "PIC_FULL"]) {
    assert.ok(s.includes(`data.code === "${code}"`), code);
  }
});

test("the specials survive: Sew/Uph own-dept stamp + amber result", () => {
  assert.match(s, /isSharedFull\s*=\s*\n?\s*isAlreadyCode &&\s*\n?\s*\(respDept === "FAB_SEW" \|\| respDept === "UPHOLSTERY"\)/);
  const i = s.indexOf("} else if (isAlreadyCode) {");
  const block = s.slice(i, i + 2600);
  assert.match(block, /alreadyComplete: true/);
  assert.match(block, /isSharedFull/);
});

test("red error stays for everything that is NOT an already-code", () => {
  const i = s.indexOf("} else if (isAlreadyCode) {");
  const after = s.slice(i, i + 3400);
  assert.match(after, /kind: "error",[\s\S]{0,400}?message:/);
});
