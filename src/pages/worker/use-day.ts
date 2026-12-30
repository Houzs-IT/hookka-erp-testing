import { useEffect, useState } from "react";
import { todayYmdMY } from "@/lib/utils";

/** Today's date in Malaysia, read again each time the phone is opened. */
export function useDay(): string {
  const [day, setDay] = useState(todayYmdMY);
  useEffect(() => {
    const look = () => {
      if (!document.hidden) setDay(todayYmdMY());
    };
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);
  return day;
}
