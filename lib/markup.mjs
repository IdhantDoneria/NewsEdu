/**
 * Untrusted markup -> plain text, in linear time.
 *
 * Feeds, web pages and model replies are hostile input. A regex like
 * /<[^>]+>/g needs minutes on a few hundred kilobytes of "<<<<", and one
 * out-of-range character reference makes String.fromCodePoint throw. Each
 * function here makes a single forward pass and never throws.
 */

const NAMED = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', hellip: '…', euro: '€',
  rupee: '₹', bull: '•', trade: '™', prime: '′', minus: '−', times: '×',
}));
// Latin-1 names in code-point order from U+00A1 (accented letters in Spanish, French, German... feeds).
('iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml')
  .split(' ')
  .forEach((name, i) => NAMED.set(name, String.fromCharCode(0xa1 + i)));

function codePoint(n) {
  return Number.isFinite(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
    ? String.fromCodePoint(n)
    : ' ';
}

/** One pass of HTML entity decoding (named + numeric). Invalid code points become a space. */
export function decodeEntities(str) {
  return String(str ?? '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d) => codePoint(parseInt(d, 10)))
    .replace(/&([a-z][a-z0-9]{1,7});/gi, (m, name) => NAMED.get(name) ?? NAMED.get(name.toLowerCase()) ?? m);
}

// Bidi overrides, zero-width characters and soft hyphens can disguise or reverse text; they vanish.
// (Zero-width joiners stay: Hindi and emoji need them.) Control characters become spaces.
const HIDDEN = /[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Remove characters that have no place in a headline, and unpaired surrogates. */
export function dropInvisible(str) {
  const s = String(str ?? '').replace(HIDDEN, '').replace(CONTROL, ' ');
  return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s;
}

/**
 * Replace tags, comments and whole <script>/<style> blocks with a space.
 * `<` only opens a tag before a letter, "/", "!" or "?", so "growth < 2%" survives.
 */
export function stripTags(str) {
  const s = String(str ?? '');
  if (!s.includes('<')) return s;
  let lower = null;
  const missing = new Set(); // end markers known to be absent from here on
  const endOf = (marker, from) => {
    if (missing.has(marker)) return -1;
    lower ??= s.toLowerCase();
    const at = lower.indexOf(marker, from);
    if (at < 0) missing.add(marker);
    return at;
  };
  let out = '';
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf('<', i);
    if (open < 0) break;
    const next = s.charCodeAt(open + 1) | 32;
    const isTag = (next >= 97 && next <= 122) || s[open + 1] === '/' || s[open + 1] === '!' || s[open + 1] === '?';
    if (!isTag) {
      out += s.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    let close = -1;
    if (s.startsWith('<!--', open)) {
      const end = endOf('-->', open + 4);
      if (end >= 0) close = end + 2;
    } else {
      const block = /^<(script|style)\b/i.exec(s.slice(open, open + 8))?.[1].toLowerCase();
      const end = block ? endOf(`</${block}`, open) : -1;
      if (end >= 0) close = s.indexOf('>', end);
    }
    if (close < 0) close = s.indexOf('>', open);
    if (close < 0) break; // no tag can close any more: the rest is text
    out += `${s.slice(i, open)} `;
    i = close + 1;
  }
  return out + s.slice(i);
}

/** Longest raw text worth reading for one field: a feed item's body can be a whole article. */
const MAX_RAW = 60_000;

/**
 * Feed or page HTML -> one readable line. Tags are stripped before and after
 * decoding, so double-encoded markup does not surface as visible tags.
 */
export function plainText(value, max = 2000) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  let s = String(value).slice(0, MAX_RAW).replaceAll('<![CDATA[', '').replaceAll(']]>', '');
  s = stripTags(decodeEntities(stripTags(s)));
  s = dropInvisible(s).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${dropInvisible(space > max * 0.7 ? cut.slice(0, space) : cut)}…`;
}

/** The src of the first <img> in a piece of HTML, or null. Looks at the first few tags only. */
export function firstImageSrc(html) {
  const s = String(html ?? '').slice(0, MAX_RAW);
  const lower = s.toLowerCase();
  let from = 0;
  for (let n = 0; n < 5; n++) {
    const at = lower.indexOf('<img', from);
    if (at < 0) return null;
    const end = s.indexOf('>', at);
    const tag = s.slice(at, Math.min(end < 0 ? s.length : end, at + 3000));
    const src = /\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(tag);
    if (src) return decodeEntities(src[1] ?? src[2]);
    from = at + 4;
  }
  return null;
}
