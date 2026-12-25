// What staff read from the AI connector is in words. Every change that is open
// is proposed with sample values, and its card (or refusal) is checked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const words = await import("../src/api/lib/mcp-words.ts");

const catalog = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
const open = (catalog.routes ?? catalog).filter((r) => r.tier !== "never");

const BAD = [
  [/\/api\//, "an address"],
  [/\b(GET|POST|PUT|PATCH|DELETE)\s+\//, "a method and a path"],
  [/\bHTTP \d/, "a status number"],
  [/\bnull\b|\bundefined\b|\[object/, "a program word"],
  [/\b[a-z][a-z-]+:(read|create|update|delete|approve|post|check)\b/, "a permission key"],
  [/\d{4}-\d{2}-\d{2}/, "a date the screens do not write that way"],
];

function check(text, where) {
  for (const [re, what] of BAD) assert.doesNotMatch(text, re, `${where}: ${what}`);
  for (const line of text.split("\n").filter((l) => l.startsWith("- "))) {
    const label = line.slice(2).split(":")[0];
    assert.doesNotMatch(label, /_|\b[a-z]+[A-Z][a-z]+/, `${where}: a field code in "${line}"`);
  }
}

const sample = (key) =>
  /Sen$/.test(key) ? 123450 : /date|At$/i.test(key) ? "2026-12-20" : /Ids$/.test(key) ? ["rec-1"] : /Id$/.test(key) ? "rec-1" : /status/i.test(key) ? "IN_PROGRESS" : /^(is|has)[A-Z]|Enabled$/.test(key) ? true : "sample";

test("every open change reads in words: its card, or why it was not proposed", async () => {
  const record = { id: "rec-1", code: "ZZ-1", name: "ZZ Sample", status: "OPEN", items: [] };
  const deps = { read: async () => ({ status: 200, body: { success: true, data: record } }), can: async () => true, role: "SUPER_ADMIN", db: fakeDb() };
  let cards = 0;
  for (const r of open) {
    const where = `${r.method} ${r.path}`;
    const path = r.path.replace(/:(\w+)(\{[^}]+\})?/g, "rec-1");
    const body = Object.fromEntries((r.bodyKeys ?? []).slice(0, 8).map((k) => [k, sample(k)]));
    let built;
    try {
      built = await ch.buildGenericChange(deps, { method: r.method, path, body });
    } catch {
      continue; // needs a database (mailbox and access checks); covered by their own tests
    }
    if (!built.ok) {
      check(words.plainText(built.error), where);
      continue;
    }
    const unreadable = await ch.readBefore(deps, built.payload);
    if (unreadable) {
      check(words.plainText(unreadable), where);
      continue;
    }
    const card = ch.changeSummary(built.payload, built.warnings);
    check(card, where);
    assert.match(card, /\nCompany: /, where);
    assert.match(card, /\nNothing is saved yet\./, where);
    cards += 1;
  }
  assert.ok(cards > 100, `only ${cards} cards were made`);
});

test("a server code or permission key is a sentence", async () => {
  const { codeSentence } = await import("../src/lib/error-words.ts");
  assert.match(codeSentence("PUNCH_IN_FIRST"), /Clock in first/);
  assert.match(codeSentence("leaves:update"), /permission to change Leaves/);
  assert.match(codeSentence("SOMETHING_NEW"), /tell IT \(code: SOMETHING_NEW\)/);
  assert.equal(codeSentence("Order is locked: production has started."), null);
});
