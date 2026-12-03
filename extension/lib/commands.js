// Wire-level command routing: validates the {id, action, ...} envelope and
// dispatches to operations. Replies are always {id, result} or {id, error}.

import { isValidWireId, normalizeWireError, NbError } from './model.js';

// Actions accepted on the native wire (tool-initiated) and from the popup.
export const WIRE_ACTIONS = new Set([
  'create',
  'reuse',
  'take',
  'list',
  'open',
  'focus',
  'release',
  'read',
  'click',
  'fill',
  'performance',
  'resources',
  'element'
]);

// Popup-only gestures. These exist exclusively to capture explicit user
// consent; they are never exposed on the native wire.
export const POPUP_ACTIONS = new Set(['popupShareCurrent', 'popupGrantAccess']);

export function validateEnvelope(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    throw new NbError('bad_request', 'message must be an object');
  }
  if (!isValidWireId(msg.id)) {
    throw new NbError('bad_request', 'id must be a non-empty string (<=128 chars) or integer');
  }
  if (typeof msg.action !== 'string' || !WIRE_ACTIONS.has(msg.action)) {
    throw new NbError('bad_request', `unknown action: ${String(msg.action)}`);
  }
  return msg;
}

// Handle one native wire message. Always resolves to a reply object; never throws.
export async function handleWireMessage(ops, msg) {
  let id = null;
  try {
    const env = validateEnvelope(msg);
    id = env.id;
    const input = { ...env };
    delete input.id;
    delete input.action;
    const result = await ops[env.action](input);
    return { id, result: result === undefined ? null : result };
  } catch (err) {
    if (msg && typeof msg === 'object' && isValidWireId(msg.id)) id = msg.id;
    return { id, error: normalizeWireError(err) };
  }
}

// Popup requests have no id requirement; errors propagate as exceptions.
export async function handlePopupMessage(ops, msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.command !== 'string') {
    throw new NbError('bad_request', 'popup message must be {command, ...}');
  }
  if (POPUP_ACTIONS.has(msg.command)) {
    return ops[msg.command](msg);
  }
  if (!WIRE_ACTIONS.has(msg.command)) {
    throw new NbError('bad_request', `unknown command: ${msg.command}`);
  }
  return ops[msg.command](msg);
}
