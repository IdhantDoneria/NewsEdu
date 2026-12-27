import { pushUnsubscribe } from '@/lib/alerts/push-server.mjs';
import { pushRoute, readBody, reply } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/alerts/push/unsubscribe { endpoint, auth } -> { ok: true } */
export const POST = pushRoute('alerts-push-unsubscribe', { limit: 30, windowSec: 3600 }, async (request) => {
  const { body, response } = await readBody(request);
  if (response) return response;
  return reply(await pushUnsubscribe({ endpoint: body.endpoint, auth: body.auth }));
});
