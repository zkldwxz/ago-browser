// Exercise the MCP server, native host and unpacked extension in a temporary Chrome profile.
import assert from 'node:assert/strict';
import { spawn, execFileSync, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

// Native messaging runs the host through a shebang on macOS. Keep its path
// short even on runners whose TMPDIR is nested under a long job directory.
const profile = await mkdtemp(join('/tmp', 'ago-browser-test-'));
const mac = process.platform === 'darwin';
const env = { ...process.env, HOME: profile, XDG_CONFIG_HOME: join(profile,'.config'), XDG_STATE_HOME: join(profile,'.local/state') };
const root = fileURLToPath(new URL('.', import.meta.url));
let served = 0;
const fixture = createServer((_request, response) => {
  served++;
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control':'no-store', 'Connection':'close' });
  response.end(`<!doctype html><title>本机测试页</title><p>Hello Chrome</p>
    <div style="height:140vh"></div><button id="run" style="width:80px">Run</button><input id="note" oninput="this.dataset.input=this.value" onchange="this.dataset.change=this.value"><output id="events"></output>
    <script>
      const button = document.querySelector('#run');
      button.onclick = () => {
        const box = button.getBoundingClientRect();
        button.dataset.clickGeometry = JSON.stringify([Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2), innerHeight]);
        button.textContent = 'Done';
      };
      new MutationObserver(records => {
        for (const record of records) for (const [kind, nodes] of [['shown',record.addedNodes],['hidden',record.removedNodes]]) {
          for (const node of nodes) if (node.nodeType===1 && node.hasAttribute('data-ago-cursor')) {
            document.querySelector('#events').append(kind+' '+node.getAttribute('data-ago-cursor')+' ');
          }
        }
      }).observe(document.documentElement,{childList:true,subtree:true});
    </script>`);
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${fixture.address().port}/`;
const extension = join(root, 'extension');
const install = [join(root, 'bridge.py'), 'install'];
const edge = process.env.AGO_TEST_EDGE === "1";
// The browser runs in its own process group so teardown reaches its helper
// processes, and one that never comes up is launched a second time.
const command = process.env.CHROME_EXECUTABLE ?? (mac ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/opt/google/chrome/chrome');
const browserArgs = [
  '--headless=new', `--user-data-dir=${profile}`, ...(edge ? ['--remote-debugging-port=0', `--load-extension=${extension}`, '--edge-skip-compat-layer-relaunch'] : ['--remote-debugging-pipe']), '--enable-unsafe-extension-debugging',
  '--use-mock-keychain', '--no-proxy-server', '--no-first-run', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
];
let chrome, exited, diagnostics = '', launchedAt = 0;
let seq = 0;
let buffered = '';
const replies = new Map();
function launch() {
  launchedAt = Date.now();
  chrome = spawn(command, browserArgs, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env, detached: process.platform !== 'win32' });
  chrome.stderr.setEncoding('utf8').on('data', text => { diagnostics = (diagnostics + text).slice(-5000); });
  exited = new Promise(resolve => chrome.once('exit', resolve));
  for (const pipe of [chrome.stdio[3], chrome.stdio[4]]) {
    pipe.on('error', error => {
      const message = `${error.message}\n${diagnostics}`;
      for (const settle of [...replies.values()]) settle({error:{message}});
    });
  }
  chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
    buffered += chunk;
    let end;
    while ((end = buffered.indexOf('\0')) >= 0) {
      const reply = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      replies.get(reply.id)?.(reply);
    }
  });
}
launch();
function signalBrowser(signal) {
  if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return;
  try { process.kill(-chrome.pid, signal); } catch { chrome.kill(signal); }
}
// Edge writes DevToolsActivePort once its debugging server listens. On a busy
// runner that takes 30 seconds and more, and the handshake after it can stall
// too, so both count as "up" and are retried until the budget runs out.
async function waitForEndpoint(budgetMs) {
  const deadline = Date.now() + budgetMs;
  let announced = false;
  while (Date.now() < deadline) {
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    if (!portFile.includes('/devtools/browser/')) {
      if (chrome.exitCode !== null || chrome.signalCode !== null) {
        throw new Error(`Browser exited with ${chrome.exitCode ?? chrome.signalCode} before exposing a debugging endpoint`);
      }
    } else {
      if (!announced) {
        announced = true;
        console.log(`Debugging endpoint listening ${Date.now() - launchedAt} ms after launch`);
      }
      const [port, path] = portFile.trim().split('\n');
      if (path) {
        const socket = await new Promise((resolve) => {
          const attempt = new WebSocket(`ws://127.0.0.1:${port}${path}`);
          const timer = setTimeout(() => { attempt.close(); resolve(null); }, 15000);
          attempt.onopen = () => { clearTimeout(timer); resolve(attempt); };
          attempt.onerror = () => { clearTimeout(timer); resolve(null); };
        });
        if (socket) {
          console.log(`Debugging connection open ${Date.now() - launchedAt} ms after launch`);
          return socket;
        }
      }
    }
    await delay(200);
  }
  throw new Error(`Browser debugging endpoint did not come up within ${budgetMs} ms`);
}
// What a browser that never came up looks like: its processes, and how far the
// profile got.
function startupDiagnostics() {
  const out = [];
  try {
    const related = new RegExp(`${basename(command)}|msedge|chrome`, 'i');
    out.push(
      execFileSync('ps', ['-eo', 'pid,ppid,stat,etime,args'], { encoding: 'utf8' })
        .split('\n').filter((line) => related.test(line)).slice(0, 30)
        .map((line) => line.trim().slice(0, 220)).join('\n')
    );
  } catch { /* ps is best effort */ }
  try {
    const entries = readdirSync(profile);
    out.push(`profile: ${entries.length} entries${existsSync(join(profile, 'DevToolsActivePort')) ? ', DevToolsActivePort present' : ''}`);
  } catch { /* profile is already gone */ }
  return out.join('\n');
}
let ws;
function cdp(method, params, sessionId) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`Browser timed out on ${method} (exit ${chrome.exitCode}): ${diagnostics}`)), 45000);
    replies.set(id, reply => {
      clearTimeout(timer);
      replies.delete(id);
      if (reply.error) reject(Error(reply.error.message));
      else resolve(reply.result);
    });
    const message = JSON.stringify({ id, method, params, sessionId });
    if (ws) ws.send(message);
    else chrome.stdio[3].write(message + '\0');
  });
}
function requestFor(name, args) {
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: `browser_${name}`, arguments: args } };
  return JSON.stringify(request) + '\n';
}
const rustClients = [];
let nextClient = 0;
async function rustClient(binary) {
  const child = spawn(binary, [], {env, stdio:['pipe','pipe','inherit']});
  const pending = new Map();
  let sequence = 0;
  const send = packet => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...packet}) + '\n');
  createInterface({input:child.stdout}).on('line', line => {
    const reply = JSON.parse(line);
    pending.get(reply.id)?.(reply);
  });
  function request(method, params) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`Timeout: ${method}`)); }, 45000);
      pending.set(id, reply => {
        clearTimeout(timer);
        pending.delete(id);
        if (reply.error) reject(Error(JSON.stringify(reply.error)));
        else resolve(reply.result);
      });
      send({method, params, id});
    });
  }
  try {
    const hello = await request('initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'smoke', version:'1'}});
    assert.equal(hello.serverInfo.name, 'ago-browser');
    send({method:'notifications/initialized'});
    const catalog = await request('tools/list', {});
    const expected = JSON.parse(await readFile(join(root,'tools.json'),'utf8'));
    assert.deepEqual(catalog.tools.map(({name,inputSchema}) => ({name,inputSchema})), expected.map(({name,inputSchema}) => ({name,inputSchema})));
    return { request, close: () => child.stdin.end() };
  } catch (error) { child.kill(); throw error; }
}
function call(name, args = {}) {
  if (rustClients.length) {
    const client = rustClients[nextClient++ % rustClients.length];
    return client.request('tools/call', {name:`browser_${name}`, arguments:args});
  }
  const pending = promisify(execFile)('python3', [join(root, 'bridge.py'), 'mcp'], { env, timeout: 35000 });
  pending.child.stdin.end(requestFor(name, args));
  return pending.then(({stdout}) => JSON.parse(stdout).result);
}
try {
  if (process.env.AGO_MCP_BINARY) {
    for (let i = 0; i < 2; i++) rustClients.push(await rustClient(process.env.AGO_MCP_BINARY));
  }
  execFileSync('python3', install, { env });
  const filename = 'dev.ago.browser.json';
  const installed = join(profile, mac ? 'Library/Application Support/Google/Chrome/NativeMessagingHosts' : '.config/google-chrome/NativeMessagingHosts', filename);
  const manifest = JSON.parse(await readFile(installed, 'utf8'));
  const wrapper = join(profile, 'test-host');
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(wrapper, `#!/bin/sh\nexport HOME=${quote(profile)}\nexec ${quote(manifest.path)}\n`);
  await chmod(wrapper, 0o700);
  await mkdir(join(profile, 'NativeMessagingHosts'), { recursive: true });
  const registration = JSON.stringify({ ...manifest, path: wrapper });
  if (!mac) {
    const testing = join(profile,'.config/google-chrome-for-testing/NativeMessagingHosts');
    await mkdir(testing,{recursive:true});
    await writeFile(join(testing,filename),registration);
  }
  await writeFile(join(profile, 'NativeMessagingHosts', filename), registration);
  for (const brand of ['Google/Chrome for Testing', 'Chromium']) {
    const hostFile = join(profile, 'Library/Application Support', brand, 'NativeMessagingHosts', filename);
    await mkdir(dirname(hostFile), {recursive:true});
    await writeFile(hostFile, registration);
  }
  let id;
  if (edge) {
    // A start that never finishes within its budget gets one fresh retry.
    let started = false;
    for (const budget of [60000, 120000]) {
      if (started) {
        console.log('Launching the browser again');
        signalBrowser('SIGKILL');
        await exited;
        await rm(join(profile, 'DevToolsActivePort'), { force: true });
        launch();
      }
      started = true;
      ws = await waitForEndpoint(budget).catch(error => {
        console.log(`${error.message} after ${Date.now() - launchedAt} ms\n${startupDiagnostics()}\n${diagnostics}`);
        diagnostics = '';
        return null;
      });
      if (ws) break;
    }
    assert.ok(ws, 'Edge did not come up in two starts');
    ws.onmessage = ({data}) => { const reply=JSON.parse(data); replies.get(reply.id)?.(reply); };
    id = manifest.allowed_origins[0].split('/')[2];
  } else {
    ({ id } = await cdp('Extensions.loadUnpacked', { path: extension }));
  }
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${id}/`]);
  const popupUrl = `chrome-extension://${id}/popup.html`;
  const { targetId } = await cdp('Target.createTarget', { url: popupUrl });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const popup = async expression => {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    assert.ok(!exceptionDetails, JSON.stringify(exceptionDetails));
    return result.value;
  };
  let status;
  for (let attempt = 0; attempt < 150; attempt++) {
    status = await call('list');
    if (!status.isError) break;
    await delay(200);
  }
  assert.equal(status.isError, false, JSON.stringify(status) + '\n' + diagnostics);
  const name = '模型 A';
  for (const action of ['create', 'reuse', 'open']) {
    const result = await call(action, { name, ...(action === 'reuse' ? {} : { url }) });
    assert.equal(result.isError, false, JSON.stringify(result));
  }
  assert.equal((await call('create', { name })).isError, true);
  assert.equal((await call('reuse', { name: 'missing' })).isError, true);
  const unshared = await call('take', { name: '意外接管' });
  assert.equal(unshared.isError, true, JSON.stringify(unshared));
  assert.match((await call('list')).content[0].text, /模型 A/);
  assert.doesNotMatch((await call('list')).content[0].text, /意外接管/);
  const foreground = () => popup('chrome.tabs.query({active:true,lastFocusedWindow:true}).then(([tab])=>tab.id)');
  const before = await foreground();
  const created = await Promise.all([call('create', { url, active:false }), call('create', { name: '模型 B', url, active:false })]);
  for (const result of created) assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal(await foreground(), before);
  const groups = await popup('chrome.tabGroups.query({}).then(groups => groups.map(group => group.title))');
  assert.equal(await popup('chrome.runtime.getManifest().name'), 'Ago browser');
  assert.deepEqual(groups.sort(), [name, '模型 B', 'Ago Lite'].sort());
  const windowId = JSON.parse(created[0].content[0].text).windowId;
  // Open a fixture page and wait until it has loaded, wherever it landed.
  const openFixture = async (path) => {
    const target = url + path;
    await cdp('Target.createTarget', {url:target});
    let tab;
    const deadline = Date.now() + 20000;
    do {
      tab = await popup(`chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url === ${JSON.stringify(target)} || tab.pendingUrl === ${JSON.stringify(target)}))`);
      if (tab?.status === 'complete' && tab.url === target) break;
      await delay(100);
    } while (Date.now() < deadline);
    assert.ok(tab?.status === 'complete' && tab.url === target, `Fixture did not load (served ${served} requests): ${JSON.stringify(tab)}\n${diagnostics}`);
    if (tab.groupId !== -1) await popup(`chrome.tabs.ungroup(${tab.id})`);
    return tab;
  };
  const command = (cmd, args) => popup(`chrome.runtime.sendMessage(${JSON.stringify({command: cmd, ...args})})`);
  const handoff = await openFixture('?handoff');
  const shared = await command('popupShareCurrent', {tabId: handoff.id, name});
  assert.equal(shared.ok, true, JSON.stringify(shared));
  const taken = await call('take', {tabId: handoff.id, name});
  assert.equal(taken.isError, false, JSON.stringify(taken));

  // The popup hands a tab straight to a managed group, with no sharing step.
  const groupOf = result => JSON.parse(result.content[0].text).groupId;
  const joined = await openFixture('?join');
  const picked = await command('popupJoinCurrent', {tabId: joined.id, name: '模型 B'});
  assert.equal(picked.ok, true, JSON.stringify(picked));
  assert.equal(picked.result.created, false);
  assert.equal(await popup(`chrome.tabs.get(${joined.id}).then(tab => tab.groupId)`), groupOf(created[1]));
  assert.equal((await command('popupJoinCurrent', {tabId: joined.id, name: '模型 B'})).ok, true);
  assert.match(JSON.stringify(await command('popupJoinCurrent', {tabId: joined.id})), /choose one/);
  // A group in another window takes the tab along.
  const elsewhere = url + '?elsewhere';
  await popup(`chrome.windows.create({url:${JSON.stringify(elsewhere)}})`);
  let far;
  const until = Date.now() + 20000;
  do {
    far = await popup(`chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url === ${JSON.stringify(elsewhere)} || tab.pendingUrl === ${JSON.stringify(elsewhere)}))`);
    if (far?.status === 'complete' && far.url === elsewhere) break;
    await delay(100);
  } while (Date.now() < until);
  assert.ok(far?.status === 'complete' && far.url === elsewhere, `Fixture did not load in the new window: ${JSON.stringify(far)}\n${diagnostics}`);
  assert.notEqual(far.windowId, windowId);
  const groupWindow = await popup(`chrome.tabGroups.get(${groupOf(taken)}).then(group => group.windowId)`);
  const crossed = await command('popupJoinCurrent', {tabId: far.id, name});
  assert.equal(crossed.ok, true, JSON.stringify(crossed));
  assert.deepEqual(await popup(`chrome.tabs.get(${far.id}).then(tab => [tab.windowId, tab.groupId])`), [groupWindow, groupOf(taken)]);
  // Pages outside the ordinary web are refused.
  const internal = await popup("chrome.tabs.create({url:'chrome://version'}).then(tab => tab.id)");
  const refused = await command('popupJoinCurrent', {tabId: internal});
  assert.equal(refused.ok, false);
  assert.match(refused.error, /ordinary http/);
  await popup(`chrome.tabs.remove(${internal})`);
  for (const [index, args] of [{}, { name: '模型 B' }].entries()) {
    const tabId = JSON.parse(created[index].content[0].text).tabs[0].tabId;
    assert.equal((await call('click', {name, tabId, selector:'#run'})).isError, true);
    for (const [tool, extra] of [['element',{selector:'#run'}],['resources',{}],['performance',{}]]) {
      const result = await call(tool, {...args, tabId, ...extra});
      assert.equal(result.isError, false, JSON.stringify(result));
    }
    const filled = await call('fill', {...args, tabId, selector:'#note', text:'Hello'});
    assert.equal(filled.isError, false, JSON.stringify(filled));
    const events = await popup(`chrome.scripting.executeScript({target:{tabId:${tabId}},func:()=>({...document.querySelector('#note').dataset})}).then(([entry])=>entry.result)`);
    assert.deepEqual(events, {input:'Hello', change:'Hello'});
    const clicked = await call('click', {...args, tabId, selector:'#run'});
    assert.equal(clicked.isError, false, JSON.stringify(clicked));
    const clickResult = JSON.parse(clicked.content[0].text);
    const pageInfo = await popup(`chrome.scripting.executeScript({target:{tabId:${tabId}},func:()=>JSON.parse(document.querySelector('#run').dataset.clickGeometry)}).then(([entry])=>entry.result)`);
    assert.deepEqual([clickResult.x, clickResult.y], pageInfo.slice(0,2));
    assert.ok(clickResult.y >= 0 && clickResult.y < pageInfo[2]);
    const read = await call('read', {...args, tabId});
    assert.match(read.content[0].text, /Done/);
    const label = args.name || 'ago lite';
    assert.ok(read.content[0].text.includes(`shown ${label}`), read.content[0].text);
    let disappeared = false;
    for (let n = 0; n < 30 && !disappeared; n++) {
      await delay(100);
      disappeared = (await call('read', {...args, tabId})).content[0].text.includes(`hidden ${label}`);
    }
    assert.ok(disappeared, `Cursor stayed visible: ${label}`);
  }
  assert.equal((await call('release', {name: '模型 B'})).isError, false);
  assert.equal((await call('reuse', {name: '模型 B'})).isError, true);
  assert.ok(await popup("chrome.tabGroups.query({title:'模型 B'}).then(groups=>groups.length===1)"));

  // First use: with nothing managed, one click creates the default group around the tab.
  for (const managed of ['ago lite', name]) assert.equal((await call('release', {name: managed})).isError, false);
  const first = await openFixture('?first');
  const fresh = await command('popupJoinCurrent', {tabId: first.id});
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.result.name, 'ago lite');
  assert.equal(fresh.result.created, true);
  assert.deepEqual(
    await popup(`Promise.all([chrome.tabGroups.get(${fresh.result.groupId}), chrome.tabs.get(${first.id})]).then(([group, tab]) => [group.title, tab.groupId, group.windowId === tab.windowId])`),
    ['Ago Lite', fresh.result.groupId, true]
  );

  // The popup page itself: what it offers for the active tab, and what one click does.
  const popupWindow = await popup('chrome.tabs.getCurrent().then(tab => tab.windowId)');
  const dom = () => popup(`({
    target: document.getElementById('target').innerText,
    button: document.getElementById('join').textContent,
    disabled: document.getElementById('join').disabled,
    status: document.getElementById('status').textContent,
    options: [...(document.getElementById('targetSelect')?.options || [])].map(option => option.value),
    selected: document.getElementById('targetSelect')?.value
  })`);
  // Make a page the active tab next to the popup page, then let the popup read the browser again.
  const render = async (page) => {
    const target = page.startsWith('chrome://') ? page : url + page;
    const tabId = await popup(`chrome.tabs.create({windowId:${popupWindow}, url:${JSON.stringify(target)}, active:true}).then(tab => tab.id)`);
    for (let n = 0; n < 200; n++) {
      if (await popup(`chrome.tabs.get(${tabId}).then(tab => tab.status)`) === 'complete') break;
      await delay(100);
    }
    await cdp('Page.reload', {}, sessionId);
    for (let n = 0; n < 100; n++) {
      await delay(100);
      const ready = await popup(`document.readyState === 'complete' && document.getElementById('target').innerText !== '正在读取…'`).catch(() => false);
      if (ready) break;
    }
  };
  const wait = async (status, done) => {
    let view;
    for (let n = 0; n < 100; n++) {
      await delay(100);
      view = await dom();
      if (view.status === status && done(view)) return view;
    }
    assert.equal(view.status, status, JSON.stringify(view));
    return view;
  };
  const click = (status, done) => popup(`document.getElementById('join').click()`).then(() => wait(status, done));
  await render('/popup-a');
  let view = await dom();
  assert.equal(view.target, 'Ago Lite · 1 页', JSON.stringify(view));
  assert.equal(view.button, '加入「Ago Lite」', JSON.stringify(view));
  view = await click('已加入「Ago Lite」。', (v) => v.button === '已在这个标签组里' && v.disabled);
  for (const extra of ['模型 C', '模型 D']) assert.equal((await call('create', {name: extra, url, active:false})).isError, false);
  await render('/popup-b');
  view = await dom();
  assert.deepEqual(view.options.sort(), ['ago lite', '模型 C', '模型 D'].sort());
  assert.equal(view.selected, 'ago lite');
  assert.equal(view.button, '加入所选标签组', JSON.stringify(view));
  await popup(`const select = document.getElementById('targetSelect'); select.value = '模型 D'; select.dispatchEvent(new Event('change')); document.getElementById('join').click()`);
  view = await wait('已加入「模型 D」。', (v) => v.target.includes('模型 D · 2 页'));
  assert.equal(view.selected, '模型 D');
  await render('chrome://version');
  view = await dom();
  assert.equal(view.button, '此页面无法加入', JSON.stringify(view));
  assert.equal(view.disabled, true);

  await cdp('Target.closeTarget', { targetId });
  console.log('Chromium-family browser + native host + MCP smoke passed');
  console.log(`Smoke finished ${Date.now() - launchedAt} ms after launch`);
} catch (error) {
  console.error(diagnostics);
  throw error;
} finally {
  for (const client of rustClients) client.close();
  ws?.close();
  signalBrowser('SIGTERM');
  fixture.close();
  let killTimer;
  await Promise.race([exited, new Promise((resolve) => { killTimer = setTimeout(resolve, 5000); })]);
  clearTimeout(killTimer);
  signalBrowser('SIGKILL'); // in case the browser or a helper ignored the first signal
  await exited;
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  const suffix = createHash('sha256').update(join(profile, mac ? 'Library/Application Support/Ago browser' : '.local/state/Ago browser')).digest('hex').slice(0, 16);
  const socketDir = join('/tmp', 'ago-browser-' + suffix);
  for (const file of ['host.lock', 'chrome.sock']) {
    await unlink(join(socketDir, file)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  await rmdir(socketDir).catch(error => { if (error.code !== 'ENOENT') throw error; });
}
