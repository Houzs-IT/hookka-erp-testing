// The rack list on a page: keeps it on the phone and draws it again when it changes.

import { useEffect, useState, useSyncExternalStore } from "react";
import { createRackList, type Box, type Post } from "./rack-list";

/** `keepAs` = the name it is kept under on this phone. `post` puts the boxes on the rack. */
export function useRackList(keepAs: string, post: (rackId: string, boxes: Box[]) => Promise<Post>) {
  const [list] = useState(() =>
    createRackList({
      post,
      store: {
        read: () => localStorage.getItem(keepAs),
        write: (text) => (text === null ? localStorage.removeItem(keepAs) : localStorage.setItem(keepAs, text)),
      },
    }),
  );
  // The phone's own camera opens every rack in a new tab: what one tab saved must
  // not wait in the other one to be saved again.
  useEffect(() => {
    const onChange = (e: StorageEvent) => {
      if (e.key === keepAs) list.sync();
    };
    window.addEventListener("storage", onChange);
    return () => window.removeEventListener("storage", onChange);
  }, [keepAs, list]);
  return { list, state: useSyncExternalStore(list.watch, list.state) };
}
