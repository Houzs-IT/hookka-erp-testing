// The database driver hands every column back in camelCase: `approval_kind` arrives as
// `approvalKind`. Reading only the snake_case name gives nothing and raises no error
// (BUG-2026-12-30-015310). This reads the program text of src/api: a property with the
// name of a column, without its camelCase twin in the same statement, is refused.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const back = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync("src/api/lib/column-rename-map.json", "utf8"))).map(([a, b]) => [b, a]));
const camel = (s) => back[s] ?? s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
const columns = Object.values(JSON.parse(fs.readFileSync("tests/db-schema.json", "utf8"))).flat().filter((x) => typeof x === "string");

// Holders that are no database row: request bodies, replies of other systems, objects this program builds.
const NOT_A_ROW = new Set(["body", "args", "f", "b", "input", "payload", "claims", "u", "e", "sw", "agg", "counts", "merged", "anchor", "cand", "p", "RECORD_CUSTOMER"]);
// "file property": looked at one by one.
const LOOKED_AT = new Map(Object.entries({
  "lib/error-places.ts last_at": "Analytics Engine answers over HTTP, no database row",
  "lib/health-details.ts last_at": "Analytics Engine, and the rows this file builds for the IT Hub",
  "lib/health-details.ts not_measured": "a status word of the IT Hub, no column",
  "lib/health-details.ts oldest_waiting_min": "a figure this file builds under the IT Hub's column name",
  "routes/admin-health.ts last_at": "Analytics Engine",
  "routes/admin-health.ts created_at": "GitHub's answer",
  "routes/admin-health.ts updated_at": "GitHub's answer",
  "lib/hrms-push.ts clock_in": "a row rebuilt from both spellings",
  "lib/hrms-push.ts clock_out": "the same",
  "lib/hrms-push.ts emp_no": "the same",
  "lib/hrms-push.ts hrms_employee_no": "the same",
  "lib/review-stand-ins.ts file_name": "made-up records of the review copy",
  "lib/review-stand-ins.ts updated_at": "made-up records of the review copy",
  "lib/procurement-agent.ts base_uom": "baseUom is asked first, on the same line",
  "routes/announcements.ts attachments_json": "`attachments` is asked first, on the same line",
  "routes/purchase-invoices.ts material_code": "`mc` is asked first, on the same line",
  "routes/it-support.ts created_at": "the ticket system's answer over HTTP",
  "lib/packing-rack-tokens.ts qr_token": "left on purpose: the stickers' code changes with it, the owner decides",
  "routes/purchase-orders.ts auto_create_mirror_docs": "left on purpose: orders between the companies would start by themselves, the owner decides",
}));

function* files(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (e.name.endsWith(".ts")) yield p;
  }
}

export function onlySnake(text, name = "x.ts") {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  let sql = "";
  (function walk(x) {
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) sql += ` ${x.text}`;
    if (ts.isTemplateExpression(x)) sql += ` ${x.head.text} ${x.templateSpans.map((s) => s.literal.text).join(" ")}`;
    ts.forEachChild(x, walk);
  })(sf);
  if (!sql.includes("SELECT")) return [];
  const names = new Set([...(sql.match(/[a-z]+(?:_[a-z0-9]+)+/g) ?? []), ...columns]);
  const found = [];
  (function walk(x) {
    if (ts.isPropertyAccessExpression(x) && names.has(x.name.text) && /^[a-z]+(_[a-z0-9]+)+$/.test(x.name.text)) {
      const holder = x.expression.getText(sf).replace(/[?!]/g, "").split(".").pop();
      const isWritten = ts.isBinaryExpression(x.parent) && x.parent.left === x && x.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      if (!isWritten && !NOT_A_ROW.has(holder)) {
        let s = x;
        while (s.parent && !ts.isStatement(s) && !ts.isPropertyAssignment(s)) s = s.parent;
        if (!new RegExp(`(\\.|"|')${camel(x.name.text)}\\b`).test(s.getText(sf))) {
          found.push({ line: sf.getLineAndCharacterOfPosition(x.getStart(sf)).line + 1, property: x.name.text, text: x.getText(sf) });
        }
      }
    }
    ts.forEachChild(x, walk);
  })(sf);
  return found;
}

test("the check sees a row read under the wrong name, and not one read under both", () => {
  const q = "const r = await db.prepare(`SELECT approval_kind FROM t`).first(); ";
  assert.equal(onlySnake(`${q} if (r.approval_kind) go();`).length, 1);
  assert.equal(onlySnake(`${q} const k = r.approvalKind ?? r.approval_kind;`).length, 0);
  assert.equal(onlySnake(`${q} const approvalKind = r?.approval_kind;`).length, 1);
});

test("no row is read only under a name the driver never returns", () => {
  const used = new Set();
  const bad = [];
  for (const f of files("src/api")) {
    const short = f.replaceAll("\\", "/").replace("src/api/", "");
    for (const h of onlySnake(fs.readFileSync(f, "utf8"), f)) {
      const key = `${short} ${h.property}`;
      if (LOOKED_AT.has(key)) used.add(key);
      else bad.push(`${short}:${h.line} ${h.text} → ${camel(h.property)}`);
    }
  }
  assert.deepEqual(bad, [], "Read the camelCase name (or both). Not a database row? Add it above with the reason.");
  assert.deepEqual([...LOOKED_AT.keys()].filter((k) => !used.has(k)), [], "no longer there: take it off the list");
});
