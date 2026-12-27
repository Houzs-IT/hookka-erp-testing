#!/usr/bin/env node
// ---------------------------------------------------------------------------
// review-signin-secrets.mjs: chooses the store reviewer's two sign-ins once, on
// the Mac, and stores them as the repository secrets the review-copy workflow
// reads (docs/STORE-REVIEW-COPY.md). Run once, from the Mac where gh is signed in.
//
//   node --import tsx/esm scripts/review-signin-secrets.mjs           says what it would do
//   node --import tsx/esm scripts/review-signin-secrets.mjs --apply   does it
//
// The values are written to ~/.hookka-review/store-sign-in.txt, readable only by
// this user, for the store review forms. They reach gh on standard input and are
// never printed. Run again: the same values are stored again. --new chooses new
// ones (run the workflow afterwards so the copy takes them).
// ---------------------------------------------------------------------------
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REVIEWER_EMAIL, REVIEWER_EMP_NO, signInProblems } from "./lib/review-copy.mjs";
import { privateDir, writePrivate } from "./lib/review-prompt.mjs";

const REPO = "Houzs-IT/hookka-erp-testing";
const args = process.argv.slice(2);

const pick = (set, n) => Array.from({ length: n }, () => set[randomInt(set.length)]).join("");

/** Easy to read and to type on a phone: no look-alike letters, plain symbols. */
function choose() {
  for (;;) {
    const word = () => pick("ABCDEFGHJKLMNPQRSTUVWXYZ", 1) + pick("abcdefghijkmnpqrstuvwxyz", 4);
    const signIn = { password: `${word()}-${word()}-${pick("23456789", 4)}`, pin: pick("0123456789", 6) };
    if (!signInProblems(signIn).length) return signIn;
  }
}

function main() {
  const dir = privateDir();
  const saved = join(dir, "store-sign-in.json");
  let signIn = null;
  try {
    signIn = JSON.parse(readFileSync(saved, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`cannot read ${saved}: ${err.message}`);
  }
  const fresh = !signIn || args.includes("--new");
  if (!args.includes("--apply")) {
    console.log(`PLAN ONLY, nothing is changed. --apply would ${fresh ? "choose a new sign-in and" : "take the sign-in already chosen and"}`);
    console.log(`store it as the secrets REVIEW_OFFICE_PASSWORD and REVIEW_WORKER_PIN of ${REPO}.`);
    return;
  }
  if (fresh) signIn = choose();
  writePrivate(saved, `${JSON.stringify(signIn)}\n`);
  const note = join(dir, "store-sign-in.txt");
  writePrivate(note, [
    "Store review copy: the reviewer's sign-ins, for the store review forms. Keep this to yourself.",
    "",
    `Office sign-in: ${REVIEWER_EMAIL}`,
    `  Password: ${signIn.password}`,
    "",
    `Worker sign-in (on /worker): ${REVIEWER_EMP_NO}`,
    `  PIN: ${signIn.pin}`,
    "",
  ].join("\n"));
  // REVIEW_GH: the tests answer in place of GitHub.
  const gh = process.env.REVIEW_GH ? [process.execPath, [process.env.REVIEW_GH]] : ["gh", []];
  for (const [name, value] of [["REVIEW_OFFICE_PASSWORD", signIn.password], ["REVIEW_WORKER_PIN", signIn.pin]]) {
    const done = spawnSync(gh[0], [...gh[1], "secret", "set", name, "--repo", REPO], { input: value, encoding: "utf8" });
    if (done.status !== 0) throw new Error(`gh could not store ${name}: ${(done.stderr || done.error?.message || "").split(value).join("***").trim()}`);
    console.log(`secret ${name}: stored.`);
  }
  console.log(`The sign-ins are in this file, which only you can read:\n  ${note}`);
}

try {
  main();
} catch (err) {
  console.error(`stopped: ${err.message}`);
  process.exitCode = 1;
}
