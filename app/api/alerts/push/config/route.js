import { pushAvailable, pushVapidPublic } from '@/lib/alerts/push-server.mjs';
import { guard, json } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/alerts/push/config -> { available, publicKey } (503 push-not-configured without a shared store). */
export async function GET(request) {
  if (!pushAvailable()) return json({ error: 'push-not-configured' }, 503);
  const blocked = await guard(request, { scope: 'alerts-push-config', limit: 120, windowSec: 60 });
  if (blocked) return blocked;
  const r = await pushVapidPublic();
  if (!r.ok) return json({ error: r.error || 'push-not-ready' }, r.status || 503);
  return json({ available: true, publicKey: r.publicKey }, 200, { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' });
}
