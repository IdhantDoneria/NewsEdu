import test from "node:test";
import assert from "node:assert/strict";

import { cleanWorkspace } from "../src/lib/clean.ts";
import { breadcrumbOf, makePage, pageTitle, subtreeIds } from "../src/lib/model.ts";
import { highlight } from "../src/lib/highlight.ts";

const page = (id, over = {}) => ({
  id,
  title: id.toUpperCase(),
  icon: "✦",
  parentId: null,
  kind: "document",
  blocks: [{ id: `${id}-1`, type: "paragraph", text: "words" }],
  database: undefined,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
const ws = (...pages) => ({ pages, currentPageId: pages[0]?.id ?? null, deleted: {} });
const plain = (v) => JSON.parse(JSON.stringify(v));
const clean = (raw) => cleanWorkspace(plain(raw));

test("a healthy workspace comes back unchanged and is not reported as damaged", () => {
  const good = ws(
    page("a", {
      blocks: [
        { id: "1", type: "todo", text: "x", checked: true },
        { id: "2", type: "toggle", text: "x", collapsed: false, body: "y" },
        { id: "3", type: "code", text: "x", language: "python" },
        { id: "4", type: "image", text: "x", url: "https://i.example/a.png" },
      ],
    }),
    page("b", {
      parentId: "a",
      kind: "database",
      database: { properties: [{ id: "p", name: "N", type: "select" }], rows: [{ id: "r", values: { p: "v" } }] },
    }),
    makePage(null, "database"),
  );
  assert.deepEqual(plain(clean(good)), { workspace: plain(good), lost: false });
});

test("not a workspace: null, so the caller sets it aside instead of overwriting it", () => {
  for (const raw of [null, 5, "x", [], {}, { pages: "x" }, { version: 9, docs: [] }]) assert.equal(cleanWorkspace(raw), null);
});

test("every damaged field still gives a page that renders, and says something was lost", () => {
  const junk = [null, 5, "x", {}, [], [null], [5], { a: 1 }];
  for (const field of ["title", "icon", "parentId", "kind", "blocks", "database", "createdAt", "updatedAt"]) {
    for (const v of junk) {
      const { workspace } = clean(ws(page("a", { [field]: v }), page("b", { kind: "database", [field]: v })));
      for (const p of workspace.pages) {
        assert.equal(typeof pageTitle(p), "string");
        assert.ok(p.icon && typeof p.icon === "string");
        assert.ok(p.blocks.length > 0 && p.blocks.every((b) => typeof b.text === "string"));
        if (p.kind === "database") assert.ok(Array.isArray(p.database.rows) && Array.isArray(p.database.properties));
        breadcrumbOf(workspace, p.id);
      }
    }
  }
  assert.equal(clean(ws(null, page("a"))).lost, true);
  assert.equal(clean(ws(page("a", { blocks: [{ id: "1", type: "video", text: "x" }] }))).lost, true);
  assert.equal(clean(ws(page("a", { blocks: [{ id: "1", type: "paragraph", text: { rich: 1 } }] }))).lost, true);
});

test("loops and missing parents: every page can be reached and nothing hangs", () => {
  const { workspace } = clean(ws(page("a", { parentId: "b" }), page("b", { parentId: "a" }), page("c", { parentId: "c" }), page("d", { parentId: "gone" }), page("e", { parentId: "d" })));
  const parents = Object.fromEntries(workspace.pages.map((p) => [p.id, p.parentId]));
  assert.deepEqual(parents, { a: null, b: "a", c: null, d: null, e: "d" });
  for (const p of workspace.pages) breadcrumbOf(workspace, p.id);
  assert.equal(subtreeIds(workspace, "a").size, 2);
});

test("repeated ids are made unique, and the open page always exists", () => {
  const { workspace } = clean({ pages: [page("a"), page("a", { title: "second" })], currentPageId: "gone" });
  assert.equal(new Set(workspace.pages.map((p) => p.id)).size, 2);
  assert.deepEqual(workspace.pages.map((p) => p.title), ["A", "second"]);
  assert.equal(workspace.currentPageId, workspace.pages[0].id);
});

test("code: text is escaped in every language, and awkward input stays quick", () => {
  const evil = `<img src=x onerror="x"></pre><script>`;
  for (const lang of ["javascript", "html", "plain", "toString", "constructor", ""]) {
    assert.doesNotMatch(highlight(evil, lang).replace(/<\/?span[^>]*>/g, ""), /<|"/);
  }
  const t0 = performance.now();
  for (const s of ["/*", "`\\", '"\\', "<!--"]) highlight(s.repeat(100_000), "javascript");
  assert.ok(performance.now() - t0 < 5000, `${performance.now() - t0} ms`);
  const long = "x < y ".repeat(10_000);
  assert.equal(highlight(long, "javascript").replace(/<[^>]*>/g, "").replaceAll("&lt;", "<"), long);
});
