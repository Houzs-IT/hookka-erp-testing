// ---------------------------------------------------------------------------
// job-card-sent-by.test.mjs — the production "Sent" tick records WHO ticked it.
// job_cards.distributed_by is stamped by the server (never the request body) on
// a tick, cleared on an untick, and every tick / untick is also written to
// audit_events so the history survives an untick.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sentTransition } from "../src/api/lib/job-card-sent.ts";

test("sentTransition: tick, untick, no change", () => {
  assert.equal(sentTransition(null, "2026-11-30T01:00:00.000Z"), "sent");
  assert.equal(sentTransition("", "2026-11-30T01:00:00.000Z"), "sent");
  assert.equal(sentTransition("2026-11-30T01:00:00.000Z", null), "unsent");
  assert.equal(sentTransition("2026-11-30T01:00:00.000Z", ""), "unsent");
  assert.equal(sentTransition(null, null), null);
  assert.equal(sentTransition(undefined, ""), null);
  // Re-stamping an already-sent card does not change who sent it.
  assert.equal(sentTransition("2026-11-29T01:00:00.000Z", "2026-11-30T01:00:00.000Z"), null);
});

const helpers = readFileSync(
  new URL("../src/api/routes/production-orders/_helpers.ts", import.meta.url),
  "utf8",
);

test("PATCH writes distributed_by from the signed-in user, never the body", () => {
  assert.match(helpers, /ADD COLUMN IF NOT EXISTS distributed_by TEXT/);
  assert.match(helpers, /distributedAt = v\.column13, distributed_by = v\.column14/);
  assert.match(helpers, /save\.sentBy = await requestActorName\(c\)/);
  assert.match(helpers, /sentMove === "sent"\) distributedBy = sentBy;/);
  assert.doesNotMatch(helpers, /body\.distributedBy|body\.distributed_by/);
});

test("each tick / untick is written to audit_events", () => {
  const at = helpers.indexOf('resource: "job-cards"');
  assert.ok(at > -1, "Sent audit row must exist");
  assert.match(helpers.slice(at, at + 120), /action: sentMove/);
});
