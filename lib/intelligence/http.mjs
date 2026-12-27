/**
 * Bounded JSON body reading for POST route handlers.
 *
 * `request.json()` buffers and parses the entire body before any of the
 * routes' array caps apply, so an oversized payload could exhaust memory.
 * This helper rejects on Content-Length when the client declares it, and
 * otherwise caps the buffered text before parsing.
 */

import { readCapped } from '../readcapped.mjs';

const DEFAULT_MAX_BYTES = 64 * 1024;

/**
 * Returns { body } on success, or { error, status } the route should relay.
 * A missing/empty body resolves to `{ body: {} }` so endpoints with a valid
 * empty-profile state keep working.
 */
export async function readJsonBounded(request, maxBytes = DEFAULT_MAX_BYTES) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { error: 'payload-too-large', status: 413 };
  }

  // Read chunk by chunk: a body without a Content-Length is cut off at the cap, not buffered whole.
  let text;
  try {
    const read = await readCapped(request, maxBytes + 1);
    if (read.truncated) return { error: 'payload-too-large', status: 413 };
    text = read.text;
  } catch {
    return { error: 'bad-request', status: 400 };
  }
  if (!text.trim()) return { body: {} };

  try {
    return { body: parseUntrustedJson(text) };
  } catch {
    return { error: 'bad-request', status: 400 };
  }
}

// Keys that hijack String(x) / Number(x) when they hold a non-function, or a prototype when copied.
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'toJSON']);
const MAX_DEPTH = 40;

function tooDeep(text) {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') {
      if (++depth > MAX_DEPTH) return true;
    } else if (c === ']' || c === '}') depth--;
  }
  return false;
}

/** JSON.parse for text from a client or a model: no hostile keys, no nesting deep enough to overflow a later walk. */
export function parseUntrustedJson(text) {
  if (tooDeep(text)) throw new SyntaxError('JSON nested too deeply');
  return JSON.parse(text, (key, value) => (UNSAFE_KEYS.has(key) ? undefined : value));
}

/* --------------------------- untrusted JSON values -------------------------- */
// Request fields are read through these, so a wrong type becomes an empty value.

/** Text from a request field: strings and finite numbers only, capped; anything else is ''. */
export function asText(v, max = 500) {
  if (typeof v === 'string') return v.slice(0, max);
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
}

/** A finite number from a request field (numeric strings allowed), else `fallback`. */
export function asNumber(v, fallback = 0) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

/** An array of non-empty texts from a request field, capped in count and length. */
export function asTextList(v, { max = 100, len = 200 } = {}) {
  return (Array.isArray(v) ? v : [])
    .slice(0, max)
    .map((x) => asText(x, len))
    .filter(Boolean);
}
