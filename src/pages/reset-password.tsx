// ---------------------------------------------------------------------------
// /reset-password?token=xxx — public page reached via the email link.
//
// User pastes / lands here, types new password twice, submits. Server
// validates the token (exists, unused, not expired), hashes the new
// password, marks token consumed, and we redirect to /login. We do NOT
// auto-login — see src/api/routes/auth.ts forgot-password section for
// the rationale (stolen-link defense).
//
// Backend: POST /api/auth/reset-password { token, newPassword }.
// ---------------------------------------------------------------------------
import { useState, useMemo } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Check, KeyRound, Link2Off } from "lucide-react";
import { AUTH_INPUT, AUTH_LABEL, AuthButton, AuthTaskPage } from "@/components/auth-task-page";
import PasswordStrengthMeter from "@/components/PasswordStrengthMeter";
import { validatePasswordStrength } from "@/api/lib/password-strength";

export default function ResetPasswordPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // token comes from the email link query string.
  const token = useMemo(() => searchParams.get("token") ?? "", [searchParams]);

  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [offerNewLink, setOfferNewLink] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const mismatch = pw && pw2 && pw !== pw2;
  // Strength check is the gate now — the legacy `length < 6` rule is a
  // strict subset of the new rules (12 chars + char types + dictionary).
  // We evaluate only when the user has typed something so an empty field
  // doesn't render an error banner before they've started.
  const strength = pw ? validatePasswordStrength(pw) : null;
  const weak = strength ? !strength.ok : false;

  async function handleSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    if (mismatch || weak || !pw) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, newPassword: pw }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        error?: string;
      };
      if (!res.ok || !json.success) {
        setErrorMsg(json.error || "Reset failed. The link may be expired.");
        setOfferNewLink(true);
      } else {
        setSuccess(true);
      }
    } catch {
      setErrorMsg("Network error. Try again in a moment.");
    } finally {
      setSubmitting(false);
    }
  }

  // No token in URL = unhelpful state. Send them back.
  if (!token) {
    return (
      <AuthTaskPage
        icon={<Link2Off className="h-7 w-7" />}
        title="Set a new password"
        lead="This reset link is not complete. Open the link from your email again, or ask for a new one."
      >
        <AuthButton onClick={() => navigate("/forgot-password")}>Request a new link</AuthButton>
      </AuthTaskPage>
    );
  }

  return (
    <AuthTaskPage
      icon={success ? <Check className="h-7 w-7" /> : <KeyRound className="h-7 w-7" />}
      title={success ? "Password updated" : "Set a new password"}
      lead={success ? "You can now sign in with your new password." : "Choose something you'll remember — at least 12 characters with upper, lower, a number and a symbol."}
    >
      {success ? (
        <AuthButton onClick={() => navigate("/login")}>Go to sign in</AuthButton>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="pw1" className={AUTH_LABEL}>
              New password
            </label>
            <input
              id="pw1"
              type="password"
              autoComplete="new-password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
              required
              autoFocus
              disabled={submitting}
              className={`${AUTH_INPUT} ${weak ? "border-[#9A3A2D]" : "border-[#8B7A4E]/40"}`}
            />
            {/* Live strength feedback + first-failing-rule message.
                Renders nothing while the field is empty. */}
            <PasswordStrengthMeter password={pw} />
          </div>
          <div>
            <label htmlFor="pw2" className={AUTH_LABEL}>
              Confirm new password
            </label>
            <input
              id="pw2"
              type="password"
              autoComplete="new-password"
              value={pw2}
              onChange={(e) => setPw2(e.target.value)}
              required
              disabled={submitting}
              className={`${AUTH_INPUT} ${mismatch ? "border-[#9A3A2D]" : "border-[#8B7A4E]/40"}`}
            />
            {mismatch && (
              <p className="mt-1.5 text-xs text-[#E8AFA4]">
                Passwords don't match.
              </p>
            )}
          </div>

          {errorMsg && (
            <div role="alert" className="rounded-xl border border-[#9A3A2D]/40 bg-[#9A3A2D]/15 px-3 py-2.5 text-sm text-[#E8AFA4]">
              {errorMsg}
            </div>
          )}

          {offerNewLink && (
            <AuthButton look="quiet" className="underline" onClick={() => navigate("/forgot-password")}>
              Link no longer working? Use Forgot password to get a new one
            </AuthButton>
          )}

          <AuthButton type="submit" disabled={submitting || !pw || !pw2 || !!mismatch || weak}>
            {submitting ? "Saving…" : "Set password"}
          </AuthButton>
        </form>
      )}

      {!success && (
        <AuthButton look="quiet" className="mt-2" onClick={() => navigate("/login")}>
          Back to sign in
        </AuthButton>
      )}
    </AuthTaskPage>
  );
}
