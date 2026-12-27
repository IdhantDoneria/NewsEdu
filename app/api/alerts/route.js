import { NextResponse } from 'next/server';
import { api } from '@/lib/api.mjs';
import { buildAlertFeed, tierCounts } from '@/lib/alerts/feed.mjs';
import { recordEvent } from '@/lib/telemetry.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CACHE = 'public, s-maxage=60, stale-while-revalidate=120';

/**
 * GET /api/alerts -> { generatedAt, alerts: Alert[], push: { available, publicKey? } }
 *
 * Cheap and shared: the CDN holds a response for 60 s, detection reads the
 * cached edition briefs, and no model is ever called. Never throws: any
 * failure returns an empty feed with a 200 so the bell simply stays quiet.
 */
export const GET = api('alerts', { limit: 60 }, async () => {
  const t0 = Date.now();
  try {
    const feed = await buildAlertFeed({ now: Date.now() });
    recordEvent('alerts', { ...tierCounts(feed.alerts), ms: Date.now() - t0 });
    return NextResponse.json(feed, { headers: { 'Cache-Control': CACHE } });
  } catch {
    recordEvent('alerts', { count: 0, critical: 0, breaking: 0, notable: 0, ms: Date.now() - t0, failed: true });
    return NextResponse.json({ generatedAt: Date.now(), alerts: [], push: { available: false } }, { headers: { 'Cache-Control': 'public, s-maxage=15' } });
  }
});
