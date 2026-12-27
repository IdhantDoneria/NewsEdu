import { pushTest } from '@/lib/alerts/push-server.mjs';
import { pushRoute, readBody, reply } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/alerts/push/test { endpoint, auth } -> { ok: true }
 * Sends one sample alert. One per minute per client here; the dispatcher also
 * enforces one per minute per subscription (last_test_at).
 */
export const POST = pushRoute('alerts-push-test', { limit: 1, windowSec: 60 }, async (request) => {
  const { body, response } = await readBody(request);
  if (response) return response;
  return reply(await pushTest({ endpoint: body.endpoint, auth: body.auth }));
});
