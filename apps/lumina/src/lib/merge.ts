import { attachStrays } from "./clean.ts";
import type { Page, Workspace } from "./model.ts";

/**
 * Two tabs hold versions of the same pages. The newest version of each wins; a
 * deletion names the version it removed, so a newer edit from elsewhere
 * survives it. Which page is open stays this tab's business.
 *
 * `ahead`: the result holds something `theirs` does not, so it must be saved.
 */
export function mergeWorkspaces(
  ours: Workspace,
  theirs: Workspace,
): { workspace: Workspace; ahead: boolean } {
  let ahead = false;
  const deleted = { ...theirs.deleted };
  for (const [id, version] of Object.entries(ours.deleted)) {
    if (version > (deleted[id] ?? -1)) {
      deleted[id] = version;
      ahead = true;
    }
  }

  const newest = new Map<string, Page>();
  for (const p of [...theirs.pages, ...ours.pages]) {
    if (p.updatedAt <= (deleted[p.id] ?? -1)) continue;
    const other = newest.get(p.id);
    if (!other || p.updatedAt > other.updatedAt) newest.set(p.id, p);
  }
  const pages = attachStrays([...newest.values()]);

  const saved = new Map(theirs.pages.map((p) => [p.id, p.updatedAt]));
  ahead ||= pages.some((p) => p.updatedAt > (saved.get(p.id) ?? -1));

  const open =
    pages.find((p) => p.id === ours.currentPageId) ??
    pages.find((p) => p.id === theirs.currentPageId) ??
    pages[0];
  return {
    workspace: { pages, currentPageId: open?.id ?? null, deleted },
    ahead,
  };
}
