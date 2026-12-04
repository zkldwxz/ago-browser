// Exercise the MCP server, native host and unpacked extension in a temporary Chrome profile.
import assert from 'node:assert/strict';
import { spawn, execFileSync, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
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
    <div style="height:140vh"></div><button id="run" style="width:80px">Run</button><output id="events"></output>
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
// Headless Chrome has no toolbar gesture for activeTab. Grant only the local
// fixture origin in a disposable copy to exercise the actual MCP click path.
const fixtureAccess = process.argv.includes('--fixture-access');
const extension = fixtureAccess ? join(profile, 'extension') : join(root, 'extension');
const install = [join(root, 'bridge.py'), 'install'];
if (fixtureAccess) {
  await cp(join(root, 'extension'), extension, {recursive: true});
  const path = join(extension, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(path, JSON.stringify(manifest));
  const identity = manifest.key ? Buffer.from(manifest.key, 'base64') : await realpath(extension);
  install.push(createHash('sha256').update(identity).digest('hex').slice(0,32).replace(/./g, c => String.fromCharCode(97 + parseInt(c,16))));
}
const edge = process.env.AGO_TEST_EDGE === "1";
const chrome = spawn(process.env.CHROME_EXECUTABLE ?? (mac ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/opt/google/chrome/chrome'), [
  '--headless=new', `--user-data-dir=${profile}`, ...(edge ? ['--remote-debugging-port=0', `--load-extension=${extension}`, '--edge-skip-compat-layer-relaunch'] : ['--remote-debugging-pipe']), '--enable-unsafe-extension-debugging',
  '--use-mock-keychain', '--no-proxy-server', '--no-first-run', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env });
let diagnostics = '';
chrome.stderr.setEncoding('utf8').on('data', text => { diagnostics = (diagnostics + text).slice(-5000); });
const exited = new Promise(resolve => chrome.once('exit', resolve));
const replies = new Map();
for (const pipe of [chrome.stdio[3], chrome.stdio[4]]) {
  pipe.on('error', error => {
    const message = `${error.message}\n${diagnostics}`;
    for (const settle of [...replies.values()]) settle({error:{message}});
  });
}
let seq = 0;
let buffered = '';
chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
  buffered += chunk;
  let end;
  while ((end = buffered.indexOf('\0')) >= 0) {
    const reply = JSON.parse(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    replies.get(reply.id)?.(reply);
  }
});
let ws;
function cdp(method, params, sessionId) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`Browser timed out on ${method} (exit ${chrome.exitCode}): ${diagnostics}`)), 20000);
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
    let portFile;
    for (let i=0; i<200; i++) {
      portFile = await readFile(join(profile,'DevToolsActivePort'),'utf8').catch(() => '');
      if (portFile.includes('/devtools/browser/')) break;
      await delay(100);
    }
    const [port, path] = portFile.trim().split('\n');
    assert.ok(path, 'Edge did not expose a debugging endpoint');
    ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise((resolve,reject) => {ws.onopen=resolve; ws.onerror=reject;});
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
  for (let attempt = 0; attempt < 50; attempt++) {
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
  const handoffUrl = url + '?handoff';
  await cdp('Target.createTarget', {url:handoffUrl});
  let tab;
  const deadline = Date.now() + 20000;
  do {
    tab = await popup(`chrome.tabs.query({windowId:${windowId}}).then(tabs => tabs.find(tab => tab.url === ${JSON.stringify(handoffUrl)} || tab.pendingUrl === ${JSON.stringify(handoffUrl)}))`);
    if (tab?.status === 'complete' && tab.url === handoffUrl) break;
    await delay(100);
  } while (Date.now() < deadline);
  assert.ok(tab?.status === 'complete' && tab.url === handoffUrl, `Fixture did not load (served ${served} requests): ${JSON.stringify(tab)}\n${diagnostics}`);
  const handoff = tab;
  if (tab.groupId !== -1) await popup(`chrome.tabs.ungroup(${handoff.id})`);
  const command = (cmd, args) => popup(`chrome.runtime.sendMessage(${JSON.stringify({command: cmd, ...args})})`);
  const shared = await command('popupShareCurrent', {tabId: handoff.id, name});
  assert.equal(shared.ok, true, JSON.stringify(shared));
  const taken = await call('take', {tabId: handoff.id, name});
  assert.equal(taken.isError, false, JSON.stringify(taken));
  if (fixtureAccess) {
    for (const [index, args] of [{}, { name: '模型 B' }].entries()) {
      const tabId = JSON.parse(created[index].content[0].text).tabs[0].tabId;
      assert.equal((await call('click', {name, tabId, selector:'#run'})).isError, true);
      assert.equal((await call('click', {...args, tabId, selector:'#run'})).isError, true);
      assert.equal((await command('popupGrantAccess', {tabId})).ok, true);
      for (const [tool, extra] of [['element',{selector:'#run'}],['resources',{}],['performance',{}]]) {
        const result = await call(tool, {...args, tabId, ...extra});
        assert.equal(result.isError, false, JSON.stringify(result));
      }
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
  }
  assert.equal((await call('release', {name: '模型 B'})).isError, false);
  assert.equal((await call('reuse', {name: '模型 B'})).isError, true);
  assert.ok(await popup("chrome.tabGroups.query({title:'模型 B'}).then(groups=>groups.length===1)"));
  await cdp('Target.closeTarget', { targetId });
  console.log('Chromium-family browser + native host + MCP smoke passed');
} catch (error) {
  console.error(diagnostics);
  throw error;
} finally {
  for (const client of rustClients) client.close();
  ws?.close();
  chrome.kill();
  fixture.close();
  await exited;
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  const suffix = createHash('sha256').update(join(profile, mac ? 'Library/Application Support/Ago browser' : '.local/state/Ago browser')).digest('hex').slice(0, 16);
  const socketDir = join('/tmp', 'ago-browser-' + suffix);
  for (const file of ['host.lock', 'chrome.sock']) {
    await unlink(join(socketDir, file)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  await rmdir(socketDir).catch(error => { if (error.code !== 'ENOENT') throw error; });
}
