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

const JPEG = "data:image/jpeg;base64," + Buffer.from("not really a jpeg").toString("base64");
const as = async (row, path, init) => {
  const log = [];
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", {
      prepare(sql) {
        log.push(sql);
        const stmt = { bind: () => stmt, first: async () => row, all: async () => ({ results: [] }), run: async () => ({ success: true, meta: { changes: 0 } }) };
        return stmt;
      },
    });
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "test-user");
    c.set("orgId", "org-test");
    await next();
  });
  app.route("/", rdApp);
  return { res: await app.request(path, init), log };
};

test("the list carries the address of a stored picture, and that address answers with the picture", async () => {
  const own = toListProject(full(JPEG, ["a"])).coverPhotoUrl;
  assert.match(own, /^\/api\/rd-projects\/rd-1\/cover\?v=/);
  assert.notEqual(toListProject(full(JPEG.replace("bm90", "bm91"), [])).coverPhotoUrl, own, "another picture, another address");
  assert.equal(toListProject(full(null, [JPEG])).coverPhotoUrl, own, "a milestone photo is found the same way");

  for (const row of [
    { id: "rd-1", coverPhotoUrl: JPEG, milestones: "[]" },
    { id: "rd-1", coverPhotoUrl: null, milestones: JSON.stringify([ms("S0", []), ms("S1", [JPEG])]) },
  ]) {
    const { res } = await as(row, "/rd-1/cover?v=1");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    assert.match(res.headers.get("cache-control"), /^private, max-age=/);
    assert.equal(await res.text(), "not really a jpeg");
  }
  assert.equal((await as({ id: "rd-1", coverPhotoUrl: "data:text/html;base64,PGI+", milestones: "[]" }, "/rd-1/cover")).res.status, 404);
  assert.equal((await as(null, "/rd-1/cover")).res.status, 404);
});

test("the address of a cover is never saved over the picture", async () => {
  const { res, log } = await as({ id: "rd-1", coverPhotoUrl: JPEG, milestones: "[]" }, "/rd-1", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ coverPhotoUrl: toListProject(full(JPEG)).coverPhotoUrl }),
  });
  assert.equal(res.status, 409);
  assert.ok(!log.some((sql) => /^\s*(UPDATE|INSERT|DELETE)/i.test(sql)));
});
