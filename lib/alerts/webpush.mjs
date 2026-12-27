/**
 * Web Push, with WebCrypto only.
 *
 *  - RFC 8291  message encryption (aes128gcm content coding, section 3-4)
 *  - RFC 8188  the aes128gcm record format
 *  - RFC 8292  VAPID: an ES256 JWT proving which application server sends
 *
 * No dependencies, no Buffer: byte handling is plain Uint8Array.
 */

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

/* --------------------------------- bytes --------------------------------- */

export function b64urlEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text) {
  const t = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/* ------------------------------ key handling ------------------------------ */

/** A P-256 public key (65-byte uncompressed point) as an importable CryptoKey. */
async function importPublic(raw, usages = []) {
  return subtle().importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-256' }, true, usages);
}

/** Build a private CryptoKey from its raw 32-byte scalar and the public point (WebCrypto needs a JWK for that). */
async function importPrivateJwk(jwk, algorithm, usages) {
  return subtle().importKey('jwk', jwk, algorithm, true, usages);
}

export function jwkFromRaw(privateRaw, publicRaw) {
  if (publicRaw.length !== 65 || publicRaw[0] !== 4) throw new Error('bad public key');
  return {
    kty: 'EC',
    crv: 'P-256',
    d: b64urlEncode(privateRaw),
    x: b64urlEncode(publicRaw.slice(1, 33)),
    y: b64urlEncode(publicRaw.slice(33, 65)),
    ext: true,
  };
}

/** A fresh P-256 keypair as { publicKey: base64url(65 bytes), privateJwk }. Used for VAPID. */
export async function generateVapidKeys() {
  const pair = await subtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await subtle().exportKey('jwk', pair.privateKey);
  const pub = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  return { publicKey: b64urlEncode(pub), privateJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d } };
}

async function hkdf(ikm, salt, info, length) {
  const key = await subtle().importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/* ------------------------- RFC 8291 payload encryption ------------------------- */

const RECORD_SIZE = 4096;
export const MAX_PLAINTEXT = RECORD_SIZE - 16 - 1 - 86; // tag, delimiter, header leaves ~3993 bytes of payload

/**
 * Encrypt `plaintext` for a push subscription into an aes128gcm request body.
 *
 * @param {string|Uint8Array} plaintext
 * @param {{p256dh:string, auth:string}} keys   the subscription's base64url keys
 * @param {{salt?:Uint8Array, serverKey?:{privateRaw:Uint8Array, publicRaw:Uint8Array}}} [fixed]
 *        deterministic inputs, for the RFC test vector only
 * @returns {Promise<Uint8Array>} the full body: header (salt, rs, idlen, keyid) + one encrypted record
 */
export async function encryptPayload(plaintext, keys, fixed = {}) {
  const data = typeof plaintext === 'string' ? enc.encode(plaintext) : plaintext;
  if (data.length > MAX_PLAINTEXT) throw new Error('payload too large');
  const uaPublic = b64urlDecode(keys.p256dh);
  const authSecret = b64urlDecode(keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('bad p256dh');
  if (authSecret.length !== 16) throw new Error('bad auth');

  let serverPrivate;
  let serverPublicRaw;
  if (fixed.serverKey) {
    serverPublicRaw = fixed.serverKey.publicRaw;
    serverPrivate = await importPrivateJwk(jwkFromRaw(fixed.serverKey.privateRaw, serverPublicRaw), { name: 'ECDH', namedCurve: 'P-256' }, ['deriveBits']);
  } else {
    const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    serverPrivate = pair.privateKey;
    serverPublicRaw = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  }
  const salt = fixed.salt || globalThis.crypto.getRandomValues(new Uint8Array(16));

  const uaKey = await importPublic(uaPublic);
  const ecdh = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: uaKey }, serverPrivate, 256));
  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, serverPublicRaw);
  const ikm = await hkdf(ecdh, authSecret, keyInfo, 32);
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);

  const record = concat(data, new Uint8Array([2])); // 0x02 marks the last record
  const aes = await subtle().importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce }, aes, record));

  const header = new Uint8Array(16 + 4 + 1 + serverPublicRaw.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = serverPublicRaw.length;
  header.set(serverPublicRaw, 21);
  return concat(header, cipher);
}

/**
 * Decrypt an aes128gcm body with the user agent's private key. Used by tests
 * (and handy for debugging); the Edge Function itself only encrypts.
 */
export async function decryptPayload(body, { uaPrivateRaw, uaPublic, authSecret }) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const cipher = body.slice(21 + idlen);
  const ua = b64urlDecode(uaPublic);
  const priv = await importPrivateJwk(jwkFromRaw(b64urlDecode(uaPrivateRaw), ua), { name: 'ECDH', namedCurve: 'P-256' }, ['deriveBits']);
  const asKey = await importPublic(asPublic);
  const ecdh = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: asKey }, priv, 256));
  const ikm = await hkdf(ecdh, b64urlDecode(authSecret), concat(enc.encode('WebPush: info\0'), ua, asPublic), 32);
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await subtle().importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: nonce }, aes, cipher));
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0) end--; // trailing padding
  if (plain[end - 1] !== 2) throw new Error('bad record delimiter');
  return plain.slice(0, end - 1);
}

/* ------------------------------- RFC 8292 VAPID ------------------------------- */

/**
 * `Authorization` header value for a push request.
 *
 * @param {{endpoint:string, subject:string, publicKey:string, privateJwk:object, now?:number, ttlSec?:number}} o
 */
export async function vapidHeaders({ endpoint, subject, publicKey, privateJwk, now = Date.now(), ttlSec = 12 * 3600 }) {
  const aud = new URL(endpoint).origin;
  const header = b64urlEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64urlEncode(enc.encode(JSON.stringify({ aud, exp: Math.floor(now / 1000) + Math.min(ttlSec, 24 * 3600), sub: subject })));
  const input = `${header}.${claims}`;
  const key = await importPrivateJwk(privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, ['sign']);
  const sig = new Uint8Array(await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(input))); // raw r||s
  return { Authorization: `vapid t=${input}.${b64urlEncode(sig)}, k=${publicKey}` };
}

/* ----------------------------------- send ----------------------------------- */

/**
 * Encrypt and POST one push message.
 *
 * @returns {Promise<{ok:boolean, status:number, gone:boolean, error?:string}>}
 *   `gone` means the subscription is dead (404/410) and should be removed.
 */
export async function sendPush({ subscription, payload, vapid, ttl = 3600, urgency = 'normal', timeoutMs = 8000, fetchImpl = globalThis.fetch, now = Date.now() }) {
  try {
    const body = await encryptPayload(typeof payload === 'string' ? payload : JSON.stringify(payload), subscription.keys);
    const auth = await vapidHeaders({ endpoint: subscription.endpoint, subject: vapid.subject, publicKey: vapid.publicKey, privateJwk: vapid.privateJwk, now });
    const res = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      cache: 'no-store', // Next.js would otherwise try to cache it, and log the reader's endpoint when that fails
      headers: { ...auth, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: urgency },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const gone = res.status === 404 || res.status === 410;
    try {
      await res.arrayBuffer();
    } catch {
      /* body is irrelevant */
    }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, gone };
  } catch (e) {
    return { ok: false, status: 0, gone: false, error: String(e?.message || e).slice(0, 160) };
  }
}
