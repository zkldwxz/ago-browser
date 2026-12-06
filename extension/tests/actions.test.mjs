import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMockChrome } from './mock-chrome.mjs';
import { createOperations } from '../lib/state.js';
import { inspectPage } from '../inspect.js';
import { extractPageText, safeClick } from '../lib/page-functions.js';
import { groupTitle } from '../lib/model.js';

let chromeApi, helpers, ops;

beforeEach(() => {
  ({ chromeApi, helpers } = createMockChrome());
  ops = createOperations(chromeApi);
});

async function setupManagedGroup(name = 'ago lite', url = 'https://example.com/') {
  helpers.addWindow({ type: 'normal', focused: true });
  const created = await ops.create({ name, url });
  return created;
}

// --- create / list / reuse ---------------------------------------------------

test('create makes a named tab group with validated title', async () => {
  const result = await setupManagedGroup('research');
  assert.equal(result.name, 'research');
  assert.equal(result.tabs.length, 1);
  const group = await chromeApi.tabGroups.get(result.groupId);
  assert.equal(group.title, groupTitle('research'));
  assert.equal(group.color, (await chromeApi.tabGroups.get(result.groupId)).color);
});

test('create defaults to ago lite when name omitted', async () => {
  const result = await setupManagedGroup(undefined);
  assert.equal(result.name, 'ago lite');
});

test('create rejects a second group with the same name', async () => {
  await setupManagedGroup('research');
  await assert.rejects(() => ops.create({ name: 'research' }), /already_exists/);
  // case-insensitive collisions also rejected
  await assert.rejects(() => ops.create({ name: 'Research' }), /already_exists/);
});

test('create refuses non-normal windows only scenario', async () => {
  helpers.addWindow({ type: 'popup', focused: true });
  await assert.rejects(() => ops.create({ name: 'x' }), /no normal/);
});

test('list returns only managed groups and prunes stale ones', async () => {
  const created = await setupManagedGroup('research');
  const empty = await ops.list();
  assert.equal(empty.groups.length, 1);

  helpers.removeGroup(created.groupId);
  const after = await ops.list();
  assert.equal(after.groups.length, 0);
});

test('list prunes groups whose title was changed by the user', async () => {
  const created = await setupManagedGroup('research');
  await chromeApi.tabGroups.update(created.groupId, { title: 'renamed by hand' });
  const after = await ops.list();
  assert.equal(after.groups.length, 0);
});

test('list does not include foreign tab groups', async () => {
  const win = helpers.addWindow({ type: 'normal', focused: true });
  await setupManagedGroup('research');
  const tab = helpers.addTab(win, {});
  const foreignGroupId = await chromeApi.tabs.group({ tabIds: [tab.id] });
  await chromeApi.tabGroups.update(foreignGroupId, { title: 'not ours' });
  const result = await ops.list();
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].name, 'research');
});

test('reuse focuses the window and errors for unknown names', async () => {
  await assert.rejects(() => ops.reuse({ name: 'ghost' }), /not_found/);
  const created = await setupManagedGroup('research');
  const result = await ops.reuse({ name: 'research' });
  assert.equal(result.groupId, created.groupId);
});

// --- open / focus --------------------------------------------------------------

test('open adds an http(s) tab inside the group', async () => {
  const created = await setupManagedGroup('research');
  const result = await ops.open({ name: 'research', url: 'https://a.test/page' });
  const tab = await chromeApi.tabs.get(result.tab.tabId);
  assert.equal(tab.groupId, created.groupId);
  assert.equal(tab.url, 'https://a.test/page');
});

test('open rejects javascript: and credential URLs', async () => {
  await setupManagedGroup('research');
  await assert.rejects(() => ops.open({ name: 'research', url: 'javascript:alert(1)' }), /bad_request/);
  await assert.rejects(() => ops.open({ name: 'research', url: 'https://u:p@a.test/' }), /credentials/);
});

test('focus only targets tabs inside the named group', async () => {
  const created = await setupManagedGroup('research');
  const win = helpers.world.windows[0];
  const outsider = helpers.addTab(win, {});
  await assert.rejects(() => ops.focus({ name: 'research', tabId: outsider.id }), /invalid_scope/);
  const inside = await ops.focus({ name: 'research', tabId: created.tabs[0].tabId });
  assert.equal(inside.focusedTabId, created.tabs[0].tabId);
});

test('release drops management but closes nothing', async () => {
  const created = await setupManagedGroup('research');
  const released = await ops.release({ name: 'research' });
  assert.deepEqual(released, { released: true, name: 'research' });
  // group and tab still exist in the browser
  const group = await chromeApi.tabGroups.get(created.groupId);
  assert.equal(group.title, groupTitle('research'));
  assert.equal((await ops.list()).groups.length, 0);
});

// --- take ----------------------------------------------------------------------

async function shareTab(tab, name) {
  return ops.popupShareCurrent({ tabId: tab.id, name });
}

test('take consumes a valid shared tab into a new group', async () => {
  const win = helpers.addWindow({ type: 'normal', focused: true });
  const tab = helpers.addTab(win, { url: 'https://shared.test/' });
  await shareTab(tab, 'research');
  const result = await ops.take({ name: 'research' });
  assert.equal(result.takenTabId, tab.id);
  const fresh = await chromeApi.tabs.get(tab.id);
  assert.equal(fresh.groupId, result.groupId);
  const group = await chromeApi.tabGroups.get(result.groupId);
  assert.equal(group.title, groupTitle('research'));
});

test('take without a handoff is refused', async () => {
  await assert.rejects(() => ops.take({ name: 'research' }), /no_handoff/);
});

test('handoff is single-use', async () => {
  const win = helpers.addWindow({ type: 'normal', focused: true });
  const tab = helpers.addTab(win, { url: 'https://shared.test/' });
  await shareTab(tab, 'research');
  await ops.take({ name: 'research' });
  const tab2 = helpers.addTab(win, { url: 'https://other.test/' });
  void tab2;
  await assert.rejects(() => ops.take({ name: 'research' }), /no_handoff/);
});

test('handoff expires', async () => {
  let clock = 1000000;
  ({ chromeApi, helpers } = createMockChrome());
  ops = createOperations(chromeApi, { now: () => clock });
  const win = helpers.addWindow({ type: 'normal', focused: true });
  const tab = helpers.addTab(win, { url: 'https://shared.test/' });
  await ops.popupShareCurrent({ tabId: tab.id, name: 'research' });
  clock += 3 * 60 * 1000; // past the 2-minute TTL
  await assert.rejects(() => ops.take({ name: 'research' }), /no_handoff/);
});

test('take rejects name mismatch with the handoff', async () => {
  const win = helpers.addWindow({ type: 'normal', focused: true });
  const tab = helpers.addTab(win, { url: 'https://shared.test/' });
  await shareTab(tab, 'research');
  await assert.rejects(() => ops.take({ name: 'other' }), /name_mismatch/);
});

test('take accepts optional explicit tabId candidate but rejects wrong ones', async () => {
  const win = helpers.addWindow({ type: 'normal', focused: true });
  const tab = helpers.addTab(win, { url: 'https://shared.test/' });
  const other = helpers.addTab(win, { url: 'https://other.test/' });
  await shareTab(tab, 'research');
  await assert.rejects(() => ops.take({ name: 'research', tabId: other.id }), /does not match/);
  const result = await ops.take({ name: 'research', tabId: tab.id });
  assert.equal(result.takenTabId, tab.id);
});

test('take never steals tabs from another managed group', async () => {
  const win = helpers.addWindow({ type: 'normal', focused: true });
  const first = await ops.create({ name: 'first', url: 'https://first.test/' });
  const tabInFirst = first.tabs[0].tabId;
  // user somehow shares it — even then, take must refuse
  await ops.popupShareCurrent({ tabId: tabInFirst, name: 'second' }).catch(() => {});
  await assert.rejects(() => ops.take({ name: 'second' }), /no_handoff|invalid_scope/);
});

test('popupShareCurrent refuses tabs already in a managed group', async () => {
  helpers.addWindow({ type: 'normal', focused: true });
  const first = await ops.create({ name: 'first', url: 'https://first.test/' });
  await assert.rejects(
    () => ops.popupShareCurrent({ tabId: first.tabs[0].tabId, name: 'second' }),
    /already belongs/
  );
});

test('take refuses cross-window moves into an existing group', async () => {
  const win1 = helpers.addWindow({ type: 'normal', focused: true });
  await ops.create({ name: 'research', url: 'https://a.test/' });
  const win2 = helpers.addWindow({ type: 'normal' });
  const tab = helpers.addTab(win2, { url: 'https://shared.test/' });
  await shareTab(tab, 'research');
  await assert.rejects(() => ops.take({ name: 'research' }), /across windows/);
  void win1;
});

test('take refuses non-http(s) pages and popup windows', async () => {
  const win = helpers.addWindow({ type: 'normal', focused: true });
  const chromeTab = helpers.addTab(win, { url: 'chrome://extensions' });
  await assert.rejects(() => shareTab(chromeTab, 'research'), /ordinary http/);
  const popWin = helpers.addWindow({ type: 'popup' });
  const popTab = helpers.addTab(popWin, { url: 'https://x.test/' });
  await assert.rejects(() => ops.popupShareCurrent({ tabId: popTab.id, name: 'research' }), /popup/);
});

// --- popup join ---------------------------------------------------------------

test('popupJoinCurrent creates the default group around the tab when nothing is managed', async () => {
  const win = helpers.addWindow({ type: 'normal', focused: true });
  const tab = helpers.addTab(win, { url: 'https://join.test/', active: true });
  const result = await ops.popupJoinCurrent({ tabId: tab.id, name: '' });
  assert.equal(result.name, 'ago lite');
  assert.equal(result.created, true);
  assert.equal(result.joinedTabId, tab.id);
  assert.deepEqual(result.tabs.map((t) => t.tabId), [tab.id]);
  const fresh = await chromeApi.tabs.get(tab.id);
  assert.equal(fresh.groupId, result.groupId);
  assert.equal(fresh.windowId, win.id);
  const group = await chromeApi.tabGroups.get(result.groupId);
  assert.equal(group.title, groupTitle('ago lite'));
  assert.equal(group.windowId, win.id);
  assert.equal((await ops.list()).groups[0].name, 'ago lite');
});

test('popupJoinCurrent joins the only managed group without a name', async () => {
  const created = await setupManagedGroup('research', 'https://a.test/');
  const win = helpers.world.windows[0];
  const tab = helpers.addTab(win, { url: 'https://join.test/' });
  const result = await ops.popupJoinCurrent({ tabId: tab.id });
  assert.equal(result.name, 'research');
  assert.equal(result.created, false);
  assert.equal(result.groupId, created.groupId);
  assert.equal((await chromeApi.tabs.get(tab.id)).groupId, created.groupId);
  assert.equal((await ops.list()).groups.length, 1);
});

test('popupJoinCurrent lets the person pick among several managed groups', async () => {
  const first = await setupManagedGroup('first', 'https://a.test/');
  const second = await ops.create({ name: 'second', url: 'https://b.test/' });
  const win = helpers.world.windows[0];
  const tab = helpers.addTab(win, { url: 'https://join.test/' });
  await assert.rejects(() => ops.popupJoinCurrent({ tabId: tab.id }), /choose one/);
  const picked = await ops.popupJoinCurrent({ tabId: tab.id, name: 'Second' });
  assert.equal(picked.name, 'second');
  assert.equal((await chromeApi.tabs.get(tab.id)).groupId, second.groupId);
  // moving on to the other managed group is an explicit choice too
  const moved = await ops.popupJoinCurrent({ tabId: tab.id, name: 'first' });
  assert.equal(moved.groupId, first.groupId);
  assert.equal(moved.created, false);
  await assert.rejects(() => ops.popupJoinCurrent({ tabId: tab.id, name: 'ghost' }), /not_found/);
});

test('popupJoinCurrent succeeds when the tab is already in the chosen group', async () => {
  const created = await setupManagedGroup('research', 'https://a.test/');
  const result = await ops.popupJoinCurrent({ tabId: created.tabs[0].tabId });
  assert.equal(result.created, false);
  assert.equal(result.joinedTabId, created.tabs[0].tabId);
  assert.equal(result.groupId, created.groupId);
});

test('popupJoinCurrent opens up a collapsed target group', async () => {
  const created = await setupManagedGroup('research', 'https://a.test/');
  await chromeApi.tabGroups.update(created.groupId, { collapsed: true });
  const win = helpers.world.windows[0];
  const tab = helpers.addTab(win, { url: 'https://join.test/' });
  const result = await ops.popupJoinCurrent({ tabId: tab.id });
  assert.equal((await chromeApi.tabGroups.get(result.groupId)).collapsed, false);
});

test('popupJoinCurrent follows a group that lives in another window', async () => {
  const win1 = helpers.addWindow({ type: 'normal', focused: true });
  const created = await ops.create({ name: 'research', url: 'https://a.test/' });
  const win2 = helpers.addWindow({ type: 'normal' });
  const tab = helpers.addTab(win2, { url: 'https://join.test/' });
  const result = await ops.popupJoinCurrent({ tabId: tab.id });
  assert.equal(result.groupId, created.groupId);
  assert.equal(result.windowId, win1.id);
  const fresh = await chromeApi.tabs.get(tab.id);
  assert.equal(fresh.windowId, win1.id);
  assert.equal(fresh.groupId, created.groupId);
});

test('popupJoinCurrent refuses pages it cannot hand over', async () => {
  await setupManagedGroup('research', 'https://a.test/');
  const win = helpers.world.windows[0];
  const chromeTab = helpers.addTab(win, { url: 'chrome://extensions' });
  await assert.rejects(() => ops.popupJoinCurrent({ tabId: chromeTab.id }), /ordinary http/);
  const popWin = helpers.addWindow({ type: 'popup' });
  const popTab = helpers.addTab(popWin, { url: 'https://x.test/' });
  await assert.rejects(() => ops.popupJoinCurrent({ tabId: popTab.id }), /popup/);
  await assert.rejects(() => ops.popupJoinCurrent({ tabId: 999999 }), /no longer exists/);
  await assert.rejects(() => ops.popupJoinCurrent({}), /non-negative integer/);
  assert.equal((await ops.list()).groups.length, 1);
});

// --- read / click / fill / inspect -------------------------------------------

async function setupManagedPage() {
  const created = await setupManagedGroup('research', 'https://page.test/article');
  const tabId = created.tabs[0].tabId;
  return { created, tabId };
}

test('read extracts page text through the fixed function without a page grant', async () => {
  const { tabId } = await setupManagedPage();
  helpers.setScriptHandler((func, args) => {
    assert.equal(func, extractPageText);
    assert.equal(args[0], 20000);
    return { title: 't', url: 'https://page.test/article', text: 'body text', truncated: false };
  });
  const result = await ops.read({ name: 'research', tabId });
  assert.equal(result.text, 'body text');
  assert.equal(result.truncated, false);
  const call = helpers.world.scriptingCalls[0];
  assert.equal(call.target.tabId, tabId);
  assert.equal(call.world, 'ISOLATED');
});

test('read follows navigation to another origin within the managed tab', async () => {
  const { tabId } = await setupManagedPage();
  helpers.world.tabs.find((t) => t.id === tabId).url = 'https://other.test/';
  helpers.setScriptHandler(() => ({ title: '', url: '', text: 'ok', truncated: false }));
  const result = await ops.read({ name: 'research', tabId });
  assert.equal(result.text, 'ok');
});

test('read refuses tabs outside the named group and non-http pages', async () => {
  const { created } = await setupManagedPage();
  const win = helpers.world.windows[0];
  const outsider = helpers.addTab(win, { url: 'https://outside.test/' });
  await assert.rejects(() => ops.read({ name: 'research', tabId: outsider.id }), /not in group/);
  const managed = created.tabs[0].tabId;
  helpers.world.tabs.find((t) => t.id === managed).url = 'chrome://settings';
  await assert.rejects(() => ops.read({ name: 'research', tabId: managed }), /ordinary http/);
});

test('click passes selector and group name to safeClick', async () => {
  const { tabId } = await setupManagedPage();
  helpers.setScriptHandler((func, args) => {
    assert.equal(func, safeClick);
    assert.deepEqual(args, ['#go', 'research']);
    return { clicked: true, kind: 'button', selector: '#go', x: 1, y: 2 };
  });
  const result = await ops.click({ name: 'research', tabId, selector: '#go' });
  assert.equal(result.clicked, true);
  assert.equal(result.name, 'research');
});

test('click requires an explicit selector', async () => {
  const { tabId } = await setupManagedPage();
  await assert.rejects(() => ops.click({ name: 'research', tabId }), /selector is required/);
});

test('fill passes fixed args and rejects overlong text', async () => {
  const { tabId } = await setupManagedPage();
  let seenArgs = null;
  helpers.setScriptHandler((func, args) => {
    seenArgs = args;
    return { filled: true, selector: '#q', length: 5 };
  });
  const result = await ops.fill({ name: 'research', tabId, selector: '#q', text: 'hello' });
  assert.equal(result.filled, true);
  assert.deepEqual(seenArgs, ['#q', 'hello']);
  await assert.rejects(
    () => ops.fill({ name: 'research', tabId, selector: '#q', text: 'x'.repeat(5001) }),
    /too long/
  );
});

test('page errors inside the page surface as page_error', async () => {
  const { tabId } = await setupManagedPage();
  helpers.setScriptHandler(() => {
    throw new Error('element is not visible');
  });
  await assert.rejects(() => ops.click({ name: 'research', tabId, selector: '#x' }), /page_error.*not visible/);
});

test('inspect actions call the user module with (action, selector)', async () => {
  const { tabId } = await setupManagedPage();
  helpers.setScriptHandler((func, args) => {
    assert.equal(func, inspectPage);
    return { action: args[0], selector: args[1], ok: true };
  });
  const perf = await ops.performance({ name: 'research', tabId });
  assert.equal(perf.action, 'performance');
  assert.equal(perf.result.action, 'performance');

  const res = await ops.resources({ name: 'research', tabId });
  assert.equal(res.result.action, 'resources');

  const el = await ops.element({ name: 'research', tabId, selector: '.main' });
  assert.equal(el.result.selector, '.main');
});

test('element requires a selector; performance/resources do not', async () => {
  const { tabId } = await setupManagedPage();
  helpers.setScriptHandler(() => ({}));
  await assert.rejects(() => ops.element({ name: 'research', tabId }), /selector is required/);
  await ops.performance({ name: 'research', tabId }); // no throw
});

test('inspect refuses released groups', async () => {
  const created = await setupManagedGroup('research', 'https://page.test/');
  await ops.release({ name: 'research' });
  await assert.rejects(
    () => ops.performance({ name: 'research', tabId: created.tabs[0].tabId }),
    /no managed group/
  );
});
