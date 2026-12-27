// Turns whatever is in storage into a workspace the app can render: data from
// another version, a write that was cut short, an edit by hand.

import {
  BLOCK_TYPES,
  CODE_LANGUAGES,
  PROPERTY_TYPES,
  makeBlock,
  uid,
  type Block,
  type Database,
  type Page,
  type Workspace,
} from "./model.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const time = (v: unknown) => (isTime(v) ? v : 0);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]) =>
  allowed.find((a) => a === v);

/** Hands back each id once; a missing or repeated one is replaced. */
function idSource() {
  const seen = new Set<string>();
  return (v: unknown) => {
    const id = typeof v === "string" && v && !seen.has(v) ? v : uid();
    seen.add(id);
    return id;
  };
}

/**
 * Pages whose parent is missing, or that are their own ancestor, cannot be
 * reached from the sidebar (and a loop would hang it): move them to the top.
 */
export function attachStrays(pages: Page[]): Page[] {
  const parentOf = new Map(pages.map((p) => [p.id, p.parentId]));
  for (const [id, parent] of parentOf) {
    if (parent !== null && !parentOf.has(parent)) parentOf.set(id, null);
  }
  for (const id of parentOf.keys()) {
    const seen = new Set([id]);
    for (let up = parentOf.get(id); up; up = parentOf.get(up)) {
      if (seen.has(up)) {
        parentOf.set(id, null);
        break;
      }
      seen.add(up);
    }
  }
  return pages.map((p) => {
    const parentId = parentOf.get(p.id) ?? null;
    return parentId === p.parentId ? p : { ...p, parentId };
  });
}

/**
 * Null when `raw` is not a workspace at all. `lost` says that something in it
 * could not be carried over, so the caller must keep the original.
 */
export function cleanWorkspace(
  raw: unknown,
): { workspace: Workspace; lost: boolean } | null {
  if (!isObj(raw) || !Array.isArray(raw.pages)) return null;
  let lost = false;

  const text = (v: unknown): string => {
    if (typeof v === "string") return v;
    if (typeof v === "number") return String(v);
    if (typeof v === "boolean") return v ? "true" : "";
    if (v != null) lost = true;
    return "";
  };
  const objects = (v: unknown): Obj[] => {
    if (v == null) return [];
    const list = Array.isArray(v) ? v.filter(isObj) : [];
    if (!Array.isArray(v) || list.length < v.length) lost = true;
    return list;
  };

  const blocksOf = (v: unknown): Block[] => {
    const id = idSource();
    const blocks = objects(v).map((b) => {
      const type = oneOf(b.type, BLOCK_TYPES);
      if (!type) lost = true;
      const block: Block = {
        id: id(b.id),
        type: type ?? "paragraph",
        text: text(b.text),
      };
      if (typeof b.checked === "boolean") block.checked = b.checked;
      if (typeof b.collapsed === "boolean") block.collapsed = b.collapsed;
      if (b.body != null) block.body = text(b.body);
      if (b.language != null)
        block.language = oneOf(b.language, CODE_LANGUAGES) ?? "plain";
      if (b.url != null) block.url = text(b.url);
      return block;
    });
    return blocks.length > 0 ? blocks : [makeBlock()];
  };

  const databaseOf = (v: unknown): Database => {
    const db = isObj(v) ? v : {};
    const propertyId = idSource();
    const rowId = idSource();
    return {
      properties: objects(db.properties).map((p) => ({
        id: propertyId(p.id),
        name: text(p.name),
        type: oneOf(p.type, PROPERTY_TYPES) ?? "text",
      })),
      rows: objects(db.rows).map((r) => ({
        id: rowId(r.id),
        values: Object.fromEntries(
          Object.entries(isObj(r.values) ? r.values : {}).map(([k, x]) => [
            k,
            text(x),
          ]),
        ),
      })),
    };
  };

  const pageId = idSource();
  const pages = attachStrays(
    objects(raw.pages).map((p): Page => {
      const kind = p.kind === "database" ? "database" : "document";
      return {
        id: pageId(p.id),
        title: text(p.title),
        icon: text(p.icon) || (kind === "database" ? "▦" : "◌"),
        parentId: typeof p.parentId === "string" ? p.parentId : null,
        kind,
        blocks: blocksOf(p.blocks),
        database:
          kind === "database" || isObj(p.database)
            ? databaseOf(p.database)
            : undefined,
        createdAt: time(p.createdAt),
        updatedAt: time(p.updatedAt),
      };
    }),
  );
  const current = pages.find((p) => p.id === raw.currentPageId) ?? pages[0];
  const deleted: Record<string, number> = {};
  for (const [id, version] of Object.entries(
    isObj(raw.deleted) ? raw.deleted : {},
  )) {
    if (isTime(version)) deleted[id] = version;
  }
  return {
    workspace: { pages, currentPageId: current?.id ?? null, deleted },
    lost,
  };
}
