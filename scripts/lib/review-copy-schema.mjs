// Makes the review schema a structural copy of public: the definitions are read
// from the live catalog, so columns the app added while running are there too.
// No row of any table is read.
//
// Definitions are deparsed with search_path = public, which leaves names bare,
// and replayed with search_path = review, public: a bare name finds the review
// copy first. assertNoPublicReference then proves nothing points back.

const SCHEMA = "review";
const q = (name) => `"${String(name).replaceAll('"', '""')}"`;
const ownedByExtension = (catalog, id) =>
  `EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${id} AND d.deptype = 'e')`;

/** Read every definition of the public schema. `tx` must be in a transaction. */
export async function readStructure(tx) {
  await tx.unsafe("SET LOCAL search_path = public");
  const inPublic = "n.nspname = 'public'";
  const enums = await tx.unsafe(`
    SELECT t.typname AS name, array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS labels
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid
     WHERE ${inPublic} AND NOT ${ownedByExtension("pg_type", "t.oid")} GROUP BY 1`);
  const domains = await tx.unsafe(`
    SELECT t.typname AS name, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull AS required, t.typdefault AS fallback,
           ARRAY(SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.contypid = t.oid)::text[] AS checks
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE ${inPublic} AND t.typtype = 'd' AND NOT ${ownedByExtension("pg_type", "t.oid")}`);
  // An identity column makes its own sequence.
  const sequences = await tx.unsafe(`
    SELECT c.relname AS name, format_type(s.seqtypid, NULL) AS type, s.seqincrement::text AS step, s.seqmin::text AS low,
           s.seqmax::text AS high, s.seqstart::text AS start, s.seqcycle AS cycle,
           o.relname AS "ownerTable", a.attname AS "ownerColumn"
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_sequence s ON s.seqrelid = c.oid
      LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'a' AND d.refobjsubid > 0
      LEFT JOIN pg_class o ON o.oid = d.refobjid
      LEFT JOIN pg_attribute a ON a.attrelid = o.oid AND a.attnum = d.refobjsubid
     WHERE ${inPublic} AND NOT ${ownedByExtension("pg_class", "c.oid")}
       AND NOT EXISTS (SELECT 1 FROM pg_depend i WHERE i.classid = 'pg_class'::regclass AND i.objid = c.oid AND i.deptype = 'i')`);
  const functions = await tx.unsafe(`
    SELECT p.proname AS name, pg_get_functiondef(p.oid) AS def
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE ${inPublic} AND p.prokind IN ('f', 'p') AND NOT ${ownedByExtension("pg_proc", "p.oid")}`);
  const tables = await tx.unsafe(`
    SELECT c.relname AS name, c.relkind AS kind, c.relispartition AS partition
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${inPublic} AND c.relkind IN ('r', 'p') AND NOT ${ownedByExtension("pg_class", "c.oid")} ORDER BY 1`);
  const special = tables.filter((t) => t.kind === "p" || t.partition);
  if (special.length) throw new Error(`partitioned tables are not copied yet: ${special.map((t) => t.name).join(", ")}`);
  const columns = await tx.unsafe(`
    SELECT c.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required,
           a.attidentity AS identity, a.attgenerated AS generated, pg_get_expr(d.adbin, d.adrelid) AS expr,
           CASE WHEN a.attcollation <> t.typcollation THEN l.collname END AS collation
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      LEFT JOIN pg_collation l ON l.oid = a.attcollation
     WHERE ${inPublic} AND c.relkind = 'r' AND NOT ${ownedByExtension("pg_class", "c.oid")}
     ORDER BY c.relname, a.attnum`);
  const constraints = await tx.unsafe(`
    SELECT c.relname AS "table", k.conname AS name, k.contype AS type, pg_get_constraintdef(k.oid) AS def
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${inPublic} AND c.relkind = 'r' AND k.contype IN ('p', 'u', 'c', 'x', 'f') AND NOT ${ownedByExtension("pg_class", "c.oid")}
     ORDER BY (k.contype = 'f'), c.relname, k.conname`);
  // Trigram and other special indexes only speed up search, and their operator
  // classes live where the review login cannot look them up by name.
  const indexes = await tx.unsafe(`
    SELECT c.relname AS "table", i.relname AS name, m.amname AS method, pg_get_indexdef(i.oid) AS def
      FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class c ON c.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_am m ON m.oid = i.relam
     WHERE ${inPublic} AND c.relkind = 'r' AND NOT ${ownedByExtension("pg_class", "c.oid")}
       AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.oid AND k.contype IN ('p', 'u', 'x'))`);
  const views = await tx.unsafe(`
    SELECT c.relname AS name, c.relkind AS kind, pg_get_viewdef(c.oid) AS def
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${inPublic} AND c.relkind IN ('v', 'm') AND NOT ${ownedByExtension("pg_class", "c.oid")} ORDER BY c.oid`);
  const triggers = await tx.unsafe(`
    SELECT g.tgname AS name, c.relname AS "table", pg_get_triggerdef(g.oid) AS def
      FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${inPublic} AND NOT g.tgisinternal`);
  await tx.unsafe("RESET search_path");
  return { enums, domains, sequences, functions, tables, columns, constraints, indexes, views, triggers };
}

const toReview = (def) => def.replace(/\bpublic\./g, `${SCHEMA}.`);
/** "ON public.t" in an index or trigger definition, and a function's own names. */
const functionText = (def) =>
  toReview(def).replace(/(SET search_path (?:TO|=) .*)$/gm, (line) => line.replace(/\bpublic\b/g, SCHEMA));

/** Create the copy. Run as the review role, search_path = review, public. */
export async function writeStructure(tx, s) {
  // Several thousand statements: sent one by one, the waits between GitHub and the
  // database alone pass the job's 15 minutes. So they go in bundles.
  let bundle = [];
  const send = async () => {
    const text = bundle.join(";\n");
    bundle = [];
    if (text) await tx.unsafe(text);
  };
  const run = async (text) => {
    bundle.push(text.trimEnd().replace(/;$/, ""));
    if (bundle.length >= 100) await send();
  };
  await run("SET LOCAL check_function_bodies = off");
  for (const e of s.enums) await run(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map((l) => `'${l.replaceAll("'", "''")}'`).join(", ")})`);
  for (const d of s.domains) {
    await run(`CREATE DOMAIN ${q(d.name)} AS ${d.base}${d.fallback ? ` DEFAULT ${d.fallback}` : ""}${d.required ? " NOT NULL" : ""} ${d.checks.join(" ")}`);
  }
  for (const x of s.sequences) {
    await run(`CREATE SEQUENCE ${q(x.name)} AS ${x.type} INCREMENT ${x.step} MINVALUE ${x.low} MAXVALUE ${x.high} START ${x.start} ${x.cycle ? "CYCLE" : "NO CYCLE"}`);
  }
  for (const f of s.functions) await run(functionText(f.def));

  const columns = Map.groupBy(s.columns, (c) => c.table);
  for (const t of s.tables) {
    const body = (columns.get(t.name) ?? []).map((c) => {
      let line = `${q(c.name)} ${c.type}`;
      if (c.collation) line += ` COLLATE ${q(c.collation)}`;
      if (c.generated === "s") line += ` GENERATED ALWAYS AS (${c.expr}) STORED`;
      if (c.identity) line += ` GENERATED ${c.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
      if (c.required) line += " NOT NULL";
      return line;
    });
    await run(`CREATE TABLE ${q(t.name)} (${body.join(", ")})`);
  }
  for (const c of s.columns) {
    if (c.expr !== null && !c.generated) await run(`ALTER TABLE ${q(c.table)} ALTER COLUMN ${q(c.name)} SET DEFAULT ${c.expr}`);
  }
  for (const x of s.sequences) {
    if (x.ownerTable) await run(`ALTER SEQUENCE ${q(x.name)} OWNED BY ${q(x.ownerTable)}.${q(x.ownerColumn)}`);
  }
  const addConstraint = (k) => run(`ALTER TABLE ${q(k.table)} ADD CONSTRAINT ${q(k.name)} ${toReview(k.def)}`);
  for (const k of s.constraints.filter((k) => k.type !== "f")) await addConstraint(k);
  const skippedIndexes = [];
  for (const i of s.indexes) {
    if (i.method !== "btree" && i.method !== "hash") skippedIndexes.push(i.name);
    else await run(i.def.replace(/ ON (ONLY )?public\./, ` ON $1${SCHEMA}.`));
  }
  // A foreign key may rest on a unique index, so these come last.
  for (const k of s.constraints.filter((k) => k.type === "f")) await addConstraint(k);

  // A view may read a view made later than it: go round until nothing more fits.
  await send();
  let waiting = s.views;
  while (waiting.length) {
    const failed = [];
    for (const v of waiting) {
      try {
        await tx.savepoint((sp) =>
          sp.unsafe(`CREATE ${v.kind === "m" ? "MATERIALIZED " : ""}VIEW ${q(v.name)} AS ${v.def.trimEnd().replace(/;$/, "")}${v.kind === "m" ? " WITH DATA" : ""}`),
        );
      } catch (err) {
        failed.push({ ...v, why: err.message });
      }
    }
    if (failed.length === waiting.length) throw new Error(`views could not be made: ${failed.map((v) => `${v.name} (${v.why})`).join("; ")}`);
    waiting = failed;
  }
  for (const g of s.triggers) await run(functionText(g.def));
  await send();
  return { skippedIndexes };
}

const SYSTEM = `('${SCHEMA}', 'pg_catalog', 'information_schema')`;

/**
 * Nothing in the copy may reach another schema. Which schemas exist and what
 * depends on what are asked of the database, so a schema added later counts.
 */
export async function assertStaysInside(tx) {
  // Views, defaults, constraints, indexes, triggers and column types: the
  // database records what each of them uses.
  const used = await tx.unsafe(`
    WITH mine (classid, objid, what) AS (
      SELECT 'pg_rewrite'::regclass, r.oid, 'view ' || c.relname FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class WHERE c.relnamespace = '${SCHEMA}'::regnamespace
      UNION ALL SELECT 'pg_attrdef'::regclass, d.oid, 'default on ' || c.relname FROM pg_attrdef d JOIN pg_class c ON c.oid = d.adrelid WHERE c.relnamespace = '${SCHEMA}'::regnamespace
      UNION ALL SELECT 'pg_constraint'::regclass, oid, 'constraint ' || conname FROM pg_constraint WHERE connamespace = '${SCHEMA}'::regnamespace
      UNION ALL SELECT 'pg_class'::regclass, oid, 'relation ' || relname FROM pg_class WHERE relnamespace = '${SCHEMA}'::regnamespace
      UNION ALL SELECT 'pg_proc'::regclass, oid, 'function ' || proname FROM pg_proc WHERE pronamespace = '${SCHEMA}'::regnamespace
      UNION ALL SELECT 'pg_trigger'::regclass, g.oid, 'trigger ' || g.tgname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid WHERE c.relnamespace = '${SCHEMA}'::regnamespace AND NOT g.tgisinternal
    ), theirs (classid, objid, ns) AS (
      SELECT 'pg_class'::regclass, oid, relnamespace FROM pg_class
      UNION ALL SELECT 'pg_proc'::regclass, oid, pronamespace FROM pg_proc
      UNION ALL SELECT 'pg_type'::regclass, oid, typnamespace FROM pg_type
    )
    SELECT DISTINCT m.what, n.nspname AS schema
      FROM mine m
      JOIN pg_depend d ON d.classid = m.classid AND d.objid = m.objid
      JOIN theirs t ON t.classid = d.refclassid AND t.objid = d.refobjid
      JOIN pg_namespace n ON n.oid = t.ns
     WHERE n.nspname NOT IN ${SYSTEM} AND n.nspname !~ '^pg_(toast|temp)'
       AND NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = t.classid AND e.objid = t.objid AND e.deptype = 'e')`);
  // A function body is only text to the database, so it is read for the name of
  // every schema that holds something of its own.
  const named = await tx.unsafe(`
    SELECT DISTINCT 'function ' || p.proname AS what, n.nspname AS schema
      FROM pg_proc p
      JOIN pg_namespace n ON n.nspname NOT IN ${SYSTEM} AND n.nspname !~ '^pg_(toast|temp)'
       AND (EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = n.oid AND NOT ${ownedByExtension("pg_class", "c.oid")})
            OR EXISTS (SELECT 1 FROM pg_proc f WHERE f.pronamespace = n.oid AND NOT ${ownedByExtension("pg_proc", "f.oid")}))
     WHERE p.pronamespace = '${SCHEMA}'::regnamespace AND p.prokind IN ('f', 'p')
       AND (p.prosrc ~* ('(\\m|")' || n.nspname || '"?\\s*\\.')
            OR array_to_string(p.proconfig, ',') ~* ('search_path=.*\\m' || n.nspname || '\\M'))`);
  const hits = [...used, ...named];
  if (hits.length) throw new Error(`the copy still reaches outside: ${hits.map((h) => `${h.what} uses ${h.schema}`).join(", ")}`);
}

/** Tables and columns of public that the copy lacks or types differently. */
export async function structureDifferences(tx) {
  return tx.unsafe(`
    WITH cols AS (
      SELECT n.nspname AS schema, c.relname AS t, a.attname AS c,
             replace(format_type(a.atttypid, a.atttypmod), n.nspname || '.', '') AS type, a.attnotnull AS required
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE n.nspname IN ('public', '${SCHEMA}') AND c.relkind = 'r' AND NOT ${ownedByExtension("pg_class", "c.oid")})
    SELECT p.t, p.c FROM cols p LEFT JOIN cols r ON r.schema = '${SCHEMA}' AND r.t = p.t AND r.c = p.c
     WHERE p.schema = 'public' AND (r.c IS NULL OR r.type <> p.type OR r.required <> p.required)
     ORDER BY 1, 2`);
}
