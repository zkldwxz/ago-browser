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
    $('count').textContent = String(result.groups.length);
    if (!result.groups.length) {
      const li = document.createElement('li');
      li.className = 'hint';
      li.textContent = '暂无托管标签组';
      listEl.appendChild(li);
      return;
    }
    for (const g of result.groups) {
      const li = document.createElement('li');
      const group = document.createElement('strong');
      group.textContent = g.name;
      const count = document.createElement('span');
      count.textContent = `${g.tabs.length} 页`;
      const release = document.createElement('button');
      release.textContent = '释放';
      release.setAttribute('aria-label', `释放标签组 ${g.name}`);
      wire(release, async () => {
        await send('release', {name:g.name});
        showStatus(`已释放「${g.name}」，标签页保持打开。`, true);
        await refresh();
      });
      li.append(group, count, release);
      listEl.appendChild(li);
    }
  } catch (err) {
    listEl.textContent = '';
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = `读取标签组失败： ${err.message}`;
    listEl.appendChild(li);
  }
}

async function updateCurrentTabInfo() {
  const el = $('currentTabInfo');
  const tab = await currentTab();
  const supported = /^https?:\/\//i.test(tab?.url || '');
  $('share').disabled = !supported;
  el.textContent = supported ? new URL(tab.url).hostname : '此页面无法分享';
}

function wire(button, handler) {
  button.addEventListener('click', async () => {
    try {
      button.disabled = true;
      await handler();
    } catch (err) {
      showStatus(err.message, false);
    } finally {
      button.disabled = false;
    }
  });
}

wire($('share'), async () => {
  const tab = await currentTab();
  if (!tab) throw new Error('no active tab in this window');
  const result = await send('popupShareCurrent', { tabId: tab.id, name: nameInput() });
  showStatus(
    `已分享给「${result.name}」，等待接管。`,
    true
  );
});

updateCurrentTabInfo().catch(err => showStatus(err.message, false));
refresh();
