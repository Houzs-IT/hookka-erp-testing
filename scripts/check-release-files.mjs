#!/usr/bin/env node
// ---------------------------------------------------------------------------
// check-release-files.mjs: after a release, do the files the start page names arrive?
//
//   node scripts/check-release-files.mjs <address of this deployment> <live address>
//
// Until 3 Jan 2027 Cloudflare answered some of them with its own "Deployment Not Found"
// for about a minute, and its cache kept that for 3 minutes (BUG-2027-01-03-010153).
// The live site is only asked under throw-away names here (?check=...): asking for the
// real name in such a minute is what makes Cloudflare remember it as missing.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const startFiles = (html) => [...new Set(html.match(/\/assets\/[\w.-]+\.(?:js|css)/g) ?? [])];

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function arrives(url, get) {
  try {
    const res = await get(url, { signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    return res.status === 200 && /javascript|text\/css/i.test(res.headers.get("content-type") ?? "");
  } catch {
    return false;
  }
}

/** Asks for all files until `rounds` times in a row every one came. */
export async function settled(files, address, { rounds, limitMs, get = fetch, pause = wait, now = Date.now }) {
  const start = now();
  let good = 0, asked = 0, missed = 0, lastMiss = 0;
  for (;;) {
    const came = await Promise.all(files.map((f) => arrives(address(f), get)));
    asked += came.length;
    const missing = files.filter((_, i) => !came[i]);
    missed += missing.length;
    if (missing.length) lastMiss = now() - start;
    good = missing.length ? 0 : good + 1;
    if (good >= rounds) return { ok: true, asked, missed, lastMiss, missing };
    if (now() - start > limitMs) return { ok: false, asked, missed, lastMiss, missing };
    await pause(5_000);
  }
}

export async function check(html, own, live, opts = {}) {
  const files = startFiles(html);
  if (!files.length) return { ok: false, text: "The start page names no files." };
  const first = await settled(files, (f) => own + f, { rounds: 1, limitMs: 40_000, ...opts });
  if (!first.ok) return { ok: false, text: `Not in this deployment: ${first.missing.join(" ")}` };
  let n = 0;
  const again = await settled(files, (f) => `${live}${f}?check=${Date.now()}-${n++}`, { rounds: 4, limitMs: 75_000, ...opts });
  const seen = `${again.missed} of ${again.asked} requests were answered "not found", the last one after ${Math.round(again.lastMiss / 1000)} s`;
  return again.ok
    ? { ok: true, text: `All ${files.length} start-up files are online (asked under throw-away names, so a "not found" that Cloudflare already keeps under a real name does not show here). ${seen}.` }
    : { ok: false, text: `Still missing on the live site: ${again.missing.join(" ") || "now and then"}. ${seen}.` };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [own, live] = process.argv.slice(2);
  if (!/^https:/.test(own ?? "") || !/^https:/.test(live ?? "")) {
    console.error("usage: node scripts/check-release-files.mjs <https address of this deployment> <https live address>");
    process.exit(1);
  }
  const { ok, text } = await check(readFileSync("dist/index.html", "utf8"), own.replace(/\/$/, ""), live.replace(/\/$/, ""));
  console.log(`${ok ? "::notice::" : "::error::"}${text}`);
  if (!ok) process.exit(1);
}
