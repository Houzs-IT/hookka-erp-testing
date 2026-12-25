// What the migration files promise, compared with what a database has.
// No side effects: the file reading and the connection are in
// scripts/check-schema-applied.mjs.
import ts from "typescript";

/** Postgres folds an unquoted name to lower case and keeps a quoted one. */
function ident(raw, fold) {
  const name = raw.startsWith('"') ? raw.slice(1, -1).replace(/""/g, '"') : fold(raw);
  return name.slice(0, 63);
}

const lower = (word) => word.toLowerCase();

/**
 * Comments and the insides of string literals go, so neither can look like a
 * statement. A $$ marker becomes a space: the body of a DO block stays readable.
 */
export function blankSql(sql) {
  return sql.replace(
    /("(?:[^"]|"")*")|('(?:[^']|'')*')|(--[^\n]*)|(\/\*[\s\S]*?\*\/)|(\$[A-Za-z_]*\$)/g,
    (_m, quoted, str) => (quoted ? quoted : str ? "''" : " "),
  );
}

/** Split at a separator that is not inside brackets or a quoted name. */
function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** The text between the bracket at `open` and the one that closes it. */
function bracketBody(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

const NAME = '(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*)';
const TABLE = `(?:(${NAME})\\s*\\.\\s*)?(${NAME})`;
const CREATE = new RegExp(`\\bcreate\\s+(?:unlogged\\s+)?table\\s+(if\\s+not\\s+exists\\s+)?${TABLE}\\s*\\(`, "i");
const ALTER = new RegExp(`\\balter\\s+table\\s+(if\\s+exists\\s+)?(?:only\\s+)?${TABLE}\\s+([\\s\\S]*)$`, "i");
const DROP_TABLE = /\bdrop\s+table\s+(?:if\s+exists\s+)?([\s\S]*?)(?:\s+(?:cascade|restrict))?\s*$/i;
const NOT_A_COLUMN = /^(?:constraint|primary|foreign|unique|check|exclude)\b/i;

/** One SQL text as a list of the schema changes it makes, in order. */
export function readSql(sql, fold = lower) {
  const changes = [];
  for (const statement of splitTopLevel(blankSql(sql), ";")) {
    let m;
    if ((m = CREATE.exec(statement))) {
      const [all, ifNotExists, schema, table] = m;
      if (schema && ident(schema, fold) !== "public") continue;
      const columns = [];
      let like = null;
      for (const item of splitTopLevel(bracketBody(statement, m.index + all.length - 1), ",")) {
        const copy = new RegExp(`^like\\s+${TABLE}`, "i").exec(item);
        if (copy) like = ident(copy[2], fold);
        else if (!NOT_A_COLUMN.test(item)) {
          const column = new RegExp(`^${NAME}`).exec(item);
          if (column) columns.push(ident(column[0], fold));
        }
      }
      changes.push({ kind: "create", table: ident(table, fold), columns, like, ifNotExists: !!ifNotExists });
    } else if ((m = ALTER.exec(statement))) {
      const [, ifExists, schema, rawTable, actions] = m;
      if (schema && ident(schema, fold) !== "public") continue;
      const table = ident(rawTable, fold);
      for (const action of splitTopLevel(actions, ",")) {
        let a;
        if ((a = new RegExp(`^add\\s+(column\\s+)?(if\\s+not\\s+exists\\s+)?(${NAME})`, "i").exec(action))) {
          if (!a[1] && NOT_A_COLUMN.test(a[3])) continue;
          changes.push({ kind: "add", table, column: ident(a[3], fold), ifNotExists: !!a[2], ifExists: !!ifExists });
        } else if ((a = new RegExp(`^drop\\s+(column\\s+)?(?:if\\s+exists\\s+)?(${NAME})`, "i").exec(action))) {
          if (!a[1] && NOT_A_COLUMN.test(a[2])) continue;
          changes.push({ kind: "dropColumn", table, column: ident(a[2], fold) });
        } else if ((a = new RegExp(`^rename\\s+to\\s+(${NAME})`, "i").exec(action))) {
          changes.push({ kind: "renameTable", table, to: ident(a[1], fold) });
        } else if ((a = new RegExp(`^rename\\s+(column\\s+)?(${NAME})\\s+to\\s+(${NAME})`, "i").exec(action))) {
          if (!a[1] && NOT_A_COLUMN.test(a[2])) continue;
          changes.push({ kind: "renameColumn", table, column: ident(a[2], fold), to: ident(a[3], fold) });
        } else if (/^set\s+schema\b/i.test(action)) {
          changes.push({ kind: "dropTable", table });
        }
      }
    } else if ((m = DROP_TABLE.exec(statement))) {
      for (const item of splitTopLevel(m[1], ",")) {
        const t = new RegExp(`^${TABLE}$`).exec(item);
        if (t && (!t[1] || ident(t[1], fold) === "public")) changes.push({ kind: "dropTable", table: ident(t[2], fold) });
      }
    }
  }
  return changes;
}

/**
 * What the database should have after every file, applied in the order given.
 * Returns Map<table, { file, columns: Map<column, file> }>.
 */
export function expectedSchema(files) {
  const tables = new Map();
  for (const { name, sql } of files) {
    for (const change of readSql(sql)) {
      const current = tables.get(change.table);
      if (change.kind === "create") {
        if (current?.created && change.ifNotExists) continue;
        const columns = new Map((change.like && tables.get(change.like)?.columns) || []);
        for (const c of change.columns) columns.set(c, name);
        // Columns added before the CREATE was seen belong to the same table.
        for (const [c, f] of (!current?.created && current?.columns) || []) columns.set(c, f);
        tables.set(change.table, { file: name, created: true, columns });
      } else if (change.kind === "add") {
        // A table no migration creates still has to exist for the ADD to work.
        if (!current && change.ifExists) continue;
        const table = current ?? { file: name, created: false, columns: new Map() };
        if (!table.columns.has(change.column)) table.columns.set(change.column, name);
        tables.set(change.table, table);
      } else if (change.kind === "dropColumn") {
        current?.columns.delete(change.column);
      } else if (change.kind === "renameColumn") {
        if (!current) continue;
        current.columns.delete(change.column);
        current.columns.set(change.to, name);
      } else if (change.kind === "renameTable") {
        tables.delete(change.table);
        if (current) tables.set(change.to, { ...current, file: name });
      } else if (change.kind === "dropTable") {
        tables.delete(change.table);
      }
    }
  }
  return tables;
}

/**
 * The SQL written in one source file. `${x}` is replaced by the text of a
 * same-file `const x = "..."`, else kept as a placeholder name.
 */
function sqlTexts(fileName, source) {
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const constants = new Map();
  const texts = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer)) {
      constants.set(node.name.text, node.initializer.text);
    }
    if (ts.isStringLiteralLike(node)) texts.push({ node, parts: [node.text] });
    else if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text];
      for (const span of node.templateSpans) {
        parts.push({ name: span.expression.getText(tree) }, span.literal.text);
      }
      texts.push({ node, parts });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return {
    tree,
    texts: texts.map(({ node, parts }) => ({
      node,
      sql: parts.map((p) => (typeof p === "string" ? p : (constants.get(p.name) ?? "__dynamic__"))).join(""),
    })),
  };
}

/**
 * The strings of the list a `${col}` statement runs over: the nearest array
 * literal that starts before it, in the same function.
 */
function listedBefore(tree, node) {
  let scope = node.parent;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  let found = [];
  let at = -1;
  const visit = (n) => {
    if (ts.isArrayLiteralExpression(n) && n.pos < node.pos && n.pos > at) {
      const strings = n.elements.filter((e) => ts.isStringLiteralLike(e)).map((e) => e.text);
      if (strings.length) {
        found = strings;
        at = n.pos;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(scope ?? tree);
  return found;
}

/**
 * What the code creates by itself on first use: CREATE TABLE IF NOT EXISTS and
 * ADD COLUMN IF NOT EXISTS. Names are read the way the database adapter sends
 * them: `renames` is src/api/lib/column-rename-map.json.
 */
export function selfCreated(sources, renames = {}) {
  const fold = (word) => renames[word] ?? word.toLowerCase();
  const tables = new Map();
  const columns = new Set();
  for (const { name, text } of sources) {
    if (!/create\s+(?:unlogged\s+)?table|add\s+(?:column\s+)?if\s+not\s+exists/i.test(text)) continue;
    const { tree, texts } = sqlTexts(name, text);
    for (const { node, sql } of texts) {
      // `ADD COLUMN IF NOT EXISTS ${col}` (with or without a type after it).
      const listed = /\balter\s+table\s+([A-Za-z_][A-Za-z0-9_]*)\s+add\s+column\s+if\s+not\s+exists\s+"?__dynamic__/i.exec(sql);
      if (listed) {
        for (const definition of listedBefore(tree, node)) {
          const column = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s|$)/.exec(definition);
          if (column) columns.add(`${fold(listed[1])}.${fold(column[1])}`);
        }
        continue;
      }
      for (const change of readSql(sql, fold)) {
        if (change.table === "__dynamic__") {
          // A table named at run time: its fixed columns count on any table.
          if (change.kind === "add" && change.ifNotExists && change.column !== "__dynamic__") {
            columns.add(`*.${change.column}`);
          }
        } else if (change.kind === "create" && change.ifNotExists) {
          const set = tables.get(change.table) ?? new Set();
          for (const c of change.columns) set.add(c);
          tables.set(change.table, set);
        } else if (change.kind === "add" && change.ifNotExists) {
          columns.add(`${change.table}.${change.column}`);
        }
      }
    }
  }
  return { tables, columns };
}

/**
 * `expected` against the live columns (rows of information_schema.columns).
 * Only names the migration files declare are ever returned.
 * `breaks`: nothing creates it. `notes`: the code creates it on first use.
 */
export function compareSchema(expected, liveRows, self) {
  const live = new Map();
  for (const { table_name, column_name } of liveRows) {
    if (!live.has(table_name)) live.set(table_name, new Set());
    live.get(table_name).add(column_name);
  }
  const breaks = [];
  const notes = [];
  for (const [table, { file, columns }] of [...expected].sort(([a], [b]) => a.localeCompare(b))) {
    const present = live.get(table);
    const created = self.tables.get(table);
    const added = (c) => self.columns.has(`${table}.${c}`) || self.columns.has(`*.${c}`);
    if (!present) {
      if (!created) {
        breaks.push({ name: table, file });
        continue;
      }
      notes.push({ name: table, file });
    }
    for (const [column, from] of columns) {
      if (present?.has(column)) continue;
      // CREATE TABLE IF NOT EXISTS adds nothing to a table that is already there.
      const healed = added(column) || (!present && created.has(column));
      // A table the code will create with this column is already one note.
      if (!present && healed) continue;
      (healed ? notes : breaks).push({ name: `${table}.${column}`, file: from });
    }
  }
  return { breaks, notes };
}
