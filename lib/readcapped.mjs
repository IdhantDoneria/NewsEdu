/**
 * Read a response body without trusting its size or its encoding label.
 *
 * `res.text()` buffers whatever the server sends and always assumes UTF-8. This
 * stops after `maxBytes` (cancelling the download) and falls back to the declared
 * charset, or Windows-1252, when the bytes are not valid UTF-8.
 */

function decodeBytes(bytes, contentType, truncated) {
  try {
    // `stream` tolerates a multi-byte character cut in half by the cap.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    /* not UTF-8 */
  }
  const head = Buffer.from(bytes.subarray(0, 300)).toString('latin1');
  const label = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1] || /encoding=["']([\w-]+)["']/i.exec(head)?.[1];
  for (const enc of [label, 'windows-1252']) {
    if (!enc || /^utf-?8$/i.test(enc)) continue;
    try {
      return new TextDecoder(enc).decode(bytes);
    } catch {
      /* unknown label */
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * @param {Response} res
 * @param {number} maxBytes
 * @param {{ until?: RegExp }} [opts] stop early once the text so far matches (checked on the newest chunk)
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
export async function readCapped(res, maxBytes, { until } = {}) {
  if (!res.body?.getReader) {
    const text = await res.text();
    return { text: text.slice(0, maxBytes), truncated: text.length > maxBytes };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  let tail = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = maxBytes - size;
      chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
      size += Math.min(value.byteLength, room);
      if (value.byteLength >= room) {
        truncated = true;
        break;
      }
      if (until) {
        tail = tail.slice(-64) + Buffer.from(value).toString('latin1');
        if (until.test(tail)) {
          truncated = true;
          break;
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return { text: decodeBytes(bytes, res.headers?.get?.('content-type'), truncated), truncated };
}
