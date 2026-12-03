// In-memory mock of the chrome.* surface used by the extension.
// Implements just enough semantics of tabs/tabGroups/windows/storage/scripting
// to exercise the real operation logic in lib/state.js.

export function createMockChrome() {
  const world = {
    storageData: {},
    windows: [],
    tabs: [],
    groups: [],
    nextWindowId: 1,
    nextTabId: 1,
    nextGroupId: 1,
    scriptingCalls: [],
    scriptHandler: null // (func, args) => result | {error}
  };

  function findWindow(id) {
    return world.windows.find((w) => w.id === id) || null;
  }
  function findTab(id) {
    return world.tabs.find((t) => t.id === id) || null;
  }
  function findGroup(id) {
    return world.groups.find((g) => g.id === id) || null;
  }

  const chromeApi = {
    storage: {
      local: {
        async get(key) {
          if (key in world.storageData) return { [key]: world.storageData[key] };
          return {};
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) {
            // round-trip through JSON like real storage
            world.storageData[k] = JSON.parse(JSON.stringify(v));
          }
        }
      }
    },
    tabs: {
      async get(tabId) {
        const tab = findTab(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return { ...tab };
      },
      async query(queryInfo) {
        return world.tabs
          .filter((t) => {
            if (queryInfo.groupId !== undefined && t.groupId !== queryInfo.groupId) return false;
            if (queryInfo.active !== undefined && t.active !== queryInfo.active) return false;
            if (queryInfo.windowId !== undefined && t.windowId !== queryInfo.windowId) return false;
            return true;
          })
          .map((t) => ({ ...t }));
      },
      async create(props) {
        const win = findWindow(props.windowId);
        if (!win) throw new Error(`No window with id: ${props.windowId}`);
        if (props.active !== false) {
          for (const t of world.tabs) if (t.windowId === win.id) t.active = false;
        }
        const tab = {
          id: world.nextTabId++,
          windowId: win.id,
          groupId: -1,
          url: props.url || 'chrome://newtab/',
          title: '',
          active: props.active !== false
        };
        world.tabs.push(tab);
        return { ...tab };
      },
      async update(tabId, props) {
        const tab = findTab(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        if (props.active) {
          for (const t of world.tabs) if (t.windowId === tab.windowId) t.active = false;
          tab.active = true;
        }
        return { ...tab };
      },
      async remove(tabIds) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        world.tabs = world.tabs.filter((t) => !ids.includes(t.id));
      },
      async group(options) {
        const ids = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds];
        const tabs = ids.map((id) => {
          const t = findTab(id);
          if (!t) throw new Error(`No tab with id: ${id}`);
          return t;
        });
        if (!tabs.length) throw new Error('tabIds required');
        if (options.groupId !== undefined) {
          const group = findGroup(options.groupId);
          if (!group) throw new Error(`No group with id: ${options.groupId}`);
          for (const t of tabs) {
            t.groupId = group.id;
            t.windowId = group.windowId;
          }
          return group.id;
        }
        const windowId = tabs[0].windowId;
        for (const t of tabs) {
          if (t.windowId !== windowId) throw new Error('All tabs must be in the same window');
        }
        const group = {
          id: world.nextGroupId++,
          windowId,
          title: '',
          color: 'grey',
          collapsed: false
        };
        world.groups.push(group);
        for (const t of tabs) t.groupId = group.id;
        return group.id;
      }
    },
    tabGroups: {
      async get(groupId) {
        const group = findGroup(groupId);
        if (!group) throw new Error(`No group with id: ${groupId}`);
        return { ...group };
      },
      async update(groupId, props) {
        const group = findGroup(groupId);
        if (!group) throw new Error(`No group with id: ${groupId}`);
        Object.assign(group, props);
        return { ...group };
      }
    },
    windows: {
      async get(windowId) {
        const win = findWindow(windowId);
        if (!win) throw new Error(`No window with id: ${windowId}`);
        return { ...win };
      },
      async getLastFocused() {
        const focused = world.windows.find((w) => w.focused);
        if (focused) return { ...focused };
        if (!world.windows.length) throw new Error('No windows');
        return { ...world.windows[0] };
      },
      async getAll() {
        return world.windows.map((w) => ({ ...w }));
      },
      async update(windowId, props) {
        const win = findWindow(windowId);
        if (!win) throw new Error(`No window with id: ${windowId}`);
        if (props.focused) {
          for (const w of world.windows) w.focused = false;
          win.focused = true;
        }
        return { ...win };
      }
    },
    scripting: {
      async executeScript(details) {
        world.scriptingCalls.push(JSON.parse(JSON.stringify({
          target: details.target,
          args: details.args,
          world: details.world,
          funcName: details.func && details.func.name
        })));
        if (typeof world.scriptHandler === 'function') {
          try {
            const result = await world.scriptHandler(details.func, details.args, details.target);
            return [{ result }];
          } catch (err) {
            return [{ error: { message: err.message } }];
          }
        }
        return [{ result: null }];
      }
    }
  };

  const helpers = {
    world,
    addWindow({ type = 'normal', focused = false } = {}) {
      const win = { id: world.nextWindowId++, type, focused };
      world.windows.push(win);
      return win;
    },
    addTab(win, { url = 'https://example.com/', title = 'example', active = false, groupId = -1 } = {}) {
      if (active) for (const t of world.tabs) if (t.windowId === win.id) t.active = false;
      const tab = { id: world.nextTabId++, windowId: win.id, groupId, url, title, active };
      world.tabs.push(tab);
      return tab;
    },
    removeWindow(win) {
      world.windows = world.windows.filter((w) => w.id !== win.id);
      world.tabs = world.tabs.filter((t) => t.windowId !== win.id);
      world.groups = world.groups.filter((g) => g.windowId !== win.id);
    },
    removeGroup(groupId) {
      world.groups = world.groups.filter((g) => g.id !== groupId);
      for (const t of world.tabs) if (t.groupId === groupId) t.groupId = -1;
    },
    setScriptHandler(fn) {
      world.scriptHandler = fn;
    }
  };

  return { chromeApi, helpers };
}
