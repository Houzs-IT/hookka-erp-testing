// Print rules for a label roll: put ONLY the sticker container on the paper.
//
// The old rules made everything else `visibility: hidden`, which still takes up
// height: the app around the stickers pushed past the last label and the printer
// fed a blank one (owner 2026-12-21: "为什么两个sticker？出来一张 浪费了"). Now
// everything that is not the container, or one of its ancestors, is
// `display: none`, and the ancestors are flattened (no height, padding or
// scroll box of their own), so N stickers are exactly N labels.
export function labelPrintCss(containerId: string, width: string): string {
  const p = `#${containerId}`;
  return `
              html, body { background: #fff !important; height: auto !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; }
              body *:not(:has(${p})):not(${p}):not(${p} *) { display: none !important; }
              body *:has(${p}) {
                display: block !important; position: static !important; transform: none !important;
                width: auto !important; height: auto !important; min-height: 0 !important; max-height: none !important;
                margin: 0 !important; padding: 0 !important; border: 0 !important; overflow: visible !important;
              }
              ${p} { display: block !important; width: ${width} !important; margin: 0 !important; padding: 0 !important; }`;
}
