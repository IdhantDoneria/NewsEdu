'use client';

/**
 * JSON over fetch for the pages: a deadline, a check that the reply really is
 * what was asked for, and errors whose `message` can be shown to a reader.
 */

const OFFLINE = 'You’re offline. Check your connection and try again.';
const UNREACHABLE = 'The newswire can’t be reached right now. Try again in a minute.';
const SLOW = 'That took too long. Try again in a moment.';
const BUSY = 'Too many requests at once. Wait a minute and try again.';

export class RequestError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
  }
}

/**
 * @param {string} path same-origin path
 * @param {{ body?: object, timeout?: number, signal?: AbortSignal }} [opts] a body makes it a POST
 * @returns {Promise<object>} the parsed JSON object
 * @throws {RequestError} with a readable message; or an AbortError when `signal` was aborted
 */
export async function getJson(path, { body, timeout = 30_000, signal } = {}) {
  const ctrl = new AbortController();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    ctrl.abort();
  }, timeout);
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) onAbort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(path, {
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      signal: ctrl.signal,
    });
    const json = await res.json().catch(() => null);
    if (ctrl.signal.aborted) throw new RequestError(SLOW);
    if (!res.ok) {
      const said = typeof json?.message === 'string' && json.message.length < 300 ? json.message : '';
      throw new RequestError(said || (res.status === 429 ? BUSY : UNREACHABLE), res.status);
    }
    if (!json || typeof json !== 'object') throw new RequestError(UNREACHABLE, res.status);
    return json;
  } catch (err) {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (late) throw new RequestError(SLOW);
    if (err instanceof RequestError) throw err;
    throw new RequestError(typeof navigator !== 'undefined' && navigator.onLine === false ? OFFLINE : UNREACHABLE);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
