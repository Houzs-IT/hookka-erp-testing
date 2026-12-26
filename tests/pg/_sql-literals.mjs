// Every SQL statement src/api spells out in one piece, found with the TypeScript
// parser. A text with a part made at run time cannot be known here; it is left
// out and counted, except a list of values: `IN (${marks})` is asked as `IN (?)`.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? files(join(dir, e.name)) : /(?<!\.d)\.ts$/.test(e.name) ? [join(dir, e.name).replaceAll("\\", "/")] : []);

const QUERY = /^\s*(SELECT\s[\s\S]*\sFROM\s|WITH\s+(RECURSIVE\s+)?\w+[^)]*\sAS\s+(NOT\s+|MATERIALIZED\s*)*\(|INSERT\s+(OR\s+IGNORE\s+)?INTO\s+\w+[\s\S]*(VALUES|SELECT)|UPDATE\s+\w+[\s\S]*\sSET\s|DELETE\s+FROM\s)/;
const DDL = /^\s*(CREATE\s+(UNIQUE\s+)?(TABLE|INDEX|SEQUENCE)|ALTER\s+TABLE|DROP\s+(INDEX|TABLE))\s/;

// Pieces of a statement (the rest is added at run time), text for people, and the
// questions put to Cloudflare's own metrics instead of the database.
const PIECE = /\b(IN|AND|OR|WHERE|SET|VALUES)\s*$|%[A-Z]+%\)|\(\.\.\.\)|hookka_erp_metrics/;

/** @returns {{ queries: {sql, at}[], ddl: {sql, at}[], runtime: number }} */
export function sqlInSource(root = "src/api") {
  const parsed = files(root).map((f) => ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true));
  // const NAME = <text>, per file and (when the name is used once) for the whole app.
  const shared = new Map();
  const own = new Map();
  for (const sf of parsed) {
    const here = new Map();
    own.set(sf, here);
    const visit = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && n.parent.flags & ts.NodeFlags.Const) {
        here.set(n.name.text, here.has(n.name.text) ? null : n.initializer);
        if (n.parent.parent.parent === sf) shared.set(n.name.text, shared.has(n.name.text) ? null : [n.initializer, sf]);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  // Names that stand for one entry of a list while a loop over it is spelled out.
  let looped = new Map();
  const text = (n, sf, depth = 0) => {
    if (!n || depth > 8) return null;
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isNumericLiteral(n)) return n.text;
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n)) return text(n.expression, sf, depth + 1);
    if (ts.isIdentifier(n)) {
      if (looped.has(n.text)) return looped.get(n.text);
      if (own.get(sf).has(n.text)) return text(own.get(sf).get(n.text), sf, depth + 1);
      const [node, from] = shared.get(n.text) ?? [];
      return node ? text(node, from, depth + 1) : null;
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = text(n.left, sf, depth + 1);
      const r = text(n.right, sf, depth + 1);
      return l === null || r === null ? null : l + r;
    }
    if (ts.isTemplateExpression(n)) {
      let out = n.head.text;
      for (const s of n.templateSpans) {
        const part = text(s.expression, sf, depth + 1) ?? (/\bIN\s*\(\s*$/i.test(out) && /^\s*\)/.test(s.literal.text) ? "?" : null);
        if (part === null) return null;
        out += part + s.literal.text;
      }
      return out;
    }
    return null;
  };
  const entries = (n, sf) => {
    if (n && (ts.isAsExpression(n) || ts.isParenthesizedExpression(n))) return entries(n.expression, sf);
    if (n && ts.isIdentifier(n)) return entries(own.get(sf).get(n.text) ?? shared.get(n.text)?.[0], sf);
    return n && ts.isArrayLiteralExpression(n) ? n.elements : null;
  };
  // `for (const c of [...])` and `[...].map((c) => ...)` around a table change:
  // most later columns were added that way. Each entry gives a statement.
  const eachEntry = (n, sf) => {
    let ways = [new Map()];
    for (let p = n.parent; p; p = p.parent) {
      let name, list;
      if (ts.isForOfStatement(p) && ts.isVariableDeclarationList(p.initializer)) [name, list] = [p.initializer.declarations[0].name, p.expression];
      else if (ts.isArrowFunction(p) && p.parameters.length === 1 && ts.isCallExpression(p.parent) && ts.isPropertyAccessExpression(p.parent.expression)) [name, list] = [p.parameters[0].name, p.parent.expression.expression];
      const all = name && entries(list, sf);
      if (!all) continue;
      ways = ways.flatMap((w) => all.map((e) => {
        const more = new Map(w);
        const pairs = ts.isIdentifier(name) ? [[name, e]] : ts.isArrayBindingPattern(name) ? name.elements.map((b, i) => [b.name, entries(e, sf)?.[i]]) : [];
        for (const [k, v] of pairs) { const t = v && text(v, sf); if (k && typeof t === "string") more.set(k.text, t); }
        return more;
      }));
    }
    return ways;
  };
  const queries = new Map();
  const ddl = new Map();
  let runtime = 0;
  for (const sf of parsed) {
    const visit = (n) => {
      const whole = ts.isStringLiteralLike(n) || ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken);
      if (whole) {
        const sql = text(n, sf);
        const at = `${sf.fileName}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
        if (sql !== null) {
          if (QUERY.test(sql) && PIECE.test(sql)) runtime++;
          else if (QUERY.test(sql) && !queries.has(sql)) queries.set(sql, at);
          if (DDL.test(sql) && !sql.includes("(?)") && !ddl.has(sql)) ddl.set(sql, at);
          return;
        }
        if (ts.isTemplateExpression(n) && DDL.test(n.head.text)) {
          const found = [];
          for (const way of eachEntry(n, sf)) {
            looped = way;
            const one = text(n, sf);
            if (one !== null) found.push(one);
          }
          looped = new Map();
          for (const one of found) if (!ddl.has(one)) ddl.set(one, at);
          if (found.length) return;
        }
        if (ts.isTemplateExpression(n) && (/^\s*(SELECT|WITH|INSERT|UPDATE|DELETE)\s/.test(n.head.text) || DDL.test(n.head.text))) runtime++;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const list = (m) => [...m].map(([sql, at]) => ({ sql, at }));
  return { queries: list(queries), ddl: list(ddl), runtime };
}
