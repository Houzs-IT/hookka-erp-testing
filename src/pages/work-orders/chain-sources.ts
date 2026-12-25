/** The sales orders behind a production order's pieces: "SO-2611-011-02" -> "SO-2611-011". */
export function salesOrderNos(lines: { cards: { poNo: string; isStock: boolean }[] }[]): string[] {
  const nos = lines.flatMap((l) => l.cards.filter((c) => !c.isStock && c.poNo.startsWith("SO-")).map((c) => c.poNo.replace(/^(SO-\d+-\d+)-\d+$/, "$1")));
  return [...new Set(nos)].sort();
}
