// Reporting a message or a person to the management (app store rule for
// content people post). One list of words for the screens and the server.

export const REPORT_REASONS = ["rude", "sexual", "spam", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REASON_LABELS: Record<ReportReason, string> = {
  rude: "Rude or threatening",
  sexual: "Sexual",
  spam: "Not work related or spam",
  other: "Something else",
};

export const MAX_REPORT_NOTE = 500;

export const POSTING_RULES =
  "Keep it for work. No threats, insults, sexual content, or private details that are not needed for the job. Messages that break this can be removed.";

export type ReportKind = "announcement" | "ai_answer";
/** What is reported: the message itself, or the person who posted it. */
export type ReportAbout = "message" | "person";

export type ReportRequest = {
  kind: ReportKind;
  ref: string;
  about: ReportAbout;
  reason: ReportReason;
  note: string;
  /** AI answers only: the chat the answer is in. */
  conversationId?: string;
};

export const isReportReason = (v: unknown): v is ReportReason =>
  typeof v === "string" && (REPORT_REASONS as readonly string[]).includes(v);

export type ReportWords = {
  message: string;
  person: string;
  /** Who receives it. */
  to: string;
  reasons: Record<ReportReason, string>;
  note: string;
  send: string;
  cancel: string;
  thanks: string;
  failed: string;
};

export const REPORT_WORDS: ReportWords = {
  message: "Report message",
  person: "Report this person",
  to: "Your report goes to the management.",
  reasons: REASON_LABELS,
  note: "Note (optional)",
  send: "Send report",
  cancel: "Cancel",
  thanks: "Thank you. Your report was sent to the management.",
  failed: "That report could not be sent. Please try again.",
};
