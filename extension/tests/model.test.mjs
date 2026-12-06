import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeName,
  DEFAULT_NAME,
  groupTitle,
  resolveJoinTarget,
  preferredJoinGroup,
  validatePageUrl,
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

test('resolveJoinTarget takes the only group, else the default, else asks for a choice', () => {
  const only = { name: 'research', groupId: 1 };
  assert.deepEqual(resolveJoinTarget([]), { mode: 'create', name: DEFAULT_NAME, group: null });
  assert.deepEqual(resolveJoinTarget([only]), { mode: 'join', name: 'research', group: only });
  const several = [only, { name: 'ago lite', groupId: 2 }];
  assert.deepEqual(resolveJoinTarget(several), { mode: 'choose', name: null, group: null });
});

test('preferredJoinGroup preselects the current group, then the default, then this window', () => {
  const groups = [
    { name: 'first', groupId: 11, windowId: 1 },
    { name: 'second', groupId: 12, windowId: 2 },
    { name: 'ago lite', groupId: 13, windowId: 1 }
  ];
  assert.equal(preferredJoinGroup(groups, { tabGroupId: 12 }).name, 'second');
  assert.equal(preferredJoinGroup(groups, { tabWindowId: 2 }).name, 'ago lite');
  const noDefault = groups.filter((g) => g.name !== 'ago lite');
  assert.equal(preferredJoinGroup(noDefault, {}).name, 'first');
  assert.equal(preferredJoinGroup(noDefault, { tabWindowId: 2 }).name, 'second');
  assert.equal(preferredJoinGroup([], {}), null);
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
  assert.equal(state.grants, undefined);
  assert.deepEqual(sanitizeState(null), emptyState());
});
