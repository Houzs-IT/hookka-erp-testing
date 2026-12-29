// The server starts anew whenever a request lands on a machine that has not run it
// lately, and reads everything src/api/worker.ts imports before it answers. The PDF
// and Excel libraries were a third of that work; they load when a file is made.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const HEAVY = /^(pdf-lib|@pdf-lib\/|xlsx|jspdf|html2canvas|exceljs|jszip)/;
const fileOf = (from, spec) => {
  const base = spec.startsWith("@/") ? resolve("src", spec.slice(2)) : resolve(dirname(from), spec);
  return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((f) => existsSync(f) && statSync(f).isFile());
};

test("no PDF or Excel library is loaded when the server starts", () => {
  const seen = new Map([[resolve("src/api/worker.ts"), null]]);
  const heavy = [];
  for (const [file] of seen) {
    if (!/\.tsx?$/.test(file)) continue;
    for (const m of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)(?:[^;"']*?\sfrom\s+)?["']([^"']+)["']/gm)) {
      // `import { type A, type B }` is gone after compiling.
      const names = /\{([^}]*)\}/.exec(m[0])?.[1].split(",").map((n) => n.trim()).filter(Boolean);
      if (names?.length && names.every((n) => n.startsWith("type ")) && !/^import\s+\w/.test(m[0])) continue;
      const spec = m[1];
      if (HEAVY.test(spec)) heavy.push(`${spec} <- ${file}`);
      const next = /^[.@]\/?/.test(spec) && (spec.startsWith(".") || spec.startsWith("@/")) ? fileOf(file, spec) : undefined;
      if (next && !seen.has(next)) seen.set(next, file);
    }
  }
  assert.ok(seen.size > 500, `only ${seen.size} files followed: the test no longer sees the program`);
  const way = (f) => (f ? `${f}\n    <- ${seen.get(f) ?? ""}` : "");
  assert.deepEqual(heavy, [], `load it with await import() where the file is made:\n${heavy.map((h) => way(h.split(" <- ")[1])).join("\n")}`);
});

test("number formats are built when first needed", () => {
  assert.doesNotMatch(readFileSync("src/lib/utils.ts", "utf8"), /^(export )?const \w+ = new Intl\./m);
});
