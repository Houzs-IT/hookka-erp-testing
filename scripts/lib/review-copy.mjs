// Builds (or rebuilds) the store-review copy: the hookka_review login, the
// `review` schema as a structural copy of public, and invented demo data. All in
// one transaction: it lands whole or not at all. Driven by
// scripts/setup-review-copy.mjs; docs/STORE-REVIEW-COPY.md.
//
// A rebuild throws the copy away and makes it again, so it follows whatever the
// live tables have become. The reviewer's password and PIN are carried over.
import { createHash, createHmac, pbkdf2Sync, randomBytes, randomInt, randomUUID } from "node:crypto";
import { storedPin } from "../../src/api/lib/auth-utils.ts";
import { hashPassword } from "../../src/api/lib/password.ts";
import { validatePasswordStrength } from "../../src/api/lib/password-strength.ts";
import { REVIEW_ROLE, REVIEW_SCHEMA, reviewLoginProblems } from "../../src/api/lib/review-db.ts";
import { REVIEW_PREFIX } from "../../src/api/lib/review-route.ts";
import { REVIEWER_EMAIL, REVIEWER_EMP_NO } from "../../src/api/lib/review-sign-ins.ts";
import { assertStaysInside, readStructure, structureDifferences, writeStructure } from "./review-copy-schema.mjs";
import { seedReviewData } from "./review-copy-seed.mjs";

export const MARK = "hookka store-review copy";
export { REVIEWER_EMAIL, REVIEWER_EMP_NO };
const INVITE_DAYS = 3;
export const REVIEW_CONNECTIONS = 10;

/**
 * The admin address, checked before anything can quote it. An unescaped "@",
 * "/", "?" or "#" in a password moves part of it into the host name or into an
 * error that prints the whole address, so such an address is turned away with a
 * message that repeats none of it.
 */
export function adminTarget(url) {
  const shape = /^postgres(ql)?:\/\/[^\s:@/?#]+(:[^\s@/?#]*)?@[^\s@/?#]+(\/[^\s@?#]*)?(\?[^\s@#]*)?$/;
  let host = null;
  if (shape.test(url)) {
    try {
      host = new URL(url).hostname;
    } catch {
      host = null;
    }
  }
  if (!host) {
    throw new Error('REVIEW_ADMIN_DATABASE_URL is not a usable postgres:// address. In the password write "@" as %40, "#" as %23, "/" as %2F and "?" as %3F.');
  }
  return { host, local: host === "localhost" || host === "127.0.0.1" };
}

/** The verifier Postgres stores, so the password itself is never sent or logged. */
export function scramVerifier(password, salt = randomBytes(16), rounds = 4096) {
  const salted = pbkdf2Sync(password, salt, rounds, 32, "sha256");
  const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
  const stored = createHash("sha256").update(hmac(salted, "Client Key")).digest("base64");
  return `SCRAM-SHA-256$${rounds}:${salt.toString("base64")}$${stored}:${hmac(salted, "Server Key").toString("base64")}`;
}

async function inspect(sql) {
  const [role] = await sql`SELECT 1 AS x FROM pg_roles WHERE rolname = ${REVIEW_ROLE}`;
  const [schema] = await sql`
    SELECT obj_description(oid, 'pg_namespace') AS mark FROM pg_namespace WHERE nspname = ${REVIEW_SCHEMA}`;
  return { roleExists: Boolean(role), schemaExists: Boolean(schema), schemaMark: schema?.mark ?? null };
}

/** What a run would do. Reads the catalog only, in a read-only transaction. */
export async function planReviewCopy(sql) {
  return sql.begin("READ ONLY", async (tx) => {
    const found = await inspect(tx);
    const s = await readStructure(tx);
    return {
      ...found,
      tables: s.tables.length,
      columns: s.columns.length,
      constraints: s.constraints.length,
      indexes: s.indexes.length,
      sequences: s.sequences.length,
      views: s.views.length,
      functions: s.functions.length,
      triggers: s.triggers.length,
    };
  });
}

async function ensureRole(tx, password) {
  const { roleExists } = await inspect(tx);
  if (!roleExists) {
    await tx.unsafe(`CREATE ROLE ${REVIEW_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`);
  }
  if (password) {
    if (password.length < 24) throw new Error("the review database password must be at least 24 characters");
    await tx.unsafe(`ALTER ROLE ${REVIEW_ROLE} PASSWORD '${scramVerifier(password)}'`);
  }
  // Few connections and short waits: whoever is knocking on the review copy,
  // the database stays free for staff.
  await tx.unsafe(`ALTER ROLE ${REVIEW_ROLE} CONNECTION LIMIT ${REVIEW_CONNECTIONS}`);
  // The admin login makes objects as this role, and keeps reading them: the
  // nightly pg_dump of the whole database runs as that login.
  const [{ member }] = await tx`SELECT pg_has_role(current_user, ${REVIEW_ROLE}, 'USAGE') AS member`;
  if (!member) await tx.unsafe(`GRANT ${REVIEW_ROLE} TO CURRENT_USER`);
  await tx.unsafe(`ALTER ROLE ${REVIEW_ROLE} SET search_path = ${REVIEW_SCHEMA}`);
  await tx.unsafe(`ALTER ROLE ${REVIEW_ROLE} SET statement_timeout = '15s'`);
  await tx.unsafe(`ALTER ROLE ${REVIEW_ROLE} SET lock_timeout = '3s'`);
  await tx.unsafe(`ALTER ROLE ${REVIEW_ROLE} SET idle_in_transaction_session_timeout = '10s'`);
  return !roleExists;
}

/** The reviewer's sign-in from the copy about to be replaced. */
async function keepSignIn(tx) {
  const read = async (table, where) => {
    const [there] = await tx`SELECT to_regclass(${`${REVIEW_SCHEMA}.${table}`}) AS t`;
    return there.t ? tx.unsafe(`SELECT to_jsonb(x) AS row FROM ${REVIEW_SCHEMA}.${table} x WHERE ${where}`) : [];
  };
  return {
    users: (await read("users", `lower(x.email) = '${REVIEWER_EMAIL}'`)).map((r) => r.row),
    workers: (await read("workers", `x.emp_no = '${REVIEWER_EMP_NO}'`)).map((r) => r.row),
    pins: (await read("worker_pins", `x.worker_id IN (SELECT id FROM ${REVIEW_SCHEMA}.workers WHERE emp_no = '${REVIEWER_EMP_NO}')`)).map((r) => r.row),
  };
}

/**
 * Why a chosen reviewer sign-in cannot be used; empty when it can. The office
 * password meets the app's own rule, the worker PIN is the 6 digits the app asks
 * for. Neither is ever quoted.
 */
export function signInProblems({ password, pin }) {
  const problems = [];
  const strength = validatePasswordStrength(password ?? "", REVIEWER_EMAIL);
  if (!strength.ok) problems.push(`the reviewer's password: ${strength.error}`);
  if (!/^\d{6}$/.test(pin ?? "")) problems.push("the reviewer's PIN must be exactly 6 digits");
  return problems;
}

/**
 * `signIn` ({ password, pin }) sets the reviewer's sign-in to exactly that and
 * makes no invite link. Without it the earlier sign-in is carried over, or a new
 * link is made.
 */
export async function buildReviewCopy(sql, { password = null, resetReviewer = false, signIn = null, appUrl = "https://erp.hookka.com" } = {}) {
  const wrong = signIn ? signInProblems(signIn) : [];
  if (wrong.length) throw new Error(wrong.join("; "));
  return sql.begin(async (tx) => {
    const before = await inspect(tx);
    if (before.schemaExists && before.schemaMark !== MARK) {
      throw new Error(`a schema called "${REVIEW_SCHEMA}" exists and this script did not make it; nothing was changed`);
    }
    const createdRole = await ensureRole(tx, password);
    const structure = await readStructure(tx);
    const kept = before.schemaExists && !resetReviewer ? await keepSignIn(tx) : { users: [], workers: [], pins: [] };

    if (before.schemaExists) await tx.unsafe(`DROP SCHEMA ${REVIEW_SCHEMA} CASCADE`);
    await tx.unsafe(`CREATE SCHEMA ${REVIEW_SCHEMA} AUTHORIZATION ${REVIEW_ROLE}`);
    await tx.unsafe(`COMMENT ON SCHEMA ${REVIEW_SCHEMA} IS '${MARK}'`);

    await tx.unsafe(`SET LOCAL ROLE ${REVIEW_ROLE}`);
    await tx.unsafe(`SET LOCAL search_path = ${REVIEW_SCHEMA}, public`);
    const { skippedIndexes } = await writeStructure(tx, structure);
    // The copy's storage budget (chargeWrite in src/api/lib/review-app.ts).
    await tx.unsafe(`CREATE TABLE ${REVIEW_SCHEMA}.review_write_budget (id integer PRIMARY KEY, bytes bigint NOT NULL)`);
    await tx.unsafe(`SET LOCAL search_path = ${REVIEW_SCHEMA}`);
    await assertStaysInside(tx);
    const differences = await structureDifferences(tx);
    if (differences.length) {
      throw new Error(`the copy differs from public: ${differences.slice(0, 10).map((d) => `${d.t}.${d.c}`).join(", ")}`);
    }
    const problems = await reviewLoginProblems((text) => tx.unsafe(text));
    if (problems.length) throw new Error(`the ${REVIEW_ROLE} login is not restricted: ${problems.join("; ")}`);

    const phoneLast4 = kept.workers[0]?.phone?.slice(-4) ?? String(randomInt(1000, 10000));
    const seeded = await seedReviewData(tx, {
      reviewerEmpNo: REVIEWER_EMP_NO,
      reviewerPhone: `+60 00-000 ${phoneLast4}`,
      keptWorker: kept.workers[0] ?? null,
    });
    const restore = async (table, row) => {
      // jsonb_populate_record drops keys the table no longer has.
      await tx.unsafe(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::text::jsonb) ON CONFLICT DO NOTHING`, [JSON.stringify(row)]);
    };
    if (signIn) {
      const now = new Date().toISOString();
      await tx.unsafe(
        `INSERT INTO users (id, email, password_hash, role, is_active, created_at, display_name, org_id)
         VALUES ($1, $2, $3, 'SUPER_ADMIN', 1, $4, 'Store Reviewer', 'hookka')`,
        [kept.users[0]?.id ?? `user-${randomUUID().slice(0, 8)}`, REVIEWER_EMAIL, await hashPassword(signIn.password), now],
      );
      const [worker] = await tx.unsafe("SELECT id FROM workers WHERE emp_no = $1", [REVIEWER_EMP_NO]);
      if (!worker) throw new Error("the reviewer's worker row was not made");
      await tx.unsafe("INSERT INTO worker_pins (worker_id, pin, updated_at, must_reset) VALUES ($1, $2, $3, false)", [worker.id, await storedPin(signIn.pin), now]);
    } else {
      for (const row of kept.users) await restore("users", row);
      for (const row of kept.pins) await restore("worker_pins", row);
    }

    let inviteUrl = null;
    if (!signIn && !kept.users.length) {
      const token = randomUUID();
      const now = new Date();
      await tx.unsafe(
        `INSERT INTO user_invites (token, email, role, display_name, invited_by, created_at, expires_at)
         VALUES ($1, $2, 'SUPER_ADMIN', 'Store Reviewer', $3, $4, $5)`,
        [token, REVIEWER_EMAIL, seeded.ownerId, now.toISOString(), new Date(now.getTime() + INVITE_DAYS * 86400_000).toISOString()],
      );
      inviteUrl = `${appUrl.replace(/\/$/, "")}/invite/${REVIEW_PREFIX}${token}`;
    }
    await tx.unsafe("RESET ROLE");
    return {
      createdRole,
      rebuilt: before.schemaExists,
      tables: structure.tables.length,
      skippedIndexes,
      seeded: seeded.counts,
      seedProblems: seeded.problems,
      inviteUrl,
      pinToSet: !signIn && !kept.pins.length,
      phoneLast4,
    };
  });
}
