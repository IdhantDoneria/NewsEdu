/**
 * Stories that left the ranking but are still news. Six or seven an hour drop
 * out of each edition's top 60, nearly all of them less than 72 hours old. They
 * are not listed any more, but a shared link, a followed story, an alert or the
 * weekly quiz must still open them.
 *
 * The latest ones travel with the edition (`brief.dropped`), so they are at hand
 * without another read. In batches they are also filed under dropped:<edition>,
 * which is read only when somebody asks for a story the edition does not have.
 */

import { kvPush, kvRange } from './store/kv.mjs';

const KEEP_MS = 72 * 3600_000; // counted from the story's newest article
const AT_HAND = 32; // carried with the edition
const BATCH = 16; // filed together, because every write is metered
const MAX_BATCHES = 40;
const REREAD_MS = 5 * 60_000; // so a crawler asking for unknown ids costs one read, not one each

const key = (ed) => `dropped:${ed}`;
const filed = new Map(); // edition -> { at, stories: Promise<object[]> }

const isNews = (c, now) => now - c.latestAt < KEEP_MS;
export const matchesId = (c, id) => c.id === id || (Array.isArray(c.aliases) && c.aliases.includes(id));

/** What the story page, the quiz and "What changed" read, without the ranking's working data. */
function slim(c) {
  const { id, aliases, edition, title, entities, eventTerms, topics, articleIds, sources, size, score, earliestAt, latestAt, breadth } = c;
  return {
    id, aliases, edition, title, entities, eventTerms, topics, articleIds, sources, size, score, earliestAt, latestAt, breadth,
    articles: (c.articles || []).map(({ id, title, link, summary, image, publishedAt, sourceName, score, meridianScore }) => ({
      id, title, link, summary, image, publishedAt, sourceName, score, meridianScore,
    })),
  };
}

/** The dropped stories of edition `next`, newest first, given the edition it replaces. */
export function dropStories(last, next, now = Date.now()) {
  const listed = new Set(next.clusters.flatMap((c) => [c.id, ...(c.aliases || [])]));
  const still = (c) => !listed.has(c.id) && isNews(c, now);
  const stories = [...(last?.clusters || []).filter(still).map(slim), ...(last?.dropped || []).filter(still)];
  // Only what has been filed may be let go of here.
  return stories.filter((c, i) => i < AT_HAND || !c.filed);
}

/** File what is not filed yet, once there is a batch of it. */
export async function fileDropped(ed, dropped = []) {
  const batch = dropped.filter((c) => !c.filed);
  if (batch.length < BATCH) return;
  const ok = await kvPush(key(ed), batch, { max: MAX_BATCHES, ttlSec: KEEP_MS / 1000 });
  if (ok) for (const c of batch) c.filed = true;
}

function filedStories(ed) {
  const hit = filed.get(ed);
  if (hit && Date.now() - hit.at < REREAD_MS) return hit.stories;
  const stories = kvRange(key(ed)).then((batches) => batches.flat().filter((c) => typeof c?.id === 'string' && c.articles?.length));
  filed.set(ed, { at: Date.now(), stories });
  return stories;
}

/** The story as it was when it was last listed, or null. */
export async function findDropped(ed, atHand, id) {
  const now = Date.now();
  const find = (list) => list.find((c) => matchesId(c, id) && isNews(c, now));
  return find(atHand || []) || find(await filedStories(ed)) || null;
}

/** Forget what was read (tests). */
export const _resetDropped = () => filed.clear();
