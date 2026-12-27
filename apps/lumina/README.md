# Lumina

A minimalist **luxury workspace** for notes, pages and databases — a
Notion-style editor pared back to what matters: your words, your structure,
and room to breathe.

Built with **Next.js (App Router) + TypeScript + Tailwind CSS v4**.

## Running it

```bash
cd apps/lumina
npm install
npm run dev      # http://localhost:3000
npm run build    # production build
```

## Layout

| Route  | What it is                                  |
| ------ | ------------------------------------------- |
| `/`    | Landing page                                |
| `/app` | The workspace (sidebar, pages, editor)      |

## Architecture

- `src/lib/model.ts` — data model (pages, blocks) and pure helpers.
- `src/lib/store.ts` — client-side store with a localStorage persistence
  layer (`useSyncExternalStore`-based; no external state library).
- `src/lib/clean.ts`, `src/lib/merge.ts` — repair stored data, merge two tabs.
- `src/components/` — workspace UI: sidebar, editor, blocks.

All data is stored locally in the browser (`localStorage`); there is no sync.
Because the notes exist nowhere else, the store never overwrites data it could
not read (it is moved to `lumina.unreadable.*`), merges edits made in other
tabs, offers an undo for every deletion, and says so when saving fails. Browsers
can still clear a site's storage (Safari does after a week without a visit), so
the sidebar has "Back up" and "Restore".

## Tests

```bash
npm test         # Node 22.18+
```

## Deploying

This app is self-contained. To deploy on Vercel, set the project's
**Root Directory** to `apps/lumina` (or move it to its own repository).
