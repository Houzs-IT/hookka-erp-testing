// The R&D list sends one cover per project, not every milestone photo, and a
// copy without photos can never be saved back over them.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

const { default: rdApp, toListProject } = await import("../src/api/routes/rd-projects.ts");
const { thumbOf, toProject } = await import("../src/pages/m/screens/rd/rd-lib.ts");

// The desktop rule, read out of the page so this test follows it.
const page = readFileSync(new URL("../src/pages/rd/index.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const desktopCover = new Function(
  "project",
  page.match(/function getCoverPhoto\(project: RDProject\): string \| undefined \{\n([\s\S]*?)\n\}/)[1],
);

const ms = (stage, photos) => ({ stage, targetDate: "2026-01-01", actualDate: null, approvedBy: null, photos });
const full = (coverPhotoUrl, ...photos) => ({
  id: "rd-1",
  coverPhotoUrl,
  milestones: photos.map((p, i) => ms(`S${i}`, p)),
});

test("own cover wins, else the first photo of the first milestone that has one", () => {
  for (const [project, cover] of [
    [full("own", ["a"]), "own"],
    [full(null, [], ["b", "c"], ["d"]), "b"],
    [full(null, [], []), null],
  ]) {
    const before = structuredClone(project);
    const slim = toListProject(project);
    assert.deepEqual(project, before, "the input is not changed");
    assert.equal(slim.coverPhotoUrl, cover);
    assert.ok(slim.milestones.every((m) => m.photos.length === 0 && m.targetDate === "2026-01-01"));
    assert.deepEqual(slim.milestones.map((m) => m.photosOmitted), project.milestones.map((m) => m.photos.length));
    assert.equal(desktopCover(slim), desktopCover(project));
    assert.equal(thumbOf(toProject(slim)), thumbOf(toProject(project)));
  }
});

test("saving milestones taken from the list is refused before anything is written", async () => {
  const log = [];
  const db = {
    prepare(sql) {
      log.push(sql);
      const stmt = {
        bind: () => stmt,
        first: async () => ({ id: "rd-1" }),
        all: async () => ({ results: [] }),
        run: async () => ({ success: true, meta: { changes: 0 } }),
      };
      return stmt;
    },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "test-user");
    c.set("orgId", "org-test");
    await next();
  });
  app.route("/", rdApp);
  const res = await app.request("/rd-1", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ milestones: toListProject(full(null, ["a"])).milestones }),
  });
  assert.equal(res.status, 409);
  assert.ok(!log.some((s) => /^\s*(UPDATE|INSERT|DELETE)/i.test(s)));
});

test("both list screens ask for the list view", () => {
  assert.match(page, /"\/api\/rd-projects\?view=list"/);
  const phone = readFileSync(new URL("../src/pages/m/screens/rd/RdScreen.tsx", import.meta.url), "utf8");
  assert.match(phone, /useCachedJson<Envelope>\(LIST_READ_URL\)/);
});
