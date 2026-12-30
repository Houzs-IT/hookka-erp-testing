// ---------------------------------------------------------------------------
// english-only.test.mjs — owner 2026-12-25: the whole system is in English.
//
// Every program file under src/ that contains Chinese is compiled the way the
// build does it (comments go away, texts stay). What is left would reach a
// screen, a print, an e-mail or the AI, so it has to be on the short list below
// with a reason. Comments may quote the owner in his own words.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { transform } from "esbuild";

const HAN = /[㐀-鿿＀-￯　-〿]/;
/** The company's logo: the owner keeps the two characters. */
const LOGO = /(Hookka|HOOKKA) 合家/g;

const ALLOWED = new Map([
  ["src/lib/worker-i18n.ts", "the name of the Chinese choice in the language picker"],
  ["src/lib/worker-lang-zh.json", "the worker phone opens in English; a worker may choose another language"],
  ["src/lib/lead-import.ts", "column names in the customer lists people upload"],
  ["src/api/routes/import-completion/date-fixes.ts", "names in the old completion sheets that are imported"],
  ["src/api/lib/translate-announcement.ts", "tells the translator which language to write"],
  ["src/api/lib/scan-engine.ts", "tells the reader what a supplier's paper may say"],
  ["src/api/lib/mcp-metrics.ts", "words people use when they ask the AI"],
  ["src/api/lib/mcp-howto.ts", "words people use when they ask the AI"],
  ["src/api/lib/mcp-screens.ts", "words people use when they ask the AI"],
  ["src/api/lib/assistant-tools.ts", "words people use when they ask the AI"],
  ["src/api/routes/assistant.ts", "words people use when they ask the AI"],
  ["src/api/routes/mcp.ts", "words people use when they ask the AI"],
]);
const ALLOWED_DIR = "src/api/lib/howto/"; // words people use when they ask the AI

function* files(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.(tsx?|json)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) yield p;
  }
}

const found = [];
for (const f of files("src")) {
  const text = readFileSync(f, "utf8");
  if (HAN.test(text)) found.push({ name: relative(".", f).split(sep).join("/"), text });
}

async function leftover({ name, text }) {
  const out = name.endsWith(".json")
    ? text
    : (await transform(text, { loader: name.endsWith("x") ? "tsx" : "ts", charset: "utf8", jsx: "automatic", legalComments: "none", minifyWhitespace: true })).code;
  // minifyWhitespace drops every comment and puts the program on one line, so
  // show each place with the words around it.
  return [...out.replace(LOGO, "$1").matchAll(new RegExp(`.{0,60}${HAN.source}+.{0,40}`, "g"))].map((m) => m[0]);
}

test("no Chinese text in any program file outside the short list", async () => {
  assert.ok(found.length > 20, "the search looks at the wrong folder");
  const wrong = [];
  for (const f of found) {
    if (ALLOWED.has(f.name) || f.name.startsWith(ALLOWED_DIR)) continue;
    for (const line of await leftover(f)) wrong.push(`${f.name}: ${line}`);
  }
  assert.deepEqual(wrong, [], "Write these in English (the system is English only)");
});

test("the short list has no file that no longer needs it", async () => {
  for (const name of ALLOWED.keys()) {
    const f = found.find((x) => x.name === name);
    assert.ok(f && (await leftover(f)).length > 0, `${name} has no Chinese text any more: take it off the list`);
  }
});

test("a saved schedule is never shown in place of the live one", () => {
  const page = readFileSync("src/pages/planning/dept/_DepartmentSchedulePage.tsx", "utf8");
  assert.match(page, /The schedule could not be loaded\./);
  assert.match(page, /Loading the schedule from the current orders/);
  for (const f of readdirSync("src/pages/planning/dept")) {
    assert.doesNotMatch(readFileSync(join("src/pages/planning/dept", f), "utf8"), /schedule-snapshot\.json/, f);
  }
});
