// FullPageFrame — a computer page on a phone: the phone's header (Back, the page name, the menu) over the page.
// The computer pages have their own fixed light colours, so the area around them stays light with dark text even
// when the phone is in dark mode.
import { useEffect, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { titleForPath } from "@/lib/route-titles";
import { MORE_GROUPS } from "../nav";
import { useBack } from "../lib/use-back";
import { watchCardTables } from "../lib/card-tables";
import "../card-tables.css";
import { MobileHeader } from "./MobileHeader";
import { MenuButton } from "./MenuButton";

/** The page's name: what its menu row says, else the computer's own title. */
function fullPageTitle(pathname: string, search: string): string {
  const items = MORE_GROUPS.flatMap((g) => g.items);
  const tab = new URLSearchParams(search).get("tab");
  const exact = tab ? items.find((i) => i.path === `${pathname}?tab=${tab}`) : undefined;
  return (exact ?? items.find((i) => i.path === pathname))?.label ?? titleForPath(pathname);
}

export function FullPageFrame({ children }: { children: ReactNode }) {
  const goBack = useBack();
  const { pathname, search } = useLocation();
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => (body.current ? watchCardTables(body.current) : undefined), []);
  // For what a page puts outside this frame (the bar of actions for ticked rows).
  useEffect(() => {
    document.body.setAttribute("data-phone-full-page", "");
    return () => {
      document.body.removeAttribute("data-phone-full-page");
    };
  }, []);
  return (
    <>
      <MobileHeader title={fullPageTitle(pathname, search)} onBack={() => goBack()} trailing={<MenuButton edge={0} />} />
      <div ref={body} data-full-page data-theme="light" style={{ padding: "12px 12px 0", overflowX: "auto", backgroundColor: "#FAF8F4", color: "#1F1D1B", colorScheme: "light" }}>
        {children}
      </div>
    </>
  );
}
