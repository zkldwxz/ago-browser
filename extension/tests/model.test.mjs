import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeName,
  DEFAULT_NAME,
  groupTitle,
  validatePageUrl,
  pageKey,
  clampMaxChars,
  requireSelector,
  requireFillText,
  isValidWireId,
  normalizeWireError,
  NbError,
  sanitizeState,
  emptyState
} from '../lib/model.js';
import { validateEnvelope, handleWireMessage, POPUP_ACTIONS } from '../lib/commands.js';

test('normalizeName defaults blank/missing names to ago lite', () => {
  assert.equal(normalizeName(undefined), DEFAULT_NAME);
  assert.equal(normalizeName(null), DEFAULT_NAME);
  assert.equal(normalizeName(''), DEFAULT_NAME);
  assert.equal(normalizeName('   '), DEFAULT_NAME);
  assert.equal(normalizeName('  research  '), 'research');
  assert.equal(DEFAULT_NAME, 'ago lite');
});

test('normalizeName rejects non-strings and overlong names', () => {
  assert.throws(() => normalizeName(42), /must be a string/);
  assert.throws(() => normalizeName('x'.repeat(65)), /too long/);
});

test('groupTitle displays Ago Lite or the chosen name', () => {
  assert.equal(groupTitle('ago lite'), 'Ago Lite');
  assert.equal(groupTitle('调研'), '调研');
});

test('validatePageUrl only accepts http(s) without credentials', () => {
  assert.equal(validatePageUrl('https://example.com/x'), 'https://example.com/x');
  assert.equal(validatePageUrl(undefined), null);
  assert.throws(() => validatePageUrl('file:///etc/passwd'), /http\(s\)/);
  assert.throws(() => validatePageUrl('chrome://settings'), /http\(s\)/);
  assert.throws(() => validatePageUrl('javascript:alert(1)'), /valid URL|http\(s\)/);
  assert.throws(() => validatePageUrl('https://user:pw@example.com/'), /credentials/);
  assert.throws(() => validatePageUrl('not a url'), /valid URL/);
});

test('pageKey strips hash but keeps path and query', () => {
  assert.equal(pageKey('https://a.com/p?q=1#frag'), 'https://a.com/p?q=1');
  assert.equal(pageKey('chrome://x'), null);
  assert.equal(pageKey('nope'), null);
});

test('clampMaxChars bounds values', () => {
  assert.equal(clampMaxChars(undefined), 20000);
  assert.equal(clampMaxChars(10), 200);
  assert.equal(clampMaxChars(999999), 50000);
  assert.throws(() => clampMaxChars('lots'), /number/);
});

test('requireSelector enforces explicit selectors', () => {
  assert.equal(requireSelector('#ok'), '#ok');
  assert.throws(() => requireSelector(''), /required/);
  assert.throws(() => requireSelector(undefined), /required/);
  assert.equal(requireSelector(undefined, { optional: true }), '');
  assert.throws(() => requireSelector('x'.repeat(501)), /too long/);
});

test('requireFillText enforces type and length', () => {
  assert.equal(requireFillText('hello'), 'hello');
  assert.throws(() => requireFillText(5), /string/);
  assert.throws(() => requireFillText('x'.repeat(5001)), /too long/);
});

test('wire id validation', () => {
  assert.ok(isValidWireId('abc'));
  assert.ok(isValidWireId(7));
  assert.ok(!isValidWireId(''));
  assert.ok(!isValidWireId('x'.repeat(129)));
  assert.ok(!isValidWireId(1.5));
  assert.ok(!isValidWireId(null));
});

test('normalizeWireError caps length and includes code', () => {
  const msg = normalizeWireError(new NbError('no_grant', 'denied'));
  assert.match(msg, /^no_grant: denied/);
  assert.ok(normalizeWireError('x'.repeat(1000)).length <= 300);
});

test('validateEnvelope rejects bad shapes and unknown actions', () => {
  assert.throws(() => validateEnvelope(null), /object/);
  assert.throws(() => validateEnvelope({ action: 'list' }), /id/);
  assert.throws(() => validateEnvelope({ id: 1, action: 'eval' }), /unknown action/);
  const env = validateEnvelope({ id: 'a', action: 'list' });
  assert.equal(env.action, 'list');
});

test('handleWireMessage returns {id, error} on failure, {id, result} on success', async () => {
  const ops = {
    list: async () => ({ groups: [] }),
    read: async () => {
      throw new NbError('no_grant', 'nope');
    }
  };
  assert.deepEqual(await handleWireMessage(ops, { id: 1, action: 'list' }), { id: 1, result: { groups: [] } });
  const err = await handleWireMessage(ops, { id: 'x', action: 'read' });
  assert.equal(err.id, 'x');
  assert.match(err.error, /no_grant/);
  const bad = await handleWireMessage(ops, { id: '', action: 'list' });
  assert.equal(bad.id, null);
  assert.match(bad.error, /bad_request/);
});

test('popup-only actions are not wire actions', async () => {
  for (const action of POPUP_ACTIONS) {
    assert.throws(() => validateEnvelope({ id: 1, action }), /unknown action/);
  }
});

test('sanitizeState drops malformed entries', () => {
  const state = sanitizeState({
    groups: {
      good: { name: 'n', groupId: 3, windowId: 1, createdAt: 1 },
      bad: { name: 5 },
      worse: 'string'
    },
    handoff: { tabId: 'no' },
    grants: { 1: [{ pageKey: 'https://a.com/', expiresAt: 5 }, { pageKey: 4 }] }
  });
  assert.deepEqual(Object.keys(state.groups), ['good']);
  assert.equal(state.handoff, null);
  assert.equal(state.grants['1'].length, 1);
  assert.deepEqual(sanitizeState(null), emptyState());
});
