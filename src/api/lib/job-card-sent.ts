// Did this write tick or untick the job card's "Sent" box? null = no change
// (including re-stamping a card that was already sent).
export function sentTransition(
  before: string | null | undefined,
  after: string | null | undefined,
): "sent" | "unsent" | null {
  const was = String(before ?? "").trim() !== "";
  const is = String(after ?? "").trim() !== "";
  if (was === is) return null;
  return is ? "sent" : "unsent";
}
