// The one door to a database for the tests in this folder. They create and drop
// whole databases, so anything but this machine's own Postgres is refused.
const LOCAL = new Set(["localhost", "127.0.0.1"]);

/** @returns {string} PG_TEST_URL pointed at `database`; throws unless the host is this machine. */
export function pgTestUrl(database, raw = process.env.PG_TEST_URL) {
  if (!raw) throw new Error("PG_TEST_URL is not set: these tests need an empty Postgres on this machine");
  const url = new URL(raw);
  // postgres.js also takes its address from these: a second way to another machine.
  if (!LOCAL.has(url.hostname) || url.searchParams.has("host") || url.searchParams.has("hostname") || process.env.PGHOST) {
    throw new Error("PG_TEST_URL must point at localhost or 127.0.0.1 and nothing else. These tests drop databases.");
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error("PG_TEST_URL must be a postgres:// address");
  if (database) url.pathname = `/${database}`;
  // getSql() (src/api/lib/db-pg.ts) then picks the settings it uses on the live
  // site behind Hyperdrive: one connection, no prepared statements, no TLS.
  url.searchParams.set("application_name", "hyperdrive.local");
  return url.href;
}
