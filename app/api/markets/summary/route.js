import { NextResponse } from 'next/server';
import { api } from '@/lib/api.mjs';
import { getMarketSummary, marketKeyOf } from '@/lib/markets.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

/** The AI summary for one market: slow, cached for 10 minutes, shared across requests. */
export const GET = api('market-summary', { limit: 40 }, async (request) => {
  const { searchParams } = new URL(request.url);
  const marketKey = marketKeyOf(searchParams.get('market'));
  try {
    return NextResponse.json({ market: marketKey, summary: await getMarketSummary(marketKey) });
  } catch (err) {
    console.error(`[markets] summary failed: ${String(err?.message || err).slice(0, 200)}`);
    return NextResponse.json(
      { market: marketKey, summary: null, error: 'summary-unavailable' },
      { status: 200 }
    );
  }
});
