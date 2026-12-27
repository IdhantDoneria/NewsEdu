import { NextResponse } from 'next/server';
import { api, newsUnavailable, storyGone } from '@/lib/api.mjs';
import { findClusterById, clusterSummary, isGone } from '@/lib/ingest';
import { getIntelForCluster, buildFallbackIntel, needsAnalysis } from '@/lib/intelligence/extract.mjs';
import { compareSources, findFraming } from '@/lib/intelligence/compare.mjs';
import { clusterVersion } from '@/lib/intelligence/cluster.mjs';
import { hasAnyModel } from '@/lib/intelligence/llm.mjs';
import { chargeAnalysis } from '@/lib/intelligence/scope.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

/**
 * Full Story Intelligence payload: cluster, member articles, the cached
 * structured intelligence object, deterministic source comparison, and the
 * (cached, optional) AI framing narrative.
 *
 * Writing the AI analysis can take seconds, so the page asks twice:
 *   ?fast=1  returns immediately: the stored analysis if there is one,
 *            otherwise the deterministic extractive brief, flagged `pending`.
 *   (none)   waits for the AI analysis and returns it.
 * The framing narrative is a separate call (/framing); `framingPending` says
 * whether one is worth asking for.
 */
export const GET = api('intel', { limit: 240 }, async (request, { params }) => {
  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const editionHint = searchParams.get('edition') || undefined;
  const fast = searchParams.get('fast') === '1';

  const cluster = await findClusterById(id, editionHint);
  if (!cluster) return isGone(id) ? storyGone() : newsUnavailable();

  const version = clusterVersion(cluster);
  const [stored, framing] = await Promise.all([getIntelForCluster(cluster, { allowGenerate: false }), findFraming(cluster)]);
  // An AI analysis is still to come unless the stored one is current and AI-made.
  const pending = fast && hasAnyModel() && !(stored && stored.version === version && stored.mode === 'ai');
  let record = stored;
  if (!fast && needsAnalysis(cluster, stored)) {
    // Generating costs a model call, so it counts against the reader's daily budget.
    if (!hasAnyModel() || (await chargeAnalysis(request.headers))) record = await getIntelForCluster(cluster);
  }
  record ||= {
    version,
    generatedAt: Date.now(),
    mode: 'fallback',
    intel: buildFallbackIntel(cluster),
  };

  const comparison = compareSources(cluster);

  return NextResponse.json({
    cluster: { ...clusterSummary(cluster), topics: cluster.topics || [] },
    articles: cluster.articles.map((a) => ({
      id: a.id,
      title: a.title,
      link: a.link,
      summary: a.summary,
      publishedAt: a.publishedAt,
      sourceName: a.sourceName,
      meridianScore: a.meridianScore,
      score: a.score,
      image: a.image || null,
    })),
    intel: {
      version: record.version,
      generatedAt: record.generatedAt,
      mode: record.mode,
      // A thin extractive record is replaced once a model answers again.
      fallback: Boolean(record.fallback),
      retryAfter: record.retryAfter || null,
      provider: record.provider || null,
      ...record.intel,
    },
    pending,
    aiConfigured: hasAnyModel(),
    comparison,
    framing,
    framingPending: !framing && hasAnyModel() && cluster.sources.length >= 2,
  });
});
