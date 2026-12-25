/** The two halves of a group that failed together. Trying each half, and so on
 *  down, finds one bad row among 250 in about 16 tries instead of 250. */
export const halves = <T>(rows: T[]): T[][] => {
  const middle = Math.ceil(rows.length / 2);
  return [rows.slice(0, middle), rows.slice(middle)];
};
