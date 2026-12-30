// ---------------------------------------------------------------------------
// review-db.ts: proves a database login cannot touch anything but the review
// schema. The review Worker asks before it serves, and scripts/setup-review-copy
// asks before it commits. Pointed at the live database's own login (the easy
// mistake), it answers with problems and nothing is served.
// ---------------------------------------------------------------------------
export const REVIEW_SCHEMA = "review";
export const REVIEW_ROLE = "hookka_review";

/** Anything that can run one SQL statement and hand back its rows. */
export type Query = (sql: string) => Promise<Record<string, unknown>[]>;

const OUTSIDE = `n.nspname NOT IN ('${REVIEW_SCHEMA}', 'pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'`;
// An extension's own views (pg_stat_statements) are granted to everyone and hold no company data.
const NOT_EXTENSION = (catalog: string, id: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${id} AND d.deptype = 'e')`;

/** Why this login is not safe to serve the review copy with; empty when it is. */
export async function reviewLoginProblems(query: Query): Promise<string[]> {
  const problems: string[] = [];
  const [me] = await query(
    `SELECT current_user::text AS who, current_schema()::text AS schema,
            (SELECT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)::int FROM pg_roles WHERE rolname = current_user) AS powerful,
            (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = current_user) AS memberships,
            has_database_privilege(current_database(), 'CREATE')::int AS creates`,
  );
  if (!me) return ["the login could not be read"];
  if (me.schema !== REVIEW_SCHEMA) problems.push(`its tables resolve to schema "${String(me.schema)}", not "${REVIEW_SCHEMA}"`);
  if (Number(me.powerful)) problems.push(`${String(me.who)} is a powerful role (superuser, create role or database, replication, or bypass of row security)`);
  if (Number(me.memberships)) problems.push(`${String(me.who)} is a member of another role`);
  if (Number(me.creates)) problems.push(`${String(me.who)} may create schemas in this database`);

  const found = async (what: string, sql: string) => {
    for (const r of await query(sql)) problems.push(`${what} ${String(r.name)}`);
  };
  await found(
    "it can read or write",
    `SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${OUTSIDE} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${NOT_EXTENSION("pg_class", "c.oid")}
        AND (n.nspname = 'public' OR has_schema_privilege(n.oid, 'USAGE'))
        AND (has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE'))
      ORDER BY 1 LIMIT 10`,
  );
  await found(
    "it can use the sequence",
    `SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${OUTSIDE} AND c.relkind = 'S' AND has_schema_privilege(n.oid, 'USAGE')
        AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE, SELECT, UPDATE') ELSE false END
      ORDER BY 1 LIMIT 10`,
  );
  await found(
    "it can run, with its owner's rights,",
    `SELECT n.nspname || '.' || p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE ${OUTSIDE} AND p.prosecdef AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
        AND has_schema_privilege(n.oid, 'USAGE') AND has_function_privilege(p.oid, 'EXECUTE')
      ORDER BY 1 LIMIT 10`,
  );
  await found(
    "it can create things in schema",
    `SELECT n.nspname AS name FROM pg_namespace n WHERE ${OUTSIDE} AND has_schema_privilege(n.oid, 'CREATE') ORDER BY 1 LIMIT 10`,
  );
  // A view or a definer function runs with its owner's rights: one somebody
  // else put in the review schema could read what this login cannot.
  await found(
    "another role owns",
    `SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = '${REVIEW_SCHEMA}' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_get_userbyid(c.relowner) <> current_user
     UNION ALL
     SELECT n.nspname || '.' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = '${REVIEW_SCHEMA}' AND p.prosecdef AND pg_get_userbyid(p.proowner) <> current_user
      ORDER BY 1 LIMIT 10`,
  );
  return problems;
}
