// Pure helpers shared by the service worker, popup and tests.
// No chrome.* usage in this module.

export const HOST_NAME = 'dev.ago.browser';

export const MAX_NAME_LEN = 64;
export const MAX_ERROR_LEN = 300;
export const MAX_TEXT_CHARS = 50000;
export const DEFAULT_TEXT_CHARS = 20000;
export const HANDOFF_TTL_MS = 2 * 60 * 1000;
export const KEEPALIVE_ALARM = 'nb-keepalive';
export const KEEPALIVE_PERIOD_MIN = 0.5; // minimum reliable period in release builds
export const STORAGE_KEY = 'nb-state-v1';

export class NbError extends Error {
  constructor(code, message) {
    super(message);
    this.name = code;
    this.code = code;
  }
}

export function normalizeWireError(err) {
  let msg;
  if (err instanceof NbError) msg = `${err.code}: ${err.message}`;
  else msg = String((err && err.message) || err || 'unknown error');
  msg = msg.replace(/\s+/g, ' ').trim();
  if (msg.length > MAX_ERROR_LEN) msg = msg.slice(0, MAX_ERROR_LEN - 1) + '…';
  return msg;
}

export function isValidWireId(id) {
  if (typeof id === 'number') return Number.isInteger(id) && Math.abs(id) < 2 ** 52;
  return typeof id === 'string' && id.length > 0 && id.length <= 128;
}

export const DEFAULT_NAME = 'ago lite';

// Every named action accepts an omitted/blank name and falls back to the
// default group "ago lite".
export function normalizeName(raw) {
  if (raw === undefined || raw === null) return DEFAULT_NAME;
  if (typeof raw !== 'string') throw new NbError('bad_request', 'name must be a string');
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) return DEFAULT_NAME;
  if (name.length > MAX_NAME_LEN) {
    throw new NbError('bad_request', `name too long (max ${MAX_NAME_LEN} chars)`);
  }
  return name;
}

export function nameKey(name) {
  return name.toLocaleLowerCase();
}

export function groupTitle(name) {
  return nameKey(name) === DEFAULT_NAME ? 'Ago Lite' : name;
}

// Where the popup hands the current tab to: the only managed group, or the
// default group when nothing is managed yet (it gets created around the tab).
// With several managed groups the person picks one, so nothing is chosen here.
export function resolveJoinTarget(groups) {
  if (groups.length === 1) return { mode: 'join', name: groups[0].name, group: groups[0] };
  if (groups.length > 1) return { mode: 'choose', name: null, group: null };
  return { mode: 'create', name: DEFAULT_NAME, group: null };
}

// The option the popup preselects: the group the tab is already in, then the
// default group, then a group in the tab's own window.
export function preferredJoinGroup(groups, { tabGroupId = -1, tabWindowId = null } = {}) {
  return (
    groups.find((g) => g.groupId === tabGroupId) ||
    groups.find((g) => nameKey(g.name) === DEFAULT_NAME) ||
    groups.find((g) => g.windowId === tabWindowId) ||
    groups[0] ||
    null
  );
}

// Deterministic color per name so groups are visually distinguishable.
const GROUP_COLORS = ['blue', 'cyan', 'green', 'yellow', 'orange', 'red', 'pink', 'purple', 'grey'];
export function colorForName(name) {
  let h = 0;
  const key = nameKey(name);
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return GROUP_COLORS[h % GROUP_COLORS.length];
}

export function isOrdinaryUrl(url) {
  if (typeof url !== 'string') return false;
  return url.startsWith('https://') || url.startsWith('http://');
}

export function validatePageUrl(raw, field = 'url') {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new NbError('bad_request', `${field} must be a string`);
  if (raw.length > 2048) throw new NbError('bad_request', `${field} too long`);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new NbError('bad_request', `${field} is not a valid URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new NbError('bad_request', `${field} must be http(s)`);
  }
  if (parsed.username || parsed.password) {
    throw new NbError('bad_request', `${field} must not embed credentials`);
  }
  return parsed.toString();
}

export function clampMaxChars(raw) {
  if (raw === undefined || raw === null) return DEFAULT_TEXT_CHARS;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new NbError('bad_request', 'maxChars must be a number');
  }
  return Math.max(200, Math.min(MAX_TEXT_CHARS, Math.floor(raw)));
}

export function requireTabId(raw, field = 'tabId') {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new NbError('bad_request', `${field} must be a non-negative integer`);
  }
  return raw;
}

export function optionalTabId(raw, field = 'tabId') {
  if (raw === undefined || raw === null) return null;
  return requireTabId(raw, field);
}

// Selector validation: explicit, reasonably small, no obviously dangerous input.
// This is NOT arbitrary script; it is a CSS selector string passed to
// document.querySelector inside a fixed, extension-owned function.
export function requireSelector(raw, { optional = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (optional) return '';
    throw new NbError('bad_request', 'selector is required');
  }
  if (typeof raw !== 'string') throw new NbError('bad_request', 'selector must be a string');
  const sel = raw.trim();
  if (!sel) {
    if (optional) return '';
    throw new NbError('bad_request', 'selector is required');
  }
  if (sel.length > 500) throw new NbError('bad_request', 'selector too long');
  return sel;
}

export function requireFillText(raw) {
  if (typeof raw !== 'string') throw new NbError('bad_request', 'text must be a string');
  if (raw.length > 5000) throw new NbError('bad_request', 'text too long (max 5000 chars)');
  return raw;
}

// fill protection lives in the injected page function (field type + sensitive
// metadata hints); wire-level validation is limited to type and length.

export function normalizeToolResult(value, depth = 0) {
  // Make results safe for the native wire: JSON-compatible, size-capped.
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === 'string') return value.length > MAX_TEXT_CHARS ? value.slice(0, MAX_TEXT_CHARS) + '…' : value;
  if (t === 'number' || t === 'boolean') return value;
  if (depth > 6) return null;
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((v) => normalizeToolResult(v, depth + 1));
  }
  if (t === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count++ >= 100) break;
      if (typeof v === 'function' || typeof v === 'symbol') continue;
      out[k] = normalizeToolResult(v, depth + 1);
    }
    return out;
  }
  return null;
}

export function emptyState() {
  return { groups: Object.create(null), handoff: null };
}

export function sanitizeState(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== 'object') return state;
  if (raw.groups && typeof raw.groups === 'object') {
    for (const [key, entry] of Object.entries(raw.groups)) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.name !== 'string' || typeof entry.groupId !== 'number') continue;
      state.groups[key] = {
        name: entry.name,
        titleMigrated: entry.titleMigrated === true,
        groupId: entry.groupId,
        windowId: typeof entry.windowId === 'number' ? entry.windowId : null,
        createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now()
      };
    }
  }
  if (raw.handoff && typeof raw.handoff === 'object') {
    const h = raw.handoff;
    if (typeof h.tabId === 'number' && typeof h.name === 'string' && typeof h.expiresAt === 'number') {
      state.handoff = {
        tabId: h.tabId,
        name: h.name,
        url: typeof h.url === 'string' ? h.url : '',
        expiresAt: h.expiresAt
      };
    }
  }
  return state;
}
