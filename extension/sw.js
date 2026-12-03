// Service worker: owns the native messaging connection to the local host
// "dev.ago.browser" and the popup message channel.
//
// Lifecycle: MV3 service workers sleep aggressively. A native messaging port
// disconnects when the worker is unloaded or when the host exits, so we:
//   1. connect eagerly on startup/install,
//   2. reconnect (with backoff) whenever the port drops,
//   3. use a minimum-period alarm as a wake-up heartbeat so a sleeping worker
//      is revived and re-establishes the connection within ~30s worst case.

import { HOST_NAME, KEEPALIVE_ALARM, KEEPALIVE_PERIOD_MIN, normalizeWireError } from './lib/model.js';
import { createOperations } from './lib/state.js';
import { handleWireMessage, handlePopupMessage } from './lib/commands.js';

const ops = createOperations(chrome);

let nativePort = null;
let reconnectAttempts = 0;
let reconnectTimer = null;

function connectNative() {
  if (nativePort) return;
  let port;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (err) {
    scheduleReconnect();
    return;
  }
  nativePort = port;
  const connectedAt = Date.now();

  port.onMessage.addListener((msg) => {
    reconnectAttempts = 0;
    // Sequential handling keeps the operation queue deterministic.
    handleWireMessage(ops, msg)
      .then((reply) => {
        try {
          port.postMessage(reply);
        } catch {
          /* port died mid-reply */
        }
      })
      .catch(() => {
        /* handleWireMessage never rejects; belt and braces */
      });
  });

  port.onDisconnect.addListener(() => {
    nativePort = null;
    if (Date.now() - connectedAt > 30000) reconnectAttempts = 0;
    // chrome.runtime.lastError carries "Specified native messaging host not
    // found" when the host is not installed; either way we retry with backoff.
    void chrome.runtime.lastError;
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  reconnectAttempts += 1;
  // 1s, 2s, 4s ... capped at 30s. The alarm heartbeat below guarantees that
  // even if the worker sleeps through timers, it will wake and reconnect.
  const delay = Math.min(30000, 1000 * 2 ** Math.min(reconnectAttempts - 1, 5));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNative();
  }, delay);
}

function ensureAlarm() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MIN });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === KEEPALIVE_ALARM) connectNative();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  connectNative();
});

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  connectNative();
});

// Popup (and only our own extension pages) command channel.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const url = sender.url || '';
  if (!url.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return false;
  handlePopupMessage(ops, msg)
    .then((result) => sendResponse({ ok: true, result: result === undefined ? null : result }))
    .catch((err) => sendResponse({ ok: false, error: normalizeWireError(err) }));
  return true; // async response
});

// Boot path for worker restarts not triggered by startup/install events.
ensureAlarm();
connectNative();
