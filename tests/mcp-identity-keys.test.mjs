// mcp-identity-keys.test.mjs — the person behind an AI token keeps their id,
// token id and client id when db-pg.ts camel-cases the columns (an approval was
// stored with an empty owner, so nobody saw it under "Mine"), and a waiting
// approval names who it waits for.
import test from "node:test";
import assert from "node:assert/strict";
import { resolveAccessToken } from "../src/api/lib/mcp-store.ts";

function pgLikeDb(tokenRow) {
  const stmt = (sql) => ({
    bind: () => stmt(sql),
    run: async () => ({ success: true }),
    all: async () => ({ results: [] }),
    first: async () => (/FROM mcp_tokens t/.test(sql) ? tokenRow : null),
  });
  return { prepare: (sql) => stmt(sql), exec: async () => ({}), batch: async () => [] };
}

test("resolveAccessToken keeps userId, tokenId and clientId from camel-cased columns", async () => {
  const db = pgLikeDb({ tokenId: "tok-1", userId: "user-violet", clientId: "client-1", lastUsedAt: new Date().toISOString(), role: "SUPER_ADMIN", isActive: 1, orgId: "org-1", displayName: "Violet", email: "violet@example.com" });
  const id = await resolveAccessToken(db, "hkmcp_test");
  assert.equal(id?.userId, "user-violet");
  assert.equal(id?.tokenId, "tok-1");
  assert.equal(id?.clientId, "client-1");
  assert.equal(id?.name, "Violet");
});
