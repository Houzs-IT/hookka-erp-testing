"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import { useInterval, useTimeout } from "@/lib/scheduler";
import { humanizeError } from "@/lib/humanize-error";
import { aboveTabBar } from "@/pages/m/lib/tab-bar";

// ─── Types ────────────────────────────────────────────────────────────────────

type ToastVariant = "success" | "error" | "warning" | "info";

interface ToastItem {
  id: string;
  variant: ToastVariant;
  message: string;
  /** timestamp when the toast was created (ms) */
  createdAt: number;
}

interface ToastContextValue {
  toast: {
    success: (message: string) => void;
    error: (message: string) => void;
    warning: (message: string) => void;
    info: (message: string) => void;
  };
}

// ─── Context ──────────────────────────────────────────────────────────────────

const ToastContext = createContext<ToastContextValue | null>(null);

// ─── Constants ────────────────────────────────────────────────────────────────

const DURATION_MS = 4000;
// A multi-line toast (e.g. the "Fix N problems before saving:" list from
// src/lib/save-blockers.ts, 2026-11-08) stays up longer: +1.5 s per extra
// line, capped at 12 s. A one-line toast keeps exactly DURATION_MS.
const EXTRA_LINE_MS = 1500;
const MAX_DURATION_MS = 12000;
function toastDurationMs(message: string): number {
  const lines = String(message ?? "").split("\n").length;
  return Math.min(MAX_DURATION_MS, DURATION_MS + (lines - 1) * EXTRA_LINE_MS);
}
const MAX_TOASTS = 5;
// Lists already warned about being capped this session (see onTruncated).
const warnedTruncated = new Set<string>();

/** "/api/stock-movements" reads "Stock movements". */
function listName(path: string): string {
  // A record id in the path (a segment with a digit) is left out of the name.
  const words = path.replace(/^\/api\//, "").split("/").filter((s) => !/\d/.test(s)).join(" ").replace(/[_-]+/g, " ").trim() || "This list";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// ─── Icons ────────────────────────────────────────────────────────────────────

function SuccessIcon() {
  return (
    <svg
      className="h-5 w-5 shrink-0 text-green-600"
      viewBox="0 0 20 20"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.857-9.809a.75.75 0 00-1.214-.882l-3.483 4.79-1.88-1.88a.75.75 0 10-1.06 1.061l2.5 2.5a.75.75 0 001.137-.089l4-5.5z"
        clipRule="evenodd"
      />
    </svg>
  );
}

function ErrorIcon() {
  return (
    <svg
      className="h-5 w-5 shrink-0 text-red-600"
      viewBox="0 0 20 20"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.28 7.22a.75.75 0 00-1.06 1.06L8.94 10l-1.72 1.72a.75.75 0 101.06 1.06L10 11.06l1.72 1.72a.75.75 0 101.06-1.06L11.06 10l1.72-1.72a.75.75 0 00-1.06-1.06L10 8.94 8.28 7.22z"
        clipRule="evenodd"
      />
    </svg>
  );
}

function WarningIcon() {
  return (
    <svg
      className="h-5 w-5 shrink-0 text-amber-600"
      viewBox="0 0 20 20"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z"
        clipRule="evenodd"
      />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg
      className="h-5 w-5 shrink-0 text-blue-600"
      viewBox="0 0 20 20"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a.75.75 0 000 1.5h.253a.25.25 0 01.244.304l-.459 2.066A1.75 1.75 0 0010.747 15H11a.75.75 0 000-1.5h-.253a.25.25 0 01-.244-.304l.459-2.066A1.75 1.75 0 009.253 9H9z"
        clipRule="evenodd"
      />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 20 20"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
    </svg>
  );
}

// ─── Progress bar colours per variant ────────────────────────────────────────

const progressBarColor: Record<ToastVariant, string> = {
  success: "bg-green-600",
  error: "bg-red-600",
  warning: "bg-amber-600",
  info: "bg-blue-600",
};

const iconMap: Record<ToastVariant, React.ReactNode> = {
  success: <SuccessIcon />,
  error: <ErrorIcon />,
  warning: <WarningIcon />,
  info: <InfoIcon />,
};

// ─── Individual Toast ─────────────────────────────────────────────────────────

interface SingleToastProps {
  item: ToastItem;
  onDismiss: (id: string) => void;
  phone: boolean;
}

function SingleToast({ item, onDismiss, phone }: SingleToastProps) {
  const [visible, setVisible] = useState(false);
  const [progress, setProgress] = useState(100);
  const [dismissing, setDismissing] = useState(false);
  const startTimeRef = useRef(Date.now());
  const durationMs = toastDurationMs(item.message);

  // Trigger enter animation on mount
  useEffect(() => {
    const raf = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Progress bar countdown — visibility-aware via useInterval. Stop ticking
  // once the user (or auto-dismiss) has triggered the exit animation.
  useInterval(
    () => {
      const elapsed = Date.now() - startTimeRef.current;
      const remaining = Math.max(0, 100 - (elapsed / durationMs) * 100);
      setProgress(remaining);
    },
    dismissing ? null : 50,
  );

  // Auto-dismiss after DURATION_MS. `null` once dismissing has started so the
  // timer doesn't double-fire if the user already clicked the close button.
  useTimeout(
    () => {
      handleDismiss();
    },
    dismissing ? null : durationMs,
  );

  function handleDismiss() {
    if (dismissing) return;
    setDismissing(true);
    setVisible(false);
    // Wait for exit animation before removing from DOM. This is a one-shot
    // delay scheduled inside the click handler / auto-dismiss callback —
    // useTimeout would tie the firing to a render with `dismissing=true`,
    // which the unmount path of a clean exit may never reach. Keep raw.
    // eslint-disable-next-line no-restricted-syntax -- one-shot exit-animation cleanup, fires from event handler not React lifecycle
    setTimeout(() => onDismiss(item.id), 300);
  }

  return (
    <div
      role="alert"
      aria-live="assertive"
      className={cn(
        "relative flex items-start gap-3 overflow-hidden rounded-lg border border-stone-200 bg-white px-4 py-3 shadow-lg transition-all duration-300 ease-out",
        phone ? "pointer-events-auto w-full max-w-[382px]" : "w-80",
        visible
          ? "translate-x-0 translate-y-0 opacity-100"
          : phone ? "translate-y-4 opacity-0" : "translate-x-8 opacity-0"
      )}
    >
      {/* Icon */}
      <span className="mt-0.5">{iconMap[item.variant]}</span>

      {/* Message */}
      <p className="flex-1 whitespace-pre-line text-sm leading-snug text-stone-800">
        {item.message}
      </p>

      {/* Dismiss button */}
      <button
        onClick={handleDismiss}
        className="mt-0.5 shrink-0 rounded p-0.5 text-stone-400 transition-colors hover:bg-stone-100 hover:text-stone-600"
        aria-label="Dismiss notification"
      >
        <CloseIcon />
      </button>

      {/* Progress bar */}
      <div className="absolute bottom-0 left-0 h-0.5 w-full bg-stone-100">
        <div
          className={cn(
            "h-full transition-none",
            progressBarColor[item.variant]
          )}
          style={{ width: `${progress}%` }}
        />
      </div>
    </div>
  );
}

// ─── Provider ────────────────────────────────────────────────────────────────

/** `place` = where the messages sit: "phone" is the /m shell (bottom centre above
 *  the tab bar, over sheets); any other value is utility classes for desktop. */
export function ToastProvider({ children, place = "bottom-6 right-6" }: { children: React.ReactNode; place?: string }) {
  const phone = place === "phone";
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const addToast = useCallback((variant: ToastVariant, message: string) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => {
      // The same message is not stacked while it is still on screen.
      if (prev.some((t) => t.variant === variant && t.message === message)) return prev;
      const next = [...prev, { id, variant, message, createdAt: Date.now() }];
      // Keep only the most recent MAX_TOASTS
      return next.slice(-MAX_TOASTS);
    });
  }, []);

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // A write whose DOCUMENT saved but whose downstream MOVEMENT did not — a job
  // card that saved while the raw-material consume and its cost-ledger row
  // failed, a PO that saved while the sister company got no mirror order.
  // api-client raises these off the response body so every route that adopts
  // `movementErrors` is surfaced without touching its call site.
  //
  // WARNING, not error: the save itself really did succeed, and telling the
  // operator it failed would be a different lie from the one this fixes.
  useEffect(() => {
    const onMovementError = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (typeof detail === "string" && detail) addToast("warning", detail);
    };
    window.addEventListener("hookka:movement-error", onMovementError);
    return () =>
      window.removeEventListener("hookka:movement-error", onMovementError);
  }, [addToast]);

  // Something tapped (a PDF button) whose file did not come: src/lib/missing-file.ts.
  useEffect(() => {
    const onDidNotOpen = (e: Event) => addToast("warning", (e as CustomEvent<string>).detail);
    window.addEventListener("hookka:did-not-open", onDidNotOpen);
    return () => window.removeEventListener("hookka:did-not-open", onDidNotOpen);
  }, [addToast]);

  // A list that stopped at its newest N rows (X-List-Truncated). Warn once per
  // list per session — the page re-fetches on every filter change and a toast
  // each time would be noise.
  useEffect(() => {
    const onTruncated = (e: Event) => {
      const d = (e as CustomEvent<{ path?: string; cap?: number }>).detail;
      const path = d?.path ?? "";
      if (!d?.cap || warnedTruncated.has(path)) return;
      warnedTruncated.add(path);
      addToast(
        "warning",
        `${listName(path)}: only the newest ${d.cap} records are shown. Use the date range, status or search to find older ones.`,
      );
    };
    window.addEventListener("hookka:list-truncated", onTruncated);
    return () => window.removeEventListener("hookka:list-truncated", onTruncated);
  }, [addToast]);

  // The same object for the life of the page: an effect that shows a message
  // depends on it, and a new one per message would make that effect run forever.
  const value = useMemo<ToastContextValue>(() => ({ toast: {
    success: (message: string) => addToast("success", message),
    // Central safety net (owner directive): every error toast is run through
    // humanizeError, so no page can leak an HTTP code / raw backend string /
    // DB field name to an operator even if its call site passes one. A clean
    // message (or a plain caller fallback) passes through unchanged.
    error: (message: string) => addToast("error", humanizeError(message)),
    warning: (message: string) => addToast("warning", message),
    info: (message: string) => addToast("info", message),
  } }), [addToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}

      {/* Portal-style fixed container: `place` classes, or bottom centre on the phone */}
      <div
        aria-label="Notifications"
        className={phone ? "pointer-events-none fixed z-[9999] flex flex-col-reverse items-center gap-2" : cn("fixed z-[9999] flex flex-col-reverse gap-2", place)}
        // Same height as the comms-kit toast (safe area is inside the tab bar variable).
        style={phone ? { left: 16, right: 16, bottom: aboveTabBar(54) } : undefined}
      >
        {toasts.map((item) => (
          <SingleToast key={item.id} item={item} onDismiss={removeToast} phone={phone} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast must be used inside <ToastProvider>");
  }
  return ctx;
}
