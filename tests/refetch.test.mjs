import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { REFETCH_SCRIPT } from '../lib/client/refetch.js';

/** A page with just enough DOM, running the script exactly as the browser gets it: as text. */
function page({ onLine = true, links = [], scripts = [], running = false } = {}) {
  const on = {};
  const onDocument = {};
  const timers = [];
  const added = [];
  const element = (tagName, attrs = {}) => ({
    tagName,
    rel: attrs.rel,
    attrs: { ...attrs },
    getAttribute(k) { return this.attrs[k] ?? null; },
    setAttribute(k, v) { this.attrs[k] = v; },
    cloneNode() { return element(tagName, this.attrs); },
    replaceWith(next) { added.push(next); },
  });
  const window = {
    navigator: { onLine },
    addEventListener: (type, fn) => { on[type] = fn; },
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
  };
  const document = {
    createElement: (t) => element(t.toUpperCase()),
    addEventListener: (type, fn) => { onDocument[type] = fn; },
    querySelectorAll: (q) => (q.startsWith('link') ? links : scripts).map(([attrs, more]) => Object.assign(element(q.startsWith('link') ? 'LINK' : 'SCRIPT', attrs), more)),
  };
  document.querySelector = () => (running ? null : { className: 'stuck-note' });
  vm.runInNewContext(REFETCH_SCRIPT, { window, document });
  const settle = () => { on.load(); timers.pop().fn(); };
  return { element, timers, added, settle, fail: (target) => on.error({ target }), arrive: (target) => onDocument.load({ target }), online: () => on.online() };
}

test('a script that did not arrive is asked for again, a little later each time, five times at most', () => {
  const p = page();
  let file = p.element('SCRIPT', { src: '/_next/static/chunks/a.js?dpl=1' });
  for (let i = 0; i < 7; i++) {
    p.fail(file);
    if (!p.timers[i]) break;
    p.timers[i].fn();
    file = p.added[i];
    assert.equal(file.tagName, 'SCRIPT');
    assert.equal(file.getAttribute('src'), '/_next/static/chunks/a.js?dpl=1');
  }
  assert.deepEqual(p.timers.map((t) => t.ms), [1000, 2000, 4000, 8000, 16000]);
});

test('a lost stylesheet comes back in the same place, with its attributes', () => {
  const p = page();
  p.fail(p.element('LINK', { rel: 'stylesheet', href: '/_next/static/a.css', 'data-precedence': 'next' }));
  p.timers[0].fn();
  assert.equal(p.added[0].attrs['data-precedence'], 'next');
});

test('without a connection it waits for one', () => {
  const p = page({ onLine: false });
  p.fail(p.element('SCRIPT', { src: '/_next/static/a.js' }));
  assert.equal(p.timers.length + p.added.length, 0);
  p.online();
  assert.equal(p.added.length, 1);
});

test('pictures, foreign files, script errors and files the running app looks after are left alone', () => {
  const p = page();
  p.fail(p.element('IMG', { src: '/_next/static/a.png' }));
  p.fail(p.element('SCRIPT', { src: 'https://elsewhere.example/_next/static/a.js' }));
  p.fail(p.element('LINK', { rel: 'preload', href: '/_next/static/a.js' }));
  p.fail(Object.assign(p.element('SCRIPT', { src: '/_next/static/a.js' }), { onerror() {} }));
  p.fail({}); // an uncaught exception: the target is the window
  p.fail(undefined);
  assert.equal(p.timers.length, 0);
});

test('a stylesheet that failed before anyone listened is found by having no rules', () => {
  const unreadable = { get cssRules() { throw new Error('Cannot access rules'); } }; // what Chrome leaves behind
  const link = (href, sheet) => [{ rel: 'stylesheet', href: `/_next/static/${href}` }, { sheet }];
  const p = page({ links: [link('a.css', unreadable), link('b.css', { cssRules: [{}] }), link('c.css', null), link('d.css', { cssRules: [] })] });
  assert.equal(p.timers.length, 3);
  p.timers[0].fn();
  assert.equal(p.added[0].getAttribute('href'), '/_next/static/a.css');
});

test('when the page has settled and still does not run, scripts nobody saw arrive are asked for again', () => {
  const scripts = [[{ src: '/_next/static/a.js' }], [{ src: '/_next/static/b.js' }], [{ src: '/_next/static/c.js' }]];
  const p = page({ scripts });
  p.arrive(p.element('SCRIPT', { src: '/_next/static/b.js' }));
  p.fail(p.element('SCRIPT', { src: '/_next/static/c.js' })); // already being taken care of
  p.settle();
  assert.equal(p.timers.length, 2);
  p.timers[1].fn();
  assert.equal(p.added[0].getAttribute('src'), '/_next/static/a.js');

  const fine = page({ scripts, running: true });
  fine.settle();
  assert.equal(fine.timers.length, 0);
});

test('Lumina carries the same script', () => {
  const plain = (file) => {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    return stripTypeScriptTypes(source.slice(source.indexOf('export function'))).replace(/["`]/g, "'").replace(/\s+/g, '');
  };
  const root = plain('../lib/client/refetch.js');
  const lumina = plain('../apps/lumina/src/lib/refetch.ts')
    .replace("constscript=document.createElement('script');", "next=document.createElement('script');")
    .replace('script.async', 'next.async')
    .replace("script.setAttribute('src',lost.getAttribute('src')||'');next=script;", "next.setAttribute('src',lost.getAttribute('src'));")
    .replace('(fileasHTMLLinkElement)', 'file')
    .replace('(file).rel', 'file.rel')
    .replace('link.sheet!', 'link.sheet');
  assert.equal(lumina, root);
});
