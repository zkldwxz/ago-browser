import { groupTitle, preferredJoinGroup, resolveJoinTarget } from './lib/model.js';

const $ = (id) => document.getElementById(id);

let tab = null; // the tab the popup was opened on
let groups = []; // managed groups, as reported by the service worker
let chosenName = null; // group the person picked in the chooser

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

// Service worker error codes that have a plain explanation when joining fails.
const JOIN_HINTS = {
  invalid_scope: '只有普通窗口里的网页（http:// 或 https://）才能交给智能体。',
  not_found: '标签页或标签组已经关闭，请重新打开弹窗再试。',
  bad_request: '有多个托管中的标签组，请先选择要加入的组。'
};

function explain(err, hints = {}) {
  const code = /^([a-z_]+): /.exec((err && err.message) || '');
  return (code && hints[code[1]]) || (err && err.message) || String(err);
}

function renderGroups() {
  const listEl = $('groups');
  listEl.textContent = '';
  $('count').textContent = String(groups.length);
  if (!groups.length) {
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = '暂无托管标签组';
    listEl.appendChild(li);
    return;
  }
  for (const g of groups) {
    const li = document.createElement('li');
    const group = document.createElement('strong');
    group.textContent = groupTitle(g.name);
    const count = document.createElement('span');
    count.textContent = `${g.tabs.length} 页`;
    const release = document.createElement('button');
    release.textContent = '释放';
    release.setAttribute('aria-label', `释放标签组 ${groupTitle(g.name)}`);
    release.addEventListener('click', async () => {
      release.disabled = true;
      try {
        await send('release', { name: g.name });
        showStatus(`已释放「${groupTitle(g.name)}」，标签页保持打开。`, true);
      } catch (err) {
        showStatus(explain(err), false);
      }
      await refresh();
    });
    li.append(group, count, release);
    listEl.appendChild(li);
  }
}

// Fill in where the current tab will go and what the primary button says.
function renderTarget() {
  const box = $('target');
  const button = $('join');
  box.textContent = '';
  const supported = /^https?:\/\//i.test((tab && tab.url) || '');
  $('currentTabInfo').textContent = supported ? new URL(tab.url).hostname : '此页面无法交给智能体';
  for (const el of [$('targetLabel'), box, $('joinHint')]) el.hidden = !supported;
  if (!supported) {
    button.disabled = true;
    button.textContent = '此页面无法加入';
    return;
  }
  const elsewhere = (g) => g.windowId !== tab.windowId;
  const describe = (g) => (elsewhere(g) ? `${groupTitle(g.name)} · 另一个窗口` : `${groupTitle(g.name)} · ${g.tabs.length} 页`);
  const target = resolveJoinTarget(groups);
  if (target.mode === 'choose') {
    const select = document.createElement('select');
    select.id = 'targetSelect';
    select.setAttribute('aria-labelledby', 'targetLabel');
    for (const g of groups) {
      const option = document.createElement('option');
      option.value = g.name;
      option.textContent = describe(g);
      select.appendChild(option);
    }
    // Keep what the person picked; otherwise start at the usual group.
    const preferred =
      groups.find((g) => g.name === chosenName) ||
      preferredJoinGroup(groups, { tabGroupId: tab.groupId, tabWindowId: tab.windowId });
    select.value = preferred.name;
    select.addEventListener('change', () => {
      chosenName = select.value;
    });
    box.appendChild(select);
    button.textContent = '加入所选标签组';
    button.disabled = false;
  } else {
    chosenName = null;
    const line = document.createElement('span');
    line.className = 'name';
    line.textContent = target.mode === 'create' ? `${groupTitle(target.name)}（新建）` : describe(target.group);
    box.appendChild(line);
    if (target.mode === 'create') {
      button.textContent = `新建「${groupTitle(target.name)}」并加入`;
      button.disabled = false;
    } else if (tab.groupId === target.group.groupId) {
      button.textContent = '已在这个标签组里';
      button.disabled = true;
    } else {
      button.textContent = `加入「${groupTitle(target.group.name)}」`;
      button.disabled = false;
    }
  }
}

async function refresh() {
  try {
    tab = (await currentTab()) || tab; // the tab may have moved since the popup opened
    ({ groups } = await send('list'));
    renderGroups();
    renderTarget();
  } catch (err) {
    const listEl = $('groups');
    listEl.textContent = '';
    const li = document.createElement('li');
    li.className = 'hint';
    li.textContent = `读取标签组失败： ${explain(err)}`;
    listEl.appendChild(li);
    $('join').disabled = true;
  }
}

$('join').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const select = $('targetSelect');
  button.disabled = true;
  try {
    const result = await send('popupJoinCurrent', { tabId: tab.id, name: select ? select.value : '' });
    const title = groupTitle(result.name);
    showStatus(result.created ? `已新建「${title}」，标签页已加入。` : `已加入「${title}」。`, true);
  } catch (err) {
    showStatus(explain(err, JOIN_HINTS), false);
  }
  await refresh();
});

async function init() {
  try {
    tab = await currentTab();
    await refresh();
  } catch (err) {
    showStatus(explain(err), false);
  }
}

init();
