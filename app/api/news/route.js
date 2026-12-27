import { NextResponse } from 'next/server';
import { api } from '@/lib/api.mjs';
import { getEditionBrief } from '@/lib/ingest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = api('news', { limit: 120 }, async (request) => {
  const { searchParams } = new URL(request.url);
  const edition = searchParams.get('edition') === 'finance' ? 'finance' : 'geopolitics';
  const force = searchParams.get('refresh') === '1';

  const payload = await getEditionBrief(edition, { force });

  // Keep the historical payload shape: full cluster objects (with duplicated
  // article refs) stay server-side; articles carry only their clusterId.
  const { clusters, dropped, ...body } = payload;

  // Never let the CDN hold an empty edition, and hold a stale or refreshed one only briefly.
  const cache = !body.articles.length
    ? 'no-store'
    : body.stale || force
    ? 's-maxage=30'
    : 's-maxage=300, stale-while-revalidate=600';
  return NextResponse.json(body, { headers: { 'Cache-Control': cache } });
});
