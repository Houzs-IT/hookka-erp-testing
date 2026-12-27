// ---------------------------------------------------------------------------
// /change-password — signed-in page, the same on desktop and phone. Opened from
// Profile (desktop) or More (phone), and forced by RequireAuth while the account
// still carries a password someone else set.
//
// Backend: POST /api/auth/change-password { oldPassword, newPassword }. It signs
// every session out, so success ends on "sign in again".
// ---------------------------------------------------------------------------
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import PasswordStrengthMeter from "@/components/PasswordStrengthMeter";
import { PASSWORD_RULE, validatePasswordStrength } from "@/api/lib/password-strength";
import { TwoStepCard } from "@/components/two-step-card";
import { AccountRemovalCard } from "@/components/account-removal-card";
import { clearAuth, getCurrentUser } from "@/lib/auth";
import { PRIVACY_POLICY_URL } from "@/lib/privacy-policy";

const INPUT = {
  background: "rgba(20, 18, 15, 0.6)",
  border: "1px solid rgba(139, 122, 78, 0.35)",
  color: "#F4EFE3",
  fontSize: "16px",
} as const;
const LABEL = { color: "rgba(255,255,255,.7)", fontSize: "13px" } as const;
const BUTTON = {
  background: "linear-gradient(180deg, #A38444 0%, #8B6F32 100%)",
  color: "#1F1D1B",
  fontSize: "14px",
  fontWeight: 600,
  border: "none",
  cursor: "pointer",
  minHeight: 44,
} as const;
const LINK = { color: "#C9B97E", fontSize: "13px", cursor: "pointer", minHeight: 44 } as const;

export default function ChangePasswordPage() {
  const navigate = useNavigate();
  const user = getCurrentUser();
  const [forced] = useState(() => user?.mustChangePassword === true);
  const [oldPw, setOldPw] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function signInAgain() {
    clearAuth();
    window.location.href = "/login";
  }

  async function signOut() {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    signInAgain();
  }

  async function handleSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    setError(null);
    const strength = validatePasswordStrength(pw, user?.email);
    if (!strength.ok) return setError(strength.error ?? PASSWORD_RULE);
    if (pw !== pw2) return setError("The two new passwords are not the same. Type them again.");
    if (pw === oldPw) return setError("Choose a new password that is different from your current one.");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ oldPassword: oldPw, newPassword: pw }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string };
      if (!res.ok || !json.success) setError(json.error || "The password was not changed. Try again.");
      else setDone(true);
    } catch {
      setError("No connection. Check your internet and try again.");
    } finally {
      setBusy(false);
    }
  }

  const fields: [string, string, string, (v: string) => void, string][] = [
    ["cp-old", "Current password", oldPw, setOldPw, "current-password"],
    ["cp-new", "New password", pw, setPw, "new-password"],
    ["cp-again", "Type the new password again", pw2, setPw2, "new-password"],
  ];

  return (
    <div className="min-h-screen flex items-center justify-center px-4 py-8" style={{ background: "#0F0E0C" }}>
      <div
        className="w-full max-w-md rounded-lg p-6"
        style={{ background: "rgba(35, 32, 27, 0.85)", border: "1px solid rgba(139, 122, 78, 0.2)" }}
      >
        <h1 className="text-2xl font-semibold mb-2" style={{ color: "#F4EFE3" }}>
          Change your password
        </h1>
        {done ? (
          <div style={{ color: "rgba(255,255,255,.85)", fontSize: "14px" }}>
            <p className="mb-4">Your password is changed. Sign in again with the new one, on every device.</p>
            <button type="button" onClick={signInAgain} className="w-full rounded-md" style={BUTTON}>
              Go to sign in
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <p style={{ color: "rgba(255,255,255,.6)", fontSize: "13px" }}>
              {forced ? "Someone else set your password. Choose your own before you continue. " : ""}
              {PASSWORD_RULE}
            </p>
            {fields.map(([id, label, value, set, auto]) => (
              <div key={id}>
                <label htmlFor={id} className="block mb-1.5" style={LABEL}>
                  {label}
                </label>
                <input
                  id={id}
                  type="password"
                  autoComplete={auto}
                  required
                  disabled={busy}
                  value={value}
                  onChange={(e) => set(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-md"
                  style={INPUT}
                />
                {id === "cp-new" && <PasswordStrengthMeter password={pw} email={user?.email} />}
              </div>
            ))}
            {error && (
              <div role="alert" className="rounded-md px-3 py-2.5" style={{ background: "rgba(154, 58, 45, 0.15)", color: "#E8AFA4", fontSize: "13px" }}>
                {error}
              </div>
            )}
            <button type="submit" disabled={busy || !oldPw || !pw || !pw2} className="w-full rounded-md disabled:opacity-50" style={BUTTON}>
              {busy ? "Saving..." : "Change password"}
            </button>
            <div className="text-center">
              <button
                type="button"
                onClick={forced ? () => void signOut() : () => navigate(-1)}
                className="bg-transparent border-0 hover:underline"
                style={LINK}
              >
                {forced ? "Sign out" : "Back"}
              </button>
            </div>
          </form>
        )}
        {!done && !forced && <TwoStepCard />}
        {!done && !forced && <AccountRemovalCard />}
        <a href={PRIVACY_POLICY_URL.office} target="_blank" rel="noopener noreferrer" className="block text-center mt-4 py-3 hover:underline" style={LINK}>
          Privacy policy
        </a>
      </div>
    </div>
  );
}
