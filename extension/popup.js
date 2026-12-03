// Popup logic. Sends {command, ...} messages to the service worker.
// Commands available here (for smoke testing):
//   {command: 'popupShareCurrent', tabId, name?}   share the current tab for one `take`
//   {command: 'popupGrantAccess', tabId}           grant read/click/fill on this page
//   {command: 'release', name?}                    stop managing the named group
//   {command: 'list'}                              list managed groups
// All other native actions (create/reuse/take/open/focus/read/click/fill/
// performance/resources/element) also accept {command} form from this popup.

const $ = (id) => document.getElementById(id);

function showStatus(text, ok) {
  const el = $('status');
  el.textContent = String(text);
  el.className = ok ? 'ok' : 'err';
}

async function send(command, extra = {}) {
  const response = await chrome.runtime.sendMessage({ command, ...extra });
  if (!response || typeof response !== 'object') throw new Error('no response from service worker');
  if (!response.ok) throw new Error(response.error || 'unknown error');
  return response.result;
}

async function currentTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

function nameInput() {
  return $('name').value.trim();
}

async function refresh() {
  const listEl = $('groups');
  try {
    const result = await send('list');
    listEl.textContent = '';
    if (!result.groups.length) {
      const li = document.createElement('li');
      li.className = 'hint';
      li.textContent = 'no managed groups yet';
      listEl.appendChild(li);
      return;
    }
    for (const g of result.groups) {
      const li = document.createElement('li');
      li.textContent = `${g.name} — ${g.tabs.length} tab${g.tabs.length === 1 ? '' : 's'}`;
      listEl.appendChild(li);
    }
  } catch (err) {
    listEl.textContent = '';
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = `list failed: ${err.message}`;
    listEl.appendChild(li);
  }
}

async function updateCurrentTabInfo() {
  const el = $('currentTabInfo');
  const tab = await currentTab();
  if (!tab) {
    el.textContent = 'no active tab';
    return;
  }
  const url = tab.url || '';
  const short = url.length > 60 ? url.slice(0, 57) + '…' : url;
  el.textContent = `current: ${short || '(no url)'} (tab ${tab.id})`;
}

function wire(id, handler) {
  $(id).addEventListener('click', async () => {
    try {
      $(id).disabled = true;
      await handler();
    } catch (err) {
      showStatus(err.message, false);
    } finally {
      $(id).disabled = false;
    }
  });
}

wire('share', async () => {
  const tab = await currentTab();
  if (!tab) throw new Error('no active tab in this window');
  const result = await send('popupShareCurrent', { tabId: tab.id, name: nameInput() });
  showStatus(
    `shared tab ${result.tabId} for group “${result.name}” — valid ${result.expiresInSeconds}s, single use`,
    true
  );
});

wire('grant', async () => {
  const tab = await currentTab();
  if (!tab) throw new Error('no active tab in this window');
  const result = await send('popupGrantAccess', { tabId: tab.id });
  showStatus(`page access granted on this page for ${result.minutes} min`, true);
});

wire('release', async () => {
  const name = nameInput();
  const result = await send('release', { name });
  showStatus(`released group “${result.name}”`, true);
  await refresh();
});

updateCurrentTabInfo();
refresh();
