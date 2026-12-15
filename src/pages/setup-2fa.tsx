// ---------------------------------------------------------------------------
// /setup-2fa — protected page (RequireAuth gates the dashboard layout).
//
// Two-step flow:
//   Step 1 — POST /api/auth/totp/setup-start, render the returned QR code,
//             show the base32 secret for manual entry, ask the user to scan.
//   Step 2 — User types the 6-digit code their authenticator shows. We POST
//             /api/auth/totp/setup-confirm. On success, navigate to
//             /dashboard. On failure, surface the "Wrong code, try again"
//             error inline and let them retry.
//
// "Skip for now" — calls /api/auth/totp/dismiss-prompt (writes an audit row
// so the login flow knows not to re-prompt for 24h) and navigates to
// /dashboard. The Skip button is hidden when navigated to via
// location.state.severity === "hard" (the FE only sends hard severity for
// newly-minted super admins per the soft-enforcement policy).
//
// HK-08 review (2026-12-16):
//   * Step-up: the page first asks for the account PASSWORD; setup-start and
//     setup-confirm both need it, so a borrowed signed-in browser cannot bind
//     someone else's phone.
//   * A privileged account that must set 2FA up signs in with a SETUP-ONLY
//     session; this page is a standalone route so nothing else loads.
//     setup-confirm swaps it for a full session.
//   * setup-confirm returns recovery codes, shown once here.
// ---------------------------------------------------------------------------
import { useState } from "react";
import { getQRCodeDataURL } from "@/lib/qr-utils";
import { useLocation, useNavigate } from "react-router-dom";

type StartResponse =
  | {
      success: true;
      secret: string;
      otpauthUrl: string;
    }
  | { success: false; error?: string };

type ConfirmResponse =
  | { success: true; enabledAt: string; recoveryCodes?: string[] }
  | { success: false; error?: string };

export default function Setup2FAPage() {
  const navigate = useNavigate();
  const location = useLocation();

  // Severity passed from login.tsx via navigate state. "hard" hides the Skip
  // link so newly-minted super admins can't bypass setup. Default "soft" for
  // direct navigation (e.g. user clicks "Set up 2FA" from a banner later).
  const severity =
    new URLSearchParams(location.search).get("required") === "1"
      ? "hard"
      : ((location.state as { severity?: "soft" | "info" | "hard" } | null)
          ?.severity ?? "soft");

  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [code, setCode] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);

  // Step 0: re-enter the password (step-up), then start setup.
  const [password, setPassword] = useState("");
  const [starting, setStarting] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  async function handleStart(ev: React.FormEvent) {
    ev.preventDefault();
    setLoadError(null);
    if (!password) {
      setLoadError("Enter your password to continue.");
      return;
    }
    setStarting(true);
    try {
      const res = await fetch("/api/auth/totp/setup-start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ password }),
      });
      const json = (await res.json()) as StartResponse;
      if (!res.ok || !json.success) {
        setLoadError(
          ("error" in json && json.error) ||
            "Could not start setup. Try again.",
        );
        return;
      }
      // Draw the QR HERE, from the otpauth URL. It carries the TOTP secret, so
      // it never goes to an external QR-image service (security review).
      setQrUrl(await getQRCodeDataURL(json.otpauthUrl, 480));
      setSecret(json.secret);
    } catch {
      setLoadError("Network error. Try again in a moment.");
    } finally {
      setStarting(false);
    }
  }

  // Step 2: user types the 6-digit code; we verify and on success bounce
  // to /dashboard. The api-client adds the CSRF header automatically for
  // POSTs (read from the hookka_csrf cookie set at login).
  async function handleConfirm(ev: React.FormEvent) {
    ev.preventDefault();
    setCodeError(null);
    const clean = code.replace(/\s+/g, "");
    if (!/^\d{6}$/.test(clean)) {
      setCodeError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setConfirming(true);
    try {
      const res = await fetch("/api/auth/totp/setup-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ code: clean, password }),
      });
      const json = (await res.json()) as ConfirmResponse;
      if (!res.ok || !json.success) {
        setCodeError(
          ("error" in json && json.error) || "Wrong code, try again",
        );
        return;
      }
      setPassword("");
      if (json.recoveryCodes && json.recoveryCodes.length > 0) {
        setRecoveryCodes(json.recoveryCodes);
        return;
      }
      navigate("/dashboard", { replace: true });
    } catch {
      setCodeError("Network error. Try again in a moment.");
    } finally {
      setConfirming(false);
    }
  }

  // Skip — calls dismiss-prompt and goes to the dashboard. The endpoint
  // writes an audit row "totp-dismissed" so the login flow gives the user
  // a 24h cool-off before re-prompting. Hidden when severity = "hard".
  async function handleSkip() {
    try {
      await fetch("/api/auth/totp/dismiss-prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({}),
      });
    } catch {
      // Best-effort — even if dismiss fails, take the user to the dashboard.
    }
    navigate("/dashboard", { replace: true });
  }

  return (
    <div
      className="min-h-screen flex items-center justify-center px-4 py-12"
      style={{ background: "#0F0E0C" }}
    >
      <div
        className="w-full max-w-lg rounded-lg p-8"
        style={{
          background: "rgba(35, 32, 27, 0.85)",
          border: "1px solid rgba(139, 122, 78, 0.2)",
        }}
      >
        <h1
          className="text-2xl font-semibold mb-2"
          style={{ color: "#F4EFE3" }}
        >
          Add two-factor sign-in
        </h1>
        <p className="text-sm mb-6" style={{ color: "rgba(244,239,227,0.65)" }}>
          {(location.state as { reenroll?: boolean } | null)?.reenroll
            ? "You signed in with a recovery code. Set up your new phone now — this is available for 15 minutes. "
            : ""}
          Scan the box below with Google Authenticator, 1Password, Authy, or
          any other authenticator app. Then type the 6-digit code it shows.
        </p>

        {loadError && (
          <div
            className="rounded p-3 mb-4 text-sm"
            style={{
              background: "rgba(220,38,38,0.12)",
              border: "1px solid rgba(220,38,38,0.35)",
              color: "#FCA5A5",
            }}
          >
            {loadError}
          </div>
        )}

        {recoveryCodes && (
          <div className="mb-2">
            <p className="text-sm mb-3" style={{ color: "#F4EFE3" }}>
              Two-factor sign-in is on. Save these recovery codes somewhere
              safe. Each one works once, if you lose your phone. They will not
              be shown again.
            </p>
            <ul
              className="grid grid-cols-2 gap-2 mb-4 font-mono text-sm select-all"
              style={{ color: "#F4EFE3" }}
            >
              {recoveryCodes.map((rc) => (
                <li key={rc} className="px-2 py-1 rounded" style={{ background: "rgba(244,239,227,0.06)" }}>
                  {rc}
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => navigate("/dashboard", { replace: true })}
              className="w-full rounded font-semibold text-white py-3"
              style={{ background: "linear-gradient(135deg,#6B5C32,#8B7A4E)" }}
            >
              I have saved them — continue
            </button>
          </div>
        )}

        {!qrUrl && !recoveryCodes && (
          <form onSubmit={handleStart} className="space-y-4 mb-4">
            <div>
              <label
                htmlFor="stepup-password"
                className="block text-sm mb-2"
                style={{ color: "rgba(244,239,227,0.75)" }}
              >
                Enter your password to continue
              </label>
              <input
                id="stepup-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-4 py-3 rounded"
                style={{
                  background: "rgba(244,239,227,0.06)",
                  border: "1.5px solid rgba(139,122,78,0.35)",
                  color: "#F4EFE3",
                }}
              />
            </div>
            <button
              type="submit"
              disabled={starting}
              className="w-full rounded font-semibold text-white py-3 transition-opacity hover:opacity-90 disabled:opacity-50"
              style={{ background: "linear-gradient(135deg,#6B5C32,#8B7A4E)" }}
            >
              {starting ? "Checking..." : "Continue"}
            </button>
          </form>
        )}

        {qrUrl && !recoveryCodes && (
          <div className="flex flex-col items-center mb-6">
            <img
              src={qrUrl}
              alt="Two-factor setup QR code"
              width={240}
              height={240}
              style={{
                background: "#fff",
                padding: 12,
                borderRadius: 8,
              }}
            />
            {secret && (
              <div
                className="mt-4 text-center"
                style={{ color: "rgba(244,239,227,0.6)" }}
              >
                <div className="text-xs mb-1">
                  Or type this into your app by hand:
                </div>
                <code
                  className="text-sm tracking-wider px-3 py-1 rounded select-all"
                  style={{
                    background: "rgba(244,239,227,0.06)",
                    color: "#F4EFE3",
                  }}
                >
                  {secret}
                </code>
              </div>
            )}
          </div>
        )}

        {qrUrl && !recoveryCodes && (
        <form onSubmit={handleConfirm} className="space-y-4">
          <div>
            <label
              htmlFor="code"
              className="block text-sm mb-2"
              style={{ color: "rgba(244,239,227,0.75)" }}
            >
              6-digit code from your authenticator
            </label>
            <input
              id="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={7}
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className="w-full px-4 py-3 rounded text-lg tracking-[0.4em] text-center"
              style={{
                background: "rgba(244,239,227,0.06)",
                border: "1.5px solid rgba(139,122,78,0.35)",
                color: "#F4EFE3",
              }}
            />
          </div>

          {codeError && (
            <div
              className="rounded p-3 text-sm"
              style={{
                background: "rgba(220,38,38,0.12)",
                border: "1px solid rgba(220,38,38,0.35)",
                color: "#FCA5A5",
              }}
              role="alert"
            >
              {codeError}
            </div>
          )}

          <button
            type="submit"
            disabled={confirming || !qrUrl}
            className="w-full rounded font-semibold text-white py-3 transition-opacity hover:opacity-90 disabled:opacity-50"
            style={{
              background: "linear-gradient(135deg,#6B5C32,#8B7A4E)",
            }}
          >
            {confirming ? "Checking..." : "Turn on two-factor sign-in"}
          </button>

          {severity !== "hard" && (
            <button
              type="button"
              onClick={handleSkip}
              className="w-full text-sm bg-transparent border-0 cursor-pointer hover:underline"
              style={{ color: "rgba(244,239,227,0.55)" }}
            >
              Skip for now
            </button>
          )}
        </form>
        )}

        {!qrUrl && !recoveryCodes && severity !== "hard" && (
          <button
            type="button"
            onClick={handleSkip}
            className="w-full text-sm bg-transparent border-0 cursor-pointer hover:underline"
            style={{ color: "rgba(244,239,227,0.55)" }}
          >
            Skip for now
          </button>
        )}
      </div>
    </div>
  );
}
