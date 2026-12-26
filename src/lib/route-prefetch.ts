// The menu asks for a page's code before the click. dashboard-routes.tsx, which knows every page, answers;
// the menu must not import it, or each release would rename the menu's file and all files that use it (vite.config.ts).
let loadRoute: (href: string) => void = () => {};

export function onPrefetchRoute(load: (href: string) => void): void {
  loadRoute = load;
}

export function prefetchRoute(href: string): void {
  loadRoute(href);
}
