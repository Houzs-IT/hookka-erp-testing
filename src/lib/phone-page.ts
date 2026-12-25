// Is this computer page being shown on a phone (inside the phone frame, layouts/DashboardLayout)? Long tables then
// render as cards of differing heights, so fixed-row-height windowing is switched off.
import { prefersDesktop, shouldRedirectToMobile } from "./prefer-desktop.ts";

export function onPhonePage(): boolean {
  return typeof navigator !== "undefined" && shouldRedirectToMobile(navigator.userAgent, prefersDesktop());
}
