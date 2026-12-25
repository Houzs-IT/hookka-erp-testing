// ---------------------------------------------------------------------------
// invite-link-is-a-credential.test.mjs
//
// An invitation link is the credential, not a column in a list. On its own it
// creates the account with the role the invitation carries. So it is held to
// the same bar as the routes that mint and re-send it, and every other caller
// sees the list without it.
//
// Who is invited, as what, and when it lapses stays readable at the lower bar:
// that is list data, and people need it to know an invitation is outstanding.
//
// Runs the real route (src/api/routes/users.ts) over an in-memory DB stub, in
// the shape tests/announcement-acks.test.mjs established.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping (Node 22.6+) handles the .ts import without a loader.
}

const usersRoute = (await import("../src/api/routes/users.ts")).default;

const PENDING = {
  token: "pending-invite-token-aaaa",
  email: "incoming@houzs.test",
  role: "SUPER_ADMIN",
  displayName: "Incoming Person",
  invitedBy: "user-1",
  createdAt: "2026-12-20T00:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000Z",
  emailSentAt: null,
  acceptedAt: null,
  inviterDisplayName: "The Boss",
  inviterEmail: "boss@houzs.test",
};

function makeDb(invites) {
  function prepare(sql) {
    const s = sql.trim();
    let bound = [];
    const obj = {
      bind(...args) {
        bound = args;
        return obj;
      },
      async first() {
        return null;
      },
      async all() {
        if (/FROM user_invites i/i.test(s)) {
          const now = bound[0];
          return { results: invites.filter((i) => !i.acceptedAt && i.expiresAt > now) };
        }
        return { results: [] };
      },
      async run() {
        return { success: true };
      },
    };
    return obj;
  }
  return { prepare, async exec() {} };
}

function appAs(role, invites = [PENDING]) {
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", makeDb(invites));
    c.set("userRole", role);
    c.set("userId", "caller-1");
    await next();
  });
  parent.route("/", usersRoute);
  return parent;
}

async function listInvites(role) {
  const res = await appAs(role).request("/invites", { method: "GET" }, {});
  const json = await res.json();
  return { status: res.status, rows: json.data ?? [], json };
}

// Every role in role-policy.ts that holds users:read. SUPER_ADMIN and ADMIN
// short-circuit rbac.ts, so ADMIN reaches this route as well.
const CAN_READ_USERS_BUT_CANNOT_RESEND = ["ADMIN", "HR", "OFFICE", "READ_ONLY"];

test("a caller who cannot re-send an invitation is not handed its link", async () => {
  for (const role of CAN_READ_USERS_BUT_CANNOT_RESEND) {
    const { status, rows } = await listInvites(role);
    assert.equal(status, 200, `${role} should still see the list`);
    assert.equal(rows.length, 1, `${role} should see that an invite is pending`);
    assert.equal(
      rows[0].token,
      undefined,
      `${role} cannot re-send this invitation, so the link does not belong in its copy of the row`,
    );
    assert.ok(
      !JSON.stringify(rows[0]).includes(PENDING.token),
      `the token reached ${role} elsewhere in the row — one copy stripped, another left behind`,
    );
  }
});

test("the list itself still works at the lower bar: who, as what, until when", async () => {
  const { rows } = await listInvites("HR");
  assert.equal(rows[0].email, PENDING.email);
  assert.equal(rows[0].role, PENDING.role);
  assert.equal(rows[0].expiresAt, PENDING.expiresAt);
  assert.equal(rows[0].inviterName, "The Boss");
});

test("a Super Admin — who can re-send the same invite anyway — still gets the link", async () => {
  const { status, rows } = await listInvites("SUPER_ADMIN");
  assert.equal(status, 200);
  assert.equal(rows[0].token, PENDING.token, "the copy-link button needs this");
});

test("an accepted or lapsed invitation is not listed to anyone", async () => {
  const invites = [
    { ...PENDING, token: "accepted", acceptedAt: "2026-12-21T00:00:00.000Z" },
    { ...PENDING, token: "lapsed", expiresAt: "2020-01-01T00:00:00.000Z" },
  ];
  const res = await appAs("SUPER_ADMIN", invites).request("/invites", { method: "GET" }, {});
  const json = await res.json();
  assert.equal((json.data ?? []).length, 0);
});
