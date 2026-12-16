// report_wrong_answer and the call log's new fields (phase 2, owner 2026-12-16;
// src/api/lib/mcp-wrong-answer.ts): the hub call against a FAKE hub (fields,
// headers, idempotency key), the 20-a-day limit, the "IT must set the hub key"
// answer, a hub failure, redaction of the logged question, and that no secret,
// key or reported number reaches the call log. No DB, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as W from "../src/api/lib/mcp-wrong-answer.ts";
import { explainError } from "../src/api/lib/mcp-howto.ts";

const check = (cond, msg) => assert.ok(cond, msg);

const HUB_KEY = "hub_HK_" + "s3cr3tKEYs3cr3tKEYs3cr3tKEY";
const NOW = new Date("2026-12-16T03:00:00Z"); // 11:00 in Malaysia
const reporter = { id: "zztest-user-1", reporterId: "zztest-user-1", name: "ZZTEST Agent", email: "zztest.agent@example.test", company: "Hookka", department: "Service" };

/** A fake hub: records each request and answers with `answer(n)`. */
function fakeHub(answer = () => ({ status: 201, body: { code: "HK-0042", status: "open" } })) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
    const a = answer(calls.length);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

/** A fake mcp_feedback table. */
function fakeStore(recent = 0) {
  const rows = [];
  return {
    rows,
    async countRecent(staffId) {
      return recent + rows.filter((r) => r.staffId === staffId).length;
    },
    async findFiled(key) {
      const r = rows.find((x) => x.idempotencyKey === key && x.hubTicketCode);
      return r ? { hubTicketCode: r.hubTicketCode } : null;
    },
    async insert(row) {
      rows.push(row);
    },
  };
}

let ids = 0;
const deps = (over = {}) => ({
  reporter,
  hub: { base: "https://hub.example.test/", key: HUB_KEY },
  store: fakeStore(),
  fetch: fakeHub().fetch,
  now: NOW,
  mcpVersion: "1.0.0",
  newId: () => `mcpf_test_${++ids}`,
  metricDefinition: (id) => (id === "delivered_total" ? "Delivery orders delivered in the period, RM." : null),
  ...over,
});
const ARGS = { question: "What did we deliver this month? Email me at boss@example.test", mcp_value: "12", staff_value: "35", metric_id: "delivered_total", note: "Dashboard, this month" };

test('The hub call: URL, method, headers, body', async () => {
  const hub = fakeHub();
  const store = fakeStore();
  const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch, store }), ARGS);
  check(o.ok && o.status === 200, "a report is filed");
  check(o.text.includes("HK-0042") && o.structured.ticket === "HK-0042", "the ticket code is returned");
  check(hub.calls.length === 1, "one hub call");
  const c = hub.calls[0];
  check(c.url === "https://hub.example.test/api/v1/sys/tickets", "POST /api/v1/sys/tickets on the hub");
  check(c.init.method === "POST", "method POST");
  const h = c.init.headers;
  check(h.Authorization === `Bearer ${HUB_KEY}`, "the system's existing hub key as a Bearer");
  check(h["X-Reporter-Id"] === reporter.reporterId, "X-Reporter-Id is the person from the session");
  check(h["X-Person-Name"] === "ZZTEST Agent" && h["X-Person-Email"] === reporter.email && h["X-Person-Company"] === "Hookka", "person name, email and company headers");
  check(h["Content-Type"] === "application/json", "JSON body");
  const b = c.body;
  check(b.type === "bug" && b.priority === "medium", "type bug, priority medium (owner defaults)");
  check(b.source_kind === "mcp_error", "source_kind=mcp_error");
  check(/^[0-9a-f]{64}$/.test(b.idempotency_key), "idempotency_key is a sha256");
  check(b.reporter_name === "ZZTEST Agent" && b.title.length <= 200, "reporter_name and a short title");
  for (const k of ["system", "call_id", "mcp_version", "metric_id", "metric_definition", "mcp_value", "staff_value"]) check(k in b.meta, `meta.${k}`);
  check(b.meta.system === "HK" && b.meta.mcp_version === "1.0.0" && b.meta.metric_id === "delivered_total", "meta: system, version, metric");
  check(b.meta.metric_definition.startsWith("Delivery orders"), "meta carries the metric definition");
  check(b.meta.mcp_value === "12" && b.meta.staff_value === "35", "meta carries both numbers");
  check(!JSON.stringify(b).includes("boss@example.test"), "an email in the question is scrubbed before it leaves");
  check(store.rows.length === 1 && store.rows[0].status === "filed" && store.rows[0].hubTicketCode === "HK-0042", "an mcp_feedback row links the ticket");
  check(store.rows[0].kind === "wrong_number" && store.rows[0].staffId === reporter.id, "feedback row: kind and staff from the session");

  // Who reports comes from the session, never the arguments.
  const hub2 = fakeHub();
  await W.reportWrongAnswer(deps({ fetch: hub2.fetch }), { ...ARGS, question: "other", reporter_id: "someone.else@example.test", staff_id: "x" });
  check(hub2.calls[0].init.headers["X-Reporter-Id"] === reporter.reporterId, "an X-Reporter-Id argument is ignored");

  // A non-ASCII name stays out of the headers (the Workers runtime refuses it) but is in the body.
  const hub3 = fakeHub();
  await W.reportWrongAnswer(deps({ fetch: hub3.fetch, reporter: { ...reporter, name: "王小明" } }), ARGS);
  check(!("X-Person-Name" in hub3.calls[0].init.headers) && hub3.calls[0].body.reporter_name === "王小明", "a Chinese name goes in reporter_name, not a header");
});

test('Idempotency: sha256(call_id or question | person | Malaysia day)', async () => {
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const q = "What did we deliver this month?";
  check((await W.idempotencyKey(q, "p1", NOW)) === sha(`what did we deliver this month?|p1|2026-12-16`), "the key is sha256(question|person|day)");
  check((await W.idempotencyKey(q, "p1", new Date("2026-12-16T17:00:00Z"))) === sha(`what did we deliver this month?|p1|2026-12-17`), "the day is Malaysia's (UTC+8)");
  check((await W.idempotencyKey(q, "p1", NOW)) !== (await W.idempotencyKey(q, "p2", NOW)), "another person, another key");

  const hub = fakeHub();
  const store = fakeStore();
  const d = deps({ fetch: hub.fetch, store });
  await W.reportWrongAnswer(d, { ...ARGS, call_id: "mcpl_abc123" });
  check(hub.calls[0].body.idempotency_key === sha(`mcpl_abc123|${reporter.id}|2026-12-16`), "with call_id the key uses the call id");
  const again = await W.reportWrongAnswer(d, { ...ARGS, call_id: "mcpl_abc123", question: "asked differently" });
  check(again.ok && again.structured.duplicate === true && again.text.includes("HK-0042"), "the same report again returns the ticket already filed");
  check(hub.calls.length === 1 && store.rows.length === 1, "and calls the hub no second time");

  // The hub's own idempotency (200 = the existing ticket) is reported as a duplicate.
  const hub200 = fakeHub(() => ({ status: 200, body: { code: "HK-0042", status: "open" } }));
  const o = await W.reportWrongAnswer(deps({ fetch: hub200.fetch }), ARGS);
  check(o.ok && o.structured.duplicate === true, "a hub 200 is the existing ticket");
});

test('At most 20 a person a day', async () => {
  const hub = fakeHub();
  const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch, store: fakeStore(20) }), ARGS);
  check(!o.ok && o.status === 429 && o.text.includes("20"), "the 21st report in 24 hours is refused");
  check(hub.calls.length === 0, "and never reaches the hub");
  const ok = await W.reportWrongAnswer(deps({ fetch: fakeHub().fetch, store: fakeStore(19) }), ARGS);
  check(ok.ok, "the 20th is filed");
  check(W.WRONG_ANSWER.perDay === 20, "the limit is one constant");
});

test('No hub key: a clear answer and a logged attempt, never silent', async () => {
  const hub = fakeHub();
  const store = fakeStore();
  const o = await W.reportWrongAnswer(deps({ hub: null, fetch: hub.fetch, store }), ARGS);
  check(!o.ok && o.status === 501, "not filed without the hub key");
  check(o.text.includes("IT must set the hub key"), "the answer says IT must set the hub key");
  check(store.rows.length === 1 && store.rows[0].status === "hub_not_configured", "the attempt is logged in mcp_feedback");
  check(hub.calls.length === 0, "nothing is sent");
  check(W.errorClassOf(o.status, o.ok, o.note) === "not_configured", "error_class not_configured");
});

test('Hub down or refusing: not filed, logged, retry is safe', async () => {
  for (const answer of [() => new Error("connect ECONNREFUSED"), () => ({ status: 500, body: { error: "boom" } }), () => ({ status: 401, body: { error: "Invalid API key" } })]) {
    const store = fakeStore();
    const o = await W.reportWrongAnswer(deps({ fetch: fakeHub(answer).fetch, store }), ARGS);
    check(!o.ok && o.status === 502 && store.rows[0].status === "hub_failed", "a hub failure is reported and logged");
    check(!o.text.includes(HUB_KEY), "the hub key is never in the answer");
  }
  const missing = await W.reportWrongAnswer(deps(), { question: "x", mcp_value: "", staff_value: "3" });
  check(!missing.ok && missing.status === 400, "both numbers are required");
});

test('Redaction: the logged question keeps what was asked, never secrets or values', async () => {
  const raw =
    "Sales for ali@example.test 0123456789 IC 900101-14-5678 card 4111 1111 1111 1111 acct 1234567890123 passport A12345678 " +
    "token sk-live_abcdefghijklmnop Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig RM 12,345.60 total 98765 on 2026-12-16 hub_HK_zzzzzzzzzzzzzzzzzzzz";
  const r = W.redactQuestion(raw);
  for (const leak of ["ali@example.test", "0123456789", "900101", "4111", "1234567890123", "A12345678", "sk-live", "eyJhbGci", "12,345", "98765", "hub_HK"]) {
    check(!r.includes(leak), `redactQuestion drops ${leak}`);
  }
  check(r.includes("Sales for") && r.includes("2026"), "what was asked stays, and the year");
  check(W.redactQuestion("word ".repeat(200)).length === 300, "at most 300 characters");
  check(W.questionOf({ query: "Wong 0129998888" }) === "Wong [number]", "questionOf reads search's query");
  check(W.questionOf({ text: "Not available to your role" }) === "Not available to your role", "and explain_error's text");
  check(W.questionOf({ id: "conversation:1" }) === "", "no question argument, nothing logged");
  check(W.scrubValue("RM 1,234,567.89") === "RM 1,234,567.89" && W.scrubValue("4111 1111 1111 1111") === "[number]", "a reported amount stays, a card number does not");
});

test('The call log gets no secret and no reported number', async () => {
  const warn = console.warn;
  const said = [];
  console.warn = (...a) => said.push(a.join(" "));
  const o = await W.reportWrongAnswer(deps({ fetch: fakeHub(() => new Error(`refused for ${HUB_KEY}`)).fetch }), { ...ARGS, mcp_value: "77123", staff_value: "88456" });
  console.warn = warn;
  const logged = JSON.stringify({ note: o.note, target: o.target, q: o.questionRedacted, m: o.metricIds });
  for (const leak of [HUB_KEY, "77123", "88456", "boss@example.test"]) check(!logged.includes(leak), `the call log never holds ${leak.slice(0, 12)}`);
  check(said.length === 1 && !said.join(" ").includes(HUB_KEY), "the server log line never holds the hub key");
  const ok = await W.reportWrongAnswer(deps(), { ...ARGS, mcp_value: "77123", staff_value: "88456" });
  const logged2 = JSON.stringify({ note: ok.note, target: ok.target, q: ok.questionRedacted, m: ok.metricIds });
  check(!logged2.includes("77123") && !logged2.includes("88456"), "nor on success");
  check(ok.metricIds?.[0] === "delivered_total", "metric_ids carries the metric id");
});

test('error_class and client_version', async () => {
  check(W.errorClassOf(200, true) === null, "an answer has no error_class");
  check(W.errorClassOf(429, false) === "rate_limited" && W.errorClassOf(403, false) === "forbidden" && W.errorClassOf(500, false) === "tool_error", "error classes");
  check(W.errorClassOf(200, true, "no-guide") === "no_guide", "a help miss is no_guide");
  check(W.clientVersionOf("Claude-User/1.0 (+https://claude.ai)\r\n") === "Claude-User/1.0 (+https://claude.ai)", "client_version from the User-Agent");
  check(W.clientVersionOf("") === null && W.clientVersionOf("x".repeat(200)).length === 80, "client_version empty or capped");
  check(W.QUESTION_RETENTION_DAYS === 180, "question text kept 180 days");
});

test("the tool is listed to everyone, says when to use it, and is wired in", () => {
  const t = W.WRONG_ANSWER_TOOL;
  check(/disagrees with the number the AI gave/.test(t.description), "the description says when staff use it");
  check(t.annotations.destructiveHint === false && t.inputSchema.required.join() === "question,mcp_value,staff_value", "not destructive; question and both numbers required");
  for (const k of ["question", "call_id", "metric_id", "mcp_value", "staff_value", "note"]) check(k in t.inputSchema.properties, `argument ${k}`);
  const mcp = readFileSync(new URL("../src/api/routes/mcp.ts", import.meta.url), "utf8");
  check(mcp.includes("const TOOLS = [\n  WRONG_ANSWER_TOOL,"), "in TOOLS");
  check(/c\.env\.IT_HUB_API_KEY/.test(mcp) && /reporterId: id\.userId/.test(mcp), "Hookka's own hub key; X-Reporter-Id = the ERP user id (as IT Support)");
  check(/questionRedacted: question \?\? \(questionOf\(args\) \|\| null\)/.test(mcp) && /errorClass: errorClassOf/.test(mcp) && /clientVersion: clientVersionOf/.test(mcp), "every call logs the new fields");
  const store = readFileSync(new URL("../src/api/lib/mcp-store.ts", import.meta.url), "utf8");
  for (const col of ["question_redacted", "metric_ids", "error_class", "client_version"]) check(store.includes(`ALTER TABLE mcp_calls ADD COLUMN IF NOT EXISTS ${col} TEXT`), `runtime ALTER for ${col}`);
  check(store.includes("CREATE TABLE IF NOT EXISTS mcp_feedback"), "mcp_feedback self-applies");
  check(!/DELETE FROM mcp_calls/i.test(store), "the purge clears text, never deletes call rows");
  const tick = readFileSync(new URL("../src/api/routes/mcp-proactive.ts", import.meta.url), "utf8");
  check(tick.includes("purgeOldQuestions(db(c), QUESTION_RETENTION_DAYS)"), "the proactive tick clears old questions");
});

test("explain_error's no-match answer offers report_wrong_answer", () => {
  const miss = explainError({ text: "zq qz something nobody ever wrote" });
  check(!miss.matched && JSON.stringify(miss.value).includes("report_wrong_answer"), "offered");
});
