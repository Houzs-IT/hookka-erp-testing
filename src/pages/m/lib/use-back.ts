// useBack — the one Back handler for phone/tablet screens. See back-target.ts for the rule and why.
import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { historyIdx, previousEntry } from "@/lib/nav-trail";
import { resolveBack } from "./back-target";

/** `fallback` overrides the route-parent default (e.g. a tab-less module that should land on /m/more). */
export function useBack(fallback?: string): () => void {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return useCallback(() => {
    const idx = historyIdx(window.history.state);
    const d = resolveBack({ idx, previousPath: previousEntry(idx), pathname, fallback });
    if (d.kind === "history") navigate(-1);
    else navigate(d.to, { replace: true });
  }, [navigate, pathname, fallback]);
}
