// Store-review copy only (docs/STORE-REVIEW-COPY.md): answers for the screens
// whose real service the copy has no key for. Everything here is invented, is
// kept in the review schema only, and calls nothing outside the Worker. The one
// importer is review-app.ts, which only the review Worker runs.
import { getSql } from "./db-pg";
import { cookieValue } from "./review-route";

export type Row = Record<string, unknown>;
/**
 * One statement on the review login, whose search_path is the review schema.
 * The driver renames snake_case result columns (db-pg.ts), so select one-word names.
 */
export type Query = (text: string, params?: unknown[]) => Promise<Row[]>;
export type StandInUser = { id: string; email: string; role: string; displayName?: string };

export const queryOn = (connectionString: string): Query => async (text, params = []) => {
  const sql = getSql(connectionString);
  try {
    return (await sql.unsafe(text, params as never[])) as unknown as Row[];
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {});
  }
};

export const DEMO = "Demo answer: ";
const ORG = "hookka";
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const ok = (data: unknown, status = 200) => json({ success: true, data }, status);
const fail = (status: number, error: string) => json({ success: false, error }, status);
const textFile = (name: string) =>
  new Response("Demo file. The review copy keeps the name of an attachment, not its content.\n", {
    headers: { "content-type": "text/plain; charset=utf-8", "content-disposition": `inline; filename="${name.replace(/[^\w.-]+/g, "_")}.txt"` },
  });

const at = (days: number, hourMyt = 10, minute = 0): string => {
  const d = new Date(Date.now() + 8 * 3_600_000 + days * 86_400_000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hourMyt - 8, minute)).toISOString();
};
const series = (base: number, step: number) => Array.from({ length: 24 }, (_, i) => base + ((i * 7) % 11) * step);

// ---- which requests ------------------------------------------------------------------------------------------------

const HEALTH = "/api/admin/health/";
const HEALTH_LISTS = ["by-endpoint", "errors-by-endpoint", "long-tasks", "status-breakdown", "error-messages", "slow-sql", "fe-errors", "fe-perf", "fe-api", "fe-stuck"];

function healthAnswer(name: string): unknown {
  if (HEALTH_LISTS.includes(name)) return [];
  switch (name) {
    case "kpis": return { p50: 120, p75: 190, p95: 340, longTaskCount: 0, requestCount: 0, cacheHitRatio: 0.82, sparkline: series(40, 6), _mock: true, _source: "mock" };
    case "errors-hourly": return { fourXX: new Array<number>(24).fill(0), fiveXX: new Array<number>(24).fill(0) };
    case "daily-trend": return { p50: series(100, 4), p95: series(280, 9), errors: new Array<number>(24).fill(0) };
    case "key-probes": return { results: [], checkedAt: new Date().toISOString() };
    case "audit-feed": return [];
    case "security-events": return { recentEvents: [], failedLoginsByActor: [], failedLoginsByIp: [], passwordResetsByEmail: [], summary: { totalLogins: 0, totalFailures: 0, totalResets: 0, totalRoleChanges: 0 } };
    case "github-runs": return { configured: false, repo: "", runs: [] };
    case "scan-times": return { day: at(0).slice(0, 10), phones: [] };
    case "banner-waits": return null;
    case "slow-times": return { day: at(0).slice(0, 10), parts: [] };
    default: return undefined;
  }
}

/** The reads under /api/admin/health answered here (Change History opens two of them): exact GETs, nothing else under that path. */
export const isStandInRead = (method: string, path: string): boolean =>
  method === "GET" && path.startsWith(HEALTH) && healthAnswer(path.slice(HEALTH.length)) !== undefined;

// ---- kept state ----------------------------------------------------------------------------------------------------

async function loadKind<T>(q: Query, kind: string, seed: () => T[], idOf: (t: T) => string | number): Promise<T[]> {
  await q("CREATE TABLE IF NOT EXISTS review_stand_ins (kind text NOT NULL, id text NOT NULL, data text NOT NULL, PRIMARY KEY (kind, id))");
  // The "seeded" row keeps a list that was emptied by hand from coming back.
  const first = await q("INSERT INTO review_stand_ins (kind, id, data) VALUES ('seeded', $1, '1') ON CONFLICT DO NOTHING RETURNING id", [kind]);
  if (first.length) for (const item of seed()) await save(q, kind, idOf(item), item);
  const rows = await q("SELECT data FROM review_stand_ins WHERE kind = $1", [kind]);
  return rows.map((r) => JSON.parse(String(r.data)) as T);
}
const save = (q: Query, kind: string, id: string | number, value: unknown) =>
  q("INSERT INTO review_stand_ins (kind, id, data) VALUES ($1, $2, $3) ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data", [kind, String(id), JSON.stringify(value)]);
const drop = (q: Query, kind: string, id: string | number) => q("DELETE FROM review_stand_ins WHERE kind = $1 AND id = $2", [kind, String(id)]);
const nextId = (items: { id: number }[]) => items.reduce((m, i) => Math.max(m, i.id), 0) + 1;

const bodyOf = async (request: Request): Promise<Row> => ((await request.json().catch(() => ({}))) ?? {}) as Row;
const formOf = (request: Request): Promise<FormData | null> => request.formData().catch(() => null);
const str = (v: unknown, max = 4000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const filesIn = (form: FormData | null) => (form ? [...form.values()].filter((v): v is File => typeof v !== "string") : []);

// ---- meetings ------------------------------------------------------------------------------------------------------

type Room = Row & { id: number; name: string };
type Meeting = Row & { id: number; title: string; start: string; end: string; status: string; organizer: string; attendees: string[] };
type Kept = { meeting: Meeting; history: { at: string; who: string; text: string }[]; files: { id: number; file_name: string; size_bytes: number; mime_type: string }[] };
const ME = "demo-person-me";
const person = (key: string, name: string, department: string) => ({ key, name, email: `${key}@store-review.invalid`, company: "Demo factory", department });
const PEOPLE = [person("demo-person-1", "Aina Demo", "Sewing"), person("demo-person-2", "Boon Sample", "Foam"), person("demo-person-3", "Devi Placeholder", "Office")];
const room = (id: number, name: string, seats: number, color: string): Room => ({
  id, name, location: "Demo factory", address: "1 Example Road", floor: "Ground", seats, equipment: ["Screen"], open_days: [1, 2, 3, 4, 5, 6],
  open_from: 8, open_to: 19, color, buffer_min: 0, max_hours: 0, advance_days: 0, active: true, closures: [],
});
const ROOMS = () => [room(1, "Demo Meeting Room", 8, "#0E7C86"), room(2, "Sample Showroom Table", 4, "#9C6F1E")];
const meeting = (id: number, title: string, days: number, hour: number, roomId: number): Kept => ({
  meeting: {
    id, title, start: at(days, hour), end: at(days, hour + 1), roomId, organizer: ME, bookedBy: ME, attendees: ["demo-person-1", "demo-person-2"],
    notes: "Invented meeting for app review.", video: { type: "none", url: "" }, reminders: [], status: "scheduled", startedAt: null, endedAt: null,
    seriesId: null, createdIn: "hookka", linkId: null, guest: null,
  },
  history: [{ at: at(-1), who: ME, text: "booked this meeting (demo)" }],
  files: [],
});
const MEETINGS = () => [meeting(1, "Demo production catch-up", 0, 15, 1), meeting(2, "Sample delivery review", 1, 10, 2), meeting(3, "Example weekly round", 3, 11, 1)];

const meetingFields = (b: Row) => ({
  title: str(b.title, 200) || "(No title)", start: str(b.start), end: str(b.end), roomId: typeof b.roomId === "number" ? b.roomId : null,
  organizer: str(b.organizer) || ME, attendees: list(b.attendees), notes: str(b.notes),
  video: { type: str(b.videoType) || "none", url: str(b.videoUrl) }, reminders: Array.isArray(b.reminders) ? b.reminders : [], guestEmails: list(b.guestEmails),
});
const roomFields = (b: Row) => ({
  name: str(b.name, 100) || "Demo room", location: str(b.location), address: str(b.address), floor: str(b.floor), seats: Number(b.seats) || 1,
  equipment: list(b.equipment), open_days: Array.isArray(b.days) ? b.days : [1, 2, 3, 4, 5], open_from: Number(b.openFrom) || 9, open_to: Number(b.openTo) || 18,
  color: str(b.color) || "#0E7C86", buffer_min: Number(b.bufferMin) || 0, max_hours: Number(b.maxHours) || 0, advance_days: Number(b.advanceDays) || 0,
  active: b.active !== false, closures: Array.isArray(b.closures) ? b.closures : [],
});

async function meetings(request: Request, path: string, user: StandInUser, q: Query, canManage: boolean): Promise<Response> {
  const method = request.method;
  const rest = path.slice("/api/meetings/".length);
  const rooms = () => loadKind<Room>(q, "room", ROOMS, (r) => r.id);
  const all = () => loadKind<Kept>(q, "meeting", MEETINGS, (k) => k.meeting.id);
  const sorted = async () => (await all()).map((k) => k.meeting).sort((a, b) => a.start.localeCompare(b.start));
  const note = (k: Kept, text: string) => k.history.push({ at: new Date().toISOString(), who: ME, text: `${text} (demo)` });

  if (method === "GET") {
    if (rest === "status") return json({ connected: true });
    if (rest === "bootstrap") {
      const me = { ...person(ME, user.displayName || "Store Reviewer", "Office"), email: user.email };
      return json({ me: ME, canManage, rooms: await rooms(), people: [me, ...PEOPLE], unread: 0, meetConnected: false });
    }
    if (rest === "calendar") {
      const u = new URL(request.url);
      const from = Date.parse(u.searchParams.get("from") ?? "") || 0;
      const to = Date.parse(u.searchParams.get("to") ?? "") || Number.MAX_SAFE_INTEGER;
      return json({ meetings: (await sorted()).filter((m) => Date.parse(m.end) >= from && Date.parse(m.start) <= to) });
    }
    if (rest === "mine") return json({ meetings: await sorted(), notifications: [] });
    if (rest === "unread-count") return json({ count: 0 });
    if (rest === "log") return json({ log: (await all()).flatMap((k) => k.history) });
    if (rest === "links") return json({ links: await loadKind<Row & { id: number }>(q, "link", () => [], (l) => l.id) });
  }
  if (method === "POST" && rest === "notifications/read") return json({ ok: true });
  // A link that opens nothing: no video service is connected to the copy.
  if (method === "POST" && rest === "meet-link") return json({ url: "https://demo.invalid/meeting" });

  if (rest === "rooms" && method === "POST") {
    const r: Room = { id: nextId(await rooms()), ...roomFields(await bodyOf(request)) };
    await save(q, "room", r.id, r);
    return json(r, 201);
  }
  const roomId = /^rooms\/(\d+)$/.exec(rest)?.[1];
  if (roomId && method === "PATCH") {
    const old = (await rooms()).find((r) => r.id === Number(roomId));
    if (!old) return fail(404, "Room not found.");
    const r: Room = { id: old.id, ...roomFields(await bodyOf(request)) };
    await save(q, "room", r.id, r);
    return json(r);
  }

  if (rest === "links" && method === "POST") {
    const b = await bodyOf(request);
    const id = nextId(await loadKind<Row & { id: number }>(q, "link", () => [], (l) => l.id));
    const link = {
      id, code: `DEMO${id}`, name: str(b.name, 100) || "Demo guest link", rooms: [], length: 30, days: [1, 2, 3, 4, 5], from: 9, to: 18,
      until: str(b.until) || null, hosts: list(b.hosts), createdIn: "hookka", active: true, createdBy: ME, booked: 0, audience: str(b.audience) || "anyone",
    };
    await save(q, "link", id, link);
    return json(link, 201);
  }
  const linkId = /^links\/(\d+)$/.exec(rest)?.[1];
  if (linkId && method === "PATCH") {
    const link = (await loadKind<Row & { id: number }>(q, "link", () => [], (l) => l.id)).find((l) => l.id === Number(linkId));
    if (!link) return fail(404, "Link not found.");
    const next = { ...link, active: (await bodyOf(request)).active === true };
    await save(q, "link", next.id, next);
    return json(next);
  }

  if (rest === "meetings" && method === "POST") {
    const f = meetingFields(await bodyOf(request));
    if (!Date.parse(f.start) || !Date.parse(f.end)) return fail(400, "A start and an end time are needed.");
    const id = nextId((await all()).map((k) => k.meeting));
    const kept: Kept = { ...meeting(id, f.title, 1, 10, 1), history: [] };
    Object.assign(kept.meeting, f);
    note(kept, "booked this meeting");
    await save(q, "meeting", id, kept);
    return json({ ids: [id], created: 1, skipped: 0 }, 201);
  }
  const m = /^meetings\/(\d+)(?:\/(start|end|cancel|files)(?:\/(\d+))?)?$/.exec(rest);
  if (!m) return fail(404, "This is not part of the review copy.");
  const kept = (await all()).find((k) => k.meeting.id === Number(m[1]));
  if (!kept) return fail(404, "Meeting not found.");
  const [, , act, fileId] = m;
  if (!act && method === "GET") return json(kept);
  if (!act && method === "PATCH") {
    Object.assign(kept.meeting, meetingFields(await bodyOf(request)));
    note(kept, "changed this meeting");
  } else if (act === "cancel" && method === "POST") {
    await drop(q, "meeting", kept.meeting.id);
    return json({ ok: true });
  } else if (act === "start" && method === "POST") {
    Object.assign(kept.meeting, { status: "live", startedAt: new Date().toISOString() });
    note(kept, "started this meeting");
  } else if (act === "end" && method === "POST") {
    Object.assign(kept.meeting, { status: "ended", endedAt: new Date().toISOString() });
    note(kept, "ended this meeting");
  } else if (act === "files" && method === "POST") {
    for (const file of filesIn(await formOf(request))) {
      kept.files.push({ id: nextId(kept.files), file_name: file.name.slice(0, 200), size_bytes: file.size, mime_type: "text/plain" });
    }
  } else if (act === "files" && fileId && method === "GET") {
    const file = kept.files.find((f) => f.id === Number(fileId));
    return file ? textFile(file.file_name) : fail(404, "File not found.");
  } else {
    return fail(404, "This is not part of the review copy.");
  }
  await save(q, "meeting", kept.meeting.id, kept);
  return json({ changed: 1, skipped: 0, ok: true });
}

// ---- IT Support ----------------------------------------------------------------------------------------------------

type Attachment = { id: number; filename: string; mime: string; size: number };
type TicketEvent = { id: number; kind: string; author_kind: string; author_name: string; body: string; from_value: string | null; to_value: string | null; created_at: string; attachments: Attachment[] };
type Ticket = { ticket: Row & { code: string; title: string; status: string; updated_at: string }; events: TicketEvent[] };
const event = (id: number, kind: string, author_kind: string, author_name: string, body: string, created_at: string, attachments: Attachment[] = []): TicketEvent => ({
  id, kind, author_kind, author_name, body, from_value: null, to_value: null, created_at, attachments,
});
const ticket = (code: string, type: string, priority: string, status: string, title: string, description: string): Ticket => ({
  ticket: { code, type, priority, status, title, description, assignee_name: "Demo Developer", created_at: at(-2), updated_at: at(-1) },
  events: [event(1, "created", "reporter", "Store Reviewer", "", at(-2)), event(2, "comment", "developer", "Demo Developer", "Invented reply for app review.", at(-1))],
});
const TICKETS = () => [
  ticket("DEMO-1", "bug", "medium", "in_progress", "Sample: a label prints off centre", "Invented ticket for app review."),
  ticket("DEMO-2", "request", "low", "resolved", "Sample: add a column to a list", "Invented ticket for app review."),
];

async function itSupport(request: Request, path: string, user: StandInUser, q: Query): Promise<Response> {
  const method = request.method;
  const rest = path.slice("/api/it-support/".length);
  const all = () => loadKind<Ticket>(q, "ticket", TICKETS, (t) => t.ticket.code);
  const reporter = user.displayName || "Store Reviewer";
  let fileNo = Date.now() % 1_000_000_000;
  const attach = (form: FormData | null): Attachment[] => filesIn(form).map((f) => ({ id: (fileNo += 1), filename: f.name.slice(0, 200), mime: "text/plain", size: f.size }));

  if (method === "GET" && rest === "unread-count") return ok({ unread: 0 });
  if (method === "GET" && rest === "tickets") {
    const rows = (await all()).map((t) => ({ ...t.ticket, description: undefined, unread: false }));
    return ok({ tickets: rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at)) });
  }
  const fileId = /^attachments\/(\d+)$/.exec(rest)?.[1];
  if (method === "GET" && fileId) {
    const file = (await all()).flatMap((t) => t.events.flatMap((e) => e.attachments)).find((a) => a.id === Number(fileId));
    return file ? textFile(file.filename) : fail(404, "File not found.");
  }
  if (method === "POST" && rest === "tickets") {
    const form = await formOf(request);
    const title = str(form?.get("title"), 200);
    if (!title) return fail(400, "A title is needed.");
    const tickets = await all();
    const code = `DEMO-${tickets.reduce((n, t) => Math.max(n, Number(t.ticket.code.split("-")[1]) || 0), 0) + 1}`;
    const made = ticket(code, str(form?.get("type"), 20) || "bug", str(form?.get("priority"), 20) || "medium", "open", title, str(form?.get("description")));
    Object.assign(made.ticket, { assignee_name: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    made.events = [event(1, "created", "reporter", reporter, "", new Date().toISOString(), attach(form))];
    await save(q, "ticket", code, made);
    return ok({ code }, 201);
  }
  const m = /^tickets\/([A-Z0-9]{2,6}-\d{1,8})(?:\/(replies|confirm))?$/.exec(rest);
  if (!m) return fail(404, "This is not part of the review copy.");
  const found = (await all()).find((t) => t.ticket.code === m[1]);
  if (!found) return fail(404, "Ticket not found.");
  if (method === "GET" && !m[2]) return ok(found);
  if (method !== "POST" || !m[2]) return fail(404, "This is not part of the review copy.");
  const now = new Date().toISOString();
  if (m[2] === "replies") {
    const form = await formOf(request);
    const body = str(form?.get("body"));
    const files = attach(form);
    if (!body && !files.length) return fail(400, "Write a reply first.");
    found.events.push(event(found.events.length + 1, "comment", "reporter", reporter, body, now, files));
  } else {
    found.ticket.status = "closed";
    found.events.push(event(found.events.length + 1, "status", "reporter", reporter, "", now));
  }
  found.ticket.updated_at = now;
  await save(q, "ticket", found.ticket.code, found);
  return ok({ code: found.ticket.code });
}

// ---- Mail Center: invented inbox, and sends that are only recorded -------------------------------------------------

const newId = (kind: string) => `demo-${kind}-${crypto.randomUUID().slice(0, 12)}`;
const THREADS = [
  ["1", "Sample enquiry about a sofa set", "Example Buyer", "buyer@store-review.invalid", "Hello, can you tell me the lead time for a three-seater? This is an invented message."],
  ["2", "Demo delivery date question", "Sample Living Gallery", "orders@store-review.invalid", "Could the demo delivery come on a weekday morning? This is an invented message."],
  ["3", "Example supplier price list", "Demo Fabric Trading", "sales@store-review.invalid", "Our invented price list is ready. This is an invented message."],
];

async function addMessage(q: Query, m: { id: string; thread: string; direction: "inbound" | "outbound"; from: string; fromName: string; to: string[]; cc: string[]; bcc?: string[]; subject: string; text: string; time: string; userId: string | null }) {
  const out = m.direction === "outbound";
  await q(
    `INSERT INTO email_messages (id, org_id, thread_id, direction, message_id, from_address, from_name, to_addresses, cc_addresses, subject, text_body, sent_at, received_at, sent_by_user_id, created_at, bcc_addresses)
     VALUES ($1, $2, $3, $4, $1, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) ON CONFLICT (id) DO NOTHING`,
    [m.id, ORG, m.thread, m.direction, m.from, m.fromName, JSON.stringify(m.to), JSON.stringify(m.cc), m.subject, m.text, out ? m.time : null, out ? null : m.time, m.userId, m.time, JSON.stringify(m.bcc ?? [])],
  );
}
async function addThread(q: Query, t: { id: string; mailbox: string; subject: string; email: string; name: string; direction: "inbound" | "outbound"; text: string; time: string; unread: number }) {
  await q(
    `INSERT INTO email_threads (id, org_id, mailbox_address, subject, counterparty_email, counterparty_name, status, last_message_at, last_direction, last_snippet, message_count, unread, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $9, 1, $10, $7) ON CONFLICT (id) DO NOTHING`,
    [t.id, ORG, t.mailbox, t.subject, t.email, t.name, t.time, t.direction, t.text.slice(0, 160), t.unread],
  );
}

/** Invented mail for the reviewer's own mailbox, written once, before the app's own inbox reads it. */
async function seedMail(q: Query, mailbox: string) {
  const first = await q("SELECT id FROM email_threads WHERE id = 'demo-thread-1'");
  if (first.length) return;
  for (const [i, [n, subject, name, email, text]] of THREADS.entries()) {
    const time = at(-i, 9);
    await addThread(q, { id: `demo-thread-${n}`, mailbox, subject: subject!, email: email!, name: name!, direction: "inbound", text: text!, time, unread: i === 0 ? 1 : 0 });
    await addMessage(q, { id: `demo-mail-${n}`, thread: `demo-thread-${n}`, direction: "inbound", from: email!, fromName: name!, to: [mailbox], cc: [], subject: subject!, text: text!, time, userId: null });
  }
}

const mailFail = (status: number, error: string) => json({ error }, status);
/** As the app does, a sent message keeps the names of its files; the copy drops their content. */
async function keepFileNames(q: Query, messageId: string, files: unknown, time: string) {
  for (const [i, file] of (Array.isArray(files) ? files : []).slice(0, 10).entries()) {
    const { filename, contentBase64 } = (file ?? {}) as Row;
    const name = str(filename, 200);
    if (!name) continue;
    const size = typeof contentBase64 === "string" ? Math.floor((contentBase64.replace(/=+$/, "").length * 3) / 4) : 0;
    // The thread view lists only rows with a storage path; nothing is stored under this one.
    await q(
      `INSERT INTO email_attachments (id, org_id, message_id, filename, content_type, size_bytes, storage_path, created_at)
       VALUES ($1, $2, $3, $4, 'application/octet-stream', $5, $6, $7)`,
      [`${messageId}-${i + 1}`, ORG, messageId, name, size, `not-kept/${messageId}/${i + 1}`, time],
    );
  }
}

const addresses = (v: unknown) => (typeof v === "string" ? v.split(/[,;]/) : list(v)).map((a) => a.trim()).filter((a) => a.includes("@")).slice(0, 50);

async function sendMail(request: Request, path: string, user: StandInUser, q: Query, mailboxes: string[]): Promise<Response> {
  const b = await bodyOf(request);
  const text = str(b.text, 100_000);
  const time = new Date().toISOString();
  const from = str(b.fromAddress).toLowerCase() || mailboxes[0] || "";
  if (!mailboxes.includes(from)) return mailFail(403, "You cannot send from that address.");
  const threadId = /^\/api\/mail-center\/threads\/([^/]+)\/reply$/.exec(path)?.[1];
  const fromName = user.displayName || "Store Reviewer";
  const messageId = newId("mail");
  if (!threadId) {
    const to = addresses(b.to);
    const subject = str(b.subject, 300);
    if (!to.length || !text) return mailFail(400, "Who it goes to and a message are needed.");
    const thread = newId("thread");
    await addThread(q, { id: thread, mailbox: from, subject, email: to[0]!, name: to[0]!, direction: "outbound", text, time, unread: 0 });
    await addMessage(q, { id: messageId, thread, direction: "outbound", from, fromName, to, cc: addresses(b.cc), bcc: addresses(b.bcc), subject, text, time, userId: user.id });
    await keepFileNames(q, messageId, b.attachments, time);
    return json({ ok: true, threadId: thread, messageId, queued: false }, 201);
  }
  if (!text) return mailFail(400, "reply body is empty");
  const [thread] = await q("SELECT mailbox_address AS box, subject, counterparty_email AS email FROM email_threads WHERE id = $1 AND org_id = $2", [decodeURIComponent(threadId), ORG]);
  if (!thread || !mailboxes.includes(String(thread.box).toLowerCase())) return mailFail(404, "Thread not found");
  const to = addresses(b.to).length ? addresses(b.to) : [String(thread.email)];
  const cc = addresses(b.cc);
  await addMessage(q, { id: messageId, thread: decodeURIComponent(threadId), direction: "outbound", from, fromName, to, cc, bcc: addresses(b.bcc), subject: `Re: ${String(thread.subject)}`, text, time, userId: user.id });
  await keepFileNames(q, messageId, b.attachments, time);
  await q("UPDATE email_threads SET last_message_at = $1, last_direction = 'outbound', last_snippet = $2, message_count = message_count + 1, unread = 0 WHERE id = $3", [time, text.slice(0, 160), decodeURIComponent(threadId)]);
  return json({ ok: true, messageId, to, cc, queued: false });
}

// ---- document reading: the same invented document whatever file is sent ----------------------------------------------

async function demoOrder(q: Query) {
  const [c] = await q("SELECT code, name FROM customers WHERE id = 'rv-cust-1'");
  const [p] = await q("SELECT code, name FROM products WHERE id = 'rv-prod-3'");
  return {
    customerPO: "DEMO-PO-1001",
    customerName: String(c?.name ?? "Sample Living Gallery"),
    customerCode: String(c?.code ?? "DEMO-C1"),
    customerId: c ? "rv-cust-1" : null,
    deliveryDate: at(21).slice(0, 10),
    items: [{ category: "BEDFRAME", fabricCode: "DEMO-FAB-01", productCode: String(p?.code ?? ""), productName: String(p?.name ?? "Demo product"), description: `${DEMO}invented line`, quantity: 1, unitPrice: 100, unitPriceSen: 10_000, basePriceSen: 10_000, specialNotes: `${DEMO}the file was not read` }],
  };
}
const demoSupplierDoc = () => ({
  supplierName: "Demo Fabric Trading", docType: "INVOICE", docNo: "DEMO-INV-1001", deliveryOrderNo: "DEMO-DO-1001", docDate: at(-1).slice(0, 10), currency: "MYR",
  lines: [{ supplierCode: "DEMO-FAB", description: `${DEMO}invented line, the file was not read`, qty: 10, uom: "MTR", unitPrice: 10, amount: 100 }],
  subtotal: 100, tax: 0, total: 100,
});
function demoBill() {
  const doc = { partyName: "Demo Fabric Trading", docType: "INVOICE", docNo: "DEMO-INV-1001", docDate: at(-1).slice(0, 10), lines: [{ description: `${DEMO}invented line, the file was not read`, amountSen: 10_000 }], subtotalSen: 10_000, taxSen: 0, totalSen: 10_000 };
  return { ...doc, extraDocs: 0, docs: [doc] };
}
const demoPettyCash = () => ({ openingSen: 50_000, rows: [{ date: at(-1).slice(0, 10), payee: "Demo Shop", name: `${DEMO}invented row`, inSen: 0, outSen: 1_200, balanceSen: 48_800 }] });

async function readQueued(batch: string, q: Query): Promise<Response> {
  const [next] = await q("SELECT id, kind FROM scan_queue WHERE batch_id = $1 AND status = 'queued' AND (org_id = $2 OR org_id IS NULL) ORDER BY id LIMIT 1", [batch, ORG]);
  if (next) {
    const raw = next.kind === "supplier" ? { docs: [demoSupplierDoc()] } : { pos: [await demoOrder(q)] };
    await q("UPDATE scan_queue SET status = 'done', raw_json = $1::text::jsonb, completed_at = $2, error = NULL WHERE id = $3", [JSON.stringify(raw), new Date().toISOString(), next.id]);
  }
  const left = await q("SELECT id FROM scan_queue WHERE batch_id = $1 AND status = 'queued' AND (org_id = $2 OR org_id IS NULL) LIMIT 1", [batch, ORG]);
  return ok({ processed: next ? next.id : null, drained: !left.length, busy: false });
}

// ---- AI approvals and the AI Connector page -------------------------------------------------------------------------

type Approval = Row & { id: string; state: string; waitingSince: string };
const approval = (n: number, tier: string, module: string, title: string, line: string): Approval => ({
  id: `demo-approval-${n}`, state: "waiting", tier, module, title: `Demo: ${title}`, lines: [line], pairs: [], notes: ["Invented for app review. Approving it changes nothing."],
  calls: [], sent: [], waitingSince: at(0, 9), expiresAt: at(30), result: "",
});
const APPROVALS = () => [
  approval(1, "normal", "sales", "move a sample delivery date", "Delivery date of a sample order: one week later."),
  approval(2, "high", "procurement", "approve a sample purchase order", "A sample purchase order with one invented line."),
];
const approvals = (q: Query) => loadKind<Approval>(q, "approval", APPROVALS, (a) => a.id);
const DECIDED: Record<string, string> = { approve: "Demo: recorded as approved in this review copy. Nothing was changed.", reject: "Demo: recorded as rejected in this review copy. Nothing was changed." };

async function decide(q: Query, id: string, action: "approve" | "reject") {
  const found = (await approvals(q)).find((a) => a.id === id);
  if (!found || found.state !== "waiting") return { id, ok: false, status: found ? 409 : 404, message: found ? "Already decided." : "Approval not found." };
  await save(q, "approval", id, { ...found, state: action === "approve" ? "approved" : "rejected", result: DECIDED[action] });
  return { id, ok: true, status: 200, message: DECIDED[action]! };
}

export const DEMO_CONNECTOR_URL = "Demo only: AI apps cannot connect to the review copy.";
const DEMO_TOKEN = "demo-connection-1";

// ---- translation ---------------------------------------------------------------------------------------------------

/** After the app saved an announcement: its translations, which the copy has no translator for. */
async function translate(q: Query, response: Response): Promise<Response> {
  if (!response.ok) return response;
  const saved = (await response.clone().json().catch(() => null)) as { data?: { id?: string; title?: string; body?: string } } | null;
  const a = saved?.data;
  if (!a?.id) return response;
  const label = (l: string) => ({ title: `(Demo ${l} translation) ${a.title ?? ""}`, body: `(Demo ${l} translation) ${a.body ?? ""}` });
  await q("UPDATE announcements SET translations = $1::text::jsonb WHERE id = $2", [JSON.stringify({ en: label("English"), ms: label("Malay"), zh: label("Chinese"), my: label("Burmese") }), a.id]);
  return response;
}

// ---- the door ------------------------------------------------------------------------------------------------------

type Ctx = { user: StandInUser; q: Query; app: (path?: string) => Promise<Response>; can: (need: string) => boolean };
type Handler = (request: Request, path: string, ctx: Ctx) => Promise<Response>;

async function mailboxesOf(ctx: Ctx): Promise<string[]> {
  const res = await ctx.app("/api/mail-center/visibility");
  const v = (await res.json().catch(() => null)) as { sendable?: { address?: string }[]; data?: { sendable?: { address?: string }[] } } | null;
  return (v?.sendable ?? v?.data?.sendable ?? []).flatMap((s) => (s.address ? [s.address.toLowerCase()] : []));
}

/**
 * What the real route asks of the caller (requirePermission in routes/), for
 * the stand-ins that answer instead of it. tests/review-stand-ins.test.mjs
 * holds each line to the route's own source. A screen the app answers itself
 * needs no line.
 */
export const NEEDS: readonly { method: string; path: RegExp; need: string }[] = [
  { method: "POST", path: /^\/api\/mail-center\/compose$/, need: "mail-center:create" },
  { method: "POST", path: /^\/api\/mail-center\/threads\/[^/]+\/reply$/, need: "mail-center:create" },
  { method: "POST", path: /^\/api\/scan-po\/extract$/, need: "purchase-orders:create" },
  { method: "POST", path: /^\/api\/scan-po\/samples\/demo-sample-1\/confirm$/, need: "purchase-orders:create" },
  { method: "POST", path: /^\/api\/scan-supplier\/extract$/, need: "purchase-orders:create" },
  { method: "POST", path: /^\/api\/scan-supplier\/samples\/demo-sample-1\/confirm$/, need: "purchase-orders:create" },
  { method: "POST", path: /^\/api\/scan-queue\/batch\/[^/]+\/work$/, need: "purchase-orders:create" },
  { method: "POST", path: /^\/api\/scan-finance\/extract$/, need: "accounting:create" },
  { method: "POST", path: /^\/api\/scan-finance\/petty-cash-listing$/, need: "accounting:create" },
  { method: "POST", path: /^\/api\/meetings\/rooms$/, need: "meeting-rooms:update" },
  { method: "PATCH", path: /^\/api\/meetings\/rooms\/\d+$/, need: "meeting-rooms:update" },
  { method: "GET", path: /^\/api\/meetings\/log$/, need: "meeting-rooms:update" },
];
/** Asked for inside an answer rather than at the door: the meetings page's own Manage switch. */
const ALSO_ASKED: Record<string, string> = { "/api/meetings/bootstrap": "meeting-rooms:update" };

/** The rights rule of lib/rbac.ts over the list /api/auth/me/permissions gives. */
function holds(held: Set<string>, need: string): boolean {
  const [resource, action] = need.split(":");
  return [need, `${resource}:*`, `*:${action}`, "*:*", "*"].some((p) => held.has(p));
}

/** Who answers: null leaves the request to the app. Every entry is an exact method and path. */
function handlerFor(method: string, path: string): Handler | null {
  const write = method !== "GET" && method !== "HEAD";
  if (isStandInRead(method, path)) {
    return async (_r, p, { user }) => (user.role === "SUPER_ADMIN" ? ok(healthAnswer(p.slice(HEALTH.length))) : fail(403, "Super Admin only."));
  }
  if (path.startsWith("/api/meetings/")) return (r, p, { user, q, can }) => meetings(r, p, user, q, can("meeting-rooms:update"));
  if (path.startsWith("/api/it-support/")) return (r, p, { user, q }) => itSupport(r, p, user, q);
  if (method === "GET" && ["/api/mail-center/visibility", "/api/mail-center/threads", "/api/mail-center/addresses"].includes(path)) {
    return async (_r, _p, ctx) => {
      // The seed cannot name the reviewer's user, which is made after it: the demo mailbox goes to whoever opens mail.
      await ctx.q("UPDATE email_addresses SET assigned_user_id = $1 WHERE id = 'rv-mailbox-1' AND assigned_user_id IS NULL", [ctx.user.id]);
      const [mailbox] = await mailboxesOf(ctx);
      if (mailbox) await seedMail(ctx.q, mailbox);
      return ctx.app();
    };
  }
  if (method === "POST" && (path === "/api/mail-center/compose" || /^\/api\/mail-center\/threads\/[^/]+\/reply$/.test(path))) {
    return async (r, p, ctx) => sendMail(r, p, ctx.user, ctx.q, await mailboxesOf(ctx));
  }
  if (method === "POST") {
    if (path === "/api/scan-po/extract") return async (_r, _p, { q }) => ok({ samples: [{ sampleId: "demo-sample-1", extracted: await demoOrder(q), warnings: [] }], meta: { totalPOs: 1 } });
    if (path === "/api/scan-supplier/extract") return async () => json({ success: true, data: demoSupplierDoc(), sampleId: "demo-sample-1" });
    if (/^\/api\/scan-(po|supplier)\/samples\/demo-sample-1\/confirm$/.test(path)) return async () => ok({});
    if (path === "/api/scan-finance/extract") return async () => ok(demoBill());
    if (path === "/api/scan-finance/petty-cash-listing") return async () => ok(demoPettyCash());
    const batch = /^\/api\/scan-queue\/batch\/([^/]+)\/work$/.exec(path)?.[1];
    if (batch) return (_r, _p, { q }) => readQueued(decodeURIComponent(batch), q);
    if (path === "/api/assistant/chat") {
      return async () =>
        new Response(
          [{ type: "text", value: `${DEMO}this is the review copy, so no AI service is connected and this reply is fixed. In the live system the assistant answers from the company's own records.` }, { type: "done" }]
            .map((e) => `data: ${JSON.stringify(e)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } },
        );
    }
    if (path === "/api/mcp-admin/me/approvals/bulk") {
      return async (r, _p, { q }) => {
        const b = await bodyOf(r);
        if (b.action !== "approve" && b.action !== "reject") return fail(400, "action must be approve or reject");
        const results = [];
        for (const id of list(b.ids).slice(0, 50)) results.push(await decide(q, id, b.action));
        return ok({ results, done: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length });
      };
    }
    const one = /^\/api\/mcp-admin\/me\/approvals\/(demo-approval-\d+)\/(approve|reject)$/.exec(path);
    if (one) {
      return async (_r, _p, { q }) => {
        const out = await decide(q, one[1]!, one[2] as "approve" | "reject");
        return out.ok ? ok({ message: out.message, more: false }) : fail(out.status, out.message);
      };
    }
    if (path === "/api/mcp-admin/me/revoke") {
      return async (r, _p, ctx) => {
        if ((await bodyOf(r.clone() as Request)).tokenId !== DEMO_TOKEN) return ctx.app();
        await save(ctx.q, "revoked", DEMO_TOKEN, true);
        return ok({ revoked: 1 });
      };
    }
  }
  if (method === "GET" && path === "/api/mcp-admin/me/approvals") {
    return async (_r, _p, { q }) => ok({ approvals: (await approvals(q)).sort((a, b) => a.id.localeCompare(b.id)) });
  }
  if (method === "GET" && path === "/api/mcp-admin/me/approvals/count") {
    return async (_r, _p, { q }) => ok({ waiting: (await approvals(q)).filter((a) => a.state === "waiting").length, forOthers: 0 });
  }
  if (method === "GET" && path === "/api/mcp-admin/me") {
    return async (_r, _p, ctx) => {
      const res = await ctx.app();
      const body = (await res.clone().json().catch(() => null)) as { success?: boolean; data?: Row } | null;
      if (!res.ok || !body?.data) return res;
      const revoked = (await loadKind<boolean>(ctx.q, "revoked", () => [], () => DEMO_TOKEN)).length > 0;
      const connection = { tokenId: DEMO_TOKEN, userId: ctx.user.id, name: ctx.user.displayName || "Store Reviewer", role: ctx.user.role, app: "Demo AI app (not a real connection)", connectedAt: at(-3), lastUsedAt: null };
      return ok({ ...body.data, connectorUrl: DEMO_CONNECTOR_URL, connections: revoked ? [] : [connection] });
    };
  }
  if (write && (path === "/api/announcements" || (method === "PATCH" && /^\/api\/announcements\/[^/]+$/.test(path)))) {
    return async (_r, _p, ctx) => translate(ctx.q, await ctx.app());
  }
  return null;
}

/**
 * The review copy's answer for a request the real service cannot serve there,
 * or null to let the app answer. `send` runs a request through the app on the
 * copy: it decides who is asking, so nothing here is answered without a
 * signed-in office user, a change needs the same CSRF pair the app asks for, and
 * a caller without the real route's permission is refused as the app refuses.
 */
export async function standIn(request: Request, path: string, send: (r: Request) => Promise<Response>, q: Query): Promise<Response | null> {
  const handler = handlerFor(request.method, path);
  if (!handler) return null;
  const headers = new Headers(request.headers);
  for (const h of ["content-length", "content-type"]) headers.delete(h);
  const whoami = await send(new Request(new URL("/api/auth/me", request.url), { headers }));
  const me = (await whoami.json().catch(() => null)) as { data?: { user?: StandInUser } } | null;
  const user = whoami.ok ? me?.data?.user : undefined;
  if (!user?.id) return fail(401, "Unauthorized");
  const cookie = request.headers.get("cookie");
  if (request.method !== "GET" && request.method !== "HEAD" && cookieValue(cookie, "hookka_session")) {
    const token = cookieValue(cookie, "hookka_csrf");
    if (!token || request.headers.get("x-csrf-token") !== token) return fail(403, "CSRF token missing or invalid");
  }
  const need = NEEDS.find((n) => n.method === request.method && n.path.test(path))?.need;
  const held = new Set<string>();
  if (need || ALSO_ASKED[path]) {
    // The app's own list of what this caller may do; it answers as the gate does.
    const res = await send(new Request(new URL("/api/auth/me/permissions", request.url), { headers }));
    const body = (await res.clone().json().catch(() => null)) as { permissions?: string[] } | null;
    // No answer about the rights (a busy database) is passed on; nothing is granted by it.
    if (!res.ok || !body?.permissions) return res.ok ? fail(503, "The system is busy. Try again in a moment.") : res;
    for (const p of body.permissions) held.add(p);
  }
  const can = (n: string) => holds(held, n);
  if (need && !can(need)) return json({ success: false, error: "Forbidden", missingPermission: need }, 403);
  // With no path: the request itself (once). With a path: a read, on the caller's own sign-in.
  const app = (other?: string) => send(other ? new Request(new URL(other, request.url), { headers }) : request);
  return handler(request, path, { user, q, app, can });
}
