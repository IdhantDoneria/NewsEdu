import { NextResponse } from 'next/server';
import { api, newsUnavailable, storyGone } from '@/lib/api.mjs';
import { findClusterById, isGone } from '@/lib/ingest';
import { findFraming, framingNarrative } from '@/lib/intelligence/compare.mjs';
import { hasAnyModel } from '@/lib/intelligence/llm.mjs';
import { chargeAnalysis } from '@/lib/intelligence/scope.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

/** The AI framing narrative for a story, generated on demand and cached. */
export const GET = api('framing', { limit: 60 }, async (request, { params }) => {
  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const cluster = await findClusterById(id, searchParams.get('edition') || undefined);
  if (!cluster) return isGone(id) ? storyGone() : newsUnavailable();
  let framing = await findFraming(cluster);
  if (!framing && hasAnyModel() && cluster.sources.length >= 2 && (await chargeAnalysis(request.headers))) {
    framing = await framingNarrative(cluster).catch(() => null);
  }
  return NextResponse.json({ framing });
});
