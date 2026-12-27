// Who asked for an AI change, and why an Approve was refused (owner 2026-12-17).
// A proposal belongs to the Hookka account of the AI connection (the account
// signed in to Hookka when the AI app was connected); only that account
// approves it, a Super Admin only stops other people's. Every row says
// "Requested by: name (login)" and when it expires; a refused Approve says why.
// ZZTEST fixtures only.
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const actions = await import("../src/api/lib/mcp-actions.ts");
const lib = await import("../src/lib/ai-approvals.ts");
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

const T0 = Date.parse("2026-12-17T09:35:00Z"); // 17:35 Malaysia time

async function seeded() {
  const db = fakeDb();
  const p = await actions.createPendingAction(db, { tokenId: "tok-zz-violet", userId: "zz-violet", kind: "change", payload: { name: "propose_job_card_complete" }, summary: "ZZTEST" }, T0);
  return { db, id: p.id };
}

test("the token's owner is the Hookka session at OAuth consent; the proposal and its approval follow that user id", () => {
  const mcp = src("src/api/routes/mcp.ts");
  // The consent page reads the Hookka session cookie, the code carries that user, the token is issued to it.
  assert.match(mcp, /const who = await sessionUser\(c\);[\s\S]{0,4000}createCode\(c\.var\.DB, \{ clientId: p\.clientId, userId: who\.userId/);
  assert.match(mcp, /issued = await issueTokens\(c\.var\.DB, rec\.userId, clientId\)/);
  // ...and the Allow page says which account, with its login, before anyone presses Allow.
  assert.match(mcp, /Signed in as <b>\$\{esc\(who\.name\)\}<\/b>\$\{who\.email \? ` \(\$\{esc\(who\.email\)\}\)` : ""\}/);
  assert.match(mcp, /runs as <b>this Hookka account<\/b>/);
});

test("Approve refused: a clear reason — not confirmed yet, someone else's, expired at a Malaysia time, already decided", async () => {
  const { db, id } = await seeded();
  // Proposed but never confirmed in the chat.
  assert.match(await actions.approvalRefusal(db, id, "zz-violet", T0), /not confirmed in the chat yet/);
  assert.equal(await actions.markAwaitingApproval(db, id, "tok-zz-violet", "zz-violet", T0), true);
  // Someone else (e.g. a Super Admin) — never approves another person's change.
  assert.equal(await actions.claimApproval(db, id, "zz-lim", T0 + 60_000), null);
  assert.match(await actions.approvalRefusal(db, id, "zz-lim", T0 + 60_000), /requested by someone else/);
  // Three hours after the confirm, in Malaysia time (UTC 09:35 + 3 h = 20:35 MYT).
  assert.equal(await actions.claimApproval(db, id, "zz-violet", T0 + 181 * 60_000), null);
  assert.match(await actions.approvalRefusal(db, id, "zz-violet", T0 + 181 * 60_000), /expired at 20:35 \(Malaysia time\), 3 hours after/);
  // Within the three hours the owner's claim works; a second press says it was already approved.
  const { db: db2, id: id2 } = await seeded();
  await actions.markAwaitingApproval(db2, id2, "tok-zz-violet", "zz-violet", T0);
  assert.ok(await actions.claimApproval(db2, id2, "zz-violet", T0 + 179 * 60_000));
  assert.match(await actions.approvalRefusal(db2, id2, "zz-violet", T0 + 179 * 60_000), /already approved/);
  // The single-row Approve returns that reason.
  assert.match(src("src/api/lib/mcp-write-actions.ts"), /if \(!act\) return fail\(await approvalRefusal\(deps\.db, id, deps\.userId, deps\.now\?\.\(\)\), 404\);/);
});

test("expiry: 10 minutes to say yes, then 3 hours for the Approve (owner 2026-12-27), all UTC ISO; the page shows the Malaysia clock time", () => {
  assert.equal(actions.ACTION_TTL_MS, 10 * 60_000);
  assert.equal(actions.APPROVAL_TTL_MS, 180 * 60_000);
  // Every text that names the time says the same.
  assert.equal(actions.APPROVAL_WAIT, "3 hours");
  assert.match(src("src/pages/settings/AiConnectorApprovals.tsx"), /Expires after 3 hours\./);
  assert.match(src("src/api/lib/mcp-write-actions.ts"), /It waits \$\{APPROVAL_WAIT\}\./);
  assert.equal(lib.expiresClock("2026-12-17T10:35:00.000Z"), "18:35");
  assert.equal(lib.expiresClock("2026-12-17T16:05:00.000Z"), "00:05");
  assert.equal(actions.myClock("2026-12-17T10:35:00.000Z"), "18:35");
  assert.equal(lib.timeLeft("2026-12-17T10:35:00.000Z", Date.parse("2026-12-17T10:00:00Z")), "35 min left");
  assert.equal(lib.timeLeft("2026-12-17T12:35:00.000Z", Date.parse("2026-12-17T10:00:00Z")), "2 h 35 min left");
  assert.equal(lib.timeLeft("2026-12-17T13:00:00.000Z", Date.parse("2026-12-17T10:00:00Z")), "3 h 0 min left");
  assert.equal(lib.timeLeft("2026-12-17T10:00:00.000Z", Date.parse("2026-12-17T10:00:00Z")), "expired");
});

test("Requested by: name (login) on every row — Mine, a stand-in's view, Everyone, mobile", () => {
  assert.equal(lib.requestedByText({ name: "ZZTEST Violet", login: "zz-violet@zztest.invalid" }), "Requested by: ZZTEST Violet (zz-violet@zztest.invalid)");
  assert.equal(lib.requestedByText({ name: "", login: "zz@zztest.invalid" }), "Requested by: zz@zztest.invalid");
  assert.equal(lib.requestedByText(null), "");
  const admin = src("src/api/routes/mcp-admin.ts");
  assert.match(admin, /rows\.map\(\(r\) => \(\{ \.\.\.approvalView\(r, now, role\(c\) === "SUPER_ADMIN"\), requestedBy: me \}\)\)/);
  assert.match(admin, /forOwner: d\.owner, delegationEndsAt: d\.endsAt, requestedBy: \{ id: d\.owner\.id, name: d\.owner\.name, login: await userLogin\(c, d\.owner\.id\) \}/);
  assert.match(admin, /everyoneApprovals\(\{ db: c\.var\.DB, nameOf: \(id\) => userName\(c, id\), loginOf: \(id\) => userLogin\(c, id\) \}/);
  const ui = src("src/pages/settings/AiConnectorApprovals.tsx");
  const own = ui.slice(ui.indexOf("export function ApprovalRow("), ui.indexOf("function EveryoneRowView("));
  const everyone = ui.slice(ui.indexOf("function EveryoneRowView("), ui.indexOf("export function AiConnectorApprovals("));
  // One line per change (2026-12-19): in Mine every row is your own, so "Requested by" sits in the opened row;
  // a colleague's change you approve for them carries their tag on the line itself.
  assert.match(own, /const by = requestedByText\(r\.requestedBy\)/);
  assert.match(own, /`Expires \$\{expiresClock\(r\.expiresAt\)\}` : r\.state === "expired"[^\n]*, by\]\.filter\(Boolean\)/);
  assert.match(own, /\{r\.forOwner && <span[^>]*>\{forOwnerTag\(r\.forOwner\.name\)\}<\/span>\}/);
  assert.match(everyone, /raisedByParts\(r\.ownerName, r\.ownerLogin\)/);
  assert.match(everyone, /Raised by: not recorded/);
  const mobile = src("src/pages/m/screens/AiApprovalsScreen.tsx");
  assert.match(mobile, /requestedByText\(r\.requestedBy\)/);
  assert.match(mobile, /`Expires \$\{expiresClock\(r\.expiresAt\)\}/);
});

test("Everyone (Super Admin): their own waiting change offers 'Approve in Mine', never Stop; others' only Stop, never Approve", async () => {
  const ov = await import("../src/api/lib/mcp-approval-oversight.ts");
  const rows = [
    { id: "mcpa_" + "a".repeat(24), user_id: "zz-lim", summary: "ZZTEST mine", payload_json: "{}", awaiting_since: "2026-12-17T09:35:00.000Z", expires_at: "2026-12-17T10:35:00.000Z" },
    { id: "mcpa_" + "b".repeat(24), user_id: "zz-violet", summary: "ZZTEST theirs", payload_json: "{}", awaiting_since: "2026-12-17T09:35:00.000Z", expires_at: "2026-12-17T10:35:00.000Z" },
  ];
  const db = { prepare: (sql) => ({ bind: () => ({ all: async () => ({ results: /FROM mcp_pending_actions/.test(sql) ? rows : [] }), run: async () => ({}), first: async () => null }), run: async () => ({}), all: async () => ({ results: [] }) }), batch: async () => [] };
  const r = await ov.everyoneApprovals({ db, nameOf: async (id) => (id === "zz-lim" ? "ZZTEST Lim" : "ZZTEST Violet"), loginOf: async (id) => `${id}@zztest.invalid`, now: () => Date.parse("2026-12-17T10:00:00Z") }, { userId: "zz-lim", role: "SUPER_ADMIN", viaAiToken: false });
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.map((x) => [x.ownerName, x.ownerLogin, x.mine, x.state]), [["ZZTEST Lim", "zz-lim@zztest.invalid", true, "waiting"], ["ZZTEST Violet", "zz-violet@zztest.invalid", false, "waiting"]]);
  const ui = src("src/pages/settings/AiConnectorApprovals.tsx");
  const everyone = ui.slice(ui.indexOf("function EveryoneRowView("), ui.indexOf("export function AiConnectorApprovals("));
  assert.match(everyone, /r\.state === "waiting" && r\.mine &&[\s\S]{0,200}Approve in Mine/);
  assert.match(everyone, /r\.state === "waiting" && !r\.mine &&[\s\S]{0,200}Stop/);
  assert.doesNotMatch(everyone, /onDecide|"approve"/, "no Approve of someone else's change here");
  // The server: only the requester's own row can be claimed; a Super Admin's Stop never touches their own.
  assert.match(src("src/api/lib/mcp-actions.ts"), /SET used_at = \?\s+WHERE id = \? AND user_id = \? AND awaiting_since IS NOT NULL/);
  assert.match(src("src/api/lib/mcp-approval-oversight.ts"), /WHERE id = \? AND user_id <> \? AND awaiting_since IS NOT NULL/);
});
