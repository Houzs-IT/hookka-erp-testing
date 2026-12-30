// The whole app as deployed (src/api/worker.ts): its own database client, sign-in
// check, permission checks and error handler, over a copy of the strict template.
// Nothing leaves this machine: `fetch` is refused.
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { runSync } from "./_sync.mjs";
import { pgTestUrl } from "./_url.mjs";
import { pgDatabase, STRICT_TABLES } from "./_pg-d1.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
globalThis.fetch = async (url) => { throw new Error(`no network in these tests: ${url}`); };
const { default: app } = await import("../../src/api/worker.ts");
export { app };

const OFFICE = "office-test-session";
export const WORKER = { "x-worker-token": "phone-test-token" };

export function wholeApp(vars = {}) {
  const db = pgDatabase(STRICT_TABLES);
  db.raw.exec(`
    INSERT INTO organisations (id, code, name) VALUES ('hookka', 'HOOKKA', 'Test Factory');
    INSERT INTO users (id, email, role, is_active, display_name, org_id) VALUES ('u1', 'office@example.test', 'SUPER_ADMIN', 1, 'Office', 'hookka');
    INSERT INTO user_sessions (token, user_id, expires_at) VALUES ('${OFFICE}', 'u1', '2099-01-01T00:00:00.000Z');`);
  const env = { HYPERDRIVE: { connectionString: pgTestUrl(db.database) }, ENVIRONMENT: "test", API_CORS_ORIGIN: "", APP_URL: "http://localhost", RESEND_FROM_EMAIL: "", ...vars };
  let open = 0;
  /** `errors`: what the app wrote to its log while answering, the database's own words included. */
  const call = async (method, path, body, headers = { authorization: `Bearer ${OFFICE}` }) => {
    const later = [];
    const errors = [];
    open++;
    const said = { error: console.error, warn: console.warn };
    console.error = console.warn = (...a) => errors.push(a.map((x) => (x instanceof Error ? x.message : typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    try {
      const res = await app.request(`http://localhost${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body && JSON.stringify(body) }, env,
        { waitUntil(p) { later.push(p); }, passThroughOnException() {} });
      const text = await res.text();
      await Promise.allSettled(later);
      let json;
      try { json = JSON.parse(text); } catch { json = text; }
      return { status: res.status, body: json, errors };
    } finally {
      Object.assign(console, said);
      // A Worker's connection ends with its request; here it would stay open. Not while
      // another call is still answering: between two of its questions it is idle as well.
      if (--open === 0) runSync(db.database, "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle'");
    }
  };
  return { db, call };
}

/** Errors only the database can give: a wrong statement, not a missing record. */
export const SQL_ERROR = /column .* does not exist|relation .* does not exist|function .* does not exist|operator does not exist|syntax error|must appear in the GROUP BY|could not determine data type|invalid input syntax|is of type .* but expression|cannot be matched|cannot be cast|violates (not-null|foreign key|check)|out of range|for SELECT DISTINCT|is ambiguous|could not identify|missing FROM-clause|there is no unique or exclusion constraint/;
