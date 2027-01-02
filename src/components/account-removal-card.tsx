// Request account removal, on your own account page (/change-password, which
// Profile on desktop and the phone drawer open). Sends a request to IT only.
import { useEffect, useState } from "react";
import { Check, Trash2 } from "lucide-react";
import { SheetButton, TaskSheet } from "@/components/ui/task-sheet";

const LINE = { color: "rgba(255,255,255,.75)", fontSize: "13px" } as const;
const BUTTON = {
  background: "transparent",
  border: "1px solid rgba(139, 122, 78, 0.5)",
  color: "#C9B97E",
  fontSize: "14px",
  fontWeight: 600,
  minHeight: 44,
} as const;
const FAILED = "Your request was not sent. Try again, or email it@houzscentury.com.";

type Answer = { success?: boolean; data?: { sentAt: string | null } };

export function AccountRemovalCard() {
  const [sentAt, setSentAt] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    // A failed read leaves the button: the server checks again before filing.
    fetch("/api/it-support/account-removal")
      .then((res) => res.json() as Promise<Answer>)
      .then((json) => setSentAt(json.data?.sentAt ?? null))
      .catch(() => undefined);
  }, []);

  async function send() {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch("/api/it-support/account-removal", { method: "POST" });
      const json = (await res.json().catch(() => ({}))) as Answer;
      if (res.ok && json.data?.sentAt) setSentAt(json.data.sentAt);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const close = () => {
    if (busy) return;
    setAsking(false);
    setFailed(false);
  };

  return (
    <div className="mt-6 pt-4 space-y-2" style={{ borderTop: "1px solid rgba(139, 122, 78, 0.2)" }}>
      {sentAt ? (
        <p role="status" style={LINE}>
          Account removal: request sent on {new Date(sentAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}. IT will contact you.
        </p>
      ) : (
        <button type="button" onClick={() => setAsking(true)} className="w-full rounded-md" style={BUTTON}>
          Request account removal
        </button>
      )}
      {asking && !sentAt && (
        <TaskSheet title="Request account removal" lead="Your request goes to the company's IT team, who will contact you." icon={<Trash2 className="h-7 w-7" />} tone="danger" onClose={close}>
          <div className="mt-4 space-y-2 rounded-2xl bg-[#F0ECE9] p-4 text-sm leading-relaxed text-[#4D4842]">
            <p>The company removes your account and the personal details it no longer needs.</p>
            <p>Records the law requires the company to keep are kept until that period ends.</p>
          </div>
          {failed && <p role="alert" className="mt-3 text-sm text-[#9A3A2D]">{FAILED}</p>}
          <div className="mt-6 space-y-1">
            <SheetButton look="danger" onClick={() => void send()} disabled={busy}>
              {busy ? "Sending..." : "Send request"}
            </SheetButton>
            <SheetButton look="quiet" onClick={close} disabled={busy}>
              Cancel
            </SheetButton>
          </div>
        </TaskSheet>
      )}
      {asking && sentAt && (
        <TaskSheet title="Request sent" lead="IT will contact you." icon={<Check className="h-7 w-7" />} tone="success" onClose={close}>
          <SheetButton className="mt-6" onClick={close}>Done</SheetButton>
        </TaskSheet>
      )}
    </div>
  );
}
