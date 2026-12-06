// Core operations. All chrome.* access goes through the injected `chromeApi`
// (in production the global `chrome`, in tests a mock). State lives in
// chrome.storage.local under one key; every operation is serialized through a
// promise queue so concurrent native commands cannot corrupt it.

import {
  STORAGE_KEY,
  NbError,
  nameKey,
  groupTitle,
  colorForName,
  normalizeName,
  resolveJoinTarget,
  validatePageUrl,
  isOrdinaryUrl,
  clampMaxChars,
  requireTabId,
  optionalTabId,
  requireSelector,
  requireFillText,
  normalizeToolResult,
  emptyState,
  sanitizeState,
  HANDOFF_TTL_MS
} from './model.js';
import { extractPageText, safeClick, safeFill } from './page-functions.js';
import { inspectPage } from '../inspect.js';

let opQueue = Promise.resolve();
function serialize(fn) {
  const run = opQueue.then(() => fn());
  opQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export async function loadState(chromeApi) {
  const obj = await chromeApi.storage.local.get(STORAGE_KEY);
  return sanitizeState(obj && obj[STORAGE_KEY]);
}

export async function saveState(chromeApi, state) {
  await chromeApi.storage.local.set({ [STORAGE_KEY]: state });
}

// ---------------------------------------------------------------------------
// Internal helpers

async function getGroupSafe(chromeApi, groupId) {
  try {
    return await chromeApi.tabGroups.get(groupId);
  } catch {
    return null;
  }
}

async function getTabSafe(chromeApi, tabId) {
  try {
    return await chromeApi.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function getWindowSafe(chromeApi, windowId) {
  try {
    return await chromeApi.windows.get(windowId);
  } catch {
    return null;
  }
}

async function isNormalWindow(chromeApi, windowId) {
  const win = await getWindowSafe(chromeApi, windowId);
  return Boolean(win && win.type === 'normal');
}

async function assertNormalWindow(chromeApi, windowId) {
  const win = await getWindowSafe(chromeApi, windowId);
  if (!win) throw new NbError('invalid_scope', 'window no longer exists');
  if (win.type !== 'normal') {
    throw new NbError('invalid_scope', `a normal browser window is required (current: ${win.type})`);
  }
  return win;
}

// Validate a stored mapping against reality. Returns fresh entry info or null.
// A group whose title the user renamed away is no longer ours: prune mapping.
export async function validateManagedGroup(chromeApi, state, key) {
  const entry = state.groups[key];
  if (!entry) return null;
  let group = await getGroupSafe(chromeApi, entry.groupId);
  if (!group) {
    delete state.groups[key];
    await saveState(chromeApi, state);
    return null;
  }
  const title = groupTitle(entry.name);
  if (!entry.titleMigrated && group.title === `Ago · ${entry.name}` && await isNormalWindow(chromeApi, group.windowId)) {
    group = await chromeApi.tabGroups.update(group.id, { title });
  }
  if (group.title !== title) {
    // User renamed or some other group reused the id — never adopt it silently.
    delete state.groups[key];
    await saveState(chromeApi, state);
    return null;
  }
  if (!(await isNormalWindow(chromeApi, group.windowId))) {
    throw new NbError('invalid_scope', `group "${entry.name}" is not in a normal window`);
  }
  if (!entry.titleMigrated || entry.windowId !== group.windowId) {
    entry.titleMigrated = true;
    entry.windowId = group.windowId;
    await saveState(chromeApi, state);
  }
  return { entry, group };
}

async function tabsInGroup(chromeApi, groupId) {
  const tabs = await chromeApi.tabs.query({ groupId });
  return (tabs || []).filter((t) => typeof t.id === 'number');
}

function summarizeTab(tab) {
  return {
    tabId: tab.id,
    title: typeof tab.title === 'string' ? tab.title : '',
    url: typeof tab.url === 'string' ? tab.url : '',
    active: Boolean(tab.active)
  };
}

function summarizeGroup(entry, group, tabs) {
  return {
    name: entry.name,
    groupId: entry.groupId,
    windowId: group.windowId,
    color: group.color || '',
    collapsed: Boolean(group.collapsed),
    tabs: tabs.map(summarizeTab)
  };
}

async function focusWindowAndTab(chromeApi, windowId, tabId) {
  if (typeof tabId === 'number') {
    try {
      await chromeApi.tabs.update(tabId, { active: true });
    } catch {
      /* tab may have gone away */
    }
  }
  try {
    await chromeApi.windows.update(windowId, { focused: true });
  } catch {
    /* focus may fail when the browser is not allowed to raise */
  }
}

async function getPreferredNormalWindow(chromeApi) {
  try {
    const lastFocused = await chromeApi.windows.getLastFocused();
    if (lastFocused && lastFocused.type === 'normal') return lastFocused;
  } catch {
    /* fall through */
  }
  const all = await chromeApi.windows.getAll();
  const normal = (all || []).filter((w) => w && w.type === 'normal');
  normal.sort((a, b) => (b.focused ? 1 : 0) - (a.focused ? 1 : 0) || a.id - b.id);
  if (!normal.length) throw new NbError('no_window', 'no normal browser window is available');
  return normal[0];
}

async function findManagedNameByGroupId(state, groupId) {
  if (typeof groupId !== 'number' || groupId < 0) return null;
  for (const entry of Object.values(state.groups)) {
    if (entry.groupId === groupId) return entry.name;
  }
  return null;
}

// Check every stored mapping against the browser and keep the groups that are
// still ours. Also drops mappings whose group was closed or renamed away.
async function listManaged(chromeApi, state) {
  const managed = [];
  for (const key of Object.keys(state.groups)) {
    const found = await validateManagedGroup(chromeApi, state, key);
    if (found) managed.push(found);
  }
  return managed;
}

// ---------------------------------------------------------------------------
// Handoff (user consent, recorded from popup gestures)

export function getValidHandoff(state, now = Date.now()) {
  const h = state.handoff;
  if (!h) return null;
  if (h.expiresAt <= now) return null;
  return h;
}

// ---------------------------------------------------------------------------
// Page action plumbing shared by read/click/fill/inspect-based actions.
// Guards, in order: valid managed group -> tab belongs to that group ->
// ordinary http(s) page -> normal window.
// Only then is the fixed page function injected. No arbitrary code, ever.

async function resolveManagedTab(chromeApi, state, name, tabIdRaw) {
  const key = nameKey(name);
  const found = await validateManagedGroup(chromeApi, state, key);
  if (!found) {
    throw new NbError('not_found', `no managed group named "${name}" (use create/take/reuse first)`);
  }
  const { entry, group } = found;
  const tabs = await tabsInGroup(chromeApi, entry.groupId);
  if (!tabs.length) throw new NbError('not_found', `group "${name}" has no tabs`);

  let tab;
  if (tabIdRaw === null) {
    tab = tabs.find((t) => t.active) || tabs[0];
  } else {
    tab = tabs.find((t) => t.id === tabIdRaw);
    if (!tab) {
      throw new NbError('invalid_scope', `tab ${tabIdRaw} is not in group "${name}"`);
    }
  }
  if (!isOrdinaryUrl(tab.url || '')) {
    throw new NbError('invalid_scope', 'tab is not an ordinary http(s) page');
  }
  await assertNormalWindow(chromeApi, tab.windowId);
  if (tab.windowId !== group.windowId) {
    throw new NbError('invalid_scope', 'tab is not in the group window');
  }
  return { entry, group, tab, name };
}

async function executeInPage(chromeApi, tab, func, args) {
  let results;
  try {
    results = await chromeApi.scripting.executeScript({
      target: { tabId: tab.id },
      func,
      args,
      world: 'ISOLATED'
    });
  } catch (err) {
    throw new NbError('injection_failed', `could not access page (${(err && err.message) || err})`);
  }
  const first = Array.isArray(results) ? results[0] : null;
  if (!first) throw new NbError('injection_failed', 'page returned no result');
  if (first.error) throw new NbError('page_error', String(first.error.message || first.error));
  return first.result;
}

async function preparePageAction(chromeApi, state, input, { selectorRequired = false } = {}) {
  const name = normalizeName(input.name);
  const tabIdRaw = optionalTabId(input.tabId);
  const resolved = await resolveManagedTab(chromeApi, state, name, tabIdRaw);
  const selector = requireSelector(input.selector, { optional: !selectorRequired });
  return { tab: resolved.tab, selector, entry: resolved.entry, name };
}

// ---------------------------------------------------------------------------
// Operations. Each returns a JSON-safe result object (or throws NbError).

export function createOperations(chromeApi, { now = () => Date.now() } = {}) {
  async function mutate(fn) {
    return serialize(async () => {
      const state = await loadState(chromeApi);
      return fn(state);
    });
  }

  const ops = {
    async create(input) {
      return mutate(async (state) => {
        const name = normalizeName(input.name);
        const key = nameKey(name);
        const url = validatePageUrl(input.url);
        const existing = await validateManagedGroup(chromeApi, state, key);
        if (existing) {
          throw new NbError('already_exists', `group "${name}" already exists; use reuse/open`);
        }
        const win = await getPreferredNormalWindow(chromeApi);
        const tab = await chromeApi.tabs.create({ windowId: win.id, url: url || undefined, active: input.active !== false });
        if (!tab || typeof tab.id !== 'number') throw new NbError('internal', 'failed to create tab');
        let groupId;
        try {
          groupId = await chromeApi.tabs.group({ tabIds: [tab.id] });
        } catch (err) {
          try {
            await chromeApi.tabs.remove(tab.id);
          } catch {
            /* best effort cleanup */
          }
          throw new NbError('internal', `failed to create group (${(err && err.message) || err})`);
        }
        await chromeApi.tabGroups.update(groupId, {
          title: groupTitle(name),
          color: colorForName(name),
          collapsed: false
        });
        state.groups[key] = { name, groupId, windowId: win.id, createdAt: now(), titleMigrated: true };
        await saveState(chromeApi, state);
        const group = (await getGroupSafe(chromeApi, groupId)) || {
          id: groupId,
          windowId: win.id,
          title: groupTitle(name),
          color: colorForName(name),
          collapsed: false
        };
        return summarizeGroup(state.groups[key], group, [tab]);
      });
    },

    async reuse(input) {
      return mutate(async (state) => {
        const name = normalizeName(input.name);
        const key = nameKey(name);
        const found = await validateManagedGroup(chromeApi, state, key);
        if (!found) throw new NbError('not_found', `no managed group named "${name}"`);
        const { entry, group } = found;
        const tabs = await tabsInGroup(chromeApi, entry.groupId);
        const active = tabs.find((t) => t.active) || tabs[0];
        await focusWindowAndTab(chromeApi, group.windowId, active && active.id);
        return summarizeGroup(entry, group, tabs);
      });
    },

    async take(input) {
      return mutate(async (state) => {
        const name = normalizeName(input.name);
        const key = nameKey(name);
        const handoff = getValidHandoff(state, now());
        if (!handoff) {
          throw new NbError('no_handoff', `no shared tab is waiting for "${name}"`);
        }
        const candidate = optionalTabId(input.tabId);
        if (candidate !== null && candidate !== handoff.tabId) {
          throw new NbError('no_handoff', 'tabId does not match the pending shared tab');
        }
        if (nameKey(handoff.name) !== key) {
          throw new NbError(
            'name_mismatch',
            `the shared tab is intended for "${handoff.name}", not "${name}"`
          );
        }
        const tab = await getTabSafe(chromeApi, handoff.tabId);
        if (!tab) {
          state.handoff = null;
          await saveState(chromeApi, state);
          throw new NbError('no_handoff', 'the shared tab no longer exists');
        }
        await assertNormalWindow(chromeApi, tab.windowId);
        if (!isOrdinaryUrl(tab.url || '')) {
          throw new NbError('invalid_scope', 'only ordinary http(s) pages can be taken');
        }

        const existing = await validateManagedGroup(chromeApi, state, key);
        const currentManaged = await findManagedNameByGroupId(state, tab.groupId);

        let groupId;
        let group;
        if (existing) {
          if (existing.group.windowId !== tab.windowId) {
            throw new NbError(
              'invalid_scope',
              'refusing to move a tab across windows; share a tab in the group window'
            );
          }
          if (tab.groupId === existing.entry.groupId) {
            state.handoff = null;
            await saveState(chromeApi, state);
            const tabs = await tabsInGroup(chromeApi, existing.entry.groupId);
            return summarizeGroup(existing.entry, existing.group, tabs);
          }
          if (currentManaged) {
            throw new NbError(
              'invalid_scope',
              `tab already belongs to managed group "${currentManaged}"; release it there first`
            );
          }
          groupId = existing.entry.groupId;
          await chromeApi.tabs.group({ tabIds: [tab.id], groupId });
          group = (await getGroupSafe(chromeApi, groupId)) || existing.group;
          entryUpdate(state, key, existing.entry);
        } else {
          if (currentManaged) {
            throw new NbError(
              'invalid_scope',
              `tab already belongs to managed group "${currentManaged}"; release it there first`
            );
          }
          groupId = await chromeApi.tabs.group({ tabIds: [tab.id] });
          await chromeApi.tabGroups.update(groupId, {
            title: groupTitle(name),
            color: colorForName(name),
            collapsed: false
          });
          state.groups[key] = { name, groupId, windowId: tab.windowId, createdAt: now(), titleMigrated: true };
          group = (await getGroupSafe(chromeApi, groupId)) || {
            id: groupId,
            windowId: tab.windowId,
            title: groupTitle(name),
            color: colorForName(name),
            collapsed: false
          };
        }

        state.handoff = null; // single use, always consumed on success
        await saveState(chromeApi, state);
        const entry = state.groups[key];
        const tabs = await tabsInGroup(chromeApi, groupId);
        const result = summarizeGroup(entry, group, tabs);
        result.takenTabId = tab.id;
        return result;
      });
    },

    async list() {
      return mutate(async (state) => {
        const groups = [];
        for (const { entry, group } of await listManaged(chromeApi, state)) {
          const tabs = await tabsInGroup(chromeApi, entry.groupId);
          groups.push(summarizeGroup(entry, group, tabs));
        }
        return { groups };
      });
    },

    async open(input) {
      return mutate(async (state) => {
        const name = normalizeName(input.name);
        const key = nameKey(name);
        const url = validatePageUrl(input.url);
        if (!url) throw new NbError('bad_request', 'url is required');
        const found = await validateManagedGroup(chromeApi, state, key);
        if (!found) throw new NbError('not_found', `no managed group named "${name}"`);
        const { entry, group } = found;
        const active = typeof input.active === 'boolean' ? input.active : true;
        const tab = await chromeApi.tabs.create({ windowId: group.windowId, url, active });
        if (!tab || typeof tab.id !== 'number') throw new NbError('internal', 'failed to create tab');
        try {
          await chromeApi.tabs.group({ tabIds: [tab.id], groupId: entry.groupId });
        } catch (err) {
          try {
            await chromeApi.tabs.remove(tab.id);
          } catch {
            /* best effort cleanup */
          }
          throw new NbError('internal', `failed to add tab to group (${(err && err.message) || err})`);
        }
        const fresh = await getTabSafe(chromeApi, tab.id);
        const resultTab = fresh || tab;
        return {
          name: entry.name,
          groupId: entry.groupId,
          windowId: group.windowId,
          tab: summarizeTab(resultTab)
        };
      });
    },

    async focus(input) {
      return mutate(async (state) => {
        const name = normalizeName(input.name);
        const key = nameKey(name);
        const tabId = requireTabId(input.tabId);
        const found = await validateManagedGroup(chromeApi, state, key);
        if (!found) throw new NbError('not_found', `no managed group named "${name}"`);
        const { entry, group } = found;
        const tabs = await tabsInGroup(chromeApi, entry.groupId);
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab) throw new NbError('invalid_scope', `tab ${tabId} is not in group "${name}"`);
        await focusWindowAndTab(chromeApi, group.windowId, tab.id);
        return { name: entry.name, groupId: entry.groupId, windowId: group.windowId, focusedTabId: tab.id };
      });
    },

    async release(input) {
      return mutate(async (state) => {
        const name = normalizeName(input.name);
        const key = nameKey(name);
        const found = await validateManagedGroup(chromeApi, state, key);
        if (!found) throw new NbError('not_found', `no managed group named "${name}"`);
        // Release management only. Keep tabs and their visual group.
        delete state.groups[key];
        await saveState(chromeApi, state);
        return { released: true, name };
      });
    },

    async read(input) {
      return mutate(async (state) => {
        const maxChars = clampMaxChars(input.maxChars);
        const { tab } = await preparePageAction(chromeApi, state, input, { selectorRequired: false });
        const result = await executeInPage(chromeApi, tab, extractPageText, [maxChars]);
        return normalizeToolResult({
          name: normalizeName(input.name),
          tabId: tab.id,
          title: result && result.title,
          url: result && result.url,
          text: result && result.text,
          truncated: Boolean(result && result.truncated)
        });
      });
    },

    async click(input) {
      return mutate(async (state) => {
        const { tab, selector, entry } = await preparePageAction(chromeApi, state, input, { selectorRequired: true });
        const result = await executeInPage(chromeApi, tab, safeClick, [selector, entry.name]);
        return normalizeToolResult({ ...result, name: normalizeName(input.name), tabId: tab.id });
      });
    },

    async fill(input) {
      return mutate(async (state) => {
        const text = requireFillText(input.text);
        const { tab, selector } = await preparePageAction(chromeApi, state, input, { selectorRequired: true });
        const result = await executeInPage(chromeApi, tab, safeFill, [selector, text]);
        return normalizeToolResult({ ...result, name: normalizeName(input.name), tabId: tab.id });
      });
    },

    // --- inspect.js-backed actions (user-owned module) ----------------------
    // performance/resources/element all run the user-provided inspectPage
    // function inside the page through the exact same managed-tab checks.

    async performance(input) {
      return inspectBackedAction(input, 'performance', false);
    },
    async resources(input) {
      return inspectBackedAction(input, 'resources', false);
    },
    async element(input) {
      return inspectBackedAction(input, 'element', true);
    }
  };

  async function inspectBackedAction(input, action, selectorRequired) {
    return mutate(async state => {
      const { tab, selector } = await preparePageAction(chromeApi, state, input, { selectorRequired });
      const result = await executeInPage(chromeApi, tab, inspectPage, [action, selector]);
      return normalizeToolResult({
        action,
        name: normalizeName(input.name),
        tabId: tab.id,
        result
      });
    });
  }

  // --- popup-only operations (explicit user gestures) -----------------------

  ops.popupShareCurrent = async function popupShareCurrent(input) {
    return mutate(async (state) => {
      const name = normalizeName(input.name);
      const tabId = requireTabId(input.tabId);
      const tab = await getTabSafe(chromeApi, tabId);
      if (!tab) throw new NbError('not_found', 'tab no longer exists');
      await assertNormalWindow(chromeApi, tab.windowId);
      if (!isOrdinaryUrl(tab.url || '')) {
        throw new NbError('invalid_scope', 'only ordinary http(s) pages can be shared');
      }
      const managed = await findManagedNameByGroupId(state, tab.groupId);
      if (managed) throw new NbError('invalid_scope', `tab already belongs to managed group "${managed}"`);
      state.handoff = { tabId: tab.id, name, url: tab.url, expiresAt: now() + HANDOFF_TTL_MS };
      await saveState(chromeApi, state);
      return {
        shared: true,
        name,
        tabId: tab.id,
        expiresInSeconds: Math.round(HANDOFF_TTL_MS / 1000)
      };
    });
  };

  // The tab the person is looking at goes straight into a managed group.
  // Without a name it joins the only managed group, or the default group once
  // that has been created around the tab. A name picks one of several groups.
  ops.popupJoinCurrent = async function popupJoinCurrent(input) {
    return mutate(async (state) => {
      const tabId = requireTabId(input.tabId);
      const tab = await getTabSafe(chromeApi, tabId);
      if (!tab) throw new NbError('not_found', 'tab no longer exists');
      await assertNormalWindow(chromeApi, tab.windowId);
      if (!isOrdinaryUrl(tab.url || '')) {
        throw new NbError('invalid_scope', 'only ordinary http(s) pages can be joined');
      }
      const managed = await listManaged(chromeApi, state);
      let name;
      let target = null;
      if (typeof input.name === 'string' && input.name.trim() !== '') {
        name = normalizeName(input.name);
        target = managed.find(({ entry }) => nameKey(entry.name) === nameKey(name)) || null;
        if (!target) throw new NbError('not_found', `no managed group named "${name}"`);
      } else {
        const resolved = resolveJoinTarget(managed.map(({ entry }) => entry));
        if (resolved.mode === 'choose') {
          throw new NbError('bad_request', 'several groups are managed; choose one with name');
        }
        name = resolved.name;
        target = resolved.mode === 'join' ? managed[0] : null;
      }
      const key = nameKey(name);
      if (target && tab.groupId === target.entry.groupId) {
        const tabs = await tabsInGroup(chromeApi, target.entry.groupId);
        return { ...summarizeGroup(target.entry, target.group, tabs), joinedTabId: tab.id, created: false };
      }

      let group;
      if (target) {
        // Chrome moves the tab when the group lives in another window.
        await chromeApi.tabs.group({ tabIds: [tab.id], groupId: target.entry.groupId });
        if (target.group.collapsed) await chromeApi.tabGroups.update(target.entry.groupId, { collapsed: false });
        group = (await getGroupSafe(chromeApi, target.entry.groupId)) || target.group;
      } else {
        // Name the tab's window: left to itself Chrome groups into its "current" one.
        const groupId = await chromeApi.tabs.group({
          tabIds: [tab.id],
          createProperties: { windowId: tab.windowId }
        });
        await chromeApi.tabGroups.update(groupId, {
          title: groupTitle(name),
          color: colorForName(name),
          collapsed: false
        });
        state.groups[key] = { name, groupId, windowId: tab.windowId, createdAt: now(), titleMigrated: true };
        await saveState(chromeApi, state);
        group = (await getGroupSafe(chromeApi, groupId)) || {
          id: groupId,
          windowId: tab.windowId,
          title: groupTitle(name),
          color: colorForName(name),
          collapsed: false
        };
      }
      const entry = state.groups[key];
      const tabs = await tabsInGroup(chromeApi, entry.groupId);
      return { ...summarizeGroup(entry, group, tabs), joinedTabId: tab.id, created: !target };
    });
  };

  return ops;
}

function entryUpdate(state, key, entry) {
  state.groups[key] = entry;
}
