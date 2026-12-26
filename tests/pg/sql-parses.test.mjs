// Every SQL statement src/api spells out, read by Postgres itself against the
// real tables: PREPARE checks names, types, GROUP BY and the kinds of the values
// without running anything.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { translateSql } from "../../src/api/lib/supabase-compat.ts";
import { pgDatabase, STRICT_TABLES } from "./_pg-d1.mjs";
import { runSync } from "./_sync.mjs";
import { sqlInSource } from "./_sql-literals.mjs";

const KNOWN = JSON.parse(readFileSync(new URL("./known-sql-faults.json", import.meta.url), "utf8"));

test("Postgres understands every statement", async (t) => {
  const db = pgDatabase(STRICT_TABLES);
  const { queries, runtime } = sqlInSource();
  const bad = [];
  for (const { sql, at } of queries) {
    try {
      // Straight to Postgres: db.raw would turn SQLite's own words into Postgres'.
      runSync(db.database, `PREPARE one AS ${translateSql(sql)}`);
      runSync(db.database, "DEALLOCATE one");
    } catch (e) {
      bad.push({ at, error: e.message.split(" :: ")[0], sql: sql.replace(/\s+/g, " ").trim().slice(0, 400) });
    }
  }
  t.diagnostic(`${queries.length} statements read, ${bad.length} refused, ${runtime} not read (put together at run time)`);
  // The file, the words and how often, not the line: lines move.
  const key = (b) => `${b.at.replace(/:\d+$/, "")} | ${b.error}`;
  const known = new Map(KNOWN.map((k) => [`${k.file} | ${k.error}`, k.times]));
  const times = (k) => bad.filter((b) => key(b) === k).length;
  const fresh = bad.filter((b) => times(key(b)) > (known.get(key(b)) ?? 0));
  const gone = [...known].filter(([k, n]) => times(k) < n).map(([k]) => k);
  for (const b of bad) console.log(`${fresh.includes(b) ? "NEW" : "known"}  ${b.at}\n  ${b.error}\n  ${b.sql}`);
  assert.ok(queries.length > 3000, "the search found the app's statements");
  assert.equal(fresh.length, 0, `${fresh.length} statements Postgres refuses, listed above`);
  assert.deepEqual(gone, [], "repaired: take them out of known-sql-faults.json");
});
