// Employee numbers as people type them. The office issues EMP-### (and OSC-###);
// a worker may type "88", "088" or "emp0088" for EMP-088.

/** The form two spellings of one number share: "EMP-088", "emp88", "88" -> "88"; "OSC-001" -> "OSC1". */
export function empNoKey(raw: string): string {
  const s = (raw || "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
  const m = s.match(/^([A-Z]*?)0*(\d+)$/);
  if (!m) return s;
  return (m[1] === "EMP" ? "" : m[1]) + m[2];
}

/** What the sign-in screen shows beside the box: "88" -> "EMP-088". */
export function canonEmp(raw: string): string {
  const s = (raw || "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
  const m = s.match(/^(?:EMP)?0*(\d+)$/);
  return m ? "EMP-" + m[1].padStart(3, "0") : s;
}
