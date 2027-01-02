// ---------------------------------------------------------------------------
// /forgot-password — public page. User enters email, server emails a
// one-hour reset link if the account exists. Always shows the same
// "if account exists, link sent" message to mitigate account enumeration.
//
// Companion to /reset-password — see src/pages/reset-password.tsx.
// Backend: POST /api/auth/forgot-password (src/api/routes/auth.ts).
// ---------------------------------------------------------------------------
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { KeyRound, MailCheck } from "lucide-react";
import { AUTH_INPUT, AUTH_LABEL, AuthButton, AuthTaskPage } from "@/components/auth-task-page";

export default function ForgotPasswordPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      // The endpoint answers 200 whether or not the account exists. Anything
      // else (too many tries, for one) carries its own sentence.
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMsg(json.error || "Could not reach the server. Try again in a moment.");
      } else {
        setSubmitted(true);
      }
    } catch {
      setErrorMsg("Network error. Try again in a moment.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthTaskPage
      icon={submitted ? <MailCheck className="h-7 w-7" /> : <KeyRound className="h-7 w-7" />}
      title={submitted ? "Check your email" : "Forgot password"}
      lead={submitted ? undefined : "Enter the email you log in with. We'll send a reset link if the account exists."}
    >
      {submitted ? (
        <div role="status" className="rounded-2xl border border-[#4B7C3A]/40 bg-[#4B7C3A]/15 p-4 text-[15px] leading-relaxed text-white/85">
          <p className="break-words">
            If an account with <strong>{email}</strong> exists, we've sent a
            reset link there. The link expires in 1 hour.
          </p>
          <p className="mt-2 text-white/70">
            Didn't get it? Check spam, or try again in 5 minutes.
          </p>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="email" className={AUTH_LABEL}>
              Email address
            </label>
            <input
              id="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoFocus
              placeholder="you@hookka.com"
              disabled={submitting}
              className={`${AUTH_INPUT} border-[#8B7A4E]/40`}
            />
          </div>

          {errorMsg && (
            <div role="alert" className="rounded-xl border border-[#9A3A2D]/40 bg-[#9A3A2D]/15 px-3 py-2.5 text-sm text-[#E8AFA4]">
              {errorMsg}
            </div>
          )}

          <AuthButton type="submit" disabled={submitting || !email}>
            {submitting ? "Sending…" : "Send reset link"}
          </AuthButton>
        </form>
      )}

      <AuthButton look="quiet" className="mt-2" onClick={() => navigate("/login")}>
        Back to sign in
      </AuthButton>
    </AuthTaskPage>
  );
}
