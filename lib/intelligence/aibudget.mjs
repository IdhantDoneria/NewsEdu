/**
 * Site-wide daily ceilings on model calls, whoever makes them.
 *
 * Per-client budgets (scope.mjs) stop one reader; this stops a crowd of
 * addresses from running up a bill. Past a ceiling the provider is skipped and
 * every feature falls back to its non-AI version until midnight UTC.
 *
 * The shared counter is updated every STEP calls (and on an instance's first),
 * because each write to the store is metered. The ceiling is therefore
 * approximate by a few calls per running instance.
 */

import { kvIncr } from '../store/kv.mjs';

const STEP = 10;
const SYNC_MS = 10 * 60_000;
const CEILING = {
  gemini: ['AI_DAILY_CAP', 5000],
  openrouter: ['OPENROUTER_DAILY_CAP', 500], // paid per call
};

const state = new Map(); // provider -> { day, shared, pending, at }

/** Count one call to `provider`; false when today's ceiling is already used up. */
export async function takeModelCall(provider, now = Date.now()) {
  if (!Object.hasOwn(CEILING, provider)) return true;
  const [envName, dflt] = CEILING[provider];
  const set = Number(process.env[envName]);
  const cap = process.env[envName] && Number.isFinite(set) && set >= 0 ? set : dflt;

  const day = new Date(now).toISOString().slice(0, 10);
  let s = state.get(provider);
  if (s?.day !== day) state.set(provider, (s = { day, shared: 0, pending: 0, at: 0 }));
  if (s.shared + s.pending >= cap) return false;

  s.pending++;
  if (s.pending >= STEP || now - s.at > SYNC_MS) {
    const by = s.pending;
    s.pending = 0;
    s.at = now;
    const total = await kvIncr(`budget:ai:${provider}:${day}`, { by, ttlSec: 26 * 3600 });
    s.shared = Math.max(s.shared + by, Number(total) || 0);
  }
  return s.shared + s.pending <= cap;
}

/** Forget this instance's counts (tests). */
export function resetModelBudget() {
  state.clear();
}
