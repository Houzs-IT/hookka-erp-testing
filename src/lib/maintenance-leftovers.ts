// What a maintenance left for a person to do: presses of clock in / out that were refused, and things that
// arrived and could not be put back. The same words on the computer and the phone.
export type RefusedClockIn = { id: string; at: string; out: boolean; empNo: string; name: string };
export type KeptItem = { id: string; at: string; kind: "mail" | "event" | "survey" | "job"; job: string; why: string };

export const REFUSED_CLOCK_INS_URL = "/api/attendance/refused-clock-ins";
export const KEPT_ITEMS_URL = "/api/kept-items";

/** The rows of a reply; anything else (loading, failed, refused) is nothing. */
export const leftovers = <T,>(reply: unknown): T[] => {
  const data = (reply as { data?: unknown } | null | undefined)?.data;
  return Array.isArray(data) ? (data as T[]) : [];
};

/** "9 Jan, 10:05 pm" in Malaysian time. */
export function pressedAt(iso: string): string {
  const my = new Date(Date.parse(iso) + 8 * 3_600_000);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][my.getUTCMonth()];
  const h = my.getUTCHours();
  return `${my.getUTCDate()} ${month}, ${h % 12 || 12}:${String(my.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

const KINDS: Record<KeptItem["kind"], string> = {
  mail: "Email",
  event: "Message from IT Support",
  survey: "Customer survey reply",
  job: "Night job",
};
export const keptItemName = (item: KeptItem): string =>
  item.kind === "job" ? `${KINDS.job}: ${(item.job.replace(/\/trigger$/, "").split("/").pop() ?? "").replace(/-/g, " ")}` : KINDS[item.kind];

/** Sends one decision. null = done, otherwise what to tell the person. */
export async function decide(url: string, body?: unknown): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    if (res.ok) return null;
    const said = (await res.json().catch(() => null)) as { error?: unknown } | null;
    return typeof said?.error === "string" ? said.error : "This was not saved. Please try again.";
  } catch (e) {
    return e instanceof Error ? e.message : "This was not saved. Please try again.";
  }
}
