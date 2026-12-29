// The one "Filter" button of a computer page on a phone, beside its search box. It opens a bottom sheet with the page's
// own controls: whatever stands in a [data-phone-filters] box (src/pages/m/lib/phone-head.ts). On a computer: nothing.
import { useState } from "react";
import { onPhonePage } from "@/lib/phone-page";

export const OPEN_PHONE_FILTERS = "phone-page:filters";

export function PhoneFilterButton() {
  const [phone] = useState(onPhonePage);
  if (!phone) return null;
  return (
    <button
      type="button"
      data-filter-button
      aria-haspopup="dialog"
      onClick={(e) => e.currentTarget.dispatchEvent(new CustomEvent(OPEN_PHONE_FILTERS, { bubbles: true }))}
      className="h-10 shrink-0 rounded-lg border border-[#D8D1C3] bg-white px-3 text-sm font-semibold text-[#374151]"
    >
      Filter
    </button>
  );
}
