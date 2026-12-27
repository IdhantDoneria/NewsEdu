/**
 * Lightweight index snapshot for the Markets edition.
 *
 * Uses Yahoo Finance's public chart endpoint (no API key, best-effort —
 * unofficial and can change or rate-limit). Failures degrade gracefully:
 * callers get `null` and render an "unavailable" state rather than crash.
 */

export const MARKET_INDEX = {
  US: { symbol: '^GSPC', name: 'S&P 500' },
  China: { symbol: '000001.SS', name: 'Shanghai Composite' },
  Japan: { symbol: '^N225', name: 'Nikkei 225' },
  India: { symbol: '^BSESN', name: 'BSE Sensex' },
  UK: { symbol: '^FTSE', name: 'FTSE 100' },
  France: { symbol: '^FCHI', name: 'CAC 40' },
  Canada: { symbol: '^GSPTSE', name: 'S&P/TSX Composite' },
  Germany: { symbol: '^GDAXI', name: 'DAX' },
  Taiwan: { symbol: '^TWII', name: 'TAIEX' },
  'South Korea': { symbol: '^KS11', name: 'KOSPI' },
  'Saudi Arabia': { symbol: '^TASI.SR', name: 'Tadawul All Share' },
  Switzerland: { symbol: '^SSMI', name: 'SMI' },
  Australia: { symbol: '^AXJO', name: 'S&P/ASX 200' },
};

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Quote time in ms; a missing or absurd timestamp becomes "now" (it is shown and formatted as a date). */
function quoteTime(sec) {
  const now = Date.now();
  const ms = number(sec) * 1000;
  return ms > Date.UTC(2000, 0) && ms < now + 864e5 ? ms : now;
}

const currencyOf = (v) => (typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) ? v : null);

export async function fetchIndexSnapshot(marketKey) {
  const entry = Object.hasOwn(MARKET_INDEX, marketKey) ? MARKET_INDEX[marketKey] : null;
  if (!entry) return null;

  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(entry.symbol)}?interval=1d&range=1d`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MeridianBrief/1.0)' },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const meta = data?.chart?.result?.[0]?.meta;
    const price = number(meta?.regularMarketPrice);
    if (price === null) return null;
    const prevClose = number(meta.chartPreviousClose) ?? number(meta.previousClose) ?? price;
    const change = price - prevClose;
    const changePercent = prevClose ? (change / prevClose) * 100 : 0;

    return {
      symbol: entry.symbol,
      name: entry.name,
      currency: currencyOf(meta.currency),
      price,
      change,
      changePercent,
      asOf: quoteTime(meta.regularMarketTime),
    };
  } catch {
    return null;
  }
}

/**
 * Quote for any Yahoo symbol with the 1-day and ~5-day change, for the chat's
 * cross-asset context (oil, gold, FX, yields, volatility). Null on any failure.
 */
export async function fetchAssetQuote(symbol, name) {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MeridianBrief/1.0)' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const result = data?.chart?.result?.[0];
    const meta = result?.meta;
    const price = number(meta?.regularMarketPrice);
    if (price === null) return null;
    const bars = result?.indicators?.quote?.[0]?.close;
    const closes = (Array.isArray(bars) ? bars : []).filter((n) => number(n) !== null);
    // Previous session close: the second-to-last daily close when the last bar is today's.
    const prev = closes.length >= 2 ? closes[closes.length - 2] : number(meta.chartPreviousClose) ?? number(meta.previousClose) ?? price;
    const first = closes.length >= 2 ? closes[0] : null;
    const pct = (from) => (from ? ((price - from) / from) * 100 : null);
    return {
      symbol,
      name,
      currency: currencyOf(meta.currency),
      price,
      change: price - prev,
      changePercent: pct(prev) ?? 0,
      change5dPercent: pct(first),
      asOf: quoteTime(meta.regularMarketTime),
    };
  } catch {
    return null;
  }
}
