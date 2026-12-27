// The bar buttons ("+", "⋯") and the bottom sheets of a computer page on a phone (lib/use-phone-page.ts).
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { MoreHorizontal, Plus } from "lucide-react";
import { M } from "../theme";
import type { PhoneBar, PhoneLines } from "../lib/use-phone-page";
import { Sheet } from "./Sheet";

const round = (main: boolean): CSSProperties => ({
  width: 40, height: 44, padding: 0, border: "none", background: "none", display: "flex", alignItems: "center", justifyContent: "center",
  color: main ? "#fff" : M.raisin, cursor: "pointer", flex: "none", WebkitTapHighlightColor: "transparent",
});

export function PhoneBarButtons({ bar, onAdd, onMore }: { bar: PhoneBar; onAdd: () => void; onMore: () => void }) {
  return (
    <span style={{ display: "flex", alignItems: "center" }}>
      {bar.add ? (
        <button type="button" aria-label={bar.add} disabled={bar.addOff} onClick={onAdd} style={{ ...round(true), opacity: bar.addOff ? 0.5 : 1 }}>
          <span style={{ width: 34, height: 34, borderRadius: 17, background: "#6B5C32", display: "flex", alignItems: "center", justifyContent: "center" }}><Plus size={20} /></span>
        </button>
      ) : null}
      {bar.more ? (
        <button type="button" aria-label="More" aria-haspopup="dialog" onClick={onMore} style={round(false)}><MoreHorizontal size={22} /></button>
      ) : null}
    </span>
  );
}

export function LinesSheet({ open, onClose }: { open: PhoneLines | null; onClose: () => void }) {
  return (
    <Sheet open={!!open} onClose={onClose} title={open?.title}>
      <div style={{ display: "flex", flexDirection: "column" }}>
        {open?.lines.map((l, i) => (
          <button
            key={`${i}${l.word}`}
            type="button"
            disabled={l.disabled}
            // The sheet goes first: it gives the focus and the scrolling back before the page's button acts.
            onClick={() => { onClose(); // eslint-disable-next-line no-restricted-syntax -- one shot, outside React
              setTimeout(l.press, 0); }}
            style={{ minHeight: 48, padding: "8px 2px", textAlign: "left", fontSize: 15, fontWeight: 600, background: "none", border: "none", borderTop: i ? `1px solid ${M.border}` : "none", color: l.danger ? "#A8322A" : M.raisin, opacity: l.disabled ? 0.45 : 1 }}
          >
            {l.word}
            {l.why ? <span style={{ display: "block", fontSize: 12, fontWeight: 400 }}>{l.why}</span> : null}
          </button>
        ))}
      </div>
    </Sheet>
  );
}

const HEAD = 52;
const FOOT = 68;

/** The page's filter boxes shown as one bottom sheet. They stay where React put them and are only fixed above this
 *  panel, one on top of the other, so nothing about them is copied. */
export function FilterSheet({ boxes, onClose }: { boxes: HTMLElement[]; onClose: () => void }) {
  const [height, setHeight] = useState(0);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = before; };
  }, []);

  useLayoutEffect(() => {
    for (const b of boxes) b.setAttribute("data-in-sheet", "");
    const place = () => {
      const room = window.innerHeight * 0.85 - HEAD - FOOT;
      const natural = boxes.map((b) => { b.style.removeProperty("--sheet-max"); return b.scrollHeight; });
      const sum = natural.reduce((n, h) => n + h, 0);
      const heights = natural.map((h) => (sum > room ? Math.floor((h / sum) * room) : h));
      let bottom = FOOT;
      for (let i = boxes.length - 1; i >= 0; i -= 1) {
        if (sum > room) boxes[i].style.setProperty("--sheet-max", `${heights[i]}px`);
        boxes[i].style.setProperty("--sheet-bottom", `${bottom}px`);
        bottom += heights[i];
      }
      setHeight(bottom - FOOT);
    };
    place();
    const size = new ResizeObserver(place);
    for (const b of boxes) for (const c of [b, ...b.children]) size.observe(c);
    const more = new MutationObserver(place);
    for (const b of boxes) more.observe(b, { childList: true, subtree: true });
    window.addEventListener("resize", place);
    panel.current?.focus();
    return () => {
      size.disconnect();
      more.disconnect();
      window.removeEventListener("resize", place);
      for (const b of boxes) {
        b.removeAttribute("data-in-sheet");
        b.style.removeProperty("--sheet-max");
        b.style.removeProperty("--sheet-bottom");
      }
    };
  }, [boxes]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) onClose(); };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose]);

  return (
    <>
      <div data-overlay-backdrop onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 60, background: "rgba(31, 29, 27, 0.45)" }} />
      <div
        ref={panel}
        role="dialog"
        aria-label="Filter"
        tabIndex={-1}
        style={{ position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 61, height: `calc(${height + HEAD + FOOT}px + env(safe-area-inset-bottom, 0px))`, background: "#FAF8F4", color: "#1F1D1B", borderRadius: "20px 20px 0 0", outline: "none", display: "flex", flexDirection: "column", justifyContent: "space-between" }}
      >
        <div style={{ padding: "16px 16px 0", fontSize: 16, fontWeight: 700 }}>Filter</div>
        <div style={{ padding: "10px 16px calc(12px + env(safe-area-inset-bottom, 0px))" }}>
          <button type="button" onClick={onClose} style={{ width: "100%", height: 46, border: "none", borderRadius: 12, background: "#6B5C32", color: "#fff", fontSize: 15, fontWeight: 700 }}>Show the list</button>
        </div>
      </div>
    </>
  );
}
