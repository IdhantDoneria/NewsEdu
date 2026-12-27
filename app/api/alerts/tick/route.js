import { NextResponse } from 'next/server';
import { api } from '@/lib/api.mjs';
import { runDispatch } from '@/lib/alerts/push-server.mjs';
import { recordEvent } from '@/lib/telemetry.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * GET /api/alerts/tick: the scheduled check (vercel.json `schedules`). Rebuilds
 * both editions and pushes any new alert to subscribed readers.
 *
 * Public on purpose: it takes no input, returns counts only, and runs at most
 * once per MIN_RUN_GAP_MS no matter how often it is called.
 */
export const GET = api('tick', { limit: 30 }, async (request) => {
  try {
    const scheduled = (request.headers.get('user-agent') || '').startsWith('vercel-cron/');
    const summary = await runDispatch({ scheduled });
    if (!summary.skipped) recordEvent('dispatch', summary);
    return NextResponse.json(summary, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    console.error('[alerts] dispatch failed:', String(e?.message || e).slice(0, 200));
    return NextResponse.json({ ok: false, error: 'dispatch-failed' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
  }
});
