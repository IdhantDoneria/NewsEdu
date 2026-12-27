import { NextResponse } from 'next/server';
import { api, newsUnavailable } from '@/lib/api.mjs';
import { findClusterById, getEditionClusters, isGone } from '@/lib/ingest';
import { detectChanges, noteClustersFirstSeen } from '@/lib/intelligence/changes.mjs';
import { matchFollowedCluster } from '@/lib/intelligence/identity.mjs';
import { asNumber, asTextList, readJsonBounded } from '@/lib/intelligence/http.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_SNAPSHOTS = 50;

/**
 * "What Changed" — the client POSTs snapshots of followed stories
 * ({ clusterId, articleIds, lastSeenAt }); the server returns material
 * change cards per story, including those that have dropped out of the ranking.
 * Stories no longer in the live window are reported as expired so the UI can
 * say so instead of silently dropping them. Every result carries the id that was
 * asked about, also when the story has since been regrouped under another.
 */
export const POST = api('changes', { limit: 60 }, async (request) => {
  const read = await readJsonBounded(request);
  if (read.error) {
    return NextResponse.json({ error: read.error }, { status: read.status });
  }
  const body = read.body;

  const snapshots = (Array.isArray(body?.snapshots) ? body.snapshots : [])
    .filter((s) => typeof s?.clusterId === 'string' && s.clusterId.length <= 64)
    .slice(0, MAX_SNAPSHOTS)
    .map((s) => ({
      clusterId: s.clusterId,
      articleIds: asTextList(s.articleIds, { max: 100, len: 64 }),
      lastSeenAt: asNumber(s.lastSeenAt),
    }));

  if (snapshots.length === 0) {
    return NextResponse.json({ results: [], generatedAt: Date.now() });
  }

  const [geo, fin] = await Promise.all([
    getEditionClusters('geopolitics'),
    getEditionClusters('finance'),
  ]);
  const all = [...geo.clusters, ...fin.clusters];
  if (all.length === 0) return newsUnavailable(); // says nothing about whether these stories have expired
  noteClustersFirstSeen(all);
  const byId = new Map(all.map((c) => [c.id, c]));

  const results = [];
  for (const snap of snapshots) {
    // By id, then alias, then article overlap, so a re-clustered story is not reported as expired.
    const cluster = byId.get(snap.clusterId) || matchFollowedCluster(snap, all) || (await findClusterById(snap.clusterId));
    if (cluster) results.push({ expired: false, ...detectChanges(cluster, snap), clusterId: snap.clusterId });
    // With an edition missing we cannot tell: the page then says "not checked".
    else if (isGone(snap.clusterId)) results.push({ clusterId: snap.clusterId, expired: true, changes: [], newArticleCount: 0 });
  }

  return NextResponse.json({ results, generatedAt: Date.now() });
});
