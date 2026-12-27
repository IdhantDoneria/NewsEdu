import { NextResponse } from 'next/server';
import { api } from '@/lib/api.mjs';
import { snapshotMetrics } from '@/lib/intelligence/metrics.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** AI/caching observability counters (per server instance). */
export const GET = api('metrics', { limit: 60 }, async () =>
  NextResponse.json(snapshotMetrics(), { headers: { 'Cache-Control': 'no-store' } })
);
