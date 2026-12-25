// ---------------------------------------------------------------------------
// guide-anchors.mjs — the `file:line` numbers in docs/modules/*.md: which rows
// carry one, whether it is right, and the repair.
// Checked by tests/docs-module-guide-anchors.test.mjs (why it matters: there),
// repaired by `node scripts/check-codebase-map.mjs --fix`.
// ---------------------------------------------------------------------------
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel, root = ROOT) => readFileSync(join(root, rel), "utf8").replace(/\r\n/g, "\n");

// How far an anchor may sit from the thing it names. Anchors are hand-written
// and a few lines of slack is normal and harmless; 200 lines is not, and that
// is the failure this catches.
export const WINDOW = 8;

const guides = (root) => readdirSync(join(root, "docs/modules"))
  .filter((f) => f.endsWith(".md"))
  .map((f) => `docs/modules/${f}`)
  .sort();

const SRC_RE = /((?:src|tests|scripts|functions)\/[A-Za-z0-9_.\-/]+\.(?:tsx|ts|mjs|js))/;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const srcCache = new Map();
export function srcLines(rel, root = ROOT) {
  const key = join(root, rel);
  if (!srcCache.has(key)) {
    srcCache.set(key, existsSync(key) ? read(rel, root).split("\n") : null);
  }
  return srcCache.get(key);
}

// A symbol cell is one of:
//   `foo`                        → identifier
//   `foo` / `bar`                → two identifiers (paired with two offsets)
//   `app.post("/:id/confirm")`   → route registration
//   `GET /compliance.json`       → route registration, bare form
//   `POST /clock` / `POST /x`    → two route registrations
function parseSymbol(raw) {
  const s = raw.trim();
  let m = s.match(/app\.(get|post|put|patch|delete)\(\s*["'`]([^"'`]*)["'`]/i);
  if (m) return { kind: "route", method: m[1].toLowerCase(), path: m[2] };
  m = s.match(/^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)/);
  if (m) return { kind: "route", method: m[1].toLowerCase(), path: m[2] };
  const id = s.replace(/\(.*$/, "").replace(/[^A-Za-z0-9_$]/g, "");
  return id.length > 2 ? { kind: "id", name: id } : null;
}

export function matches(sym, window) {
  if (sym.kind === "route") {
    return new RegExp(
      `\\.${sym.method}\\(\\s*["'\`]${esc(sym.path)}["'\`]`,
    ).test(window);
  }
  // Substring, not word-boundary: the guides use a legitimate shorthand that
  // folds a family into one cell (`exportReportCsv/Xlsx/Pdf` for three
  // functions), and the parts of it are suffixes, not standalone words.
  return window.includes(sym.name);
}

/** Every anchored row of every guide, as {doc, docLine, file, line, symbols}. */
export function collectRows(root = ROOT) {
  const rows = [];
  for (const doc of guides(root)) {
    read(doc, root)
      .split("\n")
      .forEach((L, i) => {
        if (!L.startsWith("|")) return;
        const cells = L.split("|").map((c) => c.trim());
        if (cells.length < 4) return;
        const fileM = cells[2].match(SRC_RE);
        if (!fileM) return;
        const offsets = [...cells[2].matchAll(/:(\d+)/g)].map((m) => +m[1]);
        if (!offsets.length) return;
        const raw = [...cells[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        // `a / b` and `aCsv/Xlsx/Pdf` inside ONE backtick pair are several
        // symbols — but never split a route form, whose path is made of
        // slashes of its own.
        const parts = raw.flatMap((x) =>
          /app\.|^(GET|POST|PUT|PATCH|DELETE)\s/.test(x) ? [x] : x.split("/"),
        );
        const symbols = parts.map(parseSymbol).filter(Boolean);
        if (!symbols.length) return;
        rows.push({ doc, docLine: i + 1, file: fileM[1], offsets, symbols });
      });
  }
  return rows;
}

/** The symbols offset k of a row may name: its own when the row pairs N with N. */
export const candidates = (r, k) =>
  r.symbols.length === r.offsets.length ? [r.symbols[k]] : r.symbols;

/** Rewrites drifted numbers to the nearest line that defines the symbol, or,
 *  without a definition, the nearest that names it. */
export function fixGuides(root = ROOT) {
  let fixed = 0;
  const lost = [];
  const docs = new Map();
  for (const r of collectRows(root)) {
    const s = srcLines(r.file, root);
    if (!s) continue;
    r.offsets.forEach((ln, k) => {
      const cands = candidates(r, k);
      const window = s.slice(Math.max(0, ln - 1 - WINDOW), ln - 1 + WINDOW).join("\n");
      if (ln <= s.length && cands.some((c) => matches(c, window))) return;
      const near = (test) => s.reduce((best, l, i) =>
        test(l) && (best < 0 || Math.abs(i + 1 - ln) < Math.abs(best - ln)) ? i + 1 : best, -1);
      const defines = (c, l) => c.kind === "route" ? matches(c, l)
        : new RegExp(`(?:function|const|let|class|type|interface|enum)\\s+${esc(c.name)}\\b`).test(l);
      let at = near((l) => cands.some((c) => defines(c, l)));
      if (at < 0) at = near((l) => cands.some((c) => matches(c, l)));
      if (at < 0) { lost.push(`${r.doc}:${r.docLine} → ${r.file}:${ln}`); return; }
      if (!docs.has(r.doc)) docs.set(r.doc, readFileSync(join(root, r.doc), "utf8").split("\n"));
      const lines = docs.get(r.doc);
      const cells = lines[r.docLine - 1].split("|");
      let n = -1;
      cells[2] = cells[2].replace(/:(\d+)/g, (m) => (++n === k ? `:${at}` : m));
      lines[r.docLine - 1] = cells.join("|");
      fixed++;
    });
  }
  for (const [doc, lines] of docs) writeFileSync(join(root, doc), lines.join("\n"));
  return { fixed, lost };
}
