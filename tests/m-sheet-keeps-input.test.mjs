// A tap beside a phone form used to throw away what was typed, without a word.
// Which sheets ask is checked here; the asking itself is closeUnlessKept (escape-stack tests).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const sheet = read("pages/m/components/Sheet.tsx");

test("a tap beside the sheet and Esc go through the question; its own Close button does not", () => {
  assert.match(sheet, /data-overlay-backdrop\n\s+onClick=\{\(\) => void leave\(\)\}/);
  assert.match(sheet, /if \(e\.key === "Escape"\) \{\n\s+void leave\(\);/);
  assert.match(sheet, /<button\n\s+onClick=\{onClose\}\n\s+aria-label="Close"/);
  assert.match(sheet, /dirty: state\.current\.dirty/);
});

test("the shared form, the permissions sheet and every sheet that saves typed input ask", () => {
  assert.match(read("pages/m/components/FormSheet.tsx"), /<Sheet [^\n]*unsaved=\{dirty\}/);
  assert.match(read("pages/m/screens/usermgmt/AccountDetailScreen.tsx"), /unsaved=\{permDirty\}[^\n]*title="Permissions"/);
  const missing = [];
  const walk = (dir) => {
    for (const e of readdirSync(new URL(`../src/${dir}`, import.meta.url), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${dir}/${e.name}`);
      else if (e.name.endsWith(".tsx")) {
        for (const line of read(`${dir}/${e.name}`).split("\n")) {
          // A sheet that cannot be closed while it saves is a sheet with something to lose.
          if (/<(Sheet|CommsSheet)\s/.test(line) && /onClose=\{(busy|saving) \?/.test(line) && !/unsaved=/.test(line)) missing.push(`${e.name}: ${line.trim().slice(0, 90)}`);
        }
      }
    }
  };
  walk("pages/m");
  assert.deepEqual(missing, []);
});
