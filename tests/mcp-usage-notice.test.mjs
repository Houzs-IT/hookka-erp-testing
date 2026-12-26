// An unusual day on the AI connector tells the administrators once and blocks
// nothing. Real helper over SQLite. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const { tellUnusualUse } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/mcp-usage-notice.ts")).href);

const DDL = `
CREATE TABLE users (id TEXT, email TEXT, role TEXT, orgId TEXT, isActive INTEGER);
CREATE TABLE notifications (id TEXT, type TEXT, title TEXT, message TEXT, severity TEXT, is_read INTEGER, link TEXT, created_at TEXT, org_id TEXT, user_id TEXT);
`;

test("one notice per person per day, only past the mark", needsSqlite, async () => {
  const d = sqliteD1(DDL, {
    users: [
      { id: "boss", email: "boss@zz.test", role: "SUPER_ADMIN", isActive: 1 },
      { id: "busy", email: "busy@zz.test", role: "SALES", isActive: 1 },
    ],
  });
  const count = () => d.all("SELECT user_id FROM notifications").length;
  await tellUnusualUse(d.DB, "busy", "questions", 3000);
  assert.equal(count(), 0);
  await tellUnusualUse(d.DB, "busy", "questions", 3001);
  await tellUnusualUse(d.DB, "busy", "questions", 3002);
  assert.equal(count(), 1);
  await tellUnusualUse(d.DB, "busy", "actions", 501);
  assert.equal(count(), 2);
  assert.equal(d.all("SELECT user_id FROM notifications")[0].user_id, "boss");
});
