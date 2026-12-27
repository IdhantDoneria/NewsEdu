/**
 * Work the server does behind the reply (lib/keepalive.mjs). A test that ends
 * while some of it is still running leaks it into the next test, so: collect it
 * and wait for it.
 */
const CONTEXT = Symbol.for('@vercel/request-context');

export function trackBackground() {
  const work = [];
  globalThis[CONTEXT] = { get: () => ({ waitUntil: (p) => work.push(p) }) };
  return {
    async done() {
      while (work.length) await Promise.allSettled(work.splice(0));
    },
    stop() {
      delete globalThis[CONTEXT];
    },
  };
}
