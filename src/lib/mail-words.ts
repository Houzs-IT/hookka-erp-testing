/** A file that came with an incoming email but is not in the system (computer and phone). */
export const FILE_NOT_SAVED = "Not saved here. Open it in the mailbox itself, or ask the sender to send it again.";
export const MARK_HANDLED = "Mark as dealt with";
export const HANDLED_HINT = "Press this after the person got it another way. Nothing is sent.";
export const TO_DEAL_WITH = "To deal with";

type AutoSent = { status: string; lastError: string | null; open?: boolean };
/** What to say under an auto-sent email, and whether somebody still has to act on it; null when there is nothing to say. */
export function autoSentNote(r: AutoSent): { text: string; open: boolean } | null {
  if (!r.lastError || !(r.open || r.status.toUpperCase() === "FAILED")) return null;
  return { text: r.lastError, open: r.open !== false };
}
