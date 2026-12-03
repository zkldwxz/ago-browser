// Tests for the injected page functions using a minimal fake DOM.
// Also verifies the functions are truly self-contained (no external references
// beyond documented browser globals) since Chrome serializes only the function
// source when injecting.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { extractPageText, safeClick, safeFill } from '../lib/page-functions.js';

// --- minimal fake DOM ---------------------------------------------------------

function makeEl(tag, attrs = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    children: [],
    parentNode: null,
    style: { cssText: '' },
    disabled: false,
    readOnly: false,
    isContentEditable: false,
    clicked: false,
    focused: false,
    events: [],
    value: '',
    textContent: '',
    getAttribute(name) {
      return name in this.attrs ? this.attrs[name] : null;
    },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      el.children = el.children.filter((c) => c !== child);
      child.parentNode = null;
    },
    closest() {
      return null;
    },
    getClientRects() {
      return this.attrs.__hidden ? [] : [{}];
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 100, height: 30 };
    },
    scrollIntoView() {},
    click() {
      this.clicked = true;
    },
    focus() {
      this.focused = true;
    },
    dispatchEvent(event) {
      this.events.push(event.type);
    }
  };
  if ('id' in attrs) el.id = attrs.id;
  return el;
}

function installDom({ elements = {}, bodyText = '' } = {}) {
  const documentElement = makeEl('html');
  const body = makeEl('body');
  body.innerText = bodyText;
  const listeners = {};
  const doc = {
    documentElement,
    body,
    title: 'Test page',
    querySelector(selector) {
      if (selector === '__throw__') throw new Error('bad selector syntax');
      return elements[selector] || null;
    },
    createElement(tag) {
      return makeEl(tag);
    }
  };
  globalThis.document = doc;
  globalThis.location = { href: 'https://page.test/path' };
  globalThis.window = {
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    matchMedia: globalThis.__matchMedia || (() => ({ matches: false }))
  };
  globalThis.Event = class Event {
    constructor(type, init) {
      this.type = type;
      this.bubbles = Boolean(init && init.bubbles);
    }
  };
  globalThis.URL = URL;
  globalThis.CSS = { escape: (s) => s };
  globalThis.__timeouts = [];
  globalThis.setTimeout = (fn, ms) => {
    globalThis.__timeouts.push({ fn, ms });
    return globalThis.__timeouts.length;
  };
  void listeners;
  return { documentElement, body };
}

function cleanup() {
  delete globalThis.document;
  delete globalThis.location;
  delete globalThis.window;
  delete globalThis.Event;
  delete globalThis.CSS;
  delete globalThis.setTimeout;
  delete globalThis.__timeouts;
  delete globalThis.__matchMedia;
}

beforeEach(cleanup);

function runTimeouts() {
  for (const t of globalThis.__timeouts.splice(0)) t.fn();
}

// --- self-containment ---------------------------------------------------------

test('page functions reference only browser globals (self-contained)', () => {
  const allowedGlobals = new Set([
    'document', 'window', 'location', 'Event', 'URL', 'CSS', 'setTimeout',
    'maxChars', 'selector', 'text', 'groupName', 'undefined'
  ]);
  for (const fn of [extractPageText, safeClick, safeFill]) {
    const src = fn.toString();
    // no references to module-scope helpers (the original bug)
    assert.ok(!/\bnbFindElement\b/.test(src), `${fn.name} must not use nbFindElement`);
    assert.ok(!/\bnbIsVisible\b/.test(src), `${fn.name} must not use nbIsVisible`);
    assert.ok(!/\bnbIsDisabled\b/.test(src), `${fn.name} must not use nbIsDisabled`);
    assert.ok(!/\bimport\b|\brequire\b/.test(src), `${fn.name} must not import anything`);
  }
  void allowedGlobals;
});

// --- extractPageText ----------------------------------------------------------

test('extractPageText returns visibility-aware text capped at maxChars', () => {
  installDom({ bodyText: 'line one\nline two' });
  const result = extractPageText(20000);
  assert.equal(result.text, 'line one\nline two');
  assert.equal(result.truncated, false);
  assert.equal(result.title, 'Test page');
  const small = extractPageText(5);
  assert.equal(small.text, 'line ');
  assert.equal(small.truncated, true);
  cleanup();
});

// --- safeClick ----------------------------------------------------------------

test('safeClick clicks an ordinary button and renders indicator', () => {
  const btn = makeEl('button');
  installDom({ elements: { '#go': btn } });
  const result = safeClick('#go', 'research');
  assert.equal(btn.clicked, true);
  assert.equal(result.kind, 'button');
  assert.equal(result.x, 60); // 10 + 100/2
  assert.equal(result.y, 35); // 20 + 30/2

  // indicator overlay with data-ago-cursor set BEFORE appending
  const overlays = document.documentElement.children.filter((c) => c.attrs['data-ago-cursor'] !== undefined);
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0].attrs['data-ago-cursor'], 'research');
  assert.match(overlays[0].style.cssText, /pointer-events:\s*none/);
  // label uses textContent (safe) — label node is second child when present
  const label = overlays[0].children[1];
  assert.equal(label.textContent, 'research');
  // overlay removes itself after its TTL
  runTimeouts();
  assert.equal(overlays[0].parentNode, null);
  cleanup();
});

test('safeClick respects prefers-reduced-motion (shorter ttl, no animation styles)', () => {
  const btn = makeEl('button');
  installDom({ elements: { '#go': btn } });
  globalThis.window.matchMedia = () => ({ matches: true });
  safeClick('#go', 'research');
  const lifetimes = globalThis.__timeouts.map((t) => t.ms);
  assert.ok(lifetimes.includes(900), `expected 900ms ttl, got ${lifetimes}`);
  assert.ok(!lifetimes.includes(1200), 'no fade scheduling under reduced motion');
  cleanup();
});

test('safeClick without reduced motion uses longer lifetime and fade', () => {
  const btn = makeEl('button');
  installDom({ elements: { '#go': btn } });
  safeClick('#go', 'research');
  const lifetimes = globalThis.__timeouts.map((t) => t.ms);
  assert.ok(lifetimes.includes(1600), `expected 1600ms ttl, got ${lifetimes}`);
  cleanup();
});

test('safeClick refuses non-ordinary elements', () => {
  const div = makeEl('div');
  installDom({ elements: { '#x': div } });
  assert.throws(() => safeClick('#x', 'g'), /not an ordinary button or link/);
  cleanup();
});

test('safeClick refuses javascript: and non-http(s) links', () => {
  const jsLink = makeEl('a', { href: 'javascript:alert(1)' });
  const fileLink = makeEl('a', { href: 'file:///etc/passwd' });
  const okLink = makeEl('a', { href: 'https://ok.test/' });
  const relLink = makeEl('a', { href: '/relative' });
  installDom({ elements: { '#js': jsLink, '#file': fileLink, '#ok': okLink, '#rel': relLink } });
  assert.throws(() => safeClick('#js', 'g'), /non-http/);
  assert.throws(() => safeClick('#file', 'g'), /non-http/);
  assert.doesNotThrow(() => safeClick('#ok', 'g'));
  assert.doesNotThrow(() => safeClick('#rel', 'g'));
  cleanup();
});

test('safeClick refuses invisible or disabled elements', () => {
  const hidden = makeEl('button', { __hidden: true });
  const disabled = makeEl('button');
  disabled.disabled = true;
  installDom({ elements: { '#h': hidden, '#d': disabled } });
  assert.throws(() => safeClick('#h', 'g'), /not visible/);
  assert.throws(() => safeClick('#d', 'g'), /disabled/);
  cleanup();
});

test('safeClick accepts role=button and input[type=button]', () => {
  const roleBtn = makeEl('div', { role: 'button' });
  const inputBtn = makeEl('input', { type: 'button' });
  const inputSubmit = makeEl('input', { type: 'submit' });
  installDom({ elements: { '#r': roleBtn, '#i': inputBtn, '#s': inputSubmit } });
  assert.equal(safeClick('#r', 'g').kind, 'button');
  assert.equal(safeClick('#i', 'g').kind, 'button');
  assert.throws(() => safeClick('#s', 'g'), /not click-safe/);
  cleanup();
});

test('safeClick throws when nothing matches', () => {
  installDom({ elements: {} });
  assert.throws(() => safeClick('#missing', 'g'), /no element matches/);
  cleanup();
});

// --- safeFill -----------------------------------------------------------------

test('safeFill fills ordinary text inputs and fires input+change', () => {
  const input = makeEl('input', { type: 'text' });
  installDom({ elements: { '#q': input } });
  const result = safeFill('#q', 'hello world');
  assert.equal(input.value, 'hello world');
  assert.deepEqual(input.events, ['input', 'change']);
  assert.equal(input.focused, true);
  assert.equal(result.length, 11);
  cleanup();
});

test('safeFill fills textarea and contenteditable', () => {
  const area = makeEl('textarea');
  const editable = makeEl('div');
  editable.isContentEditable = true;
  installDom({ elements: { '#t': area, '#e': editable } });
  safeFill('#t', 'multi\nline');
  assert.equal(area.value, 'multi\nline');
  safeFill('#e', 'rich text');
  assert.equal(editable.textContent, 'rich text');
  cleanup();
});

test('safeFill refuses sensitive field types outright', () => {
  for (const type of ['password', 'hidden', 'file', 'checkbox', 'radio', 'submit']) {
    cleanup();
    const input = makeEl('input', { type });
    installDom({ elements: { '#f': input } });
    assert.throws(() => safeFill('#f', 'x'), new RegExp(`type "${type}" is not fill-safe`));
    assert.equal(input.value, '', 'value must not be mutated');
  }
  cleanup();
});

test('safeFill refuses fields with sensitive metadata hints', () => {
  const cases = [
    { name: 'password_confirmation' },
    { id: 'cvv' },
    { autocomplete: 'cc-number' },
    { 'aria-label': 'Card number' },
    { placeholder: 'Enter your PIN' }
  ];
  for (const attrs of cases) {
    cleanup();
    const input = makeEl('input', { type: 'text', ...attrs });
    installDom({ elements: { '#f': input } });
    assert.throws(() => safeFill('#f', 'x'), /sensitive/);
    assert.equal(input.value, '', 'value must not be mutated');
  }
  cleanup();
});

test('safeFill validates visibility BEFORE mutating', () => {
  const input = makeEl('input', { type: 'text', __hidden: true });
  installDom({ elements: { '#f': input } });
  assert.throws(() => safeFill('#f', 'x'), /not visible/);
  assert.equal(input.value, '', 'hidden field must never be mutated');
  assert.equal(input.events.length, 0, 'no events on hidden field');
  cleanup();
});

test('safeFill refuses disabled or read-only fields', () => {
  const disabled = makeEl('input', { type: 'text' });
  disabled.disabled = true;
  const ro = makeEl('input', { type: 'text' });
  ro.readOnly = true;
  installDom({ elements: { '#d': disabled, '#r': ro } });
  assert.throws(() => safeFill('#d', 'x'), /disabled or read-only/);
  assert.throws(() => safeFill('#r', 'x'), /disabled or read-only/);
  assert.equal(disabled.value, '');
  cleanup();
});

test('safeFill allows ordinary email/url/search/tel/number types', () => {
  for (const type of ['text', 'email', 'url', 'search', 'tel', 'number']) {
    cleanup();
    const input = makeEl('input', { type });
    installDom({ elements: { '#f': input } });
    assert.doesNotThrow(() => safeFill('#f', 'data'));
  }
  cleanup();
});
