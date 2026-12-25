#!/usr/bin/env node
// ---------------------------------------------------------------------------
// new-bug.mjs — starts a bug file with a number nobody else has.
//
//   node scripts/new-bug.mjs "packing stickers skip lines" production stickers
//
// The number is the time of day it was taken. Picked by hand ("the next free
// one") six numbers were taken twice in one week, by two people looking at the
// same list.
// ---------------------------------------------------------------------------
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [title, ...tags] = process.argv.slice(2);
if (!title) {
  console.error('usage: node scripts/new-bug.mjs "what went wrong" [module] [area]');
  process.exit(1);
}
const two = (n) => String(n).padStart(2, "0");
let id, file, t = new Date();
do {
  id = `BUG-${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())}-${two(t.getHours())}${two(t.getMinutes())}${two(t.getSeconds())}`;
  file = fileURLToPath(new URL(`../docs/bugs/${id}.md`, import.meta.url));
  t = new Date(t.getTime() + 1000);
} while (existsSync(file));
writeFileSync(file, `## ${id} — ${[title, ...tags.map((x) => `\`${x}\``)].join(" ")} 🟡\n\n**Symptom.** \n\n**Cause.** \n\n**Fix.** \n\n**Guard.** \n`, { flag: "wx" });
console.log(`docs/bugs/${id}.md`);
