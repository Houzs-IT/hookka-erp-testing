#!/usr/bin/env node
// ---------------------------------------------------------------------------
// setup-review-copy.mjs: build or rebuild the store-review copy of the database
// (docs/STORE-REVIEW-COPY.md). Plan-only unless told otherwise.
//
//   node --import tsx/esm scripts/setup-review-copy.mjs
//       reads the catalog and says what a run would do. Changes nothing.
//   node --import tsx/esm scripts/setup-review-copy.mjs --apply --confirm BUILD-REVIEW-COPY
//       builds it. Writes only the role hookka_review and the schema review.
//       A later run throws the schema away and builds it again (after new
//       migrations), keeping the reviewer's password and PIN.
//       --reset-reviewer also drops those and prints a new sign-in link.
//
// Environment:
//   REVIEW_ADMIN_DATABASE_URL  the database's admin connection (required)
//   REVIEW_DB_PASSWORD         password for hookka_review, 24+ characters;
//                              needed on the first run, optional later
// Neither is ever printed.
// ---------------------------------------------------------------------------
import postgres from "postgres";
import { adminTarget, buildReviewCopy, planReviewCopy, REVIEWER_EMAIL, REVIEWER_EMP_NO } from "./lib/review-copy.mjs";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const confirmed = args[args.indexOf("--confirm") + 1] === "BUILD-REVIEW-COPY" && args.includes("--confirm");
const url = process.env.REVIEW_ADMIN_DATABASE_URL;
if (!url) {
  console.error("REVIEW_ADMIN_DATABASE_URL is not set. It is not read from .dev.vars on purpose.");
  process.exit(1);
}
if (apply && !confirmed) {
  console.error("--apply needs --confirm BUILD-REVIEW-COPY");
  process.exit(1);
}
let target;
try {
  target = adminTarget(url);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const sql = postgres(url, { max: 1, prepare: false, ssl: target.local ? false : "verify-full", onnotice() {} });
console.log(`database host: ${target.host}`);
try {
  if (!apply) {
    console.log("PLAN ONLY, nothing is changed:");
    console.log(await planReviewCopy(sql));
  } else {
    const password = process.env.REVIEW_DB_PASSWORD || null;
    const before = await planReviewCopy(sql);
    if (!before.roleExists && !password) throw new Error("REVIEW_DB_PASSWORD is needed to make the hookka_review login");
    const done = await buildReviewCopy(sql, { password, resetReviewer: args.includes("--reset-reviewer") });
    console.log(`${done.rebuilt ? "Rebuilt" : "Built"}: ${done.tables} tables.`);
    console.log("Demo rows:", done.seeded);
    if (done.skippedIndexes.length) console.log(`Search indexes not copied: ${done.skippedIndexes.length}`);
    if (done.seedProblems.length) console.log("Demo rows NOT added:\n  " + done.seedProblems.join("\n  "));
    console.log(`\nOffice sign-in: ${REVIEWER_EMAIL}`);
    console.log(done.inviteUrl
      ? `Set its password here (private window, after the review copy is switched on): ${done.inviteUrl}`
      : "Its password was kept.");
    console.log(`Worker sign-in: ${REVIEWER_EMP_NO}`);
    console.log(done.pinToSet
      ? `No PIN yet. On /worker sign in as ${REVIEWER_EMP_NO}, enter ${done.phoneLast4} as the phone's last 4 digits, and choose the PIN.`
      : "Its PIN was kept.");
  }
} catch (err) {
  // Never the error object: postgres.js keeps the statement and settings on it.
  console.error(`failed, nothing was changed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
