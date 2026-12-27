// The job-card completion import turns the short names in the Sheets log into
// workers. The short-name list is read from kv_config; every name here is invented.
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const { loadWorkerAliases, resolvePic, WORKER_ALIASES_KEY } = await import(
  "../src/api/routes/import-completion/_shared.ts"
);

const WORKERS = [
  { id: "w1", name: "TEMA AILU" },
  { id: "w2", name: "KEMA OILU" },
  { id: "w3", name: "Mixed Case Person" },
];

function fakeDb(stored) {
  return {
    prepare(sql) {
      return {
        bind(value) {
          return {
            async first() {
              if (sql.includes("FROM kv_config")) {
                assert.equal(value, WORKER_ALIASES_KEY);
                return stored === null ? null : { value: stored };
              }
              if (sql.includes("UPPER(name)")) return WORKERS.find((w) => w.name.toUpperCase() === value) ?? null;
              return WORKERS.find((w) => w.name === value) ?? null;
            },
          };
        },
      };
    },
  };
}

const LIST = JSON.stringify({
  TEMA: { name: "TEMA AILU" },
  kem: { name: "KEMA OILU", ambiguous: true },
  GONE: { name: "NOBODY HERE" },
  BAD: { name: 5 },
});

async function resolve(stored, short) {
  const db = fakeDb(stored);
  return resolvePic(db, short, new Map(), await loadWorkerAliases(db));
}

test("a stored short name resolves to its worker, whatever the case typed", async () => {
  const r = await resolve(LIST, " tema ");
  assert.equal(r.worker.id, "w1");
  assert.equal(r.warning, null);
});

test("an ambiguous entry resolves and warns", async () => {
  const r = await resolve(LIST, "KEM");
  assert.equal(r.worker.id, "w2");
  assert.match(r.warning, /ambiguous/);
});

test("a stored name with no worker row is skipped with a warning", async () => {
  const r = await resolve(LIST, "GONE");
  assert.equal(r.worker, null);
  assert.match(r.warning, /not found in workers table/);
});

test("a full name typed as-is needs no entry", async () => {
  for (const stored of [LIST, null]) {
    const r = await resolve(stored, "mixed case person");
    assert.equal(r.worker.id, "w3");
    assert.equal(r.warning, null);
  }
});

test("an unknown short name is skipped, and an empty list says so", async () => {
  const known = await resolve(LIST, "BAD");
  assert.equal(known.worker, null);
  assert.doesNotMatch(known.warning, /alias list is empty/);
  for (const stored of [null, "not json", "null"]) {
    const r = await resolve(stored, "TEMA");
    assert.equal(r.worker, null);
    assert.match(r.warning, /alias list is empty/);
  }
});

test("the handler loads the list once and hands it to every row", () => {
  const src = readFileSync("src/api/routes/import-completion/completion-cascades.ts", "utf8");
  assert.equal(src.match(/await loadWorkerAliases\(db\)/g).length, 1);
  assert.match(src, /processRow\(db, absoluteIdx, r, workerCache, aliases, dryRun/);
});

test("the stored list is not readable by every login", () => {
  const src = readFileSync("src/api/routes/kv-config.ts", "utf8");
  assert.match(src, /k === "import_worker_aliases", resource: "users"/);
});
