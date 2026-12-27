#!/usr/bin/env node
// ---------------------------------------------------------------------------
// setup-review-copy.mjs: build or rebuild the store-review copy of the database
// (docs/STORE-REVIEW-COPY.md). Plan-only unless told otherwise.
//
//   node --import tsx/esm scripts/setup-review-copy.mjs --prompt
//       the owner's one command. Asks for the admin connection string (nothing
//       shows), shows the plan, asks for the confirm words, builds the copy and
//       then offers to make the Cloudflare pieces with wrangler. Makes the
//       login's password itself and never shows it. The reviewer's invite link
//       and phone digits go to a file only this user can read. Safe to run again.
//   node --import tsx/esm scripts/setup-review-copy.mjs
//       reads the catalog and says what a run would do. Changes nothing.
//   node --import tsx/esm scripts/setup-review-copy.mjs --apply --confirm BUILD-REVIEW-COPY
//       builds it. Writes only the role hookka_review and the schema review.
//       A later run throws the schema away and builds it again (after new
//       migrations), keeping the reviewer's password and PIN.
//       --reset-reviewer also drops those and prints a new sign-in link.
//   node --import tsx/esm scripts/setup-review-copy.mjs --ci [--apply --confirm BUILD-REVIEW-COPY]
//       the normal way, run by .github/workflows/review-copy.yml with the stored
//       secrets (scripts/lib/review-ci.mjs). Its log is public, so it prints no
//       address, host, password, PIN or link.
//
// Environment (not used with --prompt or --ci):
//   REVIEW_ADMIN_DATABASE_URL  the database's admin connection (required)
//   REVIEW_DB_PASSWORD         password for hookka_review, 24+ characters;
//                              needed on the first run, optional later
// Neither is ever printed.
// ---------------------------------------------------------------------------
import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { REVIEW_ROLE, REVIEW_SCHEMA } from "../src/api/lib/review-db.ts";
import { runCi } from "./lib/review-ci.mjs";
import { BUCKET_NAME, createMissing, findAccount, HYPERDRIVE_NAME, KV_NAME, survey } from "./lib/review-cloudflare.mjs";
import { ask, privateDir, readState, recordState, writeSignIn } from "./lib/review-prompt.mjs";
import { adminTarget, buildReviewCopy, MARK, planReviewCopy, REVIEWER_EMAIL, REVIEWER_EMP_NO } from "./lib/review-copy.mjs";

const args = process.argv.slice(2);
const CONFIRM_WORDS = "BUILD-REVIEW-COPY";

/** A new password: letters and digits, so it needs no escaping anywhere. */
function newPassword() {
  const set = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  return Array.from({ length: 32 }, () => set[randomInt(set.length)]).join("");
}

/** The live site's Hyperdrive ids, to tell its Cloudflare account from any other. */
function liveHyperdriveIds() {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  return [...toml.matchAll(/^\[\[hyperdrive\]\]\s*\nbinding = "\w+"\s*\nid = "([0-9a-f]{32})"/gm)].map((m) => m[1]);
}

function connect(url, target, dir) {
  // The database's certificate is checked. For a host whose certificate Node
  // does not already trust, its root certificate goes in the private folder.
  const ca = dir ? join(dir, "database-ca.crt") : null;
  const ssl = target.local ? false : ca && existsSync(ca) ? { ca: readFileSync(ca, "utf8"), rejectUnauthorized: true } : "verify-full";
  return postgres(url, { max: 1, prepare: false, ssl, onnotice() {} });
}

async function withPrompt() {
  // Before anything changes: somewhere to put what must not be printed.
  const dir = privateDir();
  const url = (await ask("Paste the database's admin connection string (nothing will show), then press Enter: ", { hidden: true })).trim();
  if (url.includes("[YOUR-PASSWORD]")) throw new Error("replace [YOUR-PASSWORD] in the connection string with the database password. Nothing was changed.");
  let target;
  try {
    target = adminTarget(url);
  } catch (err) {
    throw new Error(`${err.message.replace("REVIEW_ADMIN_DATABASE_URL", "That")} Nothing was changed.`);
  }
  const parsed = new URL(url);
  if (parsed.port === "6543") throw new Error('that is the transaction pooler (port 6543). Copy the "Session pooler" or "Direct connection" string instead. Nothing was changed.');
  const sql = connect(url, target, dir);
  try {
    console.log(`database host: ${target.host}`);
    let found;
    try {
      found = await planReviewCopy(sql);
    } catch (err) {
      if (/CERT|SELF_SIGNED/.test(err.code ?? "")) {
        throw new Error(`the database's certificate could not be checked (${err.code}). Download it (Supabase: Database Settings, SSL Configuration), save it as ${join(dir, "database-ca.crt")} and run this again. Nothing was changed.`);
      }
      throw new Error(`could not read the database: ${err.message}. Nothing was changed.`);
    }
    if (found.schemaExists && found.schemaMark !== MARK) throw new Error(`a schema called "${REVIEW_SCHEMA}" exists and this script did not make it. Nothing was changed.`);

    console.log("Checking Cloudflare (reads only)...");
    let account, pieces;
    try {
      account = findAccount(liveHyperdriveIds());
      pieces = survey(account, readState(dir));
    } catch (err) {
      throw new Error(`${err.message}\nNothing was changed.`);
    }
    const { ours, foreign } = pieces;

    console.log("\nPlan:");
    console.log(`  Database: ${found.schemaExists ? "rebuild" : "create"} the schema "${REVIEW_SCHEMA}" (${found.tables} tables, copied without rows) with invented data,`);
    console.log(`            and the login "${REVIEW_ROLE}" that reaches that schema only.`);
    if (foreign.length) {
      console.log(`  Cloudflare: these exist and were not made by this script on this computer, so they are left alone:\n    ${foreign.join("\n    ")}`);
      console.log("  Nothing is made or changed in Cloudflare. That is right for a rebuild. If this is the first setup,");
      console.log("  delete them in the Cloudflare dashboard and run this again.");
      if (!found.roleExists) throw new Error(`the database has no login "${REVIEW_ROLE}" yet, so what exists in Cloudflare cannot be its own. Nothing was changed.`);
    } else {
      console.log(`  Cloudflare: Hyperdrive config ${HYPERDRIVE_NAME} (${ours.hyperdrive ? "made earlier, kept" : "to make"}), KV namespace ${KV_NAME} (${ours.kv ? "made earlier, kept" : "to make"}),`);
      console.log(`              R2 bucket ${BUCKET_NAME} (${ours.bucket ? "made earlier, kept" : "to make"}).`);
      if (ours.hyperdrive && !found.roleExists) {
        throw new Error(`the Hyperdrive config ${HYPERDRIVE_NAME} is there but the database login is gone. Delete that config in the Cloudflare dashboard and run this again. Nothing was changed.`);
      }
    }

    const words = (await ask(`\nType ${CONFIRM_WORDS} to build, or press Enter to stop: `)).trim();
    if (words !== CONFIRM_WORDS) throw new Error("not confirmed. Nothing was changed.");

    // A password only while no Hyperdrive config holds one: changing it under an
    // existing config would cut the copy off.
    const password = !foreign.length && !ours.hyperdrive ? newPassword() : null;
    let done;
    try {
      done = await buildReviewCopy(sql, { password, resetReviewer: args.includes("--reset-reviewer") });
    } catch (err) {
      throw new Error(`the build failed, nothing was changed: ${err.message}`);
    }
    console.log(`\n${done.rebuilt ? "Rebuilt" : "Built"}: ${done.tables} tables.`);
    if (done.seedProblems.length) console.log("Demo rows NOT added:\n  " + done.seedProblems.join("\n  "));
    const signIn = writeSignIn(dir, { ...done, email: REVIEWER_EMAIL, empNo: REVIEWER_EMP_NO });
    console.log(signIn
      ? `The reviewer's first sign-in is written to this file, which only you can read:\n  ${signIn}`
      : "The reviewer's password and PIN were kept.");
    if (foreign.length) return;

    if (!ours.hyperdrive || !ours.kv || !ours.bucket || !ours.expiry) {
      const yes = (await ask("\nMake the missing Cloudflare pieces now? Type yes, or press Enter to stop: ")).trim().toLowerCase();
      if (yes !== "yes") {
        console.log("Stopped. The database copy is built. Run the same command again to make the Cloudflare pieces.");
        return;
      }
    }
    let made;
    try {
      made = createMissing({
        account,
        ours,
        origin: password && {
          host: parsed.hostname,
          port: parsed.port || "5432",
          database: decodeURIComponent(parsed.pathname.slice(1)) || "postgres",
          // Supabase's pooler names a login "<role>.<project>".
          user: REVIEW_ROLE + (/^[^.]+(\..+)$/.exec(decodeURIComponent(parsed.username))?.[1] ?? ""),
          password,
        },
        record: (patch) => recordState(dir, patch),
        say: (line) => console.log(line),
      });
    } catch (err) {
      throw new Error(`${err.message}\nThe database copy is built and what was made is kept. Run the same command again.`);
    }
    console.log("\nThe two ids for review-worker/wrangler.toml (they are not secrets):");
    console.log(`  HYPERDRIVE id:    ${made.hyperdrive}`);
    console.log(`  SESSION_CACHE id: ${made.kv}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function withEnvironment() {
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
}

if (args.includes("--ci")) {
  const confirmed = args.includes("--confirm") && args[args.indexOf("--confirm") + 1] === CONFIRM_WORDS;
  process.exitCode = await runCi({ apply: args.includes("--apply"), confirmed, liveIds: liveHyperdriveIds(), connect, newPassword });
} else if (args.includes("--prompt")) {
  try {
    await withPrompt();
  } catch (err) {
    // Never the error object: postgres.js keeps the statement and settings on it.
    console.error(`stopped: ${err.message}`);
    process.exitCode = 1;
  }
} else {
  await withEnvironment();
}
