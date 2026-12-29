// The one-time notice before a person's first post: what may not be written.
// Remembered on this device per account.
import { useCallback } from "react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { getCurrentUser } from "@/lib/auth";
import { POSTING_RULES } from "@/lib/content-report";

/** Resolves true when the signed-in person has agreed, asking them the first time. */
export function usePostingRules(): () => Promise<boolean> {
  const { confirm } = useConfirm();
  return useCallback(async () => {
    const key = `hookka.postingRules.${getCurrentUser()?.id ?? ""}`;
    try {
      if (localStorage.getItem(key)) return true;
    } catch { /* storage closed: ask again */ }
    const agreed = await confirm({ title: "Before you post", message: POSTING_RULES, confirmLabel: "I agree", cancelLabel: "Not now" });
    if (agreed) {
      try {
        localStorage.setItem(key, "1");
      } catch { /* asked again next time */ }
    }
    return agreed;
  }, [confirm]);
}
