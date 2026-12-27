// What `setup-review-copy.mjs --prompt` needs from this machine: questions, the
// record of what it made, and the reviewer's one-time sign-in file. Both files
// sit in a folder only this user can read, outside the repository.
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../..", import.meta.url));

let piped = null;
async function pipedLine() {
  if (piped === null) {
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    piped = text.split(/\r?\n/);
  }
  return piped.shift() ?? "";
}

/** One line from the terminal; `hidden` shows nothing of it. Piped input gives one answer per line. */
export function ask(question, { hidden = false } = {}) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    stdout.write(`${question}\n`);
    return pipedLine();
  }
  return new Promise((done, fail) => {
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    let value = "";
    const finish = (settle) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stdout.write("\n");
      settle();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish(() => done(value));
        if (ch === "\u0003" || ch === "\u0004") return finish(() => fail(new Error("cancelled")));
        if (ch === "\u007f" || ch === "\b") {
          if (value && !hidden) stdout.write("\b \b");
          value = value.slice(0, -1);
        } else if (ch >= " ") {
          value += ch;
          if (!hidden) stdout.write(ch);
        }
      }
    };
    stdin.on("data", onData);
  });
}

/** The private folder, made now so that a run cannot find out too late that it cannot write. */
export function privateDir() {
  const dir = resolve(process.env.REVIEW_SETUP_DIR || join(homedir(), ".hookka-review"));
  const inRepo = (p) => !relative(realpathSync(REPO), p).startsWith(`..${sep}`) && relative(realpathSync(REPO), p) !== "..";
  if (inRepo(dir)) throw new Error("the private folder must be outside the repository");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (inRepo(realpathSync(dir))) throw new Error("the private folder must be outside the repository");
  return dir;
}

export function writePrivate(path, text) {
  const part = `${path}.part`;
  rmSync(part, { force: true });
  writeFileSync(part, text, { mode: 0o600, flag: "wx" });
  chmodSync(part, 0o600);
  renameSync(part, path);
}

/** Ids of the Cloudflare pieces this script made. No secrets. */
export function readState(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "made.json"), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`cannot read ${join(dir, "made.json")}: ${err.message}`);
  }
}

export function recordState(dir, patch) {
  const before = readState(dir);
  // Pieces of another account are not these.
  const next = before.account && before.account !== patch.account ? patch : { ...before, ...patch };
  writePrivate(join(dir, "made.json"), `${JSON.stringify(next, null, 2)}\n`);
}

/** The invite link and phone digits, for the owner only. Returns the path; null when nothing is left to set. */
export function writeSignIn(dir, { inviteUrl, pinToSet, phoneLast4, email, empNo }) {
  if (!inviteUrl && !pinToSet) return null;
  const lines = ["Store review copy: the reviewer's first sign-in. Keep this to yourself.", ""];
  lines.push(`Office sign-in: ${email}`);
  lines.push(inviteUrl
    ? `  Set its password here, in a private window, within 3 days, once the copy is switched on:\n  ${inviteUrl}`
    : "  Its password was kept.");
  lines.push("", `Worker sign-in: ${empNo}`);
  lines.push(pinToSet
    ? `  No PIN yet. On /worker sign in as ${empNo}, enter ${phoneLast4} as the phone's last 4 digits, and choose the PIN.`
    : "  Its PIN was kept.");
  const path = join(dir, "sign-in.txt");
  writePrivate(path, `${lines.join("\n")}\n`);
  return path;
}
