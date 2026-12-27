// Numbers and dates on screen must read exactly as the browser writes them.
// The option sets are collected from the source, so a new one is compared too.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { keepFormats } from "../src/lib/kept-formats.ts";

const NAMES = ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"];
const numbers = { toLocaleString: Number.prototype.toLocaleString };
const days = Object.fromEntries(NAMES.map((n) => [n, Date.prototype[n]]));
keepFormats(numbers, days);

function* sources(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) yield* sources(join(dir, e.name));
    else if (/\.tsx?$/.test(e.name)) yield join(dir, e.name);
  }
}
/** Every constant argument list the app writes: `"en-MY", { day: "2-digit" }`. */
const calls = new Map(NAMES.map((n) => [n, new Map([["", []]])]));
for (const file of sources("src")) {
  const src = readFileSync(file, "utf8");
  for (const [, name, args] of src.matchAll(/\.(toLocale(?:Date|Time)?String)\(((?:"[\w-]+"|'[\w-]+'|undefined|\[\])\s*(?:,\s*\{[^{}]*\})?\s*,?\s*)\)/g)) {
    try {
      calls.get(name).set(args.replace(/\s+/g, " "), new Function(`return [${args}]`)());
    } catch {
      /* names something of its own file */
    }
  }
}
const text = (f) => {
  try {
    return f();
  } catch (e) {
    return e.constructor.name;
  }
};

test("the app's own option sets are found", () => {
  assert.ok(calls.get("toLocaleString").size > 25, String(calls.get("toLocaleString").size));
  assert.ok(calls.get("toLocaleDateString").size > 10, String(calls.get("toLocaleDateString").size));
});

const EXTRA = [
  [undefined], [[]], [["en-MY", "en"]], ["en-MY", {}], ["en-MY", { timeZone: "UTC" }], ["en-MY", { hour12: false }], ["en-MY", { day: undefined }],
  ["en-GB", { dateStyle: "medium" }], ["en-GB", { timeStyle: "short" }], ["en-GB", { dateStyle: "medium", timeStyle: "short" }], ["zh-CN"], ["my"], ["not a language"],
  ["en-MY", null], [null], ["en-MY", { style: "currency", currency: "MYR" }], ["en-MY", { style: "currency" }], ["en-MY", { maximumFractionDigits: 200 }],
];

test("numbers read the same", () => {
  let n = 0;
  for (const args of [...calls.get("toLocaleString").values(), ...EXTRA]) {
    for (const v of [0, -0, 1, -1.005, 0.1 + 0.2, 1234.5, 999999.995, -45678901.234, 1e21, 5e-7, NaN, Infinity]) {
      for (let twice = 0; twice < 2; twice++, n++) assert.equal(text(() => numbers.toLocaleString.call(v, ...args)), text(() => v.toLocaleString(...args)), `${v} ${JSON.stringify(args)}`);
    }
  }
  assert.ok(n > 1000, String(n));
});

test("dates and times read the same", () => {
  const at = ["2026-12-27T20:26:14+08:00", "2026-12-31T23:59:59.999+08:00", "2027-01-01T00:00:00Z", "2026-02-28", "1969-12-31T12:00:00Z", "no date"].map((s) => new Date(s));
  for (const name of NAMES) {
    for (const args of [...calls.get(name).values(), ...EXTRA]) {
      for (const d of at) for (let twice = 0; twice < 2; twice++) assert.equal(text(() => days[name].call(d, ...args)), text(() => d[name](...args)), `${name} ${d} ${JSON.stringify(args)}`);
    }
  }
});

test("one formatter for a thousand figures", () => {
  const Plain = Intl.NumberFormat;
  let made = 0;
  Intl.NumberFormat = function (...a) { made++; return new Plain(...a); };
  try {
    for (let i = 0; i < 1000; i++) numbers.toLocaleString.call(i, "en-MY", { minimumFractionDigits: 3 });
  } finally {
    Intl.NumberFormat = Plain;
  }
  assert.equal(made, 1);
});

test("the app turns it on before its screens", () => {
  const main = readFileSync("src/main.tsx", "utf8");
  assert.ok(main.indexOf("./lib/kept-formats-on") > 0 && main.indexOf("./lib/kept-formats-on") < main.indexOf("./router"));
});
