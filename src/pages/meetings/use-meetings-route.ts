import { useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { useTodayMY } from "@/lib/use-today";
import { isMeetingsTab, isoDay, isView, type CalView, type MeetingsTab } from "./meetings";

export type MeetingsRoute = {
  tab: MeetingsTab;
  view: CalView;
  anchor: number;
  patch: (changes: Record<string, string | null>) => void;
  setAnchor: (timestamp: number) => void;
};

export function useMeetingsRoute(): MeetingsRoute {
  const [params, setParams] = useSearchParams();
  const tab: MeetingsTab = isMeetingsTab(params.get("tab")) ? (params.get("tab") as MeetingsTab) : "calendar";
  const narrow = typeof window !== "undefined" && window.innerWidth < 768;
  const view: CalView = isView(params.get("view")) ? (params.get("view") as CalView) : narrow ? "day" : "week";
  const dateParam = params.get("date");
  const today = new Date(`${useTodayMY()}T00:00:00`).getTime();
  const anchor = dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? new Date(`${dateParam}T00:00:00`).getTime() : today;
  const patch = useCallback((changes: Record<string, string | null>) => {
    setParams((prev) => {
      const nextParams = new URLSearchParams(prev);
      for (const [key, value] of Object.entries(changes)) { if (value === null) nextParams.delete(key); else nextParams.set(key, value); }
      return nextParams;
    }, { replace: true });
  }, [setParams]);
  const setAnchor = (timestamp: number) => patch({ date: isoDay(timestamp) });
  return { tab, view, anchor, patch, setAnchor };
}
