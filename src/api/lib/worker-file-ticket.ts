// A picture or a download link cannot send the sign-in header, so the address
// carries a ticket instead: one file, one worker, one hour. It is signed with a
// key the server already holds and is not a session.
export const FILE_TICKET_MS = 60 * 60 * 1000;

async function sign(key: string, text: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", k, enc.encode(`worker-file:${text}`));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function fileTicket(key: string, workerId: string, fileId: string, now: number = Date.now()): Promise<string> {
  const until = now + FILE_TICKET_MS;
  return `${until}.${encodeURIComponent(workerId)}.${await sign(key, `${fileId}|${workerId}|${until}`)}`;
}

/** The worker the ticket was made for, or null when it is not this file's or has run out. */
export async function readFileTicket(key: string, ticket: string, fileId: string, now: number = Date.now()): Promise<string | null> {
  const [until, who, mac] = ticket.split(".");
  if (!until || !who || !mac || !(Number(until) > now)) return null;
  const workerId = decodeURIComponent(who);
  const want = await sign(key, `${fileId}|${workerId}|${until}`);
  let diff = want.length ^ mac.length;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ mac.charCodeAt(i);
  return diff === 0 ? workerId : null;
}
