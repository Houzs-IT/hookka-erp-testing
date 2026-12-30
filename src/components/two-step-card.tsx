// Two-step sign-in for your own account: is it on, switch it on, switch it off.
// Sits on /change-password, the page Profile (desktop) and More (phone) open.
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";

const LINE = { color: "rgba(255,255,255,.75)", fontSize: "13px" } as const;
const BUTTON = {
  background: "transparent",
  border: "1px solid rgba(139, 122, 78, 0.5)",
  color: "#C9B97E",
  fontSize: "14px",
  fontWeight: 600,
  minHeight: 44,
} as const;

type Status = { on: boolean; setUpAgain: boolean };

export function TwoStepCard() {
  const navigate = useNavigate();
  const [status, setStatus] = useState<Status | null>(null);
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    fetch("/api/auth/totp/status")
      .then((res) => res.json() as Promise<{ success?: boolean; data?: Status }>)
      .then((json) => {
        if (gone) return;
        if (json.success && json.data) setStatus(json.data);
        else setError("Could not check two-step sign-in. Open this page again.");
      })
      .catch(() => {
        if (!gone) setError("Could not check two-step sign-in. Check your internet and open this page again.");
      });
    return () => {
      gone = true;
    };
  }, []);

  async function switchOff(ev: React.FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/totp/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string };
      if (!res.ok || !json.success) setError(json.error || "It was not switched off. Try again.");
      else {
        setStatus({ on: false, setUpAgain: false });
        setAsking(false);
        setPassword("");
      }
    } catch {
      setError("No connection. Check your internet and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-6 pt-5 space-y-3" style={{ borderTop: "1px solid rgba(139, 122, 78, 0.25)" }}>
      <h2 className="text-lg font-semibold" style={{ color: "#F4EFE3" }}>
        Two-step sign-in{status ? (status.on ? ": on" : ": off") : ""}
      </h2>
      <p style={LINE}>
        {status?.on
          ? "After your password, sign-in asks for the 6-digit code from the app on your phone."
          : "A second lock for your account: after your password, sign-in also asks for a 6-digit code from an app on your phone."}
      </p>
      {status?.setUpAgain && (
        <p style={LINE}>You set this up before, but sign-in never asked for the code. Set it up again to use it.</p>
      )}
      {error && (
        <div role="alert" className="rounded-md px-3 py-2.5" style={{ background: "rgba(154, 58, 45, 0.15)", color: "#E8AFA4", fontSize: "13px" }}>
          {error}
        </div>
      )}
      {status && !status.on && (
        <button type="button" onClick={() => navigate("/setup-2fa")} className="w-full rounded-md" style={BUTTON}>
          {status.setUpAgain ? "Set it up again" : "Switch it on"}
        </button>
      )}
      {status?.on && !asking && (
        <button type="button" onClick={() => setAsking(true)} className="w-full rounded-md" style={BUTTON}>
          Switch it off
        </button>
      )}
      {status?.on && asking && (
        <form onSubmit={switchOff} className="space-y-3">
          <label htmlFor="two-step-password" className="block" style={LINE}>
            Type your password to switch it off
          </label>
          <input
            id="two-step-password"
            type="password"
            autoComplete="current-password"
            required
            disabled={busy}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full px-3 py-2.5 rounded-md"
            style={{ background: "rgba(20, 18, 15, 0.6)", border: "1px solid rgba(139, 122, 78, 0.35)", color: "#F4EFE3", fontSize: "16px" }}
          />
          <button type="submit" disabled={busy || !password} className="w-full rounded-md disabled:opacity-50" style={BUTTON}>
            {busy ? "Switching off..." : "Switch it off"}
          </button>
        </form>
      )}
    </section>
  );
}
