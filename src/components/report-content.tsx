// "Report message" / "Report this person" under something another person wrote,
// and "Report this answer" under an AI answer. Plain buttons (touch and keyboard,
// nothing on hover) that open the reasons in place: no dialog, so it works the
// same inside a popup, a list row and a phone screen.
import { useId, useState } from "react";
import {
  MAX_REPORT_NOTE,
  REPORT_REASONS,
  REPORT_WORDS,
  type ReportAbout,
  type ReportKind,
  type ReportReason,
  type ReportRequest,
  type ReportWords,
} from "@/lib/content-report";

/** How the signed-in office account sends; the worker app passes workerFetch. */
const officeSend = (body: ReportRequest) =>
  fetch("/api/content-reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });

const LINK = "min-h-[44px] sm:min-h-0 py-1 text-[11px] text-[#6B7280] underline underline-offset-2 hover:text-[#1F1D1B]";

export function ReportContent({
  kind,
  target,
  conversationId,
  personToo,
  send = officeSend,
  words = REPORT_WORDS,
}: {
  kind: ReportKind;
  target: string;
  conversationId?: string;
  personToo: boolean;
  send?: (body: ReportRequest) => Promise<Response>;
  words?: ReportWords;
}) {
  const name = useId();
  const [about, setAbout] = useState<ReportAbout | null>(null);
  const [reason, setReason] = useState<ReportReason>("rude");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    if (!about) return;
    setBusy(true);
    setError("");
    try {
      const res = await send({ kind, ref: target, about, reason, note, conversationId });
      if (res.ok) {
        setSent(true);
        setAbout(null);
      } else {
        const said = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
        setError(typeof said === "string" ? said : words.failed);
      }
    } catch {
      setError(words.failed);
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return <p role="status" className="py-1 text-[11px] text-[#3C763D]">{words.thanks}</p>;
  }
  return (
    // A row that opens a detail on click must not open it from here.
    <div onClick={(e) => e.stopPropagation()}>
      <div className="flex flex-wrap gap-x-3">
        <button type="button" className={LINK} aria-expanded={about === "message"} onClick={() => setAbout("message")}>
          {words.message}
        </button>
        {personToo && (
          <button type="button" className={LINK} aria-expanded={about === "person"} onClick={() => setAbout("person")}>
            {words.person}
          </button>
        )}
      </div>
      {about && (
        <fieldset className="mt-1 max-w-sm rounded-md border border-[#E2DDD8] bg-white p-3 text-left text-sm text-[#1F1D1B]">
          <legend className="px-1 text-xs font-semibold">{about === "person" ? words.person : words.message}</legend>
          {REPORT_REASONS.map((r) => (
            <label key={r} className="flex min-h-[44px] sm:min-h-0 items-center gap-2 py-0.5">
              <input type="radio" name={name} checked={reason === r} onChange={() => setReason(r)} />
              {words.reasons[r]}
            </label>
          ))}
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={MAX_REPORT_NOTE}
            rows={2}
            placeholder={words.note}
            aria-label={words.note}
            className="mt-1 w-full rounded border border-[#E2DDD8] p-2 text-base sm:text-sm"
          />
          {error && <p role="alert" className="mt-1 text-xs text-[#9A3A2D]">{error}</p>}
          <div className="mt-2 flex gap-2">
            <button type="button" disabled={busy} onClick={() => void submit()} className="min-h-[44px] sm:min-h-0 rounded bg-[#1F1D1B] px-3 py-1.5 text-white disabled:opacity-50">
              {words.send}
            </button>
            <button type="button" disabled={busy} onClick={() => { setAbout(null); setError(""); }} className="min-h-[44px] sm:min-h-0 rounded border border-[#E2DDD8] px-3 py-1.5">
              {words.cancel}
            </button>
          </div>
        </fieldset>
      )}
    </div>
  );
}
