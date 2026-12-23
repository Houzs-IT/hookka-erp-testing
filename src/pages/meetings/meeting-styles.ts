import { cn } from "./kit";

export const FIELD_LABEL = "flex min-w-0 flex-col gap-1 text-[13px] font-medium text-raisin";
export const FIELD_BOX = "tap h-8 rounded-md border border-border bg-white px-3 text-[13px] font-normal text-raisin placeholder:text-text-tertiary focus:border-taupe focus:outline-none";
export const FIELD_HINT = "text-[12px] font-normal text-text-tertiary";
export const LABEL_ROW = "inline-flex items-center gap-1.5";
export const BTN = "tap inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-white px-3.5 text-[13px] font-medium text-raisin hover:bg-stone-white disabled:opacity-50";
export const ICON_BTN = "inline-flex min-h-11 min-w-11 items-center justify-center rounded-full text-text-secondary hover:bg-stone-white";
export const CHIP = "tap inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium";
export const chip = (on: boolean) => cn(CHIP, on ? "border-taupe bg-taupe-10 text-taupe-dark" : "border-border bg-white text-raisin");
