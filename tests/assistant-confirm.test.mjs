// The assistant's commands run only on the person's own press: once, in time.
// Real tools and route helpers over SQLite. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const { runAssistantTool, pressAction } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/assistant-confirm.ts")).href);

const DDL = `CREATE TABLE agent_feedback (id TEXT PRIMARY KEY, created_at TEXT, agent TEXT, instruction TEXT, created_by TEXT, status TEXT);`;
const ctx = (db, userId) => {
  const vars = { DB: db.DB, userId, userRole: "SALES", orgId: "o1" };
  return { var: vars, env: {}, get: (k) => vars[k], req: { header: () => undefined, raw: new Request("https://erp.zz.test/") } };
};
const teach = { action: "add", agent: "DELIVERY", instruction: "No east trips on Friday", confirmed: true };
const rules = (db) => db.all("SELECT name FROM sqlite_master WHERE name = 'agent_feedback'").length && db.all("SELECT id FROM agent_feedback").length;

test("the model's own confirmed:true does nothing; only its person's one press runs it", needsSqlite, async () => {
  const db = sqliteD1(DDL);
  const asked = await runAssistantTool(ctx(db, "u1"), "teach_agent", teach);
  assert.equal(asked.ok, true);
  assert.equal(asked.result.waitingForButton, true);
  assert.deepEqual(asked.card.lines, ["No east trips on Friday"]);
  assert.equal(rules(db), 0);

  assert.equal((await pressAction(ctx(db, "u2"), asked.card.id, "confirm")).status, 403);
  assert.equal(rules(db), 0);
  const done = await pressAction(ctx(db, "u1"), asked.card.id, "confirm");
  assert.equal(done.status, 200);
  assert.equal(done.message, "Done.");
  assert.equal(rules(db), 1);
  assert.equal((await pressAction(ctx(db, "u1"), asked.card.id, "confirm")).status, 409);
  assert.equal(rules(db), 1);
});

test("a late press and a declined card change nothing", needsSqlite, async () => {
  const db = sqliteD1(DDL);
  const late = await runAssistantTool(ctx(db, "u1"), "teach_agent", teach);
  db.sqlite.prepare("UPDATE assistant_pending_actions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await pressAction(ctx(db, "u1"), late.card.id, "confirm")).status, 410);
  const no = await runAssistantTool(ctx(db, "u1"), "teach_agent", teach);
  assert.equal((await pressAction(ctx(db, "u1"), no.card.id, "cancel")).status, 200);
  assert.equal((await pressAction(ctx(db, "u1"), no.card.id, "confirm")).status, 409);
  assert.equal(rules(db), 0);
});

test("the chat loop runs tools only through the card gate, on computer and phone width", () => {
  const route = readFileSync("src/api/routes/assistant.ts", "utf8");
  assert.doesNotMatch(route, /\brunTool\(/);
  assert.match(route, /await runAssistantTool\(c, tu\.name, tu\.input\)/);
  const ui = readFileSync("src/components/assistant/AssistantSlideOver.tsx", "utf8");
  assert.match(ui, /Don't do it/);
});

test("the AI connector may never press the button", () => {
  const catalog = readFileSync("src/api/lib/mcp-write-catalog.json", "utf8");
  const at = catalog.indexOf('"path": "/api/assistant/actions/:id/:decision"');
  assert.ok(at > 0);
  assert.match(catalog.slice(at, catalog.indexOf("}", at)), /"tier": "never"/);
});
