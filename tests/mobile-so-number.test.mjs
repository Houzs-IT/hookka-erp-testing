// mobile-so-number.test.mjs — BUG-2026-12-01-639.
// The phone showed "Sales Order 322" (the companySO label) where desktop shows
// the real number "SO-2612-026" (companySOId). Every mobile screen now reads the
// SO number through ONE helper, src/pages/m/lib/so-number.ts, so phone and
// desktop stay in sync. This test pins the helper, pins desktop's column, and
// fails if any mobile file goes back to reading the label first.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { soNumber, SO_NUMBER_KEYS } from "../src/pages/m/lib/so-number.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(join(root, p), "utf8").replace(/\r\n/g, "\n");

test("soNumber shows the real SO number, not the label", () => {
  // The exact row from the bug: an intercompany mirror SO.
  assert.equal(soNumber({ companySO: "Sales Order 322", companySOId: "SO-2612-026" }), "SO-2612-026");
  assert.equal(soNumber({ company_so: "Sales Order 1", company_so_id: "SO-2612-001" }), "SO-2612-001");
});

test("soNumber falls back to the label only when there is no number", () => {
  assert.equal(soNumber({ companySO: "SO-2607-010", companySOId: "" }), "SO-2607-010");
  assert.equal(soNumber({ companySO: "SO-2607-010", companySOId: null }), "SO-2607-010");
  assert.equal(soNumber({ companySO: "SO-2607-010", companySOId: "   " }), "SO-2607-010");
  assert.equal(soNumber({}), "");
  assert.equal(soNumber(null), "");
  assert.equal(soNumber(undefined), "");
});

test("the number comes before the label in the key order", () => {
  assert.ok(SO_NUMBER_KEYS.indexOf("companySOId") < SO_NUMBER_KEYS.indexOf("companySO"));
});

test("desktop's Company SO column still reads companySOId (the rule mobile copies)", () => {
  assert.match(read("src/pages/sales/index.tsx"), /key: "companySOId", label: "Company SO"/);
});

test("no mobile file reads the companySO label before companySOId", () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(root, dir))) {
      const rel = `${dir}/${name}`;
      if (statSync(join(root, rel)).isDirectory()) walk(rel);
      else if (/\.(ts|tsx)$/.test(name)) files.push(rel);
    }
  };
  walk("src/pages/m");
  const bad = [];
  // Display reads that put the label first. Navigation ids are fine: they
  // start with "id", so they never match these patterns.
  const patterns = [
    /\(\s*\w+(?:\s*\?\?\s*\{\})?\s*,\s*"companySO"\s*,\s*"companySOId"/,
    /\.companySO\s*(?:\|\||\?\?)\s*\w+\.companySOId/,
  ];
  for (const f of files) {
    read(f).split("\n").forEach((line, i) => {
      if (patterns.some((re) => re.test(line))) bad.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], "use soNumber() from src/pages/m/lib/so-number.ts instead");
});
