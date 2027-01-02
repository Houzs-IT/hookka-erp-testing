// The signed-out password pages: the branded dark page, one icon in a soft tile, one heading,
// one short line, then the form. Full-width 52px main button, quiet choice under it.
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

export const AUTH_INPUT = "w-full min-h-[52px] rounded-2xl border bg-[#12100D] px-4 py-3 text-base text-[#F4EFE3] placeholder:text-white/45 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#C9B97E]";
export const AUTH_LABEL = "mb-2 block text-sm font-semibold text-[#F4EFE3]";

export function AuthButton({ look = "primary", className, type = "button", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { look?: "primary" | "quiet" }) {
  return (
    <button
      type={type}
      className={cn(
        "flex w-full items-center justify-center rounded-2xl px-4 py-2 text-center font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9B97E] disabled:cursor-not-allowed disabled:opacity-50",
        look === "primary" ? "min-h-[52px] bg-gradient-to-b from-[#A38444] to-[#8B6F32] text-base text-[#14120F]" : "min-h-11 text-sm text-[#C9B97E] hover:underline",
        className,
      )}
      {...props}
    />
  );
}

export function AuthTaskPage({ icon, title, lead, children }: { icon: ReactNode; title: string; lead?: string; children: ReactNode }) {
  // Its own dark colours in both themes: data-theme="light" keeps the app's dark mode from remapping them.
  return (
    <div data-theme="light" className="flex min-h-[100dvh] items-center justify-center bg-[#0F0E0C] px-4 py-[max(1.5rem,env(safe-area-inset-top))]">
      <div className="w-full max-w-[440px] rounded-[26px] border border-[#8B7A4E]/25 bg-[#23201B] p-6 sm:p-8">
        <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#C9B97E]/15 text-[#C9B97E]" aria-hidden="true">
          {icon}
        </div>
        <h1 className="text-2xl font-bold leading-tight text-[#F4EFE3]">{title}</h1>
        {lead && <p className="mt-2 text-[15px] leading-relaxed text-white/70">{lead}</p>}
        <div className="mt-6">{children}</div>
      </div>
    </div>
  );
}
