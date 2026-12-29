// The Cloudflare pieces of the store-review copy (docs/STORE-REVIEW-COPY.md),
// made through wrangler. Nothing that already exists is reused or changed unless
// this script recorded that it made it. Driven by setup-review-copy.mjs --prompt.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HYPERDRIVE_NAME = "hookka-erp-review";
export const KV_NAME = "hookka-review-sessions";
export const BUCKET_NAME = "hookka-review-files";
export const EXPIRY_RULE = "expire-14-days";
export const EXPIRY_DAYS = 14;
export const CONNECTION_LIMIT = 5;

const PRELOAD = fileURLToPath(new URL("./wrangler-argv.cjs", import.meta.url));

function wranglerCli() {
  // The tests put a fake here.
  if (process.env.REVIEW_WRANGLER_CLI) return process.env.REVIEW_WRANGLER_CLI;
  const pkg = createRequire(import.meta.url).resolve("wrangler/package.json");
  return join(dirname(pkg), "wrangler-dist", "cli.js");
}

/** Wrangler's own words, without anything that could carry the password. */
function scrub(text, secrets) {
  let out = text.replace(/\x1b\[[0-9;]*m/g, "").replace(/postgres(ql)?:\/\/\S+/g, "<connection string>");
  for (const s of secrets) out = out.split(s).join("<hidden>");
  return out.trim().split("\n").filter((l) => l.trim()).slice(-12).join("\n");
}

/** One wrangler command, its arguments on standard input; returns what it printed. */
export function runWrangler(args, { account = null, secrets = [] } = {}) {
  // An empty folder: the site's own wrangler.toml and .env files stay out of it.
  const cwd = mkdtempSync(join(tmpdir(), "review-wrangler-"));
  try {
    const env = {
      ...process.env,
      FORCE_COLOR: "0",
      WRANGLER_LOG: "log",
      // Wrangler's debug log file would record the arguments.
      WRANGLER_WRITE_LOGS: "false",
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_SEND_ERROR_REPORTS: "false",
    };
    if (account) env.CLOUDFLARE_ACCOUNT_ID = account;
    const done = spawnSync(process.execPath, ["--require", PRELOAD, wranglerCli(), "__ARGS_ON_STDIN__"], {
      cwd, env, input: JSON.stringify(args), encoding: "utf8", timeout: 180_000, maxBuffer: 20_000_000,
    });
    const out = (done.stdout ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    if (done.status !== 0) {
      throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed:\n${scrub(`${out}\n${done.stderr ?? ""}\n${done.error?.message ?? ""}`, secrets)}`);
    }
    return out;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// Each reader insists on wrangler's own heading or shape first: output it cannot
// read must never pass for "nothing exists".
function unreadable(what) {
  return new Error(`could not read wrangler's ${what}; it may have changed its output`);
}

function jsonIn(out, open, what) {
  const at = out.search(new RegExp(`^\\${open}`, "m"));
  if (at < 0) throw unreadable(what);
  return JSON.parse(out.slice(at, out.lastIndexOf(open === "[" ? "]" : "}") + 1));
}

export function listHyperdrives(account) {
  const out = runWrangler(["hyperdrive", "list"], { account });
  if (!out.includes("Listing Hyperdrive configs")) throw unreadable("list of Hyperdrive configs");
  const rows = out.split("\n").filter((l) => l.includes("│")).map((l) => l.split("│").slice(1, -1).map((c) => c.trim()));
  if (rows.length && !(rows[0][0] === "id" && rows[0][1] === "name")) throw unreadable("list of Hyperdrive configs");
  return rows.slice(1).map(([id, name]) => ({ id, name }));
}

export function listKvNamespaces(account) {
  return jsonIn(runWrangler(["kv", "namespace", "list"], { account }), "[", "list of KV namespaces").map(({ id, title }) => ({ id, name: title }));
}

export function listBuckets(account) {
  const out = runWrangler(["r2", "bucket", "list"], { account });
  if (!out.includes("Listing buckets")) throw unreadable("list of R2 buckets");
  return [...out.matchAll(/^name:\s+(\S+)\s*$/gm)].map((m) => m[1]);
}

/**
 * The signed-in account that holds the live site's Hyperdrive config, so the
 * copy cannot be made in somebody else's account by mistake.
 */
export function findAccount(liveHyperdriveIds) {
  let who;
  try {
    who = jsonIn(runWrangler(["whoami", "--json"]), "{", "sign-in");
  } catch (err) {
    throw new Error(`wrangler is not signed in to Cloudflare. Run \`npx wrangler login\`, then this again.\n${err.message}`);
  }
  const wanted = process.env.CLOUDFLARE_ACCOUNT_ID;
  const accounts = (who.accounts ?? []).filter((a) => !wanted || a.id === wanted);
  const problems = [];
  for (const { id } of accounts) {
    try {
      if (listHyperdrives(id).some((h) => liveHyperdriveIds.includes(h.id))) return id;
    } catch (err) {
      problems.push(err.message);
    }
  }
  throw new Error(
    "The Cloudflare sign-in does not reach the account that runs erp.hookka.com. Run `npx wrangler login` with that account, then this again." +
    (problems.length ? `\n${problems[0]}` : ""),
  );
}

/**
 * What exists under the three names. `ours` holds what an earlier run recorded
 * and is still there; `foreign` names what is there and was not recorded.
 */
export function survey(account, state) {
  const mine = state.account === account ? state : {};
  const hyperdrives = listHyperdrives(account);
  const namespaces = listKvNamespaces(account);
  const buckets = listBuckets(account);
  const ours = {
    hyperdrive: hyperdrives.find((h) => h.id === mine.hyperdrive)?.id ?? null,
    kv: namespaces.find((n) => n.id === mine.kv)?.id ?? null,
    bucket: Boolean(mine.bucket) && buckets.includes(BUCKET_NAME),
    expiry: Boolean(mine.expiry) && Boolean(mine.bucket) && buckets.includes(BUCKET_NAME),
  };
  const foreign = [];
  if (!ours.hyperdrive && hyperdrives.some((h) => h.name === HYPERDRIVE_NAME)) foreign.push(`Hyperdrive config ${HYPERDRIVE_NAME}`);
  if (!ours.kv && namespaces.some((n) => n.name === KV_NAME)) foreign.push(`KV namespace ${KV_NAME}`);
  if (!ours.bucket && buckets.includes(BUCKET_NAME)) foreign.push(`R2 bucket ${BUCKET_NAME}`);
  return { ours, foreign };
}

/**
 * Makes what is missing, calling `record` after each piece. The Hyperdrive
 * config, the only piece that holds the password, comes last: a run that stops
 * earlier leaves nothing behind that depends on a password nobody kept.
 * `hyperdrive: false` leaves that one out: it is made from the Mac afterwards.
 */
export function createMissing({ account, ours, origin, record, say, hyperdrive = true }) {
  const made = { ...ours };
  if (!made.kv) {
    runWrangler(["kv", "namespace", "create", KV_NAME], { account });
    made.kv = listKvNamespaces(account).find((n) => n.name === KV_NAME)?.id ?? null;
    if (!made.kv) throw unreadable("new KV namespace");
    record({ account, kv: made.kv });
    say("KV namespace: created.");
  }
  if (!made.bucket) {
    runWrangler(["r2", "bucket", "create", BUCKET_NAME], { account });
    made.bucket = true;
    record({ account, bucket: true, expiry: false });
    say("R2 bucket: created.");
  }
  if (!made.expiry) {
    const rules = runWrangler(["r2", "bucket", "lifecycle", "list", BUCKET_NAME], { account });
    if (!new RegExp(`^name:\\s+${EXPIRY_RULE}\\s*$`, "m").test(rules)) {
      runWrangler(["r2", "bucket", "lifecycle", "add", BUCKET_NAME, EXPIRY_RULE, "--expire-days", String(EXPIRY_DAYS), "--force"], { account });
    }
    made.expiry = true;
    record({ account, expiry: true });
    say(`R2 bucket: files are deleted after ${EXPIRY_DAYS} days.`);
  }
  if (!made.hyperdrive && hyperdrive) {
    const url = new URL("postgresql://localhost");
    url.hostname = origin.host;
    url.port = origin.port;
    url.username = origin.user;
    url.password = origin.password;
    url.pathname = `/${origin.database}`;
    runWrangler([
      "hyperdrive", "create", HYPERDRIVE_NAME,
      "--connection-string", url.href,
      "--caching-disabled",
      "--origin-connection-limit", String(CONNECTION_LIMIT),
    ], { account, secrets: [origin.password] });
    made.hyperdrive = listHyperdrives(account).find((h) => h.name === HYPERDRIVE_NAME)?.id ?? null;
    if (!made.hyperdrive) throw unreadable("new Hyperdrive config");
    record({ account, hyperdrive: made.hyperdrive });
    say("Hyperdrive config: created, caching off.");
  }
  return made;
}
