'use strict';

// Launch actual old/new app executables with one synthetic profile. Nothing from
// the user's real application-data directory is read, exported, or copied.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const [oldApp, newApp, expectedVersion] = process.argv.slice(2);
if (!oldApp || !newApp || !expectedVersion) throw new Error('Usage: node verify-mac-package.cjs OLD.app NEW.app VERSION');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fuci-package-upgrade-'));
const fixture = { route: 'gemini', geminiApiKey: 'test-placeholder', projectId: '', pair: 'en-zh', uiLocale: 'en', target: 'zh-CN', theme: 'bamboo', panelOpacity: 0.72, openAtLogin: false };
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify(fixture));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function launch(bundle, check) {
  const port = await freePort();
  const env = { ...process.env, NODE_ENV: 'test', FUCI_TEST_DATA: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(path.join(bundle, 'Contents/MacOS/Fuci'), [`--remote-debugging-port=${port}`, '--host-resolver-rules=MAP * ~NOTFOUND'], { env, stdio: 'ignore' });
  let exited = false;
  child.on('exit', () => { exited = true; });
  let socket;
  let sequence = 0;
  const requests = new Map();
  try {
    let target;
    const deadline = Date.now() + 15000;
    while (!target && Date.now() < deadline && !exited) {
      try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.type === 'page' && item.url.includes('src/renderer/index.html')); } catch {}
      if (!target) await pause(50);
    }
    assert(target, `App did not create its packaged window: ${bundle}`);
    assert(decodeURI(target.url).includes(path.resolve(bundle)), 'the actual installed/mounted app must supply the renderer');
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const request = requests.get(message.id);
      if (!request) return;
      requests.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message)); else request.resolve(message.result);
    });
    async function evaluate(expression) {
      const id = ++sequence;
      const result = await new Promise((resolve, reject) => {
        requests.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    }
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) { ready = await evaluate('Boolean(window.fuci)'); if (!ready) await pause(30); }
    assert(ready);
    const boot = await evaluate('window.fuci.bootstrap()');
    for (const key of ['route', 'pair', 'uiLocale', 'theme', 'panelOpacity', 'geminiApiKey']) assert.equal(boot.settings[key], fixture[key], `upgrade must preserve ${key}`);
    await check(evaluate, boot);
    await evaluate('setTimeout(() => window.fuci.quit(), 50); true');
    for (let i = 0; i < 100 && !exited; i++) await pause(30);
    assert(exited, 'application must quit normally');
    return boot.version;
  } finally {
    socket?.close();
    if (!exited) child.kill('SIGTERM');
  }
}

(async () => {
  try {
    const previous = await launch(oldApp, async () => {});
    const current = await launch(newApp, async (evaluate, boot) => {
      assert.equal(boot.version, expectedVersion);
      for (const [query, expected] of [['deciphor', 'decipher'], ['akknowleage', 'acknowledge']]) {
        const result = await evaluate(`window.fuci.lookup({ id: 1, text: ${JSON.stringify(query)} })`);
        assert.equal(result.kind, 'spelling'); assert.equal(result.suggestions[0].word, expected);
      }
      for (const [query, expected] of [['Chile', '智利'], ['chile', '辣椒'], ['utility', '公用事业']]) {
        const result = await evaluate(`window.fuci.lookupLocal({ text: ${JSON.stringify(query)} })`);
        assert.equal(result.translationEngine, 'offline');
        assert(result.dictionary.entries.flatMap(entry => entry.senses).some(sense => sense.glossZh.includes(expected)));
      }
    });
    console.log(JSON.stringify({ result: 'PASS', actualExecutableUpgrade: `${previous} → ${current}`, retainedSyntheticPreferences: true, checked: ['actual packaged window', 'bundled SQLite', 'offline dictionary', 'case distinctions', 'local spelling suggestions'], network: 'DNS disabled; no real API calls' }));
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
