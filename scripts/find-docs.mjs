#!/usr/bin/env node
// ---------------------------------------------------------------------------
// find-docs.mjs — which part of which doc is about this?
//
//   node scripts/find-docs.mjs "credit note"          sections with ALL the words
//   node scripts/find-docs.mjs "credit note" --max 30
//
// The docs an agent needs are 4 MB (CODEBASE-MAP 0.8, BUG-HISTORY 1.6,
// WORK-TRACKER 1.0); reading one whole costs more than the job. This prints
// file:first-last line of the matching sections, best first; read those lines only.
// ---------------------------------------------------------------------------
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const maxAt = args.indexOf("--max");
const max = maxAt < 0 ? 15 : Number(args.splice(maxAt, 2)[1]);
const words = args.join(" ").toLowerCase().split(/\s+/).filter(Boolean);
if (!words.length || !(max > 0)) { console.error('usage: node scripts/find-docs.mjs "words" [--max 15]'); process.exit(1); }

const PLACES = ["CLAUDE.md", "docs/modules", "docs/CODEBASE-MAP.md", "docs/PLAYBOOKS.md", "docs/context-packs", "docs/bugs",
  "docs/BUG-HISTORY.md", "docs/work", "docs/WORK-TRACKER.md", "docs", "tasks"];
const files = new Set();
for (const p of PLACES) {
  if (!existsSync(root + p)) continue;
  if (!statSync(root + p).isDirectory()) files.add(p);
  else for (const f of readdirSync(root + p)) if (f.endsWith(".md")) files.add(`${p}/${f}`);
}

const phrase = words.join(" ");
const LONG = 80; // lines: a longer section is cut into pieces, so a hit names lines worth reading
const found = [];
for (const file of files) {
  const lines = readFileSync(root + file, "utf8").split(/\r?\n/);
  let heading = file, start = 0;
  const close = (end) => {
    for (let a = start; a < end; a += LONG) {
      const part = lines.slice(a, Math.min(a + LONG, end));
      const low = part.join("\n").toLowerCase();
      if (!words.every((w) => low.includes(w) || heading.toLowerCase().includes(w))) continue;
      const inHeading = words.filter((w) => heading.toLowerCase().includes(w)).length;
      const hits = words.reduce((n, w) => n + low.split(w).length - 1, 0);
      const line = part.findIndex((l) => words.some((w) => l.toLowerCase().includes(w)));
      const text = part[Math.max(line, 0)] ?? "";
      const at = Math.max(0, Math.min(...words.map((w) => text.toLowerCase().indexOf(w)).filter((i) => i >= 0)) - 40);
      found.push({ file, from: a + 1, to: Math.min(a + LONG, end), heading, hit: a + 1 + Math.max(line, 0),
        excerpt: text.slice(Number.isFinite(at) ? at : 0).replace(/\s+/g, " ").trim().slice(0, 130), kb: Math.ceil(low.length / 1024),
        score: (`${heading.toLowerCase()}\n${low}`.includes(phrase) ? 50 : 0) + inHeading * 20 + Math.min(hits, 15) });
    }
  };
  for (let i = 0; i < lines.length; i++) {
    if (!/^#{1,4} /.test(lines[i])) continue;
    close(i);
    heading = lines[i].replace(/^#+\s*/, ""); start = i;
  }
  close(lines.length);
}
found.sort((a, b) => b.score - a.score);
for (const f of found.slice(0, max)) {
  console.log(`${f.file}:${f.from}-${f.to} (${f.kb} KB)  ${f.heading.slice(0, 100)}`);
  if (f.hit > f.from) console.log(`    ${f.hit}: ${f.excerpt}`);
}
console.log(found.length > max ? `(${max} of ${found.length} sections; add a word, or --max ${Math.min(found.length, 40)})` : `(${found.length} sections)`);
