// The Postgres tests drop whole databases. Their one door (tests/pg/_url.mjs) must
// refuse every address that is not this machine.
import test from "node:test";
import assert from "node:assert/strict";
import { isHyperdriveUrl } from "../src/api/lib/db-pg.ts";
import { pgTestUrl } from "./pg/_url.mjs";

test("only this machine's own Postgres is accepted", () => {
  for (const url of [
    "postgres://db.example.com:5432/postgres", "postgres://localhost.example.com/postgres", "postgres://localhost@10.0.0.5/postgres",
    "postgres://localhost:5432/postgres?host=db.example.com", "postgres://127.0.0.1.example.com/x", "https://localhost/x",
  ]) assert.throws(() => pgTestUrl("postgres", url), /must/, url);
  assert.throws(() => pgTestUrl("postgres", ""), /not set/);
});

test("a local address gets the connection settings the live site uses", () => {
  const url = pgTestUrl("t_1", "postgres://localhost:5432/postgres");
  assert.equal(new URL(url).pathname, "/t_1");
  assert.equal(new URL(url).host, "localhost:5432");
  assert.ok(isHyperdriveUrl(url));
});
