/**
 * What every API route shares: a per-client rate limit and a JSON answer when
 * something unexpected throws (Next's own 500 has an empty body, which the
 * pages can only report as a parse error).
 *
 * Counters are kept in this instance's memory unless Redis is configured, so a
 * limit is a brake on one client hammering one route, not an exact quota. Costs
 * that need a real ceiling use the daily budgets in intelligence/scope.mjs.
 */

import { rateLimit } from './intelligence/ratelimit.mjs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** 503: no edition could be loaded, so there is nothing true to say about any story. */
export const newsUnavailable = () =>
  Response.json(
    { error: 'news-unavailable', message: 'The newswire is unreachable right now. Try again in a minute.' },
    { status: 503, headers: { ...NO_STORE, 'Retry-After': '60' } }
  );

/** 404: the news is loaded and this story is not in it. */
export const storyGone = () =>
  Response.json(
    { error: 'story-not-found', message: 'This story is no longer in the live 72-hour window, or the link is invalid.' },
    { status: 404, headers: NO_STORE }
  );

/**
 * @param {string} scope  name of the limit (and of the route in the logs)
 * @param {{limit?:number, windowSec?:number, tooMany?:string}} opts
 * @param {(request: Request, context: object) => Promise<Response>} handler
 */
export function api(scope, { limit = 60, windowSec = 60, tooMany = 'Too many requests. Wait a moment and try again.' }, handler) {
  return async function route(request, context) {
    try {
      const rl = await rateLimit(request.headers, { scope, limit, windowSec });
      if (rl.limited) {
        return Response.json(
          { error: 'rate-limited', message: tooMany },
          { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rl.retryAfterSec) } }
        );
      }
      return await handler(request, context);
    } catch (err) {
      console.error(`[api] ${scope} failed: ${String(err?.stack || err).slice(0, 1200)}`);
      return Response.json(
        { error: 'server-error', message: 'Something went wrong on our side. Try again in a moment.' },
        { status: 500, headers: NO_STORE }
      );
    }
  };
}
