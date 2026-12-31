// The sales order list, the customer screens and an email thread asked for the
// user accounts whoever had them open. The Sales role has no users:read, so
// every open got a 403.
import test from "node:test";
import assert from "node:assert/strict";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

globalThis.React = React;
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_stub-loader.mjs", pathToFileURL("./"));
const { useUsersList } = await import(pathToFileURL(resolve(process.cwd(), "src/lib/use-users-list.ts")).href);

function asked(permissions, want) {
  globalThis.__CACHED_FIXTURES__ = permissions ? { "/api/auth/me/permissions": { permissions } } : {};
  globalThis.__CACHED_LOADING__ = permissions ? [] : ["/api/auth/me/permissions"];
  globalThis.__CACHED_REQUESTS__ = [];
  renderToStaticMarkup(h(function Probe() { useUsersList(want); return null; }));
  return globalThis.__CACHED_REQUESTS__.includes("/api/users");
}

test("the user list is asked for only by someone who may read it", () => {
  assert.equal(asked(["users:read"]), true);
  assert.equal(asked(["users:*"]), true);
  assert.equal(asked(["*"]), true);
  assert.equal(asked(["customers:read", "sales-orders:*", "mail-center:update"]), false);
  assert.equal(asked(null), false, "not before the permissions are known");
  assert.equal(asked(["users:read"], false), false, "not before the screen wants it");
});

test("the screens that other roles open ask through it", () => {
  for (const p of [
    "src/pages/sales/index.tsx",
    "src/pages/customers.tsx",
    "src/pages/mail-center/detail.tsx",
    "src/pages/m/screens/customers/CustomersScreen.tsx",
    "src/pages/m/screens/customers/CustomerDetailScreen.tsx",
    "src/pages/m/screens/comms/mail/MailThread.tsx",
  ]) {
    const src = readFileSync(p, "utf8");
    assert.match(src, /useUsersList</, p);
    assert.doesNotMatch(src, /["'`]\/api\/users["'`]\s*(: null|: "")?\s*(,\s*\d+)?\)/, p);
  }
});
