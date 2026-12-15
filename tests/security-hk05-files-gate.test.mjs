// ---------------------------------------------------------------------------
// security-hk05-files-gate.test.mjs — HK-05 (security audit 2026-12-15).
//
// /api/files gated reads only for the flow-document types (PO, GRN, PI, DO,
// invoice, return). Every other type — payment vouchers and bank slips,
// journal and bill attachments, worker-penalty evidence — could be listed and
// downloaded by any login. Reading is now deny-by-default (fileReadRule in
// src/lib/flow-files.ts).
//
// Behavioural: the real files router over an in-memory file_assets table of
// ZZTEST rows. fetch is stubbed so nothing can reach storage.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}

// No network from this suite, whatever the code under test tries.
globalThis.fetch = async () => {
  throw new Error("network disabled in security-hk05-files-gate.test.mjs");
};

const ORG = "zztest-org";
const FILES = [
  { id: "zz-pv", resourceType: "payment_voucher", resourceId: "zz-pv-1" },
  { id: "zz-jv", resourceType: "journal_entry", resourceId: "zz-jv-1" },
  { id: "zz-pen", resourceType: "worker-penalty", resourceId: "zz-pen-1" },
  { id: "zz-so", resourceType: "SO", resourceId: "zz-so-1" },
  { id: "zz-ann", resourceType: "announcement", resourceId: "zz-ann-1" },
  { id: "zz-unk", resourceType: "zztest-unknown-type", resourceId: "zz-x-1" },
].map((f) => ({
  ...f,
  orgId: ORG,
  filename: `${f.id}.pdf`,
  contentType: "application/pdf",
  sizeBytes: 10,
  r2Key: `zztest/${f.id}.pdf`,
  uploadedAt: "2026-12-15T00:00:00Z",
}));

function filesDb() {
  return {
    prepare(sql) {
      let bound = [];
      const st = {
        bind(...a) {
          bound = a;
          return st;
        },
        async first() {
          if (/FROM file_assets WHERE id = \? AND orgId = \?/i.test(sql)) {
            return FILES.find((f) => f.id === bound[0] && f.orgId === bound[1]) ?? null;
          }
          return null;
        },
        async all() {
          if (/SELECT \* FROM file_assets WHERE orgId = \?/i.test(sql)) {
            let rows = FILES.filter((f) => f.orgId === bound[0]);
            if (/AND resourceType = \?/i.test(sql)) rows = rows.filter((f) => f.resourceType === bound[1]);
            return { results: rows.map((r) => ({ ...r })) };
          }
          return { results: [] };
        },
        async run() {
          return { success: true };
        },
      };
      return st;
    },
  };
}

async function call(path, role) {
  const { default: files } = await import("../src/api/routes/files.ts");
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", filesDb());
    c.set("orgId", ORG);
    if (role) c.set("userRole", role);
    await next();
  });
  app.route("/api/files", files);
  const env = { SUPABASE_PROJECT_REF: "zztest-ref", SUPABASE_SERVICE_KEY: "zztest-not-a-key" };
  return app.request(`/api/files${path}`, {}, env, { waitUntil() {}, passThroughOnException() {} });
}

test("HK-05: the unfiltered list hides finance, penalty and unknown-type files from Sales", async () => {
  const res = await call("", "SALES");
  assert.equal(res.status, 200);
  const ids = (await res.json()).data.map((f) => f.id).sort();
  assert.deepEqual(ids, ["zz-ann", "zz-so"], "Sales sees its own SO file and the announcement only");
});

test("HK-05: Super Admin still sees every file in the list", async () => {
  const res = await call("", "SUPER_ADMIN");
  const ids = (await res.json()).data.map((f) => f.id);
  assert.equal(ids.length, FILES.length);
});

test("HK-05: listing payment vouchers by type is refused without accounting/payments", async () => {
  const res = await call("?resourceType=payment_voucher", "SALES");
  assert.equal(res.status, 403);
  assert.equal((await res.json()).missingPermission, "accounting:read");
});

test("HK-05: payment-voucher metadata and download are refused to Office (no finance)", async () => {
  for (const path of ["/zz-pv", "/zz-pv/download", "/zz-pv/stream", "/zz-jv"]) {
    const res = await call(path, "OFFICE");
    assert.equal(res.status, 403, `${path} must be refused`);
  }
});

test("HK-05: worker-penalty evidence: refused to Sales, readable by HR", async () => {
  assert.equal((await call("/zz-pen/download", "SALES")).status, 403);
  assert.equal((await call("/zz-pen", "SALES")).status, 403);
  const hr = await call("/zz-pen", "HR");
  assert.equal(hr.status, 200);
  assert.equal((await hr.json()).data.id, "zz-pen");
});

test("HK-05: an unknown attachment type is admin-only (deny by default)", async () => {
  assert.equal((await call("/zz-unk", "OFFICE")).status, 403);
  assert.equal((await call("/zz-unk", "ADMIN")).status, 200);
});

test("HK-05: open types and the reader's own module still work", async () => {
  assert.equal((await call("/zz-ann", "HR")).status, 200, "announcements are for everyone");
  assert.equal((await call("/zz-so", "SALES")).status, 200, "Sales opens files on its SOs");
  assert.equal((await call("/zz-ann", null)).status, 401, "but never without a session");
});
