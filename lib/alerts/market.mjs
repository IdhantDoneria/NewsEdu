/**
 * Market alerts: outsized single-session moves in the assets the chat prices.
 *
 * Input is `[[asset, quote], ...]` as returned by lib/markets.mjs
 * `getAssetQuotes(ASSETS)`. One alert per asset, only when:
 *   - the quote is from the current or the last session (never stale data),
 *   - the single-session `changePercent` clears the asset's own threshold
 *     (thresholds are per market: 5% is routine for Bitcoin, a crisis for the
 *     S&P 500),
 *   - and at most two alerts survive per day, the largest relative moves first.
 *
 * Pure: no fetching, no clock except the `now` passed in.
 */

import { tierFor } from './match.mjs';
import { isoDate } from '../text.mjs';

const HOUR = 3_600_000;

/**
 * Per-asset trigger. `pct`: absolute single-session move in percent;
 * `bp`: yield change in basis points; `up`: only upward moves count (VIX).
 */
export const MARKET_THRESHOLDS = {
  brent: { pct: 5, topics: ['energy', 'markets-macro'] },
  wti: { pct: 5, topics: ['energy', 'markets-macro'] },
  gold: { pct: 3, topics: ['markets-macro'] },
  spx: { pct: 2.5, topics: ['markets-macro'] },
  ndx: { pct: 3, topics: ['markets-macro', 'ai-technology'] },
  vix: { pct: 25, up: true, topics: ['markets-macro'] },
  usdinr: { pct: 1, topics: ['markets-macro', 'india'] },
  us10y: { bp: 12, topics: ['markets-macro'] },
  btc: { pct: 8, topics: ['crypto', 'markets-macro'] },
};

export const MAX_MARKET_ALERTS_PER_DAY = 2;
const MAX_QUOTE_AGE_H = 36; // current or last session
const MAX_QUOTE_AGE_WEEKEND_H = 84; // Friday's close, seen over a weekend

/** Is this quote from the current or the last session? */
export function isFreshSession(asOf, now) {
  if (!Number.isFinite(asOf) || asOf > now + 5 * 60_000) return false;
  const ageH = (now - asOf) / HOUR;
  if (ageH <= MAX_QUOTE_AGE_H) return true;
  const day = new Date(now).getUTCDay(); // 0 Sun, 6 Sat, 1 Mon
  return ageH <= MAX_QUOTE_AGE_WEEKEND_H && (day === 6 || day === 0 || day === 1) && new Date(asOf).getUTCDay() === 5;
}

const fmt = (n, d = 2) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const dp = (price) => (Math.abs(price) >= 1000 ? 0 : 2);
const signed = (n, d = 1) => `${n >= 0 ? '+' : '-'}${fmt(Math.abs(n), d)}`;

/**
 * How far past its threshold a quote moved: 0 when below, else the ratio
 * (1 = exactly at the threshold) plus the displayed move.
 */
export function moveOf(asset, quote) {
  const rule = MARKET_THRESHOLDS[asset?.key];
  if (!rule || !quote || !Number.isFinite(quote.price) || !Number.isFinite(quote.changePercent)) return null;
  if (rule.bp) {
    const scale = Math.abs(quote.price) > 20 ? 0.1 : 1; // legacy x10 quoting
    if (!Number.isFinite(quote.change)) return null;
    const bp = quote.change * scale * 100;
    if (Math.abs(bp) < rule.bp) return null;
    return { ratio: Math.abs(bp) / rule.bp, move: bp, unit: 'bp', price: quote.price * scale };
  }
  const move = quote.changePercent;
  if (rule.up && move < 0) return null;
  if (Math.abs(move) < rule.pct) return null;
  return { ratio: Math.abs(move) / rule.pct, move, unit: '%', price: quote.price };
}

/** Score for a move of `ratio` times its threshold: 56 at the threshold, 86 at twice it. */
export function marketScore(ratio) {
  return Math.min(96, Math.round(56 + (ratio - 1) * 30));
}

const VERB_UP = ['jumps', 'surges'];
const VERB_DOWN = ['falls', 'plunges'];
const verbFor = (move, ratio, key) => {
  if (key === 'vix') return ratio >= 1.5 ? 'explodes' : 'spikes';
  const i = ratio >= 1.5 ? 1 : 0;
  return move >= 0 ? VERB_UP[i] : VERB_DOWN[i];
};

function titleFor(asset, m, ratio) {
  const verb = verbFor(m.move, ratio, asset.key);
  const name = asset.name;
  if (m.unit === 'bp') return `${name} ${verb} ${fmt(Math.abs(m.move), 0)} bp to ${fmt(m.price, 2)}%`;
  return `${name} ${verb} ${fmt(Math.abs(m.move), 1)}% to ${fmt(m.price, dp(m.price))}`;
}

/**
 * @param {Array<[{key:string,name:string}, object|null]>} quotes
 * @param {{now?:number}} [opts]
 * @returns {object[]} Alert[] (kind 'market'), strongest first, at most two
 */
export function detectMarketAlerts(quotes, { now = Date.now() } = {}) {
  const found = [];
  for (const pair of Array.isArray(quotes) ? quotes : []) {
    const [asset, quote] = Array.isArray(pair) ? pair : [];
    if (!asset?.key || !quote) continue;
    if (!isFreshSession(quote.asOf, now)) continue;
    const m = moveOf(asset, quote);
    if (!m) continue;
    const score = marketScore(m.ratio);
    const tier = tierFor(score);
    if (!tier) continue;

    const day = isoDate(quote.asOf).slice(0, 10); // the session the move belongs to
    const id = `mkt:${asset.key}:${day}`;
    const rule = MARKET_THRESHOLDS[asset.key];
    const word = m.move >= 0 ? 'up' : 'down';
    const five = Number.isFinite(quote.change5dPercent) ? quote.change5dPercent : null;
    const moveText = m.unit === 'bp' ? `${fmt(Math.abs(m.move), 0)} bp` : `${fmt(Math.abs(m.move), 1)}%`;
    const threshold = m.unit === 'bp' ? `${rule.bp} bp` : `${rule.pct}%`;
    const why = `${asset.name} is ${word} ${moveText} in a single session${five === null ? '' : ` and ${signed(five)}% over five sessions`}, past the ${threshold} level this alert watches.`;
    const rounded = m.unit === 'bp' ? `${Math.round(Math.abs(m.move))} bp` : `${Math.round(Math.abs(m.move))}%`;
    const ask = `What is driving ${asset.name}'s ${rounded} move and what could it mean?`;

    found.push({
      id,
      kind: 'market',
      tier,
      score,
      title: titleFor(asset, m, m.ratio),
      why,
      reasons: [
        m.unit === 'bp' ? `${signed(m.move, 0)} bp in one session` : `${signed(m.move)}% in one session`,
        ...(five === null ? [] : [`${signed(five)}% over 5 sessions`]),
        'Live price',
      ].slice(0, 4),
      topics: [...rule.topics],
      edition: 'finance',
      clusterId: null,
      outlets: 0,
      sources: ['Yahoo Finance'],
      firstSeenAt: quote.asOf,
      updatedAt: quote.asOf,
      url: `/?edition=finance&from=alert&aid=${encodeURIComponent(id)}&ask=${encodeURIComponent(ask)}`,
      _ratio: m.ratio,
    });
  }
  return found
    .sort((a, b) => b._ratio - a._ratio || (a.id < b.id ? -1 : 1))
    .slice(0, MAX_MARKET_ALERTS_PER_DAY)
    .map(({ _ratio, ...a }) => a);
}
