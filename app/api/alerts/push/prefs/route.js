import { pushUpdatePrefs } from '@/lib/alerts/push-server.mjs';
import { guard, readBody, reply } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/alerts/push/prefs { endpoint, auth, prefs } -> { ok: true } */
export async function POST(request) {
  const blocked = await guard(request, { scope: 'alerts-push-prefs', limit: 60, windowSec: 3600 });
  if (blocked) return blocked;
  const { body, response } = await readBody(request);
  if (response) return response;
  return reply(await pushUpdatePrefs({ endpoint: body.endpoint, auth: body.auth, prefs: body.prefs }));
}
