// The one-time notice before a person's first post: what may not be written.
// Remembered on this device per account.
import { createElement, useCallback } from "react";
import { Check, MessageSquare } from "lucide-react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { getCurrentUser } from "@/lib/auth";
import { POSTING_RULES } from "@/lib/content-report";

/** The same sentences, one ticked line each. */
export const rulesList = () =>
  createElement(
    "ul",
    { className: "space-y-3" },
    (POSTING_RULES.match(/[^.]+\./g) ?? [POSTING_RULES]).map((rule) =>
      createElement(
        "li",
        { key: rule, className: "flex gap-3" },
        createElement(Check, { className: "mt-0.5 h-5 w-5 shrink-0 text-[#6B5C32]", "aria-hidden": true }),
        createElement("span", null, rule.trim()),
      ),
    ),
  );

/** Resolves true when the signed-in person has agreed, asking them the first time. */
export function usePostingRules(): () => Promise<boolean> {
  const { confirm } = useConfirm();
  return useCallback(async () => {
    const key = `hookka.postingRules.${getCurrentUser()?.id ?? ""}`;
    try {
      if (localStorage.getItem(key)) return true;
    } catch { /* storage closed: ask again */ }
    const agreed = await confirm({ title: "Before you post", message: rulesList(), sheetIcon: createElement(MessageSquare, { className: "h-7 w-7" }), confirmLabel: "I agree", cancelLabel: "Not now" });
    if (agreed) {
      try {
        localStorage.setItem(key, "1");
      } catch { /* asked again next time */ }
    }
    return agreed;
  }, [confirm]);
}
