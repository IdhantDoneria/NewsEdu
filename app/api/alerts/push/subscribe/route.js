import { pushSubscribe } from '@/lib/alerts/push-server.mjs';
import { pushRoute, readBody, reply } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/alerts/push/subscribe { subscription, prefs } -> { ok: true } */
export const POST = pushRoute('alerts-push-subscribe', { limit: 12, windowSec: 3600 }, async (request) => {
  const { body, response } = await readBody(request);
  if (response) return response;
  return reply(await pushSubscribe({ subscription: body.subscription, prefs: body.prefs }));
});
