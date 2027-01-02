// One question or task over the page: a sheet from the bottom on a phone, a centred card on a tablet or
// computer. Heading, one short line, what the person needs, one full-width main button, a quiet second one.
import { useEffect, useId, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { pushEscape } from "@/lib/escape-stack";
import { useBackToClose } from "@/pages/m/lib/use-back-to-close";
import { cn } from "@/lib/utils";

const TONES = {
  brand: "bg-[#6B5C32]/10 text-[#6B5C32]",
  danger: "bg-[#9A3A2D]/10 text-[#9A3A2D]",
  success: "bg-[#4F7C3A]/10 text-[#4F7C3A]",
} as const;

const ACTIONS = {
  primary: "bg-[#6B5C32] text-white hover:bg-[#4D4224]",
  danger: "bg-[#9A3A2D] text-white hover:bg-[#7A2E24]",
  quiet: "text-[#1F1D1B] hover:bg-[#F0ECE9]",
} as const;

export function SheetButton({ look = "primary", className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { look?: keyof typeof ACTIONS }) {
  return (
    <button
      type="button"
      className={cn(
        "flex w-full items-center justify-center rounded-2xl px-4 py-2 text-center text-base font-semibold disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-2",
        look === "quiet" ? "min-h-11" : "min-h-[52px]",
        ACTIONS[look],
        className,
      )}
      {...props}
    />
  );
}

/** Mounted only while a sheet is open inside the app's router: the phone's Back closes the sheet. */
function BackCloses({ onClose }: { onClose: () => void }) {
  useBackToClose(true, onClose);
  return null;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export function TaskSheet({
  title,
  lead,
  icon,
  tone = "brand",
  onClose,
  backCloses = true,
  children,
}: {
  title: string;
  lead?: ReactNode;
  icon?: ReactNode;
  tone?: keyof typeof TONES;
  onClose: () => void;
  /** False only where there is no router (the shared question box). */
  backCloses?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // The panel, not a field: a phone must not raise its keyboard by itself.
    panel.current?.focus();
    const popEscape = pushEscape(() => close.current());
    return () => {
      popEscape();
      document.body.style.overflow = overflow;
      before?.focus();
    };
  }, []);

  const keepFocusInside = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab" || !panel.current) return;
    const all = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE))
      // Tab stops only at the ticked one of a set of choices.
      .filter((el) => !(el instanceof HTMLInputElement && el.type === "radio" && !el.checked));
    const first = all[0];
    const last = all[all.length - 1];
    if (!first) return e.preventDefault();
    const at = document.activeElement;
    if (e.shiftKey && (at === first || at === panel.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && at === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const sheet = (
    <div className="fixed inset-0 z-[90] flex items-end justify-center sm:items-center sm:p-4 print:hidden">
      {backCloses && <BackCloses onClose={() => close.current()} />}
      <div className="absolute inset-0 bg-black/45" aria-hidden="true" onClick={() => close.current()} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={keepFocusInside}
        className="relative max-h-[92dvh] w-full max-w-[440px] overflow-y-auto overscroll-contain rounded-t-[26px] bg-white pl-[max(1.5rem,env(safe-area-inset-left))] pr-[max(1.5rem,env(safe-area-inset-right))] pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-3 text-left text-[#1F1D1B] shadow-2xl outline-none motion-safe:animate-[task-sheet-in_240ms_cubic-bezier(0.32,0.72,0,1)] sm:rounded-[26px] sm:pt-6"
      >
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-[#D8D2CC] sm:hidden" aria-hidden="true" />
        {icon && (
          <div className={cn("mb-4 flex h-14 w-14 items-center justify-center rounded-2xl", TONES[tone])} aria-hidden="true">
            {icon}
          </div>
        )}
        <h2 id={titleId} className="text-[22px] font-bold leading-tight">{title}</h2>
        {lead && <p className="mt-2 text-[15px] leading-relaxed text-[#5A5550]">{lead}</p>}
        {children}
      </div>
    </div>
  );
  // Without a document (a server render in a test) the sheet is drawn in place.
  return typeof document === "undefined" ? sheet : createPortal(sheet, document.body);
}
