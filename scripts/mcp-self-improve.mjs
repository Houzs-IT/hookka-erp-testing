#!/usr/bin/env node
// ---------------------------------------------------------------------------
// MCP self-improvement loop ("越用越准"), run weekly by
// .github/workflows/mcp-self-improve.yml. Code only: it never merges, never
// deploys and never touches the database.
//
//   1. Read the wrong-answer tickets (hub GET /api/v1/sys/tickets
//      ?source_kind=mcp_error&since=) and, when its token is set, the question
//      log's "no guide" questions (GET /api/mcp-admin/admin/overview).
//   2. Ask Claude to draft metric aliases and new golden-exam questions
//      (metric_definition cases), and tool descriptions that are only counted:
//      a drafted description is never written into source, the PR body or a
//      log (it would become a live tool description / a public text).
//   3. Apply the aliases and questions that pass the checks below, then run
//      the exam.
//   4. Only when the exam score does not drop (and tsc + npm test pass), open a
//      PR labelled for human review. Never auto-merge.
//
// The repository is PUBLIC, so nothing from a ticket is committed, logged or
// put in the PR body as is: a new exam question must be made only of KPI
// vocabulary (names become the bare word ZZTEST: "ZZTEST-tan" or "ZZTestName"
// is refused), no committed model text may carry @, #<digit>, "](", "//",
// "www.", a figure or any CJK character, and logs print counts and error
// classes only.
// Claude sees only each ticket's question, metric id and the two values, never
// who reported it.
//
// Secrets (repository secrets; none set = the run says "skipped" and exits 0):
//   ANTHROPIC_API_KEY           required: drafts the changes (Claude Opus 5.5)
//   IT_HUB_URL, IT_HUB_API_KEY  required: read the wrong-answer tickets (the same
//                               hub key the Worker files them with)
//   HOOKKA_API_URL,             optional: the question log's "no guide"
//   HOOKKA_QUESTION_LOG_TOKEN   questions (an admin session token); without them
//                               only the tickets are read
//   MCP_SELF_IMPROVE_PR_TOKEN   optional: a token that opens the PR so CI runs on
//                               it (a PR opened with the default GITHUB_TOKEN does
//                               not start other workflows)
// ---------------------------------------------------------------------------
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const REQUIRED_SECRETS = ["ANTHROPIC_API_KEY", "IT_HUB_URL", "IT_HUB_API_KEY"];
export const MODEL = "claude-opus-5-5";
export const LABELS = ["mcp-self-improve", "needs-human-review"];
const MAX_CASES = 15;
const MAX_ALIASES = 20;
const MAX_DESCRIPTIONS = 5;
/** The only files a run may change and commit: the metric registry and the golden exam. Never source. */
export const COMMITTED_FILES = ["mcp/metrics.json", "mcp/golden/cases.jsonl", "mcp/golden/baseline.json"];
const ROOT = new URL("..", import.meta.url);
const P = (rel) => new URL(rel, ROOT);

/** Secrets that are missing (empty counts as missing). */
export const missingSecrets = (env) => REQUIRED_SECRETS.filter((k) => !String(env[k] ?? "").trim());

const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const short = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** The tickets from a hub reply ([...], {data: [...]}, {tickets: [...]}, {data: {tickets}}), reduced to what Claude needs: no reporter, no ids. */
export function extractTickets(body) {
  const b = obj(body);
  const list = Array.isArray(body) ? body : arr(b.data).length ? b.data : arr(b.tickets).length ? b.tickets : arr(obj(b.data).tickets);
  return list
    .map((t) => {
      const m = obj(obj(t).meta);
      return { question: short(m.question, 300), metric_id: short(m.metric_id, 80), ai_value: short(m.mcp_value, 120), staff_value: short(m.staff_value, 120) };
    })
    .filter((t) => t.question);
}

/** The question log's "no guide" questions from GET /api/mcp-admin/admin/overview. */
export function extractNoGuide(body) {
  return arr(obj(obj(body).data ?? body).noGuide)
    .map((g) => ({ tool: short(obj(g).tool, 40), question: short(obj(g).question, 300), count: Number(obj(g).count) || 1 }))
    .filter((g) => g.question);
}

const BAD_TEXT = /\d{4,}|RM\s?\d|[^\s@]+@[^\s@]+\.[^\s@]+|https?:\/\//i;
const CJK = /[\u2E80-\u2FFF\u3000-\u30FF\u3100-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]|[\uD840-\uD87F][\uDC00-\uDFFF]/;
const UNSAFE_PUBLIC = /@|#\d|\]\(|\/\/|www\./i;

/** Model text that may never be committed to the public repo: a figure, an email, a link, a mention, an issue ref, markdown link or any CJK character. */
export const unsafePublicText = (v) => {
  const t = String(v ?? "");
  return BAD_TEXT.test(t) || UNSAFE_PUBLIC.test(t) || CJK.test(t);
};

/**
 * A drafted exam question (or alias) is safe for a public repo when it passes
 * unsafePublicText and, with the bare word ZZTEST taken out, it is a
 * company-KPI question (questionScope "kpi": every word is registry / KPI
 * vocabulary). ZZTEST glued to more letters ("ZZTEST-tan-ah-kow",
 * "ZZTestName") is refused: that is a real name with a prefix.
 */
export function safeQuestion(q, questionScope) {
  const s = short(q, 200);
  if (!s || unsafePublicText(s)) return false;
  if (/ZZTEST[-\w]/i.test(s)) return false;
  const rest = s.replace(/\bZZTEST\b/gi, " ").replace(/\s+/g, " ").trim();
  return !!rest && questionScope(rest) === "kpi";
}

/** Capitalised words and long tokens a ticket used: none may reach a drafted description. */
export function ticketWords(tickets) {
  const out = new Set();
  for (const t of tickets) for (const w of `${t.question} ${t.ai_value} ${t.staff_value}`.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) ?? []) if (/^[A-Z]/.test(w) || w.length > 12) out.add(w.toLowerCase());
  return out;
}

/** Keep the drafts that pass the checks; the reasons for the rest. */
export function validateProposal(p, ctx) {
  const { metricIds, tools, existingQuestions, questionScope, ticketVocab, knownWords } = ctx;
  const dropped = [];
  const seen = new Set([...existingQuestions].map((q) => q.toLowerCase()));
  const cases = [];
  for (const c of arr(obj(p).cases).slice(0, MAX_CASES * 2)) {
    const question = short(obj(c).question, 200);
    const expect = obj(c).expect;
    if (!safeQuestion(question, questionScope)) { dropped.push("case: question not plain KPI vocabulary"); continue; }
    if (seen.has(question.toLowerCase())) { dropped.push("case: already in the exam"); continue; }
    if (expect === "metric" && !metricIds.has(obj(c).metric_id)) { dropped.push("case: unknown metric id"); continue; }
    if (!["metric", "erp_get", "not_defined"].includes(expect)) { dropped.push("case: bad expect"); continue; }
    seen.add(question.toLowerCase());
    cases.push({ question, expect, metric_id: expect === "metric" ? obj(c).metric_id : null });
    if (cases.length >= MAX_CASES) break;
  }
  const aliases = [];
  for (const a of arr(obj(p).aliases).slice(0, MAX_ALIASES * 2)) {
    const alias = short(obj(a).alias, 60).toLowerCase();
    if (!metricIds.has(obj(a).metric_id) || !alias || unsafePublicText(alias) || !safeQuestion(alias, questionScope)) { dropped.push("alias: unknown metric or not plain vocabulary"); continue; }
    aliases.push({ metric_id: obj(a).metric_id, alias });
    if (aliases.length >= MAX_ALIASES) break;
  }
  const descriptions = [];
  for (const d of arr(obj(p).descriptions).slice(0, MAX_DESCRIPTIONS * 2)) {
    const tool = short(obj(d).tool, 60);
    const text = String(obj(d).description ?? "").trim();
    const words = (text.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) ?? []).map((w) => w.toLowerCase());
    if (!tools.has(tool)) { dropped.push("description: unknown tool"); continue; }
    if (text.length < 40 || text.length > 600 || unsafePublicText(text)) { dropped.push("description: length or a figure / email / link / mention / CJK"); continue; }
    if (words.some((w) => ticketVocab.has(w) && !knownWords.has(w))) { dropped.push("description: carries a word from a ticket"); continue; }
    descriptions.push({ tool });
    if (descriptions.length >= MAX_DESCRIPTIONS) break;
  }
  return { cases, aliases, descriptions, dropped };
}

/** Exam cases for the kept questions, numbered after the last case (ids never change). */
export function buildCases(kept, existing) {
  let n = Math.max(0, ...existing.map((c) => Number(/^hk-(\d+)$/.exec(c.id)?.[1] ?? 0)));
  return kept.map((k) => {
    const checks =
      k.expect === "metric"
        ? [{ path: "matched", equals: true }, { path: "metrics.0.id", equals: k.metric_id }]
        : k.expect === "erp_get"
          ? [{ path: "metrics", absent: true }, { path: "next", contains: "erp_get" }, { path: "answer", absent: true }]
          : [{ path: "matched", equals: false }, { path: "metrics", absent: true }, { path: "answer", contains: "not defined" }];
    return { id: `hk-${String(++n).padStart(2, "0")}`, principal: "admin", tool: "metric_definition", args: { question: k.question }, checks, note: `Self-improvement loop: ${k.expect === "metric" ? `maps to ${k.metric_id}` : k.expect === "erp_get" ? "goes to erp_get" : "not defined"}` };
  });
}

/** The registry with the new aliases (no duplicates). */
export function applyAliases(registry, aliases) {
  const out = structuredClone(registry);
  let added = 0;
  for (const a of aliases) {
    const m = out.metrics.find((x) => x.id === a.metric_id);
    if (!m) continue;
    m.aliases = m.aliases ?? [];
    if (m.aliases.some((x) => x.toLowerCase() === a.alias)) continue;
    m.aliases.push(a.alias);
    added++;
  }
  return { registry: out, added };
}

/** The PR branch: unique per run (run id + attempt), so a same-day re-run never collides. */
export function branchName(today, env = process.env) {
  const runId = String(env.GITHUB_RUN_ID ?? "").replace(/\D/g, "") || String(Date.now());
  const attempt = String(env.GITHUB_RUN_ATTEMPT ?? "").replace(/\D/g, "");
  return `auto/mcp-self-improve-${today}-${runId}${attempt ? `-${attempt}` : ""}`;
}

/** The environment every child process gets unless one is given: no secrets, no tokens (review of PR I). */
export function minimalEnv(src = process.env, extra = {}) {
  const keep = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "CI", "USER", "SHELL", "NODE_VERSION", "RUNNER_TEMP", "RUNNER_TOOL_CACHE"];
  const out = {};
  for (const k of keep) if (src[k] !== undefined) out[k] = src[k];
  return { ...out, HUSKY: "0", ...extra };
}
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 << 20, env: minimalEnv(), ...opts });
const summary = (line) => {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`, { flag: "a" });
};

class HttpStatusError extends Error {}

/** The kind of a failure, for a public log: its class only, never its message (it may carry a URL or a reply). */
export const errorClass = (e) => (e && typeof e === "object" && typeof e.constructor?.name === "string" ? e.constructor.name : "error");

async function getJson(url, token) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new HttpStatusError();
  return r.json();
}

/** The exam score (cases that pass) with the current files. */
function examScore() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-exam-"));
  const dump = join(dir, "dump.json");
  try {
    sh("node", ["--import", "tsx/esm", "--test", "tests/mcp-exam.test.mjs"], { env: minimalEnv(process.env, { MCP_EXAM_DUMP: dump }) });
  } catch {
    // A failing exam still writes the dump; the score decides.
  }
  return JSON.parse(readFileSync(dump, "utf8")).filter((x) => x.ok).length;
}

export async function main(env = process.env) {
  const missing = missingSecrets(env);
  if (missing.length) {
    summary(`mcp-self-improve: skipped, secret(s) not set: ${missing.join(", ")}. Nothing changed. IT adds them in the repository settings (see the workflow header).`);
    return 0;
  }
  const days = Math.max(1, Math.min(90, Number(env.MCP_SELF_IMPROVE_DAYS) || 7));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const hub = env.IT_HUB_URL.trim().replace(/\/+$/, "");
  let tickets = [];
  try {
    tickets = extractTickets(await getJson(`${hub}/api/v1/sys/tickets?source_kind=mcp_error&since=${encodeURIComponent(since)}`, env.IT_HUB_API_KEY.trim()));
  } catch (e) {
    summary(`mcp-self-improve: could not read the tickets (${errorClass(e)}). Nothing changed.`);
    return 0;
  }
  let noGuide = [];
  if (env.HOOKKA_API_URL && env.HOOKKA_QUESTION_LOG_TOKEN) {
    try {
      noGuide = extractNoGuide(await getJson(`${env.HOOKKA_API_URL.trim().replace(/\/+$/, "")}/api/mcp-admin/admin/overview`, env.HOOKKA_QUESTION_LOG_TOKEN.trim()));
    } catch (e) {
      console.log(`mcp-self-improve: question log not read (${errorClass(e)}); tickets only.`);
    }
  }
  summary(`mcp-self-improve: ${tickets.length} wrong-answer ticket(s), ${noGuide.length} no-guide question(s) since ${since.slice(0, 10)}.`);
  if (!tickets.length && !noGuide.length) {
    summary("mcp-self-improve: nothing to learn from. Nothing changed.");
    return 0;
  }

  const M = await import(P("src/api/lib/mcp-metrics.ts").href);
  const mcp = await import(P("src/api/routes/mcp.ts").href);
  const registry = JSON.parse(readFileSync(P("mcp/metrics.json"), "utf8"));
  const casesText = readFileSync(P("mcp/golden/cases.jsonl"), "utf8");
  const cases = casesText.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const baseline = JSON.parse(readFileSync(P("mcp/golden/baseline.json"), "utf8"));
  const tools = mcp.TOOLS.filter((t) => M.NUMBER_TOOLS.has(t.name) || t.name === "metric_definition");

  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const { zodOutputFormat } = await import("@anthropic-ai/sdk/helpers/zod");
  const { z } = await import("zod");
  const Proposal = z.object({
    descriptions: z.array(z.object({ tool: z.string(), description: z.string(), why: z.string() })),
    aliases: z.array(z.object({ metric_id: z.string(), alias: z.string(), why: z.string() })),
    cases: z.array(z.object({ question: z.string(), expect: z.enum(["metric", "erp_get", "not_defined"]), metric_id: z.string().nullable(), why: z.string() })),
  });
  const prompt = [
    "You improve the Hookka ERP MCP connector so it answers people's number questions correctly. Below are its quick-answer tools, its metric registry, how metric_definition routes a question, and this week's wrong-answer reports and unanswered questions.",
    "Draft: (1) at most 5 tool descriptions to rewrite so the AI picks the right tool; (2) at most 20 aliases (short phrases people use) for existing metric ids; (3) at most 15 new exam questions for metric_definition, each with what it must return: a metric id, erp_get (a detail question: one document, customer, product, person, or a figure no metric answers) or not_defined (a company KPI Hookka does not register).",
    "Rules: the repository is public. Never copy a name, customer, supplier, person, document number, figure or email from a report. Write exam questions and aliases in plain company-KPI words only, in English; where a name matters write the single word ZZTEST instead (never ZZTEST joined to anything). No @, no #, no links. Only use metric ids from the registry. Leave a list empty when you have nothing solid.",
    `TOOLS:\n${JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description })))}`,
    `METRICS:\n${JSON.stringify(registry.metrics.map((m) => ({ id: m.id, label: m.label, aliases: m.aliases ?? [] })))}`,
    `ROUTING RULE:\n${M.METRIC_RULE}`,
    `WRONG-ANSWER REPORTS:\n${JSON.stringify(tickets.slice(0, 200))}`,
    `UNANSWERED QUESTIONS:\n${JSON.stringify(noGuide.slice(0, 200))}`,
  ].join("\n\n");
  let parsed;
  try {
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY.trim() });
    const response = await client.messages.parse({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: "high", format: zodOutputFormat(Proposal) },
      messages: [{ role: "user", content: prompt }],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) {
      summary(`mcp-self-improve: no usable draft (stop_reason ${response.stop_reason}). Nothing changed.`);
      return 0;
    }
    parsed = response.parsed_output;
  } catch (e) {
    summary(`mcp-self-improve: the draft request failed (${e?.constructor?.name ?? "error"} ${e?.status ?? ""}). Nothing changed.`);
    return 0;
  }

  const knownWords = new Set(`${tools.map((t) => t.description).join(" ")} ${JSON.stringify(registry)}`.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) ?? []);
  const kept = validateProposal(parsed, {
    metricIds: new Set(registry.metrics.map((m) => m.id)),
    tools: new Set(tools.map((t) => t.name)),
    existingQuestions: new Set(cases.map((c) => String(obj(c.args).question ?? "")).filter(Boolean)),
    questionScope: M.questionScope,
    ticketVocab: ticketWords(tickets),
    knownWords,
  });
  summary(`mcp-self-improve: kept ${kept.cases.length} case(s), ${kept.aliases.length} alias(es); ${kept.descriptions.length} tool description(s) drafted (not applied, not published); dropped ${kept.dropped.length}.`);
  if (!kept.cases.length && !kept.aliases.length) {
    summary("mcp-self-improve: no draft passed the checks. Nothing changed.");
    return 0;
  }

  // Apply.
  const before = examScore();
  const { registry: reg2, added } = applyAliases(registry, kept.aliases);
  writeFileSync(P("mcp/metrics.json"), `${JSON.stringify(reg2, null, 2)}\n`);
  const newCases = buildCases(kept.cases, cases);
  writeFileSync(P("mcp/golden/cases.jsonl"), casesText.replace(/\n?$/, "\n") + newCases.map((c) => JSON.stringify(c)).join("\n") + (newCases.length ? "\n" : ""));
  const total = cases.length + newCases.length;
  writeFileSync(P("mcp/golden/baseline.json"), `${JSON.stringify({ ...baseline, score: baseline.score, total })}\n`);
  const after = examScore();
  const restore = () => sh("git", ["checkout", "--", ...COMMITTED_FILES]);
  if (after < before || after < baseline.score) {
    restore();
    summary(`mcp-self-improve: the exam score would drop (${before} -> ${after}). Nothing changed, no PR.`);
    return 0;
  }
  writeFileSync(P("mcp/golden/baseline.json"), `${JSON.stringify({ ...baseline, score: after, total })}\n`);
  try {
    sh("npx", ["tsc", "-p", "tsconfig.app.json", "--noEmit"]);
    sh("npm", ["test", "--silent"]);
  } catch {
    restore();
    summary("mcp-self-improve: tsc or npm test failed with the drafts. Nothing changed, no PR.");
    return 0;
  }

  const failingNew = Math.max(0, newCases.length - (after - before));
  const today = new Date().toISOString().slice(0, 10);
  // Unique per run, so a same-day re-run never collides with the first run's branch.
  const branch = branchName(today, env);
  const body = [
    "## Self-improvement loop (draft for human review)",
    `From ${tickets.length} wrong-answer ticket(s) and ${noGuide.length} unanswered question(s) since ${since.slice(0, 10)}. Drafted by ${MODEL}; checked by the golden exam, tsc and npm test. **Review before merging. Never auto-merge.**`,
    "",
    `- Exam: ${before}/${cases.length} -> ${after}/${total}.${failingNew ? ` ${failingNew} new case(s) fail today: they are the wrong answers still to fix.` : ""}`,
    `- Metric aliases added: ${added}`,
    ...kept.aliases.map((a) => `  - \`${a.metric_id}\`: "${a.alias}"`),
    `- New exam questions: ${newCases.length}`,
    ...newCases.map((c) => `  - ${c.id}: "${c.args.question}" (${c.note.replace("Self-improvement loop: ", "")})`),
    `- Tool descriptions drafted: ${kept.descriptions.length} (not applied and not shown: a description is live text, so a person writes it by hand)`,
    "",
    "Nothing from a ticket is copied here: questions are plain KPI vocabulary only.",
    "",
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n");
  const prToken = (env.MCP_SELF_IMPROVE_PR_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
  // Only gh and the push see the token; checkout keeps no credential (persist-credentials: false).
  const ghEnv = minimalEnv(process.env, { GH_TOKEN: prToken, GH_REPO: env.GITHUB_REPOSITORY ?? "" });
  sh("git", ["checkout", "-b", branch]);
  sh("git", ["add", ...COMMITTED_FILES]);
  sh("git", ["-c", "user.name=mcp-self-improve[bot]", "-c", "user.email=mcp-self-improve@users.noreply.github.com", "commit", "-m", `chore(mcp): self-improvement drafts ${today} (human review)\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`], { env: minimalEnv() });
  const auth = Buffer.from(`x-access-token:${prToken}`).toString("base64");
  sh("git", ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}`, "push", "-u", "origin", branch], { env: minimalEnv() });
  for (const [name, color] of [[LABELS[0], "5319e7"], [LABELS[1], "d93f0b"]]) {
    try {
      sh("gh", ["label", "create", name, "--color", color, "--force"], { env: ghEnv });
    } catch {
      // The labels may exist already or the token may not create labels; the PR still opens.
    }
  }
  const url = sh("gh", ["pr", "create", "--draft", "--base", "main", "--head", branch, "--title", `MCP self-improvement drafts (${today}): human review`, "--body", body, ...LABELS.flatMap((l) => ["--label", l])], { env: ghEnv }).trim();
  summary(`mcp-self-improve: opened ${url} (draft, labelled ${LABELS.join(", ")}; not merged).`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      // A failure never leaves a half-made PR; print the kind of error only (public logs).
      console.log(`mcp-self-improve: stopped (${e?.constructor?.name ?? "error"}). Nothing merged.`);
      process.exit(1);
    },
  );
}
