// A page somebody may not open, and an address that is no page: both say so in words, on the computer layout.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");

test("an address that matches no page shows a page that says so, with a way home", () => {
  const routes = read("src/dashboard-routes.tsx");
  const elements = routes.slice(routes.indexOf("export const DASHBOARD_ROUTE_ELEMENTS"));
  assert.match(elements, /\.concat\(<Route key="\*" path="\*" element=\{<PageNotFound \/>\} \/>\)/);
  const page = read("src/components/layout/page-not-found.tsx");
  assert.match(page, />Page not found</);
  assert.match(page, /<Link to="\/"/);
});

test("both page guards say why somebody was moved, through the one message", () => {
  for (const f of ["RequirePermission", "RequireRole"]) {
    const code = read(`src/components/auth/${f}.tsx`);
    assert.match(code, /useSayWhyMoved\(/, f);
    assert.match(code, /You don't have access to .*Ask a Super Admin if you need it\. You are back on your home page\./, f);
    assert.doesNotMatch(code, /useToast/, `${f} keeps the message in one place`);
  }
});

test("the message box is the same object after every message", () => {
  // A new one per message re-ran the effect that shows the message, for ever, and the page they were moved to never appeared.
  const toast = read("src/components/ui/toast.tsx");
  assert.match(toast, /const value = useMemo<ToastContextValue>\(/);
  assert.match(toast, /<ToastContext\.Provider value=\{value\}>/);
});

test("on a phone a closed page says so where the person is, instead of moving them", () => {
  for (const f of ["RequirePermission", "RequireRole"]) {
    assert.match(read(`src/components/auth/${f}.tsx`), /phone\)? return <NoAccess /, f);
  }
  assert.match(read("src/components/auth/NoAccess.tsx"), /Ask a Super Admin if you need it\./);
});
