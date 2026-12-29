// useBackToClose — the phone Back button closes an open sheet instead of leaving the page (Phase 6 D6-M11).
//
// While a sheet is open it holds ONE history entry on the same URL. Back pops that entry and the sheet closes; closing the
// sheet by its own X / backdrop / Esc pops the entry it pushed, so the history never grows. Opt-in per sheet (the shared
// <Sheet> takes `backToClose`), used on the Home dashboard,
// Employees and new purchase order / invoice sheets.
//
// One window listener serves every open sheet through a stack: Back closes the TOP one only, and the pop a sheet makes when
// it closes itself is swallowed (`ignore`) so it cannot close the sheet beneath it. A sheet that goes away because the page
// navigated (a row opened a record) does NOT pop: the navigation already left the page (checked via the entry's state).
// That leaves its sheet entry behind the new page; when Back lands on such a leftover entry (no sheet is open for it) we step
// back once more, so coming back from the record does not need a second Back press.
import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";

type Entry = { close: () => void; idx?: number };
const stack: Entry[] = [];
const leftover = new Set<number>(); // router history idx of sheet entries left behind by a navigation
let ignore = 0;
let listening = false;

function onPop() {
  if (ignore > 0) { ignore--; return; }
  const top = stack.pop();
  if (top) { top.close(); return; }
  const st = window.history.state as { idx?: number; usr?: { sheet?: boolean } } | null;
  if (st?.usr?.sheet && typeof st.idx === "number" && leftover.delete(st.idx)) window.history.back();
}

const histIdx = () => (window.history.state as { idx?: number } | null)?.idx;

export function useBackToClose(active: boolean, onClose: () => void) {
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const closeRef = useRef(onClose);
  const navRef = useRef(navigate);
  const urlRef = useRef(`${pathname}${search}${hash}`);
  useEffect(() => { closeRef.current = onClose; navRef.current = navigate; urlRef.current = `${pathname}${search}${hash}`; });

  useEffect(() => {
    if (!active) return;
    let entry: Entry | null = null;
    // Pushed on the next tick, not in the effect body: React StrictMode (dev) runs every effect, undoes it and runs it again, and
    // a push + pop + push in one tick leaves the router's own pending navigations in a different state than a single open.
    const timer = window.setTimeout(() => {
      if (!listening) { window.addEventListener("popstate", onPop); listening = true; }
      entry = { close: () => closeRef.current() };
      stack.push(entry);
      navRef.current(urlRef.current, { state: { sheet: true } });
      const e = entry;
      window.setTimeout(() => { if ((window.history.state as { usr?: { sheet?: boolean } } | null)?.usr?.sheet) e.idx = histIdx(); }, 0);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      if (!entry) return; // never pushed (undone before the tick)
      const at = stack.indexOf(entry);
      if (at < 0) return; // Back already popped it (and closed the sheet)
      stack.splice(at, 1);
      // Pop only while the page is still ON the entry this sheet pushed. If the page navigated meanwhile (a row opened a
      // record) the current entry is the new page's, and going back would undo that navigation. This also covers a sheet that
      // is unmounted, not just hidden, when it closes.
      if (!(window.history.state as { usr?: { sheet?: boolean } } | null)?.usr?.sheet) {
        const now = histIdx();
        if (entry.idx !== undefined && now !== undefined && now > entry.idx) leftover.add(entry.idx);
        return;
      }
      ignore++;
      navRef.current(-1);
    };
  }, [active]);
}
