#!/usr/bin/env node
// ---------------------------------------------------------------------------
// review-hyperdrive-from-mac.mjs: makes the store-review copy's Hyperdrive
// config with this Mac's own wrangler sign-in, for when the CLOUDFLARE_API_TOKEN
// secret may not (docs/STORE-REVIEW-COPY.md, step 4).
//
//   node --import tsx/esm scripts/review-hyperdrive-from-mac.mjs             says what it would do
//   ... --password   chooses the login's password and stores it as the secret REVIEW_DB_PASSWORD
//   ... --create     after the workflow has built the copy: makes the config, prints its id
//   ... --done       after a run has recorded the id: deletes the secret and the file here
//
// The password goes to gh on standard input and to wrangler as the setup script
// passes it, sits in ~/.hookka-review meanwhile, and is never printed. The
// address comes from the live site's Hyperdrive config, which does not show its
// password. RE-RUN: each step is safe to repeat; an existing config is kept.
// ---------------------------------------------------------------------------
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_ROLE } from "../src/api/lib/review-db.ts";
import { createMissing, findAccount, HYPERDRIVE_NAME, listHyperdrives, runWrangler } from "./lib/review-cloudflare.mjs";
import { privateDir, writePrivate } from "./lib/review-prompt.mjs";

const REPO = "Houzs-IT/hookka-erp-testing";
const SECRET = "REVIEW_DB_PASSWORD";

function gh(args, input) {
  const cmd = process.env.REVIEW_GH ? [process.execPath, [process.env.REVIEW_GH]] : ["gh", []];
  const done = spawnSync(cmd[0], [...cmd[1], ...args, "--repo", REPO], { input, encoding: "utf8" });
  if (done.status !== 0) throw new Error(`gh failed: ${(done.stderr || done.error?.message || "").split(input || "\0").join("***").trim()}`);
}

function main() {
  const step = process.argv[2];
  const file = join(privateDir(), "login-password");
  const saved = () => (existsSync(file) ? readFileSync(file, "utf8").trim() : null);

  if (step === "--password") {
    const set = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
    const password = saved() ?? Array.from({ length: 32 }, () => set[randomInt(set.length)]).join("");
    writePrivate(file, `${password}\n`);
    gh(["secret", "set", SECRET], password);
    console.log(`secret ${SECRET}: stored. Now run the workflow with mode apply, then this with --create.`);
  } else if (step === "--create") {
    const password = saved();
    if (!password) throw new Error("no password here; run --password and the workflow first");
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    const liveIds = [...toml.matchAll(/^\[\[hyperdrive\]\]\s*\nbinding = "\w+"\s*\nid = "([0-9a-f]{32})"/gm)].map((m) => m[1]);
    const account = findAccount(liveIds);
    let id = listHyperdrives(account).find((h) => h.name === HYPERDRIVE_NAME)?.id;
    if (id) console.log("Hyperdrive config: already there, kept.");
    else {
      const out = runWrangler(["hyperdrive", "get", liveIds[0]], { account });
      const live = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)).origin;
      if (!live?.host || !live?.user) throw new Error("could not read the live Hyperdrive config's address");
      id = createMissing({
        account,
        ours: { hyperdrive: null, kv: "made by the workflow", bucket: true, expiry: true },
        // Supabase's pooler names a login "<role>.<project>".
        origin: { host: live.host, port: String(live.port ?? 5432), database: live.database, user: REVIEW_ROLE + (/^[^.]+(\..+)$/.exec(live.user)?.[1] ?? ""), password },
        record() {},
        say: (line) => console.log(line),
      }).hyperdrive;
    }
    console.log(`HYPERDRIVE id: ${id}\nNow run the workflow again with mode apply and hyperdrive_id=${id}, then this with --done.`);
  } else if (step === "--done") {
    gh(["secret", "delete", SECRET]);
    rmSync(file, { force: true });
    console.log(`secret ${SECRET} and the file here: deleted. Only the Hyperdrive config holds the password now.`);
  } else {
    console.log(`PLAN ONLY. Steps: --password (store ${SECRET}), run the workflow, --create (make ${HYPERDRIVE_NAME}), run the workflow with hyperdrive_id, --done.`);
  }
}

try {
  main();
} catch (err) {
  console.error(`stopped: ${err.message}`);
  process.exitCode = 1;
}
