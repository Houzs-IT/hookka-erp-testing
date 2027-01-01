// ---------------------------------------------------------------------------
// backup-offsite.test.mjs — the nightly backup keeps an encrypted copy outside
// the project it protects, and a monthly drill restores it (2027-01-01,
// docs/bugs/BUG-2027-01-01-194704.md). Three things must not quietly go away:
//   1. the copy is encrypted before it leaves the runner,
//   2. it is read back from the store and compared,
//   3. a scheduled night with the settings missing is a FAILED run.
// The step scripts and scripts/backup-offsite.sh are run for real here, against
// a stand-in for the `aws` command that keeps objects in a folder.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const read = (f) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const backup = read(".github/workflows/backup.yml");
const drill = read(".github/workflows/restore-drill.yml");
const has = (cmd) => spawnSync(cmd, ["--version"], { encoding: "utf8" }).status === 0 || spawnSync(cmd, ["version"], { encoding: "utf8" }).status === 0;
const canRun = process.platform !== "win32" && has("bash") && has("openssl");
const onPosix = { skip: canRun ? false : "needs bash and openssl" };

/** The `run: |` script of the step with this name. */
function stepScript(wf, name) {
  const lines = wf.split("\n");
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `no step "${name}"`);
  let r = lines.findIndex((l, i) => i > at && /^\s*run: \|\s*$/.test(l));
  const indent = lines[r].length - lines[r].trimStart().length;
  const body = [];
  for (r++; r < lines.length && (lines[r].trim() === "" || lines[r].length - lines[r].trimStart().length > indent); r++) body.push(lines[r].slice(indent + 2));
  return body.join("\n");
}
/** The text of the step with this name, up to the next step. */
const stepText = (wf, name) => wf.split("\n      - ").find((s) => s.startsWith(`name: ${name}\n`)) ?? "";

function runStep(script, env) {
  const dir = mkdtempSync(join(tmpdir(), "backup-step-"));
  const out = join(dir, "out");
  writeFileSync(out, "");
  const r = spawnSync("bash", ["-e", "-c", script], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env }, encoding: "utf8" });
  return { status: r.status, errors: r.stdout.split("\n").filter((l) => l.startsWith("::error::")), output: readFileSync(out, "utf8").trim() };
}

const R2 = { BACKUP_R2_ACCOUNT_ID: "a", BACKUP_R2_ACCESS_KEY_ID: "k", BACKUP_R2_SECRET_ACCESS_KEY: "s", BACKUP_R2_BUCKET: "bucket" };

test("a scheduled night without the off-site settings fails with one line; a run by hand only warns", onPosix, () => {
  const script = stepScript(backup, "Off-site copy - look which settings are there");
  const night = runStep(script, { EVENT: "schedule" });
  assert.equal(night.status, 1);
  assert.equal(night.errors.length, 1);
  assert.match(night.errors[0], /off-site copy is not set up.*BACKUP_PUBKEY missing/);
  const partly = runStep(script, { EVENT: "schedule", ...R2 });
  assert.equal(partly.status, 1, "four of five settings is still not set up");
  assert.deepEqual(runStep(script, { EVENT: "workflow_dispatch" }), { status: 0, errors: [], output: "state=unset" });
  assert.deepEqual(runStep(script, { EVENT: "schedule", ...R2, BACKUP_PUBKEY: "x" }), { status: 0, errors: [], output: "state=ready" });
});

test("the off-site steps come after the in-project copy and its prune, and nothing is uploaded as an artifact", () => {
  const order = ["Upload to Supabase Storage (split into parts)", "Prune backups older than 90 days", "Off-site copy - look which settings are there", "Off-site copy - encrypt, store in R2, read back and compare"]
    .map((n) => backup.indexOf(`- name: ${n}\n`));
  assert.ok(order.every((at) => at > 0), "a step was renamed or removed");
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const store = stepText(backup, "Off-site copy - encrypt, store in R2, read back and compare");
  assert.match(store, /if: steps\.offsite\.outputs\.state == 'ready'/);
  assert.match(store, /bash scripts\/backup-offsite\.sh offsite/);
  for (const wf of [backup, drill]) assert.ok(!/uses:\s*actions\/upload-artifact/.test(wf), "this repository is public: a dump is never an artifact");
  assert.ok(!backup.includes("secrets.BACKUP_PRIVKEY"), "the private key belongs to the drill alone");
});

test("the in-project copy is untouched: same place, same 90 days", () => {
  assert.match(backup, /storage\/v1\/object\/hookka-files\/backups\/supabase"/);
  assert.match(backup, /- name: Prune backups older than 90 days\n/);
  assert.match(stepScript(backup, "pg_dump -> .dump (custom format, compressed)"), /pg_dump -Fc -Z 9 --no-owner --no-acl \\\n\s+"\$DATABASE_URL" \\\n\s+> "\$BACKUP_FILE"/);
});

/** A stand-in for `aws s3 cp`: s3://bucket/key is a file under `store`. With `corrupt`, what is stored differs from what was sent. */
function fakeAws(dir, corrupt) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "aws"), [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `loc() { case "$1" in s3://*) echo "${join(dir, "store")}/\${1#s3://}";; *) echo "$1";; esac; }`,
    `[ "$1 $2" = "s3 cp" ] || { echo "unexpected aws call: $*" >&2; exit 2; }`,
    `mkdir -p "$(dirname "$(loc "$4")")"`,
    `cp "$(loc "$3")" "$(loc "$4")"`,
    corrupt ? `case "$4" in s3://*) printf x >> "$(loc "$4")";; esac` : "",
  ].join("\n"));
  chmodSync(join(bin, "aws"), 0o755);
  return bin;
}

function offsite({ corrupt = false, manifest = true, key = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "backup-offsite-"));
  const priv = join(dir, "private.pem");
  assert.equal(spawnSync("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", priv]).status, 0);
  const pub = spawnSync("openssl", ["pkey", "-in", priv, "-pubout"], { encoding: "utf8" }).stdout;
  const folder = join(dir, "offsite");
  mkdirSync(folder);
  const dump = "PGDMP a stand-in for tonight's dump\n".repeat(200);
  writeFileSync(join(folder, "backup-2027-01-01.dump"), dump);
  writeFileSync(join(folder, "extensions.txt"), "");
  if (manifest) writeFileSync(join(folder, "manifest.tsv"), "public\tt\t1\n");
  const r = spawnSync("bash", [resolve("scripts/backup-offsite.sh"), folder], {
    env: { PATH: `${fakeAws(dir, corrupt)}:${process.env.PATH}`, TMPDIR: dir, ...R2, BACKUP_PUBKEY: key ? Buffer.from(pub).toString("base64") : "" },
    encoding: "utf8",
  });
  const day = join(dir, "store", "bucket", "hookka-erp");
  const stored = existsSync(day) ? readdirSync(day).flatMap((d) => readdirSync(join(day, d)).map((f) => join(day, d, f))) : [];
  return { dir, priv, dump, status: r.status, stdout: r.stdout, stored };
}

test("what reaches the store is ciphertext only the private key opens, under hookka-erp/<date>/", onPosix, () => {
  const r = offsite();
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(r.stored.map((f) => f.replace(/^.*hookka-erp\//, "").replace(/\d/g, "0")).sort(), [
    "0000-00-00/hookka-erp-0000-00-00T0000Z.key.enc", "0000-00-00/hookka-erp-0000-00-00T0000Z.tgz.enc",
  ]);
  const body = r.stored.find((f) => f.endsWith(".tgz.enc"));
  assert.equal(readFileSync(body).subarray(0, 8).toString("latin1"), "Salted__");
  for (const f of r.stored) assert.ok(!readFileSync(f).includes("PGDMP"), "the dump left the runner unencrypted");
  const dataKey = join(r.dir, "data.key");
  const unwrap = spawnSync("openssl", ["pkeyutl", "-decrypt", "-inkey", r.priv, "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256", "-in", r.stored.find((f) => f.endsWith(".key.enc")), "-out", dataKey]);
  assert.equal(unwrap.status, 0);
  const open = spawnSync("bash", ["-c", `openssl enc -d -aes-256-cbc -pbkdf2 -pass file:"$1" -in "$2" | tar xzO offsite/backup-2027-01-01.dump`, "open", dataKey, body], { encoding: "utf8" });
  assert.equal(open.stdout, r.dump, "the private key gives the dump back whole");
});

test("a copy that does not read back the same fails the run", onPosix, () => {
  const r = offsite({ corrupt: true });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /::error::.*does not read back from R2 the way it was sent/);
});

test("no public key, no upload; no row counts, a stored copy and a failed run", onPosix, () => {
  const unset = offsite({ key: false });
  assert.equal(unset.status, 1);
  assert.deepEqual(unset.stored, []);
  const uncounted = offsite({ manifest: false });
  assert.equal(uncounted.status, 1);
  assert.equal(uncounted.stored.length, 2);
  assert.match(uncounted.stdout, /stored WITHOUT row counts/);
});

test("the drill runs monthly, fails when it is not set up, and fails on any table that differs", onPosix, () => {
  assert.match(drill, /\n  schedule:\n    - cron: '0 21 1 \* \*'/);
  const script = stepScript(drill, "Check the settings are there");
  const unset = runStep(script, {});
  assert.equal(unset.status, 1);
  assert.match(unset.errors[0], /restore drill is not set up.*BACKUP_PRIVKEY missing/);
  const all = { R2_ACCOUNT: "a", AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s", R2_BUCKET: "b", BACKUP_PRIVKEY: "p" };
  assert.equal(runStep(script, all).status, 0);
  assert.match(drill, /image: postgres:17\n/);
  assert.match(drill, /bash scripts\/restore-drill\.sh "\$RUNNER_TEMP\/unlocked\/offsite"/);
  const restore = read("scripts/restore-drill.sh");
  assert.match(restore, /the drill restores into a scratch database on this machine only/);
  assert.match(restore, /if \[ "\$dumped" != "\$server" \]; then[\s\S]*?exit 1/);
  assert.match(restore, /if \[ "\$bad" -gt 0 \]; then[\s\S]*?exit 1/);
  assert.ok(!/select \*|\\copy [^\n]* to /i.test(restore), "the drill prints names and how many differ, never rows");
});

test("the dump and its row counts read one snapshot, and losing the counts does not lose the in-project copy", () => {
  const dump = stepScript(backup, "pg_dump -> .dump (custom format, compressed)");
  assert.match(dump, /pg_export_snapshot\(\)[\s\S]*--snapshot="\$DUMP_SNAPSHOT"[\s\S]*\\o offsite\/manifest\.tsv/);
  assert.match(dump, /if \[ ! -s "\$BACKUP_FILE" \]; then\n\s+rm -f "\$BACKUP_FILE\.tmp" offsite\/manifest\.tsv\n\s+pg_dump /);
});
