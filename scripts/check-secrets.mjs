#!/usr/bin/env node
// ---------------------------------------------------------------------------
// check-secrets — fail the build if a real credential is committed.
//
// WHY THIS EXISTS (the second time)
// A workflow named `secret-hygiene.yml` was added on 2026-07-20 by the very
// commits titled "security: remove embedded database credentials". It no longer
// exists in `.github/workflows/`. The guard was built, then removed — and the
// credential walked straight back in.
//
// On 2026-08-14 the LIVE production database password was found sitting in
// three tracked files on a PUBLIC repository:
//     scripts/_db.mjs
//     scripts/check-fg-ledger.mjs
//     scripts/reset-wip-quantities.mjs
// Not the old leaked one — its REPLACEMENT, the working credential. The code in
// all three was correct (it reads the DSN from the environment). The password
// was in the `export HOOKKA_PROD_DB_URL=…` example comment above it.
//
// THAT IS THE LESSON THIS FILE ENCODES: a credential does not need to be USED
// by the code to be exposed by it. Documentation, comments, examples, test
// fixtures and error messages leak just as effectively. So this scans FILE
// CONTENT, not code paths.
//
// It is also why the answer to "be more careful" is a script and not a promise.
// Review missed this for weeks; a 200ms grep does not miss it.
//
// USAGE
//   node scripts/check-secrets.mjs            # scan tracked files, exit 1 on a hit
//   node scripts/check-secrets.mjs --staged   # pre-commit: only staged files
// ---------------------------------------------------------------------------

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const staged = process.argv.includes("--staged");

const sh = (cmd) => {
  try {
    return execSync(cmd, { encoding: "utf8", maxBuffer: 1e9 });
  } catch {
    return "";
  }
};

/** Short, non-reversible fingerprint. NEVER print a secret — print this. */
const fp = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);

// ---- what counts as a secret ----------------------------------------------
const PATTERNS = [
  {
    name: "postgres connection string",
    // captures: 1=prefix 2=password 3=host
    re: /postgres(?:ql)?:\/\/[^:\s'"`]+:([^@\s'"`]+)@([^:/\s'"`]+)/g,
    secretGroup: 1,
    hostGroup: 2,
  },
  { name: "AWS access key id", re: /\b(AKIA[0-9A-Z]{16})\b/g, secretGroup: 1 },
  { name: "GitHub token", re: /\b(gh[pousr]_[A-Za-z0-9]{36,})\b/g, secretGroup: 1 },
  { name: "Anthropic API key", re: /\b(sk-ant-[A-Za-z0-9_-]{20,})\b/g, secretGroup: 1 },
  { name: "OpenAI API key", re: /\b(sk-[A-Za-z0-9]{32,})\b/g, secretGroup: 1 },
  {
    // The header ALONE is not a key. `src/api/lib/google-sheets.ts` strips it
    // with .replace(/-----BEGIN PRIVATE KEY-----/g, "") to decode a PEM — that
    // is correct code, and flagging it trains people to ignore this gate, which
    // is how its predecessor came to be deleted. Require real key material:
    // the header followed by a substantial run of base64.
    name: "private key block",
    re: /(-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\\n]*[A-Za-z0-9+/=]{40,})/g,
    secretGroup: 1,
  },
];

// A value that is obviously a stand-in, not a credential. Being generous here is
// correct: a false positive that blocks every PR gets the whole gate deleted,
// which is exactly how the previous one died.
const PLACEHOLDER =
  /^(<.*>|\{.*\}|\$\{?[A-Z_]+\}?|YOUR[-_A-Z]*|PASSWORD|PASS|SECRET|REDACTED|CHANGEME|EXAMPLE|TODO|xxx+|\.\.\.|\*+)$/i;
const PLACEHOLDER_HOST = /^(host|hostname|<|\{|\$|example\.com|localhost|127\.0\.0\.1|db\.<)/i;

// Files where a credential-shaped string is expected and harmless.
const SKIP_FILE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$|\.(png|jpe?g|gif|webp|ico|pdf|zip|woff2?)$/i;

// ---- collect the files to scan --------------------------------------------
const files = (
  staged
    ? sh("git diff --cached --name-only --diff-filter=ACM")
    : sh("git ls-files")
)
  .split("\n")
  .map((f) => f.trim())
  .filter(Boolean)
  .filter((f) => !SKIP_FILE.test(f));

// ---- files that must never be tracked at all ---------------------------------
// HK-07 (security audit 2026-12-15): `.gstack/browse-audit.jsonl` was committed
// with every keystroke of a browser-automation session — including the email
// and password typed into the production login page. A content pattern cannot
// recognise a password, so these files are refused by NAME.
const FORBIDDEN_FILE = [
  { re: /(^|\/)\.gstack\//, kind: "browser-automation state (.gstack/)" },
  { re: /(^|\/)browse-audit[^/]*\.jsonl?$/i, kind: "browser-automation keystroke log" },
  { re: /(^|\/)\.dev\.vars(\.[^/]*)?$/, kind: "Worker secrets file (.dev.vars)" },
];

// ---- scan ------------------------------------------------------------------
const hits = [];
for (const f of files) {
  const banned = FORBIDDEN_FILE.find((b) => b.re.test(f) && !/\.example$/.test(f));
  if (banned) {
    hits.push({ file: f, line: 1, kind: banned.kind, host: null, fingerprint: fp(f) });
    continue;
  }
  let text;
  try {
    text = readFileSync(f, "utf8");
  } catch {
    continue; // binary or unreadable
  }
  if (text.includes("\u0000")) continue;

  for (const p of PATTERNS) {
    const re = new RegExp(p.re.source, "g");
    let m;
    while ((m = re.exec(text))) {
      const secret = m[p.secretGroup];
      if (!secret || PLACEHOLDER.test(secret)) continue;
      const host = p.hostGroup ? m[p.hostGroup] : null;
      if (host && PLACEHOLDER_HOST.test(host)) continue;

      const line = text.slice(0, m.index).split("\n").length;
      hits.push({ file: f, line, kind: p.name, host, fingerprint: fp(secret) });
    }
  }
}

// ---- report ----------------------------------------------------------------
if (!hits.length) {
  console.log(`check-secrets: OK — ${files.length} file(s) scanned, no credentials found\n`);
  process.exit(0);
}

console.log(`\nFAIL — ${hits.length} credential(s) in tracked files:\n`);
for (const h of hits) {
  console.log(`  ${h.file}:${h.line}`);
  console.log(`    ${h.kind}${h.host ? ` → ${h.host}` : ""}  fingerprint#${h.fingerprint}`);
}
console.log(`
The value itself is deliberately NOT printed — only a fingerprint, so this log
does not become a second copy of the leak.

A credential does NOT have to be used by the code to be exposed by it. The
2026-08-14 incident was a live production password sitting in an
\`export HOOKKA_PROD_DB_URL=…\` EXAMPLE COMMENT, above code that correctly read
the value from the environment.

To fix: replace the value with a placeholder (<YOUR-DB-PASSWORD>). Then, if the
credential was ever pushed, ROTATE IT — removing it from HEAD does not remove it
from history, and on a public repo you must assume it is already captured.
`);
process.exit(1);
