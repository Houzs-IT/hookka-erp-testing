// What the bar of a computer page on a phone offers. The lines are read from the page when a sheet opens, and pressing
// one presses the page's own button (lib/phone-head.ts pressHidden).
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { OPEN_PHONE_FILTERS } from "@/components/ui/phone-filter-button";
import { watchPhonePage, type PhonePage, type RowMenu } from "./card-tables";
import { commandFacts, filterBoxes, pressHidden, refreshFilterCounts, type HeadState } from "./phone-head";

export type PhoneLine = { word: string; danger?: boolean; disabled?: boolean; why?: string; press: () => void };
export type PhoneLines = { title: string; lines: PhoneLine[] };
export type PhoneBar = { add: string | null; addOff: boolean; more: boolean };

const lineOf = (el: HTMLElement, holder: HTMLElement | null, mark?: string): PhoneLine => ({ ...commandFacts(el), press: () => pressHidden(el, holder, mark) });

/** Watches the page in `body`, shown at `path`; returns what its bar and its sheets show. */
export function usePhonePage(body: RefObject<HTMLDivElement | null>, path: string) {
  const page = useRef<PhonePage | null>(null);
  const [bar, setBar] = useState<PhoneBar>({ add: null, addOff: false, more: false });
  const [open, setOpen] = useState<PhoneLines | null>(null);
  const [filters, setFilters] = useState<HTMLElement[] | null>(null);

  useEffect(() => {
    const root = body.current;
    if (!root) return;
    const onHead = (h: HeadState) => {
      const add = h.main ? commandFacts(h.main) : null;
      const next = { add: add?.word ?? null, addOff: !!add?.disabled, more: h.folded.length > 0 || !!root.querySelector("table[data-compact] td[data-tick]") };
      setBar((b) => (b.add === next.add && b.addOff === next.addOff && b.more === next.more ? b : next));
    };
    const onRowMenu = ({ row, buttons, details }: RowMenu) => {
      const lines = buttons.map((b) => lineOf(b, row, "data-acting"));
      if (details) lines.push({ word: row.hasAttribute("data-card-open") ? "Show less" : "Show all details", press: () => row.toggleAttribute("data-card-open") });
      setOpen({ title: row.querySelector('td[data-card="title"]')?.textContent?.trim() || "Actions", lines });
    };
    page.current = watchPhonePage(root, onHead, onRowMenu);
    const show = (e: Event) => {
      const boxes = filterBoxes(root, e.target as Element);
      if (boxes.length) setFilters(boxes);
    };
    root.addEventListener(OPEN_PHONE_FILTERS, show);
    return () => {
      root.removeEventListener(OPEN_PHONE_FILTERS, show);
      page.current?.stop();
      page.current = null;
    };
  }, [body]);

  // Another page: no sheet of the last one stays open, and nothing is being ticked there yet.
  useEffect(() => () => {
    page.current?.select(false);
    setOpen(null);
    setFilters(null);
  }, [path]);

  const pressAdd = () => {
    const h = page.current?.head();
    if (h?.main) pressHidden(h.main, h.heads.find((x) => x.contains(h.main)) ?? null);
  };
  const openMore = () => {
    const p = page.current;
    const root = body.current;
    if (!p || !root) return;
    const h = p.head();
    const lines = h.folded.map((el) => lineOf(el, h.heads.find((x) => x.contains(el)) ?? null));
    if (p.canSelect()) {
      if (!p.selecting()) lines.push({ word: "Select", press: () => p.select(true) });
      else {
        const all = root.querySelector<HTMLInputElement>('table[data-compact] th[data-select-all] input[type="checkbox"]');
        if (all) lines.push({ word: "Select all", press: () => all.click() });
        lines.push({ word: "Stop selecting", press: () => p.select(false) });
      }
    }
    setOpen({ title: "More", lines });
  };

  const closeLines = useCallback(() => setOpen(null), []);
  const closeFilters = useCallback(() => setFilters(null), []);
  useEffect(() => {
    if (!filters && body.current) refreshFilterCounts(body.current);
  }, [filters, body]);
  return { bar, pressAdd, openMore, lines: open, closeLines, filters, closeFilters };
}
