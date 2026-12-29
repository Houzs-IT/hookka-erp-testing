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

const tick = () => new Promise((r) => setImmediate(r));

/**
 * A fake mcp_feedback table with the store's semantics (lib/mcp-store.ts
 * d1FeedbackStore): `filed` earlier rows already there; every call yields, so
 * concurrent reports really interleave.
 */
function fakeStore(filed = 0, jitter = null) {
  const rows = [];
  for (let i = 0; i < filed; i++) {
    rows.push({ id: `mcpf_old_${String(i).padStart(3, "0")}`, staffId: reporter.id, status: "filed", hubTicketCode: `HK-9${i}`, idempotencyKey: `old${i}`, createdAt: new Date(NOW.getTime() - 3600_000).toISOString() });
  }
  return {
    rows,
    async findFiled(key) {
      await tick();
      const r = rows.find((x) => x.idempotencyKey === key && x.status === "filed" && x.hubTicketCode);
      return r ? { hubTicketCode: r.hubTicketCode } : null;
    },
    async insertPending(row) {
      await (jitter ? jitter() : tick());
      rows.push({ ...row, status: "pending", hubTicketCode: null });
    },
    async countRecent(staffId, now) {
      await (jitter ? jitter() : tick());
      return rows.filter((x) => x.staffId === staffId && (x.status === "filed" || x.status === "pending") && Date.parse(x.createdAt) > now.getTime() - 86_400_000).length;
    },
    async finish(id, status, hubTicketCode) {
      await tick();
      const r = rows.find((x) => x.id === id && x.status === "pending");
      if (r) Object.assign(r, { status, hubTicketCode });
    },
  };
}
const mine = (store) => store.rows.filter((r) => !r.id.startsWith("mcpf_old_"));

let ids = 0;
const deps = (over = {}) => ({
  reporter,
  hub: { base: "https://hub.example.test/", key: HUB_KEY },
  store: fakeStore(),
  fetch: fakeHub().fetch,
  now: NOW,
  mcpVersion: "1.0.0",
  newId: () => `mcpf_test_${String(++ids).padStart(4, "0")}`,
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
  check(!JSON.stringify(b).includes("\u0000"), "no NUL leaves");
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

test('Idempotency: sha256(call_id or question | metric_id | person | Malaysia day)', async () => {
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const q = "What did we deliver this month?";
  check((await W.idempotencyKey(q, "Delivered_Total", "p1", NOW)) === sha(`what did we deliver this month?|delivered_total|p1|2026-12-16`), "the key is sha256(question|metric|person|day)");
  check((await W.idempotencyKey(q, null, "p1", NOW)) === sha(`what did we deliver this month?||p1|2026-12-16`), "no metric: an empty part");
  check((await W.idempotencyKey(q, "a", "p1", NOW)) !== (await W.idempotencyKey(q, "b", "p1", NOW)), "another metric, another key");
  check((await W.idempotencyKey(q, null, "p1", new Date("2026-12-16T17:00:00Z"))) === sha(`what did we deliver this month?||p1|2026-12-17`), "the day is Malaysia's (UTC+8)");
  check((await W.idempotencyKey(q, null, "p1", NOW)) !== (await W.idempotencyKey(q, null, "p2", NOW)), "another person, another key");

  const hub = fakeHub();
  const store = fakeStore();
  const d = deps({ fetch: hub.fetch, store });
  await W.reportWrongAnswer(d, { ...ARGS, call_id: "mcpl_abc123" });
  check(hub.calls[0].body.idempotency_key === sha(`mcpl_abc123|delivered_total|${reporter.id}|2026-12-16`), "with call_id the key uses the call id and the metric");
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
  const full = fakeStore(20);
  const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch, store: full }), ARGS);
  check(!o.ok && o.status === 429 && o.text.includes("20"), "the 21st report in 24 hours is refused");
  check(hub.calls.length === 0, "and never reaches the hub");
  check(mine(full).length === 1 && mine(full)[0].status === "refused", "the reserved row is marked refused, so it does not count");
  const ok = await W.reportWrongAnswer(deps({ fetch: fakeHub().fetch, store: fakeStore(19) }), ARGS);
  check(ok.ok, "the 20th is filed");
  check(W.WRONG_ANSWER.perDay === 20, "the limit is one constant");
});

test('Concurrency: never more than 20, with random ids and random delays (20 rounds)', async () => {
  const sleep = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 31)));
  for (let round = 0; round < 20; round++) {
    const hub = fakeHub((n) => ({ status: 201, body: { code: `HK-${1000 + n}`, status: "open" } }));
    const store = fakeStore(0, sleep);
    // Each request has its own start time (jittered) and a random id, as in production.
    const out = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        W.reportWrongAnswer(
          deps({ fetch: hub.fetch, store, now: new Date(NOW.getTime() + Math.floor(Math.random() * 30)), newId: () => `mcpf_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}` }),
          { ...ARGS, question: `ZZTEST round ${round} question ${i}` },
        ),
      ),
    );
    const filed = out.filter((o) => o.ok).length;
    check(filed <= 20, `round ${round}: never more than 20 filed (${filed})`);
    check(hub.calls.length === filed && hub.calls.length <= 20, `round ${round}: the hub is called at most 20 times (${hub.calls.length})`);
    check(store.rows.filter((r) => r.status === "pending").length === 0, `round ${round}: no row left pending`);
    check(out.every((o) => o.ok || o.status === 429), `round ${round}: every other call is refused with 429`);
  }
  // Made one after another, exactly 20 go through.
  const store = fakeStore();
  const seq = [];
  for (let i = 0; i < 25; i++) seq.push(await W.reportWrongAnswer(deps({ store }), { ...ARGS, question: `ZZTEST one by one ${i}` }));
  check(seq.filter((o) => o.ok).length === 20 && seq.slice(20).every((o) => o.status === 429), "one by one: 20 filed, then refused");
});

test('Failures do not lock a person out', async () => {
  // 19 filed + 5 hub_failed + 5 hub_rejected + 5 hub_not_configured: the 20th still goes.
  const store = fakeStore(19);
  for (const [status, n] of [["hub_failed", 5], ["hub_rejected", 5], ["hub_not_configured", 5], ["refused", 5]]) {
    for (let i = 0; i < n; i++) store.rows.push({ id: `mcpf_x_${status}_${i}`, staffId: reporter.id, status, hubTicketCode: null, idempotencyKey: `${status}${i}`, createdAt: NOW.toISOString() });
  }
  const o = await W.reportWrongAnswer(deps({ store }), ARGS);
  check(o.ok, "only pending and filed rows count toward the 20");
  // A pending row (a request cancelled between the hub call and finish) holds its place for 24 hours.
  const held = fakeStore(19);
  held.rows.push({ id: "mcpf_old_pending", staffId: reporter.id, status: "pending", hubTicketCode: null, idempotencyKey: "s", createdAt: new Date(NOW.getTime() - 23 * 3600_000).toISOString() });
  check((await W.reportWrongAnswer(deps({ store: held }), ARGS)).status === 429, "a pending row of 23 hours ago still holds its place");
  const old = fakeStore(19);
  old.rows.push({ id: "mcpf_old_pending", staffId: reporter.id, status: "pending", hubTicketCode: null, idempotencyKey: "s", createdAt: new Date(NOW.getTime() - 25 * 3600_000).toISOString() });
  check((await W.reportWrongAnswer(deps({ store: old }), ARGS)).ok, "after 24 hours it frees its place");
});

test('No hub key: a clear answer and a logged attempt, never silent', async () => {
  const hub = fakeHub();
  const store = fakeStore();
  const o = await W.reportWrongAnswer(deps({ hub: null, fetch: hub.fetch, store }), ARGS);
  check(!o.ok && o.status === 501, "not filed without the hub key");
  check(o.text.includes("IT must set the hub key"), "the answer says IT must set the hub key");
  check(store.rows.length === 1 && store.rows[0].status === "hub_not_configured", "the attempt is logged in mcp_feedback (not counted toward the 20)");
  check(hub.calls.length === 0, "nothing is sent");
  check(W.errorClassOf(o.status, o.ok, o.note) === "not_configured", "error_class not_configured");
});

test('Hub down: not filed, logged, "try again later"', async () => {
  for (const answer of [() => new Error("connect ECONNREFUSED"), () => ({ status: 500, body: { error: "boom" } }), () => ({ status: 503, body: {} }), () => ({ status: 429, body: { error: "Too many" } })]) {
    const store = fakeStore();
    const o = await W.reportWrongAnswer(deps({ fetch: fakeHub(answer).fetch, store }), ARGS);
    check(!o.ok && o.status === 502 && store.rows[0].status === "hub_failed", "a hub failure is reported and logged");
    check(/Try again/.test(o.text), "network, 5xx and 429 say try again later");
    check(!o.text.includes(HUB_KEY), "the hub key is never in the answer");
  }
  const missing = await W.reportWrongAnswer(deps(), { question: "x", mcp_value: "", staff_value: "3" });
  check(!missing.ok && missing.status === 400, "both numbers are required");
});

test('Hub 4xx: the hub\'s own message, no retry advice, no quota used', async () => {
  for (const [status, error] of [[400, "Title is required"], [401, "Invalid API key"], [413, "Upload is too large"], [422, "meta must be under 8 KB"]]) {
    const store = fakeStore();
    const o = await W.reportWrongAnswer(deps({ fetch: fakeHub(() => ({ status, body: { error } })).fetch, store }), ARGS);
    check(!o.ok && o.status === 422, `${status}: not filed`);
    check(o.text.includes(error), `${status}: the hub's message is shown (${o.text})`);
    check(!/try again/i.test(o.text), `${status}: no retry advice`);
    check(store.rows[0].status === "hub_rejected", `${status}: logged as hub_rejected`);
  }
  // 20 rejected reports do not use up the day.
  const store = fakeStore();
  const bad = fakeHub(() => ({ status: 400, body: { error: "bad" } }));
  for (let i = 0; i < 20; i++) await W.reportWrongAnswer(deps({ fetch: bad.fetch, store }), { ...ARGS, question: `ZZTEST q ${i}` });
  check((await W.reportWrongAnswer(deps({ store }), { ...ARGS, question: "ZZTEST q after" })).ok, "a 4xx does not count against the 20");
  // The hub's message is scrubbed and cleaned before it is shown.
  const leaky = await W.reportWrongAnswer(deps({ fetch: fakeHub(() => ({ status: 400, body: { error: `bad key ${HUB_KEY} for ali@example.test\u0000` } })).fetch }), ARGS);
  check(!leaky.text.includes(HUB_KEY) && !leaky.text.includes("ali@example.test") && !leaky.text.includes("\u0000"), "the hub message never echoes a key, email or NUL");
});

test('Text the hub accepts: no NUL or control characters, cut by code point', async () => {
  const hub = fakeHub();
  const nasty = { ...ARGS, question: "ZZTEST\u0000 why\u0007 is\u001b total\tlow?\uD800", mcp_value: "12\u0000", staff_value: "35", note: "row\u0000\u0008 3" };
  const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch }), nasty);
  check(o.ok, "filed");
  const sent = hub.calls[0].init.body;
  check(!/[\u0000-\u0008\u000B-\u001F\u007F]/.test(JSON.parse(sent).description), "no C0 control character in the description");
  check(!sent.includes("\\u0000") && !/\\ud[89ab]/i.test(sent), "no NUL and no lone surrogate in the JSON sent");
  check(W.cleanText("a\tb\nc\u0000d\u001fe") === "a\tb\ncde", "tab and newline stay, the rest go");
  // 299 ASCII + emoji at the cut: never half an emoji.
  const q = "a ".repeat(149) + "a" + "😀😀"; // 299 code points, then two emoji (a long run of letters would be scrubbed as a token)
  const cutQ = W.scrubSecrets(q);
  check(Array.from(cutQ).length === 300 && cutQ.endsWith("😀") && !/[\uD800-\uDBFF]$/.test(cutQ), "the question is cut at 300 code points, never through a surrogate pair");
  check(Array.from(W.redactQuestion("w ".repeat(149) + "x😀😀")).length <= 300 && !/[\uD800-\uDBFF]$/.test(W.redactQuestion("w ".repeat(149) + "x😀😀")), "redactQuestion too");
  const v = W.scrubValue("1".repeat(5) + " " + "%".repeat(200));
  check(Array.from(v).length <= 120, "a value is at most 120 code points");
  check(W.cut("ab😀c", 3) === "ab😀", "cut counts code points");
});

test('Redaction of phones, long numbers, passports, IC and emails (values, note, question)', async () => {
  for (const pii of ["0123456789", "+60 12-345 6789", "012-3456789", "1234567890", "A12345678", "900101-14-5678", "900101145678", "zz@example.test", "60123456789", "601234567890", "+60123456789", "12345678"]) {
    for (const f of [W.scrubSecrets, W.scrubValue, W.redactQuestion]) {
      const out = f(`ZZTEST ${pii} RM 1,234.50`);
      check(!out.includes(pii), `${f.name} drops ${pii} (${out})`);
    }
  }
  check(W.scrubSecrets("call +60 12-345 6789 now") === "call [phone] now", "a +60 phone becomes [phone]");
  check(W.scrubSecrets("acct 1234567890") === "acct [number]" && W.scrubSecrets("ref 12345678") === "ref [number]", "8+ plain digits become [number]");
  check(W.scrubSecrets("wa 60123456789") === "wa [phone]" && W.scrubSecrets("wa 601234567890") === "wa [phone]", "60 + 9-10 digits, no separator, is a phone");
  check(W.scrubSecrets("sold 1,234,567 units, 1234567 left") === "sold 1,234,567 units, 1234567 left", "comma-grouped amounts and 7-digit counts stay");
  check(W.scrubSecrets("passport A12345678") === "passport [id]", "a passport becomes [id]");
  check(W.scrubSecrets("on 2026-12-16 we sold 1,234,567 pcs") === "on 2026-12-16 we sold 1,234,567 pcs", "dates and comma-grouped amounts stay");
  // Values keep only number formatting.
  check(W.scrubValue("RM 1,234,567.89") === "RM 1,234,567.89", "an amount stays");
  check(W.scrubValue("-12.5%") === "-12.5%" && W.scrubValue("35 pcs") === "35 pcs" && W.scrubValue("3 days") === "3 days" && W.scrubValue("12kg") === "12kg" && W.scrubValue("$40") === "$40" && W.scrubValue("MYR 10") === "MYR 10" && W.scrubValue("4 hrs") === "4 hrs", "%, units and currencies stay");
  check(W.scrubValue("35 orders for Wong") === "35", "other words go");
  check(W.scrubValue("call 0123456789") === "[phone]", "a phone in a value becomes [phone]");
  // The values that reach the hub are scrubbed too.
  const hub = fakeHub();
  await W.reportWrongAnswer(deps({ fetch: hub.fetch }), { ...ARGS, mcp_value: "12 (0123456789)", staff_value: "35 A12345678", note: "ask +60 12-345 6789" });
  const sent = hub.calls[0].init.body;
  for (const pii of ["0123456789", "A12345678", "345 6789"]) check(!sent.includes(pii), `the hub never gets ${pii}`);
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
  check(W.questionOf({ query: "Wong 0129998888" }) === "Wong [phone]", "questionOf reads search's query");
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

test("a refused submission is written down with its reason, without values or personal data", () => {
  const say = (t) => [{ type: "text", text: t }];
  check(W.refusalNote("", true, say("FOAM must be completed first.")) === "FOAM must be completed first.", "the reason the person was told is kept");
  const n = W.refusalNote("", true, say("Price RM 1,234.50 is wrong, call 012-345 6789 or a@b.com"));
  check(!/1,234|6789|a@b/.test(n) && n.includes("is wrong"), "values, phone numbers and emails are taken out");
  check(W.refusalNote("", false, say("the answer")) === "", "an answer is never copied into the log");
  check(W.refusalNote("high", true, say("x")) === "high", "a note the tool set itself stays");
  check([...W.refusalNote("", true, say("word ".repeat(200)))].length <= 300, "capped");
  const mcp = readFileSync(new URL("../src/api/routes/mcp.ts", import.meta.url), "utf8");
  check(mcp.includes("note: refusalNote(note, result.isError, result.content)"), "every call logs it");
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
  check(/await runSelfApply\(db, "mcp", stmts\)/.test(store) && !/for \(const s of stmts\) await db\.prepare/.test(store), "the DDL goes through runSelfApply (catalog first), never a raw loop");
  check(/metricDefinition,\n/.test(mcp) && /export function metricDefinition/.test(mcp), "metricDefinition is wired in");
  check(store.includes("CREATE TABLE IF NOT EXISTS mcp_feedback"), "mcp_feedback self-applies");
  check(!/DELETE FROM mcp_calls/i.test(store), "the purge clears text, never deletes call rows");
  const tick = readFileSync(new URL("../src/api/routes/mcp-proactive.ts", import.meta.url), "utf8");
  check(tick.includes("purgeOldQuestions(db(c), QUESTION_RETENTION_DAYS)"), "the proactive tick clears old questions");
});

test("explain_error's no-match answer offers report_wrong_answer", () => {
  const miss = explainError({ text: "zq qz something nobody ever wrote" });
  check(!miss.matched && JSON.stringify(miss.value).includes("report_wrong_answer"), "offered");
});

test("a warm database runs no DDL; a cold one adds the columns", async () => {
  const S = await import("../src/api/lib/mcp-store.ts");
  const src = readFileSync(new URL("../src/api/lib/mcp-store.ts", import.meta.url), "utf8");
  const ensure = src.slice(src.indexOf("export function ensureMcpTables"), src.indexOf("export function _resetMcpStoreForTests"));
  const indexes = [...ensure.matchAll(/INDEX IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  const tables = [...ensure.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  const fake = (warm) => {
    const ran = [];
    const stmt = (sql, args = []) => ({
      bind: (...a) => stmt(sql, a),
      async all() {
        if (/information_schema\.columns/.test(sql)) {
          if (!warm) return { results: [] };
          return { results: args.flatMap((t) => ["id", "question_redacted", "metric_ids", "error_class", "client_version"].map((c) => ({ t, c, d: "text" }))) };
        }
        if (/pg_indexes/.test(sql)) return { results: warm ? indexes.map((i) => ({ i })) : [] };
        return { results: [] };
      },
      async run() {
        ran.push(sql);
        return {};
      },
    });
    return { ran, db: { prepare: (sql) => stmt(sql) } };
  };
  check(tables.includes("mcp_calls") && tables.includes("mcp_feedback") && indexes.includes("mcp_calls_question_idx"), "parsed the DDL");
  S._resetMcpStoreForTests();
  const warm = fake(true);
  await S.ensureMcpTables(warm.db);
  check(warm.ran.length === 0, `warm database: no ALTER or CREATE runs (${warm.ran.map((x) => x.slice(0, 40)).join(" | ")})`);
  S._resetMcpStoreForTests();
  const cold = fake(false);
  await S.ensureMcpTables(cold.db);
  check(cold.ran.some((x) => /ADD COLUMN IF NOT EXISTS question_redacted/.test(x)) && cold.ran.some((x) => /CREATE TABLE IF NOT EXISTS mcp_feedback/.test(x)), "cold database: the missing column and table are added");
  S._resetMcpStoreForTests();
});

test("the 180-day purge clears mcp_calls and mcp_feedback text, never deletes, reads only rows that still hold text", async () => {
  const S = await import("../src/api/lib/mcp-store.ts");
  const ran = [];
  const db = {
    prepare: (sql) => {
      const st = { args: [], bind: (...a) => ((st.args = a), st), async all() { ran.push({ sql, args: st.args }); return { results: /information_schema|pg_indexes/.test(sql) ? [] : [{ id: "x" }] }; }, async run() { ran.push({ sql, args: st.args }); return {}; }, async first() { return null; } };
      return st;
    },
  };
  S._resetMcpStoreForTests();
  const n = await S.purgeOldQuestions(db, 180, NOW.getTime());
  S._resetMcpStoreForTests();
  const ups = ran.filter((r) => /^UPDATE/.test(r.sql.trim()));
  check(n === 2 && ups.length === 2, "two bounded UPDATEs");
  check(/UPDATE mcp_calls SET question_redacted = NULL/.test(ups[0].sql) && /question_redacted IS NOT NULL AND created_at < \?/.test(ups[0].sql), "mcp_calls: only rows that still hold a question");
  check(/UPDATE mcp_feedback SET question_redacted = NULL, mcp_value = NULL, staff_value = NULL/.test(ups[1].sql) && /\(question_redacted IS NOT NULL OR mcp_value IS NOT NULL OR staff_value IS NOT NULL\) AND created_at < \?/.test(ups[1].sql), "mcp_feedback: question and both numbers, only rows that still hold one");
  check(ups.every((u) => /LIMIT \d+/.test(u.sql)), "each batch is bounded");
  check(ups.every((u) => u.args[0] === new Date(NOW.getTime() - 180 * 86_400_000).toISOString()), "cutoff is 180 days");
  check(!ran.some((r) => /DELETE/i.test(r.sql)), "nothing is deleted");
  const src = readFileSync(new URL("../src/api/lib/mcp-store.ts", import.meta.url), "utf8");
  check(src.includes("mcp_calls_question_idx ON mcp_calls (created_at) WHERE question_redacted IS NOT NULL") && src.includes("mcp_feedback_text_idx ON mcp_feedback (created_at) WHERE question_redacted IS NOT NULL OR mcp_value IS NOT NULL OR staff_value IS NOT NULL"), "partial indexes match the purge, so cleared rows are never rescanned");
});

test("metricDefinition: the glossary term or alias, else null", async () => {
  const src = readFileSync(new URL("../src/api/routes/mcp.ts", import.meta.url), "utf8");
  check(src.includes("GLOSSARY.find((g) => norm(g.term) === k"), "looks up the glossary");
  const { GLOSSARY } = await import("../src/api/lib/mcp-howto.ts");
  check(GLOSSARY.some((g) => g.term === "SO"), "the glossary has SO");
});
