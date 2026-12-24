#!/usr/bin/env node
// ---------------------------------------------------------------------------
// work.mjs — what the owner asked for: one file per ask in docs/work/, and the
// open ones at a glance.
//
//   node scripts/work.mjs                 what is open, newest first, one line each
//   node scripts/work.mjs --all           the same, also entries older than 30 days
//   node scripts/work.mjs new "title"     starts docs/work/<date>-<title>.md
//
// docs/WORK-TRACKER.md (1 MB) holds the entries from before 2026-12-25. Every
// branch added its entry at the same line there, so every two branches
// conflicted, and nobody could read it whole.
// ---------------------------------------------------------------------------
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const read = (p) => readFileSync(at(p), "utf8").replace(/\r\n/g, "\n");
const today = new Date();
const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

if (process.argv[2] === "new") {
  const title = process.argv[3];
  const slug = (title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  if (!slug) { console.error('usage: node scripts/work.mjs new "short title in English"'); process.exit(1); }
  const file = `docs/work/${day(today)}-${slug}.md`;
  if (existsSync(at(file))) { console.error(`${file} exists already`); process.exit(1); }
  writeFileSync(at(file), `## 🔵 ${title} (owner ${day(today)})\n\n- [ ] \n`);
  console.log(file);
} else {
  const entries = readdirSync(at("docs/work")).filter((f) => f.endsWith(".md") && f !== "README.md")
    .map((f) => ({ where: `docs/work/${f}`, text: read(`docs/work/${f}`), date: f.slice(0, 10) }));
  let line = 1;
  for (const text of read("docs/WORK-TRACKER.md").split(/^(?=## )/m)) {
    if (text.startsWith("## ")) entries.push({ where: `docs/WORK-TRACKER.md:${line}`, text, date: /20\d\d-\d\d-\d\d/.exec(text.split("\n")[0])?.[0] ?? "" });
    line += text.split("\n").length - 1;
  }
  const heading = (e) => e.text.split("\n")[0].replace(/^#+\s*/, "");
  const boxes = (e) => (e.text.match(/^\s*- \[ \]/gm) ?? []).length;
  const open = entries.filter((e) => boxes(e) || (/🔵|🟡|⬜|🔴|⚪/u.test(heading(e)) && !heading(e).includes("✅")));
  const since = day(new Date(today.getTime() - 30 * 86400000));
  const shown = process.argv.includes("--all") ? open : open.filter((e) => e.date >= since);
  for (const e of shown.sort((a, b) => (a.date < b.date ? 1 : -1))) {
    console.log(`${e.date || "no date   "}  ${heading(e).slice(0, 120)}${boxes(e) ? `  [${boxes(e)} open]` : ""}  ${e.where}`);
  }
  if (shown.length < open.length) console.log(`(${open.length - shown.length} older entries that were never closed: --all)`);
}
