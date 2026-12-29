// `setup-review-copy.mjs --ci`: the store-review copy built by GitHub Actions
// with the stored secrets (.github/workflows/review-copy.yml,
// docs/STORE-REVIEW-COPY.md).
//
// The repository is public, so this log is too. Nothing here prints an address,
// a host, a project reference, a password, a PIN or a link; every line goes
// through `say`, which blanks them, and GitHub is told to mask them as well.
//
// A runner keeps no files, so the record of the Cloudflare pieces this setup
// made (their ids, no secrets) is the comment on the database login.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pinMatches } from "../../src/api/lib/auth-utils.ts";
import { verifyPassword } from "../../src/api/lib/password.ts";
import { REVIEW_ROLE, REVIEW_SCHEMA, reviewLoginProblems } from "../../src/api/lib/review-db.ts";
import {
  BUCKET_NAME, createMissing, EXPIRY_DAYS, EXPIRY_RULE, HYPERDRIVE_NAME, KV_NAME,
  listBuckets, listHyperdrives, listKvNamespaces, runWrangler,
} from "./review-cloudflare.mjs";
import {
  adminTarget, buildReviewCopy, MARK, planReviewCopy, REVIEW_CONNECTIONS, REVIEWER_EMAIL, REVIEWER_EMP_NO, signInProblems,
} from "./review-copy.mjs";

const HEX32 = /^[0-9a-f]{32}$/;
const PASSWORD_SECRET = "REVIEW_OFFICE_PASSWORD";
const PIN_SECRET = "REVIEW_WORKER_PIN";
// Only while the token may not make the Hyperdrive config: the login's password,
// chosen by scripts/review-hyperdrive-from-mac.mjs, which then makes the config.
const LOGIN_SECRET = "REVIEW_DB_PASSWORD";

// ---- what must never be printed ---------------------------------------------
const hidden = new Set();

/** Masks a value in the Actions log and blanks it in everything `say` prints. */
function hide(value) {
  const text = String(value ?? "");
  // Short or ordinary words would blank half the log and give themselves away.
  if (text.length < 6 || text === "postgres" || hidden.has(text)) return;
  hidden.add(text);
  process.stdout.write(`::add-mask::${text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}\n`);
}

function safe(text) {
  // Wrangler's errors can name the account's owner by e-mail.
  let out = String(text).replace(/postgres(ql)?:\/\/\S+/g, "<connection string>").replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<e-mail>");
  for (const value of [...hidden].sort((a, b) => b.length - a.length)) out = out.split(value).join("***");
  return out;
}
const say = (line = "") => console.log(safe(line));

/** Of a failed wrangler command, only its name and error lines: the rest can describe the account. */
export const wranglerErrors = (message) => {
  if (!/^wrangler .* failed:/.test(message)) return message;
  const [first, ...rest] = message.split("\n");
  return [first, ...rest.filter((l) => /\bERROR\b|code: \d+/.test(l))].join("\n");
};

/**
 * The stored connection string, ready to use, with every part of it hidden.
 * Supabase's pooler serves transactions on 6543 and sessions on 5432 of the same
 * host with the same login; the copy needs the session one, so 6543 is moved
 * there. On any other host 6543 is refused, as --prompt does.
 */
export function ciTarget(raw) {
  const url = String(raw ?? "").trim();
  hide(url);
  if (url.includes("[YOUR-PASSWORD]")) throw new Error("the stored connection string still holds [YOUR-PASSWORD]");
  let target;
  try {
    target = adminTarget(url);
  } catch (err) {
    throw new Error(err.message.replace("REVIEW_ADMIN_DATABASE_URL", "The stored connection string"));
  }
  const parsed = new URL(url);
  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  const suffix = /^[^.]+(\..+)$/.exec(user)?.[1] ?? "";
  for (const value of [parsed.hostname, user, parsed.username, password, parsed.password, suffix.slice(1), /^db\.([^.]+)\./.exec(parsed.hostname)?.[1]]) hide(value);
  let port = parsed.port || "5432";
  const moved = port === "6543";
  if (moved) {
    if (!parsed.hostname.endsWith(".pooler.supabase.com")) {
      throw new Error("the stored connection string is a transaction pooler (port 6543) that is not Supabase's; a session connection is needed");
    }
    port = "5432";
  }
  // Query settings (sslmode and the like) are dropped: TLS is decided here.
  const clean = new URL(`postgresql://${parsed.host}${parsed.pathname}`);
  clean.username = parsed.username;
  clean.password = parsed.password;
  clean.port = port;
  hide(clean.href);
  return {
    url: clean.href,
    target,
    moved,
    origin: {
      host: parsed.hostname,
      port,
      database: decodeURIComponent(parsed.pathname.slice(1)) || "postgres",
      // Supabase's pooler names a login "<role>.<project>".
      user: REVIEW_ROLE + suffix,
    },
  };
}

// ---- the record --------------------------------------------------------------
const accountMark = (account) => createHash("sha256").update(account).digest("hex").slice(0, 16);

/** What an earlier run made, read from the comment on the login. */
async function readRecord(sql, account) {
  const [row] = await sql`SELECT shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE rolname = ${REVIEW_ROLE}`;
  if (!row?.note) return {};
  try {
    const saved = JSON.parse(row.note);
    // Pieces of another account are not these.
    return saved.account === accountMark(account) ? saved : {};
  } catch {
    return {};
  }
}

async function writeRecord(sql, account, record) {
  // Only ids and flags of a known shape go into the statement.
  const clean = { account: accountMark(account) };
  for (const key of ["hyperdrive", "kv"]) if (HEX32.test(record[key] ?? "")) clean[key] = record[key];
  for (const key of ["bucket", "expiry"]) if (record[key]) clean[key] = true;
  await sql.unsafe(`COMMENT ON ROLE ${REVIEW_ROLE} IS '${JSON.stringify(clean)}'`);
}

// ---- Cloudflare --------------------------------------------------------------
const api = () => process.env.REVIEW_CF_API || "https://api.cloudflare.com/client/v4";

async function cloudflare(path, init = {}) {
  try {
    return await fetch(`${api()}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new Error(`Cloudflare did not answer (${err.cause?.code ?? err.name})`);
  }
}

/**
 * "write", "read" or "none" for one kind of piece, found out without making
 * anything: an empty request to create one is turned away for its content
 * (400 or 422) when the token may create, and for the token (401 or 403) when it
 * may not. Any other answer is not an answer.
 */
export async function tokenRights(account, path, what) {
  const listed = await cloudflare(`/accounts/${account}${path}`);
  if (!listed.ok && ![401, 403].includes(listed.status)) throw new Error(`could not find out the token's rights for ${what} (Cloudflare answered ${listed.status})`);
  const made = await cloudflare(`/accounts/${account}${path}`, { method: "POST", body: "{}" });
  if ([401, 403].includes(made.status)) return listed.ok ? "read" : "none";
  if (![400, 422].includes(made.status)) throw new Error(`could not find out the token's rights for ${what} (Cloudflare answered ${made.status})`);
  if (!listed.ok) throw new Error(`the token may create ${what} but not list them; give it the Edit permission`);
  return "write";
}

const KINDS = [
  ["hyperdrive", "/hyperdrive/configs", "Hyperdrive configs", "Hyperdrive: Edit"],
  ["kv", "/storage/kv/namespaces", "KV namespaces", "Workers KV Storage: Edit"],
  ["bucket", "/r2/buckets", "R2 buckets", "Workers R2 Storage: Edit"],
];

/**
 * For each piece: keep it, make it, or why the run cannot go on. Nothing that
 * exists is used without a record of this setup, or the dispatcher's word that
 * Claude made it from the Mac (kvId, bucketMade).
 */
function decide({ rights, record, liveIds, kvId, bucketMade, hyperdriveId, loginFromMac, roleExists }) {
  const read = (kind) => rights[kind] !== "none";
  const hyperdrives = read("hyperdrive") ? listHyperdrives(rights.account) : null;
  const namespaces = read("kv") ? listKvNamespaces(rights.account) : null;
  const buckets = read("bucket") ? listBuckets(rights.account) : null;
  const ours = { hyperdrive: null, kv: null, bucket: false, expiry: false };
  const lines = [];
  const blockers = [];
  const foreign = [];
  if (hyperdrives && !hyperdrives.some((h) => liveIds.includes(h.id))) {
    throw new Error("the stored Cloudflare account is not the one that runs erp.hookka.com");
  }
  const need = (kind, label, fallback) => {
    const [, , , permission] = KINDS.find((k) => k[0] === kind);
    if (rights[kind] === "write") return lines.push(`${label}: to make`);
    blockers.push(`${label}: the CLOUDFLARE_API_TOKEN secret may not create it (needs "${permission}").${fallback}`);
  };

  // Hyperdrive: it alone holds the login's password.
  const named = hyperdrives?.find((h) => h.name === HYPERDRIVE_NAME);
  let hyperdriveLater = false;
  if (record.hyperdrive && (!hyperdrives || hyperdrives.some((h) => h.id === record.hyperdrive))) {
    ours.hyperdrive = record.hyperdrive;
    lines.push(`Hyperdrive config ${HYPERDRIVE_NAME}: made earlier, kept${hyperdrives ? "" : " (not checked: the token cannot list them)"}`);
  } else if (hyperdriveId && !record.hyperdrive) {
    // The config must already log in as this copy's login, so the copy comes first.
    if (!roleExists) blockers.push("hyperdrive_id is given but the review login does not exist yet.");
    else if (hyperdrives && named?.id !== hyperdriveId) blockers.push(`hyperdrive_id is not the id of a Hyperdrive config called ${HYPERDRIVE_NAME}.`);
    else {
      ours.hyperdrive = hyperdriveId;
      lines.push(`Hyperdrive config ${HYPERDRIVE_NAME}: made from the Mac, kept${hyperdrives ? "" : " (not checked: the token cannot list them)"}`);
    }
  } else if (named) {
    foreign.push(`Hyperdrive config ${HYPERDRIVE_NAME}`);
  } else if (loginFromMac && rights.hyperdrive !== "write") {
    hyperdriveLater = true;
    lines.push(`Hyperdrive config ${HYPERDRIVE_NAME}: made from the Mac after this run, with the password in the secret ${LOGIN_SECRET}`);
  } else {
    need("hyperdrive", `Hyperdrive config ${HYPERDRIVE_NAME}`, " Claude can make it from the Mac instead: scripts/review-hyperdrive-from-mac.mjs.");
  }

  const kv = record.kv ?? (kvId || null);
  const kvThere = namespaces?.some((n) => n.id === kv && n.name === KV_NAME);
  const fromMacKv = ` Claude can make it from the Mac instead (npx wrangler kv namespace create ${KV_NAME}) and run this again with its id in kv_id.`;
  if (kv && (!namespaces || kvThere)) {
    ours.kv = kv;
    lines.push(`KV namespace ${KV_NAME}: ${record.kv ? "made earlier" : "made from the Mac"}, kept${namespaces ? "" : " (not checked: the token cannot list them)"}`);
  } else if (kvId && !record.kv) {
    blockers.push(`kv_id is not the id of a KV namespace called ${KV_NAME}.`);
  } else if (namespaces?.some((n) => n.name === KV_NAME)) {
    foreign.push(`KV namespace ${KV_NAME}`);
  } else {
    need("kv", `KV namespace ${KV_NAME}`, fromMacKv);
  }

  const fromMacBucket = ` Claude can make it from the Mac instead (npx wrangler r2 bucket create ${BUCKET_NAME}, then npx wrangler r2 bucket lifecycle add ${BUCKET_NAME} ${EXPIRY_RULE} --expire-days ${EXPIRY_DAYS}) and run this again with bucket_made ticked.`;
  const claimed = Boolean(record.bucket) || bucketMade;
  if (claimed && (!buckets || buckets.includes(BUCKET_NAME))) {
    ours.bucket = true;
    lines.push(`R2 bucket ${BUCKET_NAME}: ${record.bucket ? "made earlier" : "made from the Mac"}, kept${buckets ? "" : " (not checked: the token cannot list them)"}`);
    ours.expiry = Boolean(record.expiry);
    if (!ours.expiry && rights.bucket === "read") {
      const rules = runWrangler(["r2", "bucket", "lifecycle", "list", BUCKET_NAME], { account: rights.account });
      if (new RegExp(`^name:\\s+${EXPIRY_RULE}\\s*$`, "m").test(rules)) ours.expiry = true;
      else blockers.push(`R2 bucket ${BUCKET_NAME} has no ${EXPIRY_DAYS}-day expiry rule and the token may not add it.${fromMacBucket}`);
    } else if (!ours.expiry && rights.bucket === "none") {
      ours.expiry = true;
      lines.push(`  its ${EXPIRY_DAYS}-day expiry rule is not checked: the token cannot reach R2`);
    }
  } else if (bucketMade && !record.bucket) {
    blockers.push(`bucket_made is ticked but there is no R2 bucket called ${BUCKET_NAME}.`);
  } else if (buckets?.includes(BUCKET_NAME)) {
    foreign.push(`R2 bucket ${BUCKET_NAME}`);
  } else {
    need("bucket", `R2 bucket ${BUCKET_NAME}`, fromMacBucket);
  }

  if (foreign.length) {
    // As --prompt: left alone, and only a database rebuild goes on beside them.
    const rebuildOnly = roleExists && (ours.hyperdrive || named);
    const what = `these exist with no record that this setup made them: ${foreign.join(", ")}.`;
    if (rebuildOnly) lines.push(`Left alone, nothing is made or changed in Cloudflare: ${what}`);
    else blockers.push(`${what} If Claude made them from the Mac, run again with kv_id / bucket_made; otherwise delete them in the Cloudflare dashboard.`);
  }
  return { ours, lines, blockers, foreign, hyperdriveLater };
}

// ---- reading back ------------------------------------------------------------
/** On a fresh connection, and from Cloudflare: is what is there what was meant? */
async function readBack(sql, { account, rights, tables, signIn, made, origin }) {
  const wrong = [];
  await sql.begin(async (tx) => {
    const [role] = await tx`SELECT rolconnlimit AS n FROM pg_roles WHERE rolname = ${REVIEW_ROLE}`;
    if (role?.n !== REVIEW_CONNECTIONS) wrong.push("the login is missing or not held to its connections");
    const [schema] = await tx`SELECT obj_description(oid, 'pg_namespace') AS mark FROM pg_namespace WHERE nspname = ${REVIEW_SCHEMA}`;
    if (schema?.mark !== MARK) wrong.push("the schema is missing or not marked as this script's");
    const [{ n }] = await tx`
      SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
       WHERE s.nspname = ${REVIEW_SCHEMA} AND c.relkind IN ('r', 'p') AND c.relname <> 'review_write_budget'`;
    if (n !== tables) wrong.push(`the copy has ${n} tables, ${tables} were built`);
    await tx.unsafe(`SET LOCAL ROLE ${REVIEW_ROLE}`);
    await tx.unsafe(`SET LOCAL search_path = ${REVIEW_SCHEMA}`);
    wrong.push(...(await reviewLoginProblems((text) => tx.unsafe(text))));
    const users = await tx.unsafe("SELECT password_hash FROM users WHERE lower(email) = $1 AND is_active = 1", [REVIEWER_EMAIL]);
    if (users.length !== 1 || !(await verifyPassword(signIn.password, users[0].password_hash))) wrong.push("the reviewer's office sign-in does not take the stored password");
    const pins = await tx.unsafe("SELECT p.pin FROM worker_pins p JOIN workers w ON w.id = p.worker_id WHERE w.emp_no = $1 AND NOT p.must_reset", [REVIEWER_EMP_NO]);
    if (pins.length !== 1 || !(await pinMatches(signIn.pin, pins[0].pin))) wrong.push("the reviewer's worker sign-in does not take the stored PIN");
  });
  if (made?.hyperdrive && rights.hyperdrive !== "none") {
    const res = await cloudflare(`/accounts/${account}/hyperdrive/configs/${made.hyperdrive}`);
    const config = res.ok ? (await res.json()).result : null;
    if (!config) wrong.push("the Hyperdrive config could not be read back");
    else {
      hide(config.origin?.host);
      hide(config.origin?.user);
      if (config.origin?.user !== origin.user) wrong.push("the Hyperdrive config does not log in as the review login");
      if (config.caching?.disabled !== true) wrong.push("the Hyperdrive config has caching on");
    }
  }
  if (made?.kv && rights.kv !== "none" && !listKvNamespaces(account).some((k) => k.id === made.kv)) wrong.push("the KV namespace is not there");
  if (made?.bucket && rights.bucket !== "none" && !listBuckets(account).includes(BUCKET_NAME)) wrong.push("the R2 bucket is not there");
  return wrong;
}

// ---- the run -----------------------------------------------------------------
/** @returns {Promise<number>} the exit code. Writes nothing unless `apply` and `confirmed`. */
export async function runCi({ apply, confirmed, liveIds, connect, newPassword }) {
  const env = process.env;
  if (env.GITHUB_ACTIONS !== "true") {
    console.error("--ci is for the GitHub workflow (.github/workflows/review-copy.yml); on a computer use --prompt.");
    return 1;
  }
  let sql = null;
  let changed = false;
  try {
    if (apply && !confirmed) throw new Error("apply needs the confirm words BUILD-REVIEW-COPY");
    const account = env.CLOUDFLARE_ACCOUNT_ID ?? "";
    hide(account);
    hide(env.CLOUDFLARE_API_TOKEN);
    const signIn = { password: env[PASSWORD_SECRET] ?? "", pin: env[PIN_SECRET] ?? "" };
    hide(signIn.password);
    hide(signIn.pin);
    hide(REVIEWER_EMAIL);
    if (!account || !env.CLOUDFLARE_API_TOKEN) throw new Error("the CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID secret is empty");
    if (!env.REVIEW_ADMIN_DATABASE_URL) throw new Error("the PROD_DATABASE_URL secret is empty");
    const db = ciTarget(env.REVIEW_ADMIN_DATABASE_URL);
    const dir = env.REVIEW_SETUP_DIR || null;
    if (!db.target.local && !(dir && existsSync(join(dir, "database-ca.crt")))) {
      throw new Error("the database's root certificate was not fetched");
    }

    const kvId = (env.REVIEW_KV_ID ?? "").trim();
    if (kvId && !HEX32.test(kvId)) throw new Error("kv_id must be 32 hex characters");
    const bucketMade = env.REVIEW_BUCKET_MADE === "true";
    const hyperdriveId = (env.REVIEW_HYPERDRIVE_ID ?? "").trim();
    if (hyperdriveId && !HEX32.test(hyperdriveId)) throw new Error("hyperdrive_id must be 32 hex characters");
    const loginFromMac = env[LOGIN_SECRET] || null;
    hide(loginFromMac);
    if (loginFromMac && !/^[A-Za-z0-9]{24,}$/.test(loginFromMac)) throw new Error(`the secret ${LOGIN_SECRET} must be 24 or more letters and digits`);

    sql = connect(db.url, db.target, dir);
    let found;
    try {
      found = await planReviewCopy(sql);
    } catch (err) {
      // Only the code: a connection error carries the host.
      throw new Error(`the database could not be read (${err.code ?? err.name})`);
    }
    if (found.schemaExists && found.schemaMark !== MARK) throw new Error(`a schema called "${REVIEW_SCHEMA}" exists and this script did not make it`);
    say(`Database: reached, certificate ${db.target.local ? "not used (this machine)" : "checked"}${db.moved ? ", on the pooler's session port" : ""}.`);

    const rights = { account };
    for (const [kind, path, what] of KINDS) rights[kind] = await tokenRights(account, path, what);
    say(`Cloudflare token: Hyperdrive ${rights.hyperdrive}, KV ${rights.kv}, R2 ${rights.bucket}.`);
    const record = found.roleExists ? await readRecord(sql, account) : {};
    const plan = decide({ rights, record, liveIds, kvId, bucketMade, hyperdriveId, loginFromMac: Boolean(loginFromMac), roleExists: found.roleExists });

    const blockers = [...plan.blockers];
    const unset = [[PASSWORD_SECRET, signIn.password], [PIN_SECRET, signIn.pin]].filter(([, v]) => !v).map(([k]) => k);
    if (unset.length) blockers.push(`repository secrets not set: ${unset.join(", ")} (docs/STORE-REVIEW-COPY.md, "Switching it on").`);
    else blockers.push(...signInProblems(signIn));

    say("\nPlan:");
    say(`  Database: ${found.schemaExists ? "rebuild" : "create"} the schema "${REVIEW_SCHEMA}" (${found.tables} tables, copied without rows) with invented data,`);
    say(`            and the login "${REVIEW_ROLE}" that reaches that schema only.`);
    say(`  Reviewer sign-ins: set from the secrets ${PASSWORD_SECRET} and ${PIN_SECRET}.`);
    for (const line of plan.lines) say(`  ${line}`);
    if (blockers.length) {
      for (const b of blockers) say(`::error::${b}`);
      say("Nothing was changed.");
      return 1;
    }
    if (!apply) {
      say("\nPLAN ONLY, nothing was changed. To build, run again with mode apply and the confirm words.");
      return 0;
    }

    const { ours, foreign, hyperdriveLater } = plan;
    // A password only while no Hyperdrive config holds one.
    const password = !foreign.length && !ours.hyperdrive ? (hyperdriveLater ? loginFromMac : newPassword()) : null;
    hide(password);
    let done;
    try {
      done = await buildReviewCopy(sql, { password, signIn });
    } catch (err) {
      throw new Error(`the build failed: ${err.message}`);
    }
    changed = true;
    say(`\n${done.rebuilt ? "Rebuilt" : "Built"}: ${done.tables} tables.`);
    if (done.seedProblems.length) say(`Demo rows NOT added:\n  ${done.seedProblems.join("\n  ")}`);

    let made = null;
    if (!foreign.length) {
      const patch = { ...record };
      for (const [key, value] of Object.entries(ours)) if (value) patch[key] = value;
      // Written before and after, so that a stop half way keeps what was made.
      await writeRecord(sql, account, patch);
      try {
        made = createMissing({
          account,
          ours,
          origin: password && !hyperdriveLater ? { ...db.origin, password } : null,
          hyperdrive: !hyperdriveLater,
          record: (piece) => Object.assign(patch, piece),
          say,
        });
      } finally {
        await writeRecord(sql, account, patch);
      }
    }

    await sql.end({ timeout: 5 });
    sql = connect(db.url, db.target, dir);
    const wrong = await readBack(sql, { account, rights, tables: done.tables, signIn, made, origin: db.origin });
    if (wrong.length) throw new Error(`read back and found: ${wrong.join("; ")}`);
    say("Read back on a new connection: the login, the schema, both sign-ins and the Cloudflare pieces are as planned.");
    if (made) {
      say("\nThe two ids for review-worker/wrangler.toml (they are not secrets):");
      say(`  HYPERDRIVE id:    ${made.hyperdrive ?? "still to make from the Mac (scripts/review-hyperdrive-from-mac.mjs --create)"}`);
      say(`  SESSION_CACHE id: ${made.kv}`);
    }
    return 0;
  } catch (err) {
    // Never the error object: postgres.js keeps the statement and settings on it.
    say(`::error::stopped: ${wranglerErrors(String(err.message)).replaceAll("\n", "%0A")}`);
    say(changed ? "The database copy is built and what was made is kept. Running this again is safe." : "Nothing was changed.");
    return 1;
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => {});
  }
}
