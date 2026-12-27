// The real store, run as one or more browser tabs over a pretend localStorage.
import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

const KEY = "lumina.workspace.v1";
const SAVE_MS = 300;
let disk; // Map, or null when storage is blocked
let room; // characters that fit
let copies = 0;

const localStorage = new Proxy(
  {
    getItem: (k) => read().get(k) ?? null,
    removeItem: (k) => void read().delete(k),
    setItem(k, v) {
      const used = [...read()].reduce((n, [key, value]) => n + (key === k ? 0 : key.length + value.length), 0);
      if (used + k.length + v.length > room) throw new Error("QuotaExceededError");
      disk.set(k, v);
    },
  },
  { ownKeys: () => [...read().keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) },
);
function read() {
  if (!disk) throw new Error("SecurityError");
  return disk;
}

/** Opens a tab. `hear()` delivers what other tabs stored; `close()` is the tab going away. */
async function openTab() {
  const on = {};
  const listen = (type, fn) => (on[type] = fn);
  globalThis.window = { addEventListener: listen };
  globalThis.document = { addEventListener: () => {} };
  const store = await import(`../src/lib/store.ts?tab=${++copies}`);
  store.loadWorkspace();
  return {
    ...store,
    hear: () => on.storage({ key: KEY }),
    close: () => on.pagehide(),
    pages: () => store.getWorkspace().pages,
    titles: () => store.getWorkspace().pages.map((p) => p.title).sort(),
  };
}
const saved = () => JSON.parse(disk.get(KEY));
const savedTitles = () => saved().pages.map((p) => p.title).sort();
const wait = () => mock.timers.tick(SAVE_MS);
const page = (id, over = {}) => ({ id, title: id, icon: "✦", parentId: null, kind: "document", blocks: [{ id: "b", type: "paragraph", text: "words" }], createdAt: 1, updatedAt: 1, ...over });
const store = (...pages) => disk.set(KEY, JSON.stringify({ pages, currentPageId: pages[0].id }));

mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
globalThis.localStorage = localStorage;
beforeEach(() => {
  disk = new Map();
  room = 5_000_000;
});

test("typing is saved after a moment, and at once when the tab closes", async () => {
  store(page("a"));
  const tab = await openTab();
  tab.updatePage("a", { title: "one" });
  assert.deepEqual(savedTitles(), ["a"]);
  wait();
  assert.deepEqual(savedTitles(), ["one"]);
  tab.updatePage("a", { title: "two" });
  tab.close();
  assert.deepEqual(savedTitles(), ["two"]);
});

test("data that cannot be read is kept, word for word, before anything is written", async () => {
  for (const raw of ['{"pages":[{"title":"my not', '{"version":9,"docs":["my not"]}', '{"pages":[null,{"id":"a","title":"kept"}]}']) {
    disk = new Map([[KEY, raw]]);
    const tab = await openTab();
    tab.createPage();
    wait();
    assert.deepEqual([...disk].filter(([k]) => k.startsWith("lumina.unreadable.")).map(([, v]) => v), [raw]);
    assert.equal(tab.getNotices().setAside, true);
    assert.ok(tab.exportNotes().includes(JSON.stringify(raw)));
    if (raw.includes("kept")) assert.ok(savedTitles().includes("kept"));
  }
});

test("room for one copy: it is moved; for none: the original stays, and the reader is told", async () => {
  const raw = '{"pages":[{"title":"my notes';
  disk = new Map([[KEY, raw]]);
  room = KEY.length + raw.length + 40;
  await openTab();
  assert.deepEqual([...disk.values()], [raw]);

  disk = new Map([[KEY, raw]]);
  room = KEY.length + raw.length;
  const tab = await openTab();
  for (let i = 0; i < 3; i++) {
    tab.createPage();
    wait();
    assert.equal(disk.get(KEY), raw);
    assert.equal(tab.getNotices().unsaved, true);
  }
});

test("full or blocked storage is reported, and the report goes away once saving works", async () => {
  store(page("a"));
  const tab = await openTab();
  room = 0;
  tab.updatePage("a", { title: "later" });
  wait();
  assert.equal(tab.getNotices().unsaved, true);
  room = 5_000_000;
  tab.updatePage("a", { title: "latest" });
  wait();
  assert.equal(tab.getNotices().unsaved, false);
  assert.deepEqual(savedTitles(), ["latest"]);

  disk = null;
  const blocked = await openTab();
  assert.equal(blocked.getNotices().unsaved, true);
  assert.equal(blocked.pages().length, 1);
});

test("two tabs: edits, new pages and deletions all survive, whoever saves last", async () => {
  store(page("a"), page("b"), page("c"), page("d"));
  const [one, two] = [await openTab(), await openTab()];
  one.updatePage("a", { title: "a from one" });
  one.createPage();
  one.deletePage("c");
  two.updatePage("b", { title: "b from two" });
  two.deletePage("d");
  wait(); // both saved; neither has heard from the other yet
  one.hear();
  two.hear();
  wait();
  one.hear();
  two.hear();
  const all = ["", "a from one", "b from two"];
  assert.deepEqual([one.titles(), two.titles(), savedTitles()], [all, all, all]);
});

test("two tabs that wrote at the same instant put the lost half back", async () => {
  store(page("a"), page("b"));
  const [one, two] = [await openTab(), await openTab()];
  const before = disk.get(KEY);
  one.updatePage("a", { title: "a from one" });
  one.createPage();
  one.close();
  disk.set(KEY, before); // tab two saves without having seen it
  two.updatePage("b", { title: "b from two" });
  two.close();
  assert.deepEqual(savedTitles(), ["a", "b from two"]);
  one.hear();
  wait();
  two.hear();
  const all = ["", "a from one", "b from two"];
  assert.deepEqual([one.titles(), two.titles(), savedTitles()], [all, all, all]);
  const settled = disk.get(KEY);
  for (let i = 0; i < 5; i++) (one.hear(), two.hear(), wait());
  assert.equal(disk.get(KEY), settled, "and then they stop writing");
});

test("a page edited in one tab outlives its deletion in another, wherever its parent went", async () => {
  store(page("a"), page("kid", { parentId: "a" }));
  const [one, two] = [await openTab(), await openTab()];
  two.updatePage("kid", { title: "edited" });
  one.deletePage("a");
  wait();
  one.hear();
  two.hear();
  for (const tab of [one, two]) assert.deepEqual(tab.pages().map((p) => [p.title, p.parentId]), [["edited", null]]);
});

test("undo brings back a page with everything inside it, a column, a row", async () => {
  const table = { kind: "database", database: { properties: [{ id: "p", name: "N", type: "text" }], rows: [{ id: "r", values: { p: "v" } }] } };
  store(page("x"), page("a"), page("kid", { parentId: "a", ...table }), page("z"));
  const tab = await openTab();
  const other = await openTab();
  tab.deletePage("a");
  wait();
  other.hear();
  assert.deepEqual(other.titles(), ["x", "z"]);
  assert.match(tab.getNotices().event.label, /“a” and 1 page inside it deleted/);
  tab.undoLast();
  wait();
  other.hear();
  for (const t of [tab, other]) assert.deepEqual(t.pages().map((p) => p.id).sort(), ["a", "kid", "x", "z"]);
  assert.deepEqual(tab.pages().map((p) => p.id), ["x", "a", "kid", "z"]);

  tab.updatePage("kid", { database: { properties: [], rows: [] } }, "gone");
  tab.undoLast();
  assert.deepEqual(tab.pages().find((p) => p.id === "kid").database, table.database);
  tab.updatePage("kid", { database: { properties: [], rows: [] } }, "gone");
  tab.updatePage("kid", { title: "typed since" });
  assert.equal(tab.getNotices().event, null, "undoing would lose what was typed since");
});

test("backup and restore: nothing here is replaced, nothing in the file is lost", async () => {
  store(page("a"), page("b"), page("c", { parentId: "b" }));
  const tab = await openTab();
  const file = tab.exportNotes();
  tab.restoreNotes(file);
  assert.match(tab.getNotices().event.label, /already here/);
  assert.equal(tab.pages().length, 3);

  tab.updatePage("a", { title: "a, newer" });
  tab.deletePage("b");
  tab.restoreNotes(file);
  assert.deepEqual(tab.titles(), ["a (backup)", "a, newer", "b", "c"]);
  assert.match(tab.getNotices().event.label, /3 pages restored/);
  wait();
  assert.deepEqual(savedTitles(), tab.titles());

  disk = new Map(); // another device
  const fresh = await openTab();
  fresh.restoreNotes(file);
  assert.deepEqual(fresh.titles(), ["Welcome to Lumina", "a", "b", "c"]);
  for (const junk of ["", "null", "5", "[]", "{}", '{"workspace":5}', "\u0000"]) {
    fresh.restoreNotes(junk);
    assert.match(fresh.getNotices().event.label, /not a Lumina backup/);
  }
  assert.equal(fresh.pages().length, 4);
});

test("starting empty in two tabs gives one welcome page", async () => {
  const [one, two] = [await openTab(), await openTab()];
  one.hear();
  two.hear();
  assert.deepEqual([one.pages().length, two.pages().length, saved().pages.length], [1, 1, 1]);
});
