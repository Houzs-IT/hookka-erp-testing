// Request account removal, on your own account page (/change-password, which
// Profile on desktop and the phone drawer open). Sends a request to IT only.
import { useEffect, useState } from "react";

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

  return (
    <div className="mt-6 pt-4 space-y-2" style={{ borderTop: "1px solid rgba(139, 122, 78, 0.2)" }}>
      {sentAt ? (
        <p role="status" style={LINE}>
          Account removal: request sent on {new Date(sentAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}. IT will contact you.
        </p>
      ) : !asking ? (
        <button type="button" onClick={() => setAsking(true)} className="w-full rounded-md" style={BUTTON}>
          Request account removal
        </button>
      ) : (
        <>
          <p style={LINE}>Your request goes to the company's IT team, who will contact you.</p>
          <p style={LINE}>The company removes your account and the personal details it no longer needs.</p>
          <p style={LINE}>Records the law requires the company to keep are kept until that period ends.</p>
          {failed && <p role="alert" style={{ color: "#E8AFA4", fontSize: "13px" }}>{FAILED}</p>}
          <button type="button" onClick={() => void send()} disabled={busy} className="w-full rounded-md disabled:opacity-50" style={BUTTON}>
            {busy ? "Sending..." : "Send request"}
          </button>
          <button type="button" onClick={() => setAsking(false)} disabled={busy} className="w-full rounded-md" style={{ ...BUTTON, border: "none" }}>
            Cancel
          </button>
        </>
      )}
    </div>
  );
}
