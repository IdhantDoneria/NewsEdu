/**
 * Compact form of a built brief for the shared store. Clusters repeat full
 * article objects that also sit in `articles`; packed, each article is kept
 * once and referenced by position, so unpacking restores the same sharing.
 */

export function packBrief(brief) {
  const pool = [];
  const index = new Map(); // article id -> position in pool
  const ref = (a) => {
    if (!index.has(a.id)) index.set(a.id, pool.push(a) - 1);
    return index.get(a.id);
  };
  const articles = brief.articles.map(ref);
  const clusters = (brief.clusters || []).map((c) => ({ ...c, articles: (c.articles || []).map(ref) }));
  return { ...brief, articles, clusters, pool };
}

/** The brief again, or null when the stored value is not one. */
export function unpackBrief(packed) {
  if (!packed || !Array.isArray(packed.pool) || !Array.isArray(packed.articles) || !Array.isArray(packed.clusters)) return null;
  const { pool, ...brief } = packed;
  const take = (refs) => refs.map((i) => pool[i]).filter(Boolean);
  return {
    ...brief,
    articles: take(packed.articles),
    clusters: packed.clusters.map((c) => ({ ...c, articles: take(c.articles || []) })),
  };
}
