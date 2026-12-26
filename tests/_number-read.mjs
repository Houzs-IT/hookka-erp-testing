// Document numbers are read through `batch` (lib/monthly-number.ts), so the
// connection cache cannot answer them. A stub that treats every batch as a
// save asks here first: true for that one read.
export const isNumberRead = (stmts) =>
  stmts.length === 1 && /^SELECT \w+ FROM \w+ WHERE .*LTRIM\(SUBSTR\(/.test(stmts[0].sql ?? stmts[0].q ?? "");
