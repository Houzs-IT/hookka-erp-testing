import { useEffect, useRef } from "react";
import { M } from "../theme";

/**
 * "Show more (N more)" under a paged list (lib/use-more-rows.ts). Nothing when all rows are on screen.
 * `auto` presses it when the person comes near it; `retry` replaces it after rows failed to load.
 */
export function MoreRows({ hidden, onMore, auto = false, retry }: { hidden: number; onMore: () => void; auto?: boolean; retry?: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const press = useRef(onMore);
  useEffect(() => { press.current = onMore; });
  // Watched again after every page (`hidden` changes), so a button still on screen asks again.
  useEffect(() => {
    const el = ref.current;
    if (!auto || retry || !el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) press.current(); }, { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [auto, retry, hidden]);
  if (hidden <= 0 && !retry) return null;
  const button = (
    <button
      ref={ref}
      type="button"
      onClick={retry ?? onMore}
      style={{
        gridColumn: "1 / -1",
        marginTop: 3,
        padding: "12px 0",
        borderRadius: 12,
        border: `1px solid ${M.hairline}`,
        backgroundColor: M.card,
        color: M.ink,
        fontFamily: "inherit",
        fontSize: 14,
        fontWeight: 700,
        cursor: "pointer",
        WebkitTapHighlightColor: "transparent",
      }}
    >
      {retry ? "Couldn’t load the orders. Try again" : `Show more (${hidden} more)`}
    </button>
  );
  // An alert of the page's own: the shell's banner (load-notice.tsx) then steps aside.
  return retry ? <div role="alert" style={{ display: "contents" }}>{button}</div> : button;
}
