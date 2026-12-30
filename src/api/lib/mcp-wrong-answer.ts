// ---------------------------------------------------------------------------
// report_wrong_answer (phase 2, item 2) and the redaction behind the new
// mcp_calls fields (question_redacted, metric_ids, error_class, client_version).
//
// A staff member who can see a number that disagrees with the AI's number files
// it here. It only files a ticket, so it is read tier with no confirm step:
//
//   tool -> this file -> hub POST /api/v1/sys/tickets (Hookka's existing
//           IT_HUB_API_KEY, X-Reporter-Id = the person) -> mcp_feedback row
//
// Who and when come from the session, never from the arguments. A repeat of the
// same report (same call or question, same person, same Malaysia day) returns
// the ticket already filed instead of a second one, here and at the hub
// (idempotency_key). At most PER_DAY reports a person a day. No hub key: a clear
// "IT must set the hub key" answer and a logged attempt, never a silent drop.
//
// Pure: no DB, no env, no network of its own. routes/mcp.ts passes the store, the
// hub settings and fetch; tests/mcp-wrong-answer.test.mjs passes fakes.
// ---------------------------------------------------------------------------

/** Ticket defaults (owner defaults 2026-12-16). One constant each so they are easy to change. */
export const WRONG_ANSWER = {
  system: "HK",
  systemName: "Hookka ERP",
  ticketType: "bug",
  ticketPriority: "medium",
  sourceKind: "mcp_error",
  /** Reports a person may file in 24 hours. */
  perDay: 20,
  /** The hub module the ticket is filed under. */
  module: "mcp",
} as const;

/** How long mcp_calls keeps question_redacted (days); the cron clears older ones. */
export const QUESTION_RETENTION_DAYS = 180;

const QUESTION_MAX = 300;
const VALUE_MAX = 120;
const NOTE_MAX = 1000;
const ID_MAX = 80;
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,80}$/;

const YEAR = /^(?:19|20)\d{2}$/;

/** Cut to `max` code points, never through a surrogate pair (the hub refuses a lone surrogate). */
export function cut(s: string, max: number): string {
  return s.length <= max ? s : Array.from(s).slice(0, max).join("");
}

/**
 * Text the hub's JSON parser and Postgres accept: NFKC, no NUL or other C0
 * control character (tab and newline stay), no DEL, no lone surrogate.
 */
export function cleanText(input: unknown): string {
  const s = typeof input === "string" || typeof input === "number" ? String(input) : "";
  return s
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .replace(/\p{Cs}/gu, "");
}

/**
 * Personal numbers and secrets out, in this order: bearer tokens and API keys,
 * JWTs, long opaque strings, emails, Malaysian IC numbers, card numbers,
 * Malaysian phone numbers (leading 0 or +60, spaces or dashes allowed),
 * passport numbers (a letter and 7-8 digits) and any run of 8+ digits that is
 * not grouped by commas (bank accounts). Amounts such as 1,234,567.89 and
 * dates stay.
 */
function scrubPersonal(input: unknown): string {
  return cleanText(input)
    .replace(/\bBearer\s+\S+/gi, "Bearer [token]")
    .replace(/\b(?:sk|pk|rk|hub|ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{6,}/gi, "[token]")
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]+)?/g, "[token]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, "[token]")
    // 60 + 9-10 digits before the IC rule: 601234567890 is a WhatsApp-style phone (an IC starting 60 is redacted either way).
    .replace(/(?<![\d,.+])\+?60\d{9,10}(?![\d,])/g, "[phone]")
    .replace(/(?<![\d,.])\d{6}-?\d{2}-?\d{4}(?![\d,])/g, "[ic]")
    .replace(/(?<![\d,.])\d{4}(?:[\s-]\d{4}){3}(?![\d,])/g, "[number]")
    .replace(/(?<![\d,.+])(?:\+\s?60[\s-]?|60[\s-]|0)\d{1,2}[\s-]?\d{3,4}[\s-]?\d{4}(?![\d,])/g, "[phone]")
    .replace(/\b[A-Za-z]\d{7,8}\b/g, "[id]")
    .replace(/(?<![\d,.])\d{8,}(?![\d,])/g, "[number]");
}

/** A question or note: personal numbers and secrets scrubbed, whitespace collapsed, at most `max` code points. */
export function scrubSecrets(input: unknown, max = QUESTION_MAX): string {
  return cut(scrubPersonal(input).replace(/\s+/g, " ").trim(), max);
}

const VALUE_WORD = /^(?:RM|MYR|\$|%|pcs|kg|m|days?|hrs?)$/i;
const VALUE_NUMBER = /^(?:RM|MYR|\$)?[-+]?\d[\d.,-]*%?(?:pcs|kg|m|days?|hrs?)?$/i;
const MARKER = /^\[(?:phone|number|id|ic|email|token)\]$/;

/**
 * A reported number (mcp_value / staff_value): personal numbers scrubbed as
 * above, then only number formatting is kept: digits with , . -, RM / MYR / $,
 * %, and the units pcs, kg, m, days, hrs. Any other word is dropped. At most
 * `max` code points.
 */
export function scrubValue(input: unknown, max = VALUE_MAX): string {
  const kept = scrubPersonal(input)
    .split(/\s+/)
    .filter((w) => w && (VALUE_NUMBER.test(w) || VALUE_WORD.test(w) || MARKER.test(w)));
  return cut(kept.join(" "), max);
}

/**
 * The question as mcp_calls keeps it: scrubbed of secrets AND of values (money,
 * counts, any number of 4+ digits except a year), so the log holds what was
 * asked, never what the answer was. At most 300 code points.
 */
export function redactQuestion(input: unknown): string {
  return cut(
    scrubSecrets(input, 2000)
      .replace(/(?:RM|MYR|USD|SGD|\$)\s?\d[\d,]*(?:\.\d+)?/gi, "[n]")
      .replace(/\d[\d,]*\.\d+|\d{1,3}(?:,\d{3})+|\d{4,}/g, (m) => (YEAR.test(m) ? m : "[n]")),
    QUESTION_MAX,
  );
}

/** The question-like argument of a tool call (question, query, text, term, thing, topic), redacted; "" when none. */
export function questionOf(args: Record<string, unknown>): string {
  for (const k of ["question", "query", "text", "term", "thing", "topic", "q"]) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return redactQuestion(v);
  }
  return "";
}

/**
 * Why a call was refused, for mcp_calls.note: the sentence the person was told,
 * with values and personal data taken out as in a question. A note the tool set
 * itself stays. Without this the log said only "failed", so nobody could find
 * out afterwards why a submission had not been taken (BUG-2026-12-29-185500).
 */
export function refusalNote(note: string, isError: boolean | undefined, content: readonly { type: string; text?: string }[]): string {
  if (note || !isError) return note;
  return redactQuestion(content.find((x) => x.type === "text" && x.text)?.text ?? "");
}

/** The kind of failure a call ended in, for mcp_calls.error_class; null when it answered. */
export function errorClassOf(status: number, ok: boolean, note = ""): string | null {
  if (note === "no-guide") return "no_guide";
  if (ok && status < 400) return null;
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "stale";
  if (status === 501) return "not_configured";
  if (status >= 500) return "tool_error";
  if (status >= 400) return "bad_request";
  return "error";
}

/** The MCP client's name/version as the request's User-Agent gives it: printable ASCII, at most 80 characters. */
export function clientVersionOf(userAgent: string | null | undefined): string | null {
  const v = (userAgent ?? "").replace(/[^\x20-\x7E]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return v || null;
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The Malaysia (UTC+8) calendar day of `now`, YYYY-MM-DD. */
export function myDay(now: Date): string {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

/** sha256(call_id or question | metric_id | person | Malaysia day): the same report twice a day is one ticket. */
export async function idempotencyKey(callIdOrQuestion: string, metricId: string | null, personId: string, now: Date): Promise<string> {
  const what = callIdOrQuestion.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return sha256Hex(`${what}|${(metricId ?? "").toLowerCase()}|${personId}|${myDay(now)}`);
}

/** The person filing, from the session. `reporterId` is what the hub keys "my requests" on in this system. */
export type Reporter = { id: string; reporterId: string; name: string; email: string; company: string; department?: string | null };
export type HubConfig = { base: string; key: string };
export type FeedbackRow = {
  id: string;
  callId: string | null;
  kind: "wrong_number";
  metricId: string | null;
  mcpValue: string;
  staffValue: string;
  staffId: string;
  idempotencyKey: string;
  hubTicketCode: string | null;
  status: FeedbackStatus;
  questionRedacted: string;
  /** ISO time the row was made. */
  createdAt: string;
};
/**
 * pending: reserved, hub call in flight. filed: the hub made (or returned) a ticket.
 * refused: over the daily limit. hub_not_configured: no key. hub_failed: network,
 * 5xx or 429, worth retrying. hub_rejected: the hub's 4xx, not worth retrying.
 * Only pending and filed rows of the last 24 hours count toward the limit.
 */
export type FeedbackStatus = "pending" | "filed" | "refused" | "hub_not_configured" | "hub_failed" | "hub_rejected";
export type FeedbackStore = {
  /** An earlier report with this key that reached the hub. */
  findFiled(key: string): Promise<{ hubTicketCode: string } | null>;
  /** Reserve a place: insert the row as pending BEFORE counting, so concurrent calls cannot all pass. */
  insertPending(row: FeedbackRow): Promise<void>;
  /**
   * ALL of this person's filed and pending rows of the last 24 hours, `row`
   * itself included. No ordering: every concurrent call counts every other
   * reserved row, so two calls can never each miss the other. The price is an
   * occasional extra refusal near the limit; the limit is never exceeded. A
   * pending row (a request cancelled between the hub call and finish) holds
   * its place for the full 24 hours.
   */
  countRecent(staffId: string, now: Date): Promise<number>;
  /** Set the outcome on a reserved row. */
  finish(id: string, status: Exclude<FeedbackStatus, "pending">, hubTicketCode: string | null): Promise<void>;
};
export type WrongAnswerDeps = {
  reporter: Reporter;
  hub: HubConfig | null;
  store: FeedbackStore;
  fetch: typeof fetch;
  now: Date;
  mcpVersion: string;
  newId: () => string;
  /** The metric's definition text, when this system has one for the id. */
  metricDefinition?: (id: string) => string | null;
};
export type WrongAnswerOutcome = {
  ok: boolean;
  status: number;
  text: string;
  structured?: Record<string, unknown>;
  /** mcp_calls fields: never a value, never the note. */
  note: string;
  target: string;
  questionRedacted: string;
  metricIds: string[] | null;
};

const str = (v: unknown, max: number): string => (typeof v === "string" || typeof v === "number" ? cut(cleanText(v).trim(), max) : "");
/** Header values the Workers runtime accepts: printable ASCII only. A name in another script goes in the body (reporter_name) instead. */
const headerValue = (v: string | null | undefined): string | null => {
  const t = (v ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  return t && /^[\x20-\x7E]+$/.test(t) ? t : null;
};

/** The hub request for one report: headers and JSON body. Exported for the smoke test. */
export function buildHubRequest(
  hub: HubConfig,
  reporter: Reporter,
  r: { question: string; callId: string | null; metricId: string | null; definition: string | null; mcpValue: string; staffValue: string; note: string; key: string; mcpVersion: string; at: string },
): { url: string; init: RequestInit & { headers: Record<string, string> } } {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${hub.key}`,
    "Content-Type": "application/json",
    "X-Reporter-Id": reporter.reporterId,
  };
  const person: [string, string | null | undefined][] = [
    ["X-Person-Name", reporter.name],
    ["X-Person-Email", reporter.email],
    ["X-Person-Company", reporter.company],
    ["X-Person-Department", reporter.department],
  ];
  for (const [h, v] of person) {
    const ok = headerValue(v);
    if (ok) headers[h] = ok;
  }
  const what = r.metricId ? `"${r.metricId}"` : "a number";
  const meta = {
    system: WRONG_ANSWER.system,
    question: r.question,
    call_id: r.callId,
    mcp_version: r.mcpVersion,
    metric_id: r.metricId,
    metric_definition: r.definition,
    mcp_value: r.mcpValue,
    staff_value: r.staffValue,
    staff_id: reporter.id,
    reported_at: r.at,
  };
  const description = [
    `A staff member says the AI Connector's answer is wrong in ${WRONG_ANSWER.systemName}.`,
    `Question: ${r.question}`,
    `AI's number: ${r.mcpValue}`,
    `Staff's number: ${r.staffValue}`,
    r.metricId ? `Metric: ${r.metricId}${r.definition ? ` (${r.definition})` : ""}` : "",
    r.callId ? `MCP call: ${r.callId}` : "",
    r.note ? `Note: ${r.note}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const body = {
    title: cut(`AI answer disagrees with staff: ${what} (${WRONG_ANSWER.systemName})`, 200),
    description: cut(description, 10_000),
    type: WRONG_ANSWER.ticketType,
    priority: WRONG_ANSWER.ticketPriority,
    module: WRONG_ANSWER.module,
    app_version: `mcp ${r.mcpVersion}`.slice(0, 60),
    reporter_name: cut(cleanText(reporter.name || reporter.email || reporter.reporterId), 120),
    ...(reporter.email ? { reporter_email: reporter.email } : {}),
    ...(reporter.department ? { reporter_department: reporter.department } : {}),
    source_kind: WRONG_ANSWER.sourceKind,
    idempotency_key: r.key,
    meta,
  };
  return { url: `${hub.base.replace(/\/+$/, "")}/api/v1/sys/tickets`, init: { method: "POST", headers, body: JSON.stringify(body) } };
}

export const WRONG_ANSWER_TOOL = {
  name: "report_wrong_answer",
  title: "Report a wrong AI answer to IT",
  description:
    `Use when a staff member says a number they can see in ${WRONG_ANSWER.systemName} disagrees with the number the AI gave. It files one IT Support ticket (type bug) with the question, the AI's number and the staff member's number, so IT can check the definition or fix the tool. It changes no business data and needs no confirmation; the reporter is the signed-in person. Pass call_id and metric_id when you know them. The same report twice in a day returns the ticket already filed. At most ${WRONG_ANSWER.perDay} reports a person a day.`,
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "The question the person asked, in their words" },
      call_id: { type: "string", description: "The id of the tool call that gave the number, if known" },
      metric_id: { type: "string", description: "The metric id from the answer's metrics[] (e.g. hookka.sales.orders_rm), or the figure name if there is none" },
      mcp_value: { type: "string", description: "The number the AI gave (numbers, RM, %, units only)" },
      staff_value: { type: "string", description: "The number the staff member sees in the app (numbers, RM, %, units only)" },
      note: { type: "string", description: "Where the staff member sees their number (page, filter, date range), optional" },
    },
    required: ["question", "mcp_value", "staff_value"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const fail = (status: number, text: string, note: string, questionRedacted = "", metricIds: string[] | null = null): WrongAnswerOutcome => ({
  ok: false,
  status,
  text,
  note,
  target: WRONG_ANSWER_TOOL.name,
  questionRedacted,
  metricIds,
});

/** Run report_wrong_answer for the signed-in person. Never throws on a hub failure. */
export async function reportWrongAnswer(deps: WrongAnswerDeps, args: Record<string, unknown>): Promise<WrongAnswerOutcome> {
  const question = scrubSecrets(args.question);
  const mcpValue = scrubValue(str(args.mcp_value, VALUE_MAX));
  const staffValue = scrubValue(str(args.staff_value, VALUE_MAX));
  const note = scrubSecrets(str(args.note, NOTE_MAX), NOTE_MAX);
  const rawCall = str(args.call_id, ID_MAX);
  const rawMetric = str(args.metric_id, ID_MAX);
  const callId = SAFE_ID.test(rawCall) ? rawCall : null;
  const metricId = SAFE_ID.test(rawMetric) ? rawMetric : null;
  const questionRedacted = redactQuestion(question);
  const metricIds = metricId ? [metricId] : null;
  if (!question || !mcpValue || !staffValue) {
    return fail(400, "Give the question, the AI's number (mcp_value) and the number the staff member sees (staff_value).", "missing fields", questionRedacted, metricIds);
  }

  const me = deps.reporter;
  const key = await idempotencyKey(callId ?? question, metricId, me.id, deps.now);
  const duplicate = (code: string): WrongAnswerOutcome => ({
    ok: true,
    status: 200,
    text: `Already reported today as IT ticket ${code}. Nothing new was filed.`,
    structured: { ticket: code, duplicate: true },
    note: "duplicate",
    target: `${WRONG_ANSWER_TOOL.name} ${code}`,
    questionRedacted,
    metricIds,
  });
  const earlier = await deps.store.findFiled(key);
  if (earlier) return duplicate(earlier.hubTicketCode);

  // Reserve first, count second (everything reserved, no ordering): two calls at
  // once each see the other's row, so the 20-a-day limit holds under concurrency.
  const row: FeedbackRow = {
    id: deps.newId(),
    callId,
    kind: "wrong_number",
    metricId,
    mcpValue,
    staffValue,
    staffId: me.id,
    idempotencyKey: key,
    hubTicketCode: null,
    status: "pending",
    questionRedacted,
    createdAt: deps.now.toISOString(),
  };
  await deps.store.insertPending(row);
  if ((await deps.store.countRecent(me.id, deps.now)) > WRONG_ANSWER.perDay) {
    await deps.store.finish(row.id, "refused", null);
    return fail(429, `You have filed ${WRONG_ANSWER.perDay} wrong-answer reports in the last 24 hours, the limit. Tell IT directly, or try again tomorrow.`, "rate limited", questionRedacted, metricIds);
  }

  if (!deps.hub) {
    await deps.store.finish(row.id, "hub_not_configured", null);
    return fail(
      501,
      `Not filed: IT must set the hub key (IT_HUB_API_KEY) for ${WRONG_ANSWER.systemName} before wrong-answer reports can reach IT Support. The attempt was logged. Until then, tell IT directly: the question, the AI's number (${mcpValue}) and the number you see (${staffValue}).`,
      "hub key missing",
      questionRedacted,
      metricIds,
    );
  }

  const definition = metricId ? (deps.metricDefinition?.(metricId) ?? null) : null;
  const req = buildHubRequest(deps.hub, me, { question, callId, metricId, definition, mcpValue, staffValue, note, key, mcpVersion: deps.mcpVersion, at: deps.now.toISOString() });
  let code = "";
  let hubStatus = 0;
  let hubError = "";
  try {
    const res = await deps.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(20_000) });
    hubStatus = res.status;
    const body = (await res.json().catch(() => null)) as { code?: unknown; error?: unknown } | null;
    if (res.ok && typeof body?.code === "string") code = cut(cleanText(body.code), 40);
    else if (typeof body?.error === "string") hubError = scrubSecrets(body.error, 200);
  } catch (e) {
    console.warn("[mcp] report_wrong_answer: hub unreachable:", scrubSecrets(e instanceof Error ? e.message : String(e), 200));
  }
  if (code) {
    await deps.store.finish(row.id, "filed", code);
    if (hubStatus === 200) return duplicate(code);
    return {
      ok: true,
      status: 200,
      text: `Filed as IT ticket ${code}. IT will check the number; the person can follow it under IT Support.`,
      structured: { ticket: code, duplicate: false },
      note: "filed",
      target: `${WRONG_ANSWER_TOOL.name} ${code}`,
      questionRedacted,
      metricIds,
    };
  }
  // A 4xx other than 429 is the hub refusing THIS report (bad field, bad key):
  // retrying the same thing will not help, and it does not use up the person's quota.
  if (hubStatus >= 400 && hubStatus < 500 && hubStatus !== 429) {
    await deps.store.finish(row.id, "hub_rejected", null);
    return fail(
      422,
      `IT Support refused the report${hubError ? `: ${hubError}` : ""}. It was not filed; tell IT directly instead of trying again.`,
      `hub rejected ${hubStatus}`,
      questionRedacted,
      metricIds,
    );
  }
  // Network error, 5xx, 429, or a 2xx without a ticket code: worth trying later.
  await deps.store.finish(row.id, "hub_failed", null);
  return fail(502, "IT Support could not be reached, so the report was not filed. Try again in a few minutes (the same report will not be filed twice).", `hub failed${hubStatus ? ` ${hubStatus}` : ""}`, questionRedacted, metricIds);
}
