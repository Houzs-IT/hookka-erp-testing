/** Everything a chart draws from, as one text. Name all of it: what is left out does not redraw the chart. */
export const pictureOf = (...drawn: unknown[]): string =>
  JSON.stringify(drawn, (_k, v: unknown) => (v instanceof Set ? [...v] : v));
