// The second step of sign-in, for people who switched two-step sign-in on. The
// password was right; the 6-digit code (or a spare code) finishes the sign-in.
import { useState } from "react";
import { humanizeError } from "@/lib/humanize-error";
import { isNativeApp } from "@/lib/native";
import type { AuthUser } from "@/lib/auth";

export type CodeStep = { userId: string; pendingToken?: string };

export function LoginCodeStep({ step, code, setCode, rememberMe, onDone, onBack, colors }: {
  step: CodeStep;
  /** Held by the sign-in page: its phone and desktop layouts swap when a tablet turns. */
  code: string;
  setCode: (v: string) => void;
  rememberMe: boolean;
  onDone: (user: AuthUser) => Promise<void>;
  onBack: () => void;
  colors: { text: string; soft: string; field: string; border: string; accent: string };
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    const clean = code.replace(/[\s-]/g, "").toUpperCase();
    if (!clean) return setError("Type the 6-digit code from the app on your phone.");
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/totp/login-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ userId: step.userId, pendingToken: step.pendingToken, code: clean, rememberMe, nativeApp: isNativeApp() }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { user?: AuthUser } };
      if (!res.ok || !json.success || !json.data?.user) {
        setError(json.error && json.error !== "Invalid credentials" ? json.error : "That code is not right. Check the app and type the newest code.");
        return;
      }
      await onDone(json.data.user);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5" aria-label="Second step of sign-in">
      <div>
        <h2 style={{ color: colors.text, fontSize: 20, fontWeight: 700, margin: "0 0 6px" }}>Type your code</h2>
        <p style={{ color: colors.soft, fontSize: 13, lineHeight: 1.5, margin: 0 }}>
          Open the authenticator app on your phone and type the 6-digit code for Hookka. No phone with you? Type one of
          your spare codes.
        </p>
      </div>
      <input
        aria-label="6-digit code or spare code"
        autoFocus
        autoComplete="one-time-code"
        autoCapitalize="characters"
        maxLength={16}
        value={code}
        onChange={(e) => setCode(e.target.value)}
        className="w-full rounded-lg px-4 py-3 text-center"
        style={{ background: colors.field, border: `1.5px solid ${colors.border}`, color: colors.text, fontSize: 20, letterSpacing: "0.25em" }}
      />
      {error && (
        <div role="alert" className="rounded-lg px-4 py-3 text-sm" style={{ background: "rgba(220, 38, 38, 0.1)", border: "1px solid rgba(220, 38, 38, 0.3)", color: "#FCA5A5" }}>
          {error}
        </div>
      )}
      <button
        type="submit"
        disabled={busy}
        className="w-full rounded-lg font-semibold text-white disabled:opacity-50"
        style={{ background: "linear-gradient(135deg, #6B5C32, #8B7A4E)", padding: 14, fontSize: 15 }}
      >
        {busy ? "Checking..." : "Sign In"}
      </button>
      <p style={{ color: colors.soft, fontSize: 13, lineHeight: 1.5, margin: 0 }}>
        Lost your phone and your spare codes? Ask a Super Admin to reset your two-step sign-in.
      </p>
      <button
        type="button"
        onClick={onBack}
        className="w-full bg-transparent border-0 cursor-pointer hover:underline"
        style={{ color: colors.accent, fontSize: 13, minHeight: 44 }}
      >
        Back to email and password
      </button>
    </form>
  );
}
