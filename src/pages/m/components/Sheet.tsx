// Sheet — bottom-sheet overlay used for filters, quick actions, and (later)
// create/edit forms. Slides up from the bottom, dimmed backdrop, drag handle,
// optional title. Closes on backdrop tap / Esc.
import { type CSSProperties, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { M, M_MAX_WIDTH } from "../theme";
import { useResponsiveLayout } from "../lib/responsive-layout";
import { useTabHidden } from "../../dashboards/keep-alive";
import { useBackToClose } from "../lib/use-back-to-close";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { closeUnlessKept } from "@/lib/escape-stack";
import { DISCARD_TITLE } from "@/lib/use-discard-guard";

type Props = {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  /**
   * Optional (Products Hub v2, 2026-10-21): render no drag handle, no title
   * row and no content padding, so the caller draws its own header (e.g. an
   * edge-to-edge photo). `title` still names the dialog for screen readers.
   * Focus trap, Esc, backdrop close and scroll lock are unchanged.
   * Omitted = the standard sheet, exactly as before.
   */
  bare?: boolean;
  /** Optional phone top-corner radius; omitted = 20, as before. */
  phoneRadius?: number;
  /** Optional extra style for the sheet panel (Home Sales v12 glass sheet); omitted = unchanged. */
  panelStyle?: CSSProperties;
  /** Render into document.body. A sheet opened from inside a card with backdrop-filter / transform / filter would otherwise
   *  be trapped in that card (position:fixed is relative to such an ancestor). Omitted = rendered in place, as before. */
  portal?: boolean;
  /** Phone Back closes this sheet instead of leaving the page (see use-back-to-close.ts). Omitted = off, as before. */
  backToClose?: boolean;
  /**
   * A tap beside the sheet (or Esc) asks "Discard your changes?" first, as the computer's
   * popups do. `true` = the caller knows something is unsaved; "typed" = as soon as anything in the
   * sheet was typed, ticked or picked from a list. The sheet's own Close and Cancel do not ask.
   */
  unsaved?: boolean | "typed";
};

/** Mounted only while a back-to-close sheet is open, so sheets without the prop need no router context. */
function BackToClose({ onClose }: { onClose: () => void }) {
  useBackToClose(true, onClose);
  return null;
}

export function Sheet({ open: wanted, onClose, title, children, bare = false, phoneRadius = 20, panelStyle, portal = false, backToClose = false, unsaved }: Props) {
  // A sheet of a dashboard tab kept behind the others must not cover the one on screen.
  const tabHidden = useTabHidden();
  const open = wanted && !tabHidden;
  const { mode, railWidth } = useResponsiveLayout();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [typed, setTyped] = useState(false);
  if (typed && !wanted) setTyped(false); // the next opening starts clean
  const { confirm } = useConfirm();
  const state = useRef({ dirty: false, onClose });
  useEffect(() => {
    state.current = { dirty: unsaved === true || (unsaved === "typed" && typed), onClose };
  });
  const asking = useRef(false);
  /** Leaving by accident is possible here: asks when something would be lost. */
  const leave = useCallback(async () => {
    if (asking.current) return;
    asking.current = true;
    try {
      await closeUnlessKept({
        dirty: state.current.dirty,
        close: () => state.current.onClose(),
        ask: () => confirm({
          title: DISCARD_TITLE,
          message: "What you entered here will be lost.",
          confirmLabel: "Discard",
          cancelLabel: "Keep editing",
          danger: true,
        }),
      });
    } finally {
      asking.current = false;
    }
  }, [confirm]);
  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (asking.current) return; // the question on top answers the keys
      if (e.key === "Escape") {
        void leave();
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (!focusable.length) {
        e.preventDefault();
        dialogRef.current.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    const frame = requestAnimationFrame(() => {
      const first = dialogRef.current?.querySelector<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href]',
      );
      (first ?? dialogRef.current)?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, [open, leave]);

  if (!open) return null;

  const phone = mode === "phone";
  const layer = (
    <>
    {backToClose && <BackToClose onClose={onClose} />}
    <div
      data-overlay-backdrop
      onClick={() => void leave()}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 60,
        backgroundColor: "rgba(31, 29, 27, 0.45)",
        display: "flex",
        flexDirection: "column",
        justifyContent: phone ? "flex-end" : "center",
        alignItems: "center",
        padding: phone ? 0 : `24px 24px 24px ${railWidth + 24}px`,
      }}
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        onInput={unsaved === "typed" && !typed ? () => setTyped(true) : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={title || "Dialog"}
        tabIndex={-1}
        style={{
          width: "100%",
          maxWidth: phone ? M_MAX_WIDTH : mode === "tablet-portrait" ? 560 : 640,
          backgroundColor: M.paper,
          borderRadius: phone ? `${phoneRadius}px ${phoneRadius}px 0 0` : 20,
          maxHeight: phone ? "85dvh" : "min(760px, calc(100dvh - 48px))",
          overflowY: "auto",
          paddingBottom: "max(16px, env(safe-area-inset-bottom))",
          boxShadow: "0 -8px 30px rgba(31,29,27,0.18)",
          ...panelStyle,
        }}
      >
        {/* Drag handle */}
        {bare ? null : <div style={{ display: "flex", justifyContent: "center", paddingTop: 8 }}>
          <div
            style={{
              width: 40,
              height: 4,
              borderRadius: 9999,
              backgroundColor: M.border,
            }}
          />
        </div>}

        {title && !bare ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "10px 16px 6px",
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 700, color: M.raisin }}>
              {title}
            </div>
            <button
              onClick={onClose}
              aria-label="Close"
              style={{
                // 44x44 target (P13-6). The negative margins give back the space the old 32px box used, so the title row
                // keeps its height and the X glyph stays where it was.
                width: 44,
                height: 44,
                margin: "-6px -6px -6px 0",
                flex: "none",
                background: "none",
                border: "none",
                padding: 0,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <X size={20} strokeWidth={1.75} color={M.muted} />
            </button>
          </div>
        ) : null}

        {bare ? children : <div style={{ padding: "8px 16px 16px" }}>{children}</div>}
      </div>
    </div>
    </>
  );
  return portal && typeof document !== "undefined" ? createPortal(layer, document.body) : layer;
}
