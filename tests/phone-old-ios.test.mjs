// iPhones still on iOS 15.0: screen code must not call what that system lacks (the screen goes blank).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src", import.meta.url));
const files = readdirSync(root, { recursive: true })
  .map((f) => String(f).replace(/\\/g, "/"))
  .filter((f) => /\.(ts|tsx)$/.test(f) && !f.startsWith("api/"));
const read = (f) => readFileSync(join(root, f), "utf8");

const NOT_ON_IOS_15 = [
  [/\bObject\.hasOwn\(/, "Object.hasOwn (15.4)"],
  [/\.at\(-?\d/, ".at() (15.4)"],
  [/\bstructuredClone\(/, "structuredClone (15.4)"],
  [/\.(findLast|findLastIndex)\(/, "findLast (15.4)"],
  [/\.(toSorted|toReversed|toSpliced)\(/, "toSorted (16)"],
  [/\b(Object|Map)\.groupBy\(/, "groupBy (17.4)"],
  [/\(\?<[=!]/, "look-behind in a pattern (16.4)"],
];

test("screen code calls nothing that iOS 15.0 lacks", () => {
  assert.ok(files.length > 300, "the screen files were found");
  const found = [];
  for (const f of files) {
    const lines = read(f).split("\n");
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const [re, name] of NOT_ON_IOS_15) if (re.test(line)) found.push(`${f}:${i + 1} ${name}`);
    });
  }
  assert.deepEqual(found, []);
});

test("what is filled in instead is loaded before any screen", () => {
  assert.match(read("main.tsx"), /^(\/\/.*\r?\n)*import '\.\/lib\/old-phones'/);
});

test("the fill-ins work where the phone has none", async () => {
  const { randomUUID } = crypto;
  const { timeout } = AbortSignal;
  Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true, writable: true });
  AbortSignal.timeout = undefined;
  globalThis.window ??= globalThis;
  try {
    await import("../src/lib/old-phones.ts");
    assert.match(crypto.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const signal = AbortSignal.timeout(1);
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(signal.aborted, true);
  } finally {
    Object.defineProperty(crypto, "randomUUID", { value: randomUUID, configurable: true, writable: true });
    AbortSignal.timeout = timeout;
  }
});

test("the rules that show or move things on a full page do not need :has()", () => {
  assert.doesNotMatch(read("pages/m/card-tables.css").replace(/\/\*[\s\S]*?\*\//g, ""), /:has\(/);
});

test("a row of buttons is told apart without :has()", async () => {
  const { isButtonRow } = await import("../src/pages/m/lib/card-tables.ts");
  assert.equal(isButtonRow(["BUTTON", "BUTTON"]), true);
  assert.equal(isButtonRow(["SELECT", "SPAN", "BUTTON"]), true);
  for (const tags of [[], ["BUTTON"], ["BUTTON", "SELECT"], ["DIV", "DIV"]]) assert.equal(isButtonRow(tags), false);
});

test("a phone can filter a column and tick every row without the headings", () => {
  assert.match(read("components/ui/data-grid.tsx"), /aria-label="Filter by"[\s\S]{0,120}setFilterDropdown/);
  assert.match(read("pages/m/lib/card-tables.ts"), /toggleAttribute\("data-select-all"/);
  assert.match(read("pages/m/card-tables.css"), /thead\[data-select-all\] th:not\(\[data-select-all\]\) \{ display: none; \}/);
});

test("a button on a full page keeps the finger-high size it asks for", () => {
  // Outside a layer this rule beats every min-h-* class, and "Mark as done" is drawn as a thin line.
  const css = read("pages/m/card-tables.css").replace(/\/\*[\s\S]*?\*\//g, "").replace(/@layer base \{ \[data-full-page\] button \{[^}]*\} \}/g, "");
  assert.doesNotMatch(css, /\[data-full-page\] button \{[^}]*min-height/);
});
