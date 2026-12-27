// Reads Postgres' own log and prints every refused statement once, with how often.
// Not a check: tests also make wrong statements on purpose (a taken number, a full stock).
import { createInterface } from "node:readline";

const seen = new Map();
let entry = null;
const keep = () => {
  if (!entry) return;
  const sql = entry.sql.replace(/\s+/g, " ").replace(/'(?:[^']|'')*'/g, "'…'").trim().slice(0, 500);
  const key = `${entry.error.replace(/"t_\d+_\d+"/g, "…")}\n    ${sql}`;
  seen.set(key, (seen.get(key) ?? 0) + 1);
  entry = null;
};
for await (const line of createInterface({ input: process.stdin })) {
  const m = /^\d{4}-\d\d-\d\d \S+ \w+ \[\d+\] (\w+):\s+(.*)$/.exec(line);
  if (!m) { if (entry?.reading) entry.sql += ` ${line}`; continue; }
  if (m[1] === "ERROR") { keep(); entry = { error: m[2], sql: "", reading: false }; }
  else if (m[1] === "STATEMENT" && entry) { entry.sql = m[2]; entry.reading = true; }
  else if (entry) entry.reading = false;
}
keep();
const list = [...seen].filter(([k]) => !/PREPARE one AS/.test(k)).sort((a, b) => b[1] - a[1]);
console.log(`${list.length} different statements refused`);
for (const [k, n] of list) console.log(`${n}x ${k}`);
