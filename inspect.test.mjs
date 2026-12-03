import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// executeScript serializes the function, so check it in a separate page context.
const script = readFileSync(new URL('./extension/inspect.js', import.meta.url), 'utf8').replace('export function', 'function');
function inspect(action, selector, page) {
  return vm.runInNewContext(`${script}\ninspectPage(action, selector)`, { URL, action, selector, ...page });
}

test('limits the resource list and excludes request paths, query strings and fragments', () => {
  const entry = { name: 'https://example.test/private?token=hidden#hidden', initiatorType: 'fetch', duration: 3, transferSize: 12 };
  const result = inspect('resources', '', {
    document: { baseURI: 'https://example.test' }, performance: { getEntriesByType: () => Array(103).fill(entry) },
  });
  assert.equal(result.total, 103);
  assert.equal(result.entries.length, 100);
  assert.equal(result.entries[0].origin, 'https://example.test');
  assert.doesNotMatch(JSON.stringify(result), /hidden|private/);
});

test('reports a page where navigation timings are unavailable', () => {
  const result = inspect('performance', '', { document: { readyState: 'loading' }, performance: { getEntriesByType: () => [] } });
  assert.equal(result.readyState, 'loading');
  assert.equal(result.navigation, null);
});

test('reports when the selected element no longer exists', () => {
  assert.throws(() => inspect('element', '#removed', { document: { querySelector: () => null } }), /No element/);
});
