import { NextResponse } from 'next/server';
import { pushAvailable } from '@/lib/alerts/push-server.mjs';
import { rateLimit } from '@/lib/intelligence/ratelimit.mjs';
import { readJsonBounded } from '@/lib/intelligence/http.mjs';

/** Shared plumbing for the five push routes: availability check, per-client limit, bounded body, uniform replies. */

const NO_STORE = { 'Cache-Control': 'no-store' };

export const json = (body, status = 200, extra = {}) => NextResponse.json(body, { status, headers: { ...NO_STORE, ...extra } });

/**
 * Returns a Response to send back, or null to carry on.
 * 503 when there is no shared store (local dev) or push is switched off, 429 when over the limit.
 */
export async function guard(request, { scope, limit, windowSec }) {
  if (!pushAvailable()) return json({ error: 'push-not-configured' }, 503);
  const rl = await rateLimit(request.headers, { scope, limit, windowSec });
  if (rl.limited) return json({ error: 'rate-limited' }, 429, { 'Retry-After': String(rl.retryAfterSec) });
  return null;
}

/** `{ body }` or `{ response }` (413 / 400) from a size-capped JSON read. */
export async function readBody(request, maxBytes = 8 * 1024) {
  const read = await readJsonBounded(request, maxBytes);
  if (read.error) return { response: json({ error: read.error }, read.status) };
  const body = read.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { response: json({ error: 'bad-request' }, 400) };
  return { body };
}

/** Turn a push-server result into the route response. */
export function reply(result) {
  if (result.ok) return json({ ok: true, ...(result.removed !== undefined ? { removed: result.removed } : {}) });
  return json({ error: result.error || 'push-backend-error' }, result.status || 502);
}
