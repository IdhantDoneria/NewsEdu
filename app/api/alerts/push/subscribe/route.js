import { pushSubscribe } from '@/lib/alerts/push-server.mjs';
import { guard, readBody, reply } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/alerts/push/subscribe { subscription, prefs } -> { ok: true } */
export async function POST(request) {
  const blocked = await guard(request, { scope: 'alerts-push-subscribe', limit: 12, windowSec: 3600 });
  if (blocked) return blocked;
  const { body, response } = await readBody(request);
  if (response) return response;
  return reply(await pushSubscribe({ subscription: body.subscription, prefs: body.prefs, ua: request.headers.get('user-agent') || '' }));
}
