// ---------------------------------------------------------------------------
// docs-module-guide-anchors.test.mjs — the 15 module guides' `file:line`
// anchors are gated, because the guides' own instruction depends on them.
//
// WHY THIS EXISTS
// Every `docs/modules/*.md` opens with the same line:
//
//     "Never grep the whole repo — use the file:line below."
//
// That instruction is only safe while the offsets are right. `grep` is banned
// on this repo because it times out on 2,122 files, so a reader who follows the
// guide has NO cheap way to notice that an anchor now lands 200 lines away from
// the thing it names. A wrong anchor is therefore worse here than in an
// ordinary doc: the doc has removed the reader's fallback.
//
// The anchors rot on ordinary commits — inserting 40 lines near the top of a
// route file silently moves every anchor below it — and nothing caught it:
//   · `scripts/check-codebase-map.mjs` only reads `docs/CODEBASE-MAP.md`
//   · `tests/docs-required-reading-truth.test.mjs` (2026-08-14) added the five
//     required-reading docs, but not the 15 module guides
//
// The second prose-audit pass (2026-08-14, `docs/DOCS-VS-CODE-AUDIT.md` Part 3)
// measured the damage across all fifteen guides at once and found the drift was
// not occasional but systemic — including anchors that had moved while the
// guide was being restamped `Last verified` the same day. That is the shape
// this file exists to make impossible: a FRESH stamp on a WRONG pointer.
//
// The audit's open question J8 asked whether to re-derive these on a schedule
// or stop hand-carrying them at all. This is the third answer: keep them, and
// let CI hold them to the source, so they cannot rot silently between passes.
//
// WHAT IT CHECKS
// Every row of a guide's "Key functions / sections" table that carries a repo
// path with a `:LINE` must name something the source actually has within
// ±WINDOW lines of that offset — either the identifier, or, for a row naming an
// HTTP handler, that handler's own registration.
//
// EOL NOTE: these are CRLF files on this machine. Every read is normalised
// before matching — a literal "\n" anchor against CRLF bytes matches NOTHING
// and has produced five false all-clears this week.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINDOW, candidates, collectRows, fixGuides, matches, srcLines } from "../scripts/lib/guide-anchors.mjs";

test("module guides: every anchored table row cites a file that exists", () => {
  const missing = [];
  for (const r of collectRows()) {
    if (!srcLines(r.file)) missing.push(`${r.doc}:${r.docLine} → ${r.file}`);
  }
  assert.deepEqual(
    missing,
    [],
    `module guides cite ${missing.length} path(s) that do not exist:\n  ` +
      missing.join("\n  "),
  );
});

test("module guides: no anchor points past the end of its file", () => {
  const past = [];
  for (const r of collectRows()) {
    const s = srcLines(r.file);
    if (!s) continue;
    for (const ln of r.offsets) {
      if (ln > s.length) past.push(`${r.doc}:${r.docLine} → ${r.file}:${ln} (file has ${s.length})`);
    }
  }
  assert.deepEqual(
    past,
    [],
    `${past.length} module-guide anchor(s) point past end-of-file:\n  ` +
      past.join("\n  "),
  );
});

test(`module guides: every anchor lands within ${WINDOW} lines of the symbol it names`, () => {
  const drifted = [];
  for (const r of collectRows()) {
    const s = srcLines(r.file);
    if (!s) continue;
    r.offsets.forEach((ln, k) => {
      if (ln > s.length) return; // reported by the past-EOF test
      const window = s.slice(Math.max(0, ln - 1 - WINDOW), ln - 1 + WINDOW).join("\n");
      const cands = candidates(r, k);
      if (!cands.some((sym) => matches(sym, window))) {
        const named = cands
          .map((c) => (c.kind === "route" ? `${c.method.toUpperCase()} ${c.path}` : c.name))
          .join(" / ");
        drifted.push(`${r.doc}:${r.docLine} → ${r.file}:${ln} does not name ${named}`);
      }
    });
  }
  assert.deepEqual(
    drifted,
    [],
    `${drifted.length} module-guide anchor(s) have drifted off the symbol they name.\n` +
      `node scripts/check-codebase-map.mjs --fix rewrites the numbers it can find; then re-read those rows:\n  ` +
      drifted.join("\n  "),
  );
});

test("--fix moves a drifted number to the symbol, leaves right ones and lost ones alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "guide-anchors-"));
  try {
    mkdirSync(join(dir, "docs/modules"), { recursive: true });
    mkdirSync(join(dir, "src"));
    const src = Array.from({ length: 200 }, () => "// filler");
    src[9] = "  loadRows(); // a call, not the place it is written";
    src[99] = "export function loadRows() {}";
    src[149] = 'app.post("/:id/confirm", async (c) => {';
    writeFileSync(join(dir, "src/x.ts"), src.join("\n"));
    const row = (sym, line) => `| \`${sym}\` | \`src/x.ts:${line}\` | what |`;
    const guide = [row("loadRows", 60), row('app.post("/:id/confirm")', 104), row("loadRows", 97), row("goneAway", 50)];
    writeFileSync(join(dir, "docs/modules/x.md"), guide.join("\n"));
    assert.deepEqual(fixGuides(dir), { fixed: 2, lost: ["docs/modules/x.md:4 → src/x.ts:50"] });
    assert.deepEqual(readFileSync(join(dir, "docs/modules/x.md"), "utf8").split("\n"),
      [row("loadRows", 100), row('app.post("/:id/confirm")', 150), row("loadRows", 97), row("goneAway", 50)]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
