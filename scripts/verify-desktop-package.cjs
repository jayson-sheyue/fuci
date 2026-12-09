'use strict';

// Exercise the released executable, its preload/IPC and bundled SQLite. The
// debugger is loopback-only, profiles are synthetic, and no app files are edited.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const [bundleArg, version, commit, outputArg] = process.argv.slice(2);
assert(bundleArg && version && /^[0-9a-f]{40}$/.test(commit || '') && outputArg,
  'Usage: node verify-desktop-package.cjs BUNDLE VERSION COMMIT OUTPUT');
const bundle = path.resolve(bundleArg);
const output = path.resolve(outputArg);
const isMac = bundle.endsWith('.app');
assert.equal(process.platform, isMac ? 'darwin' : 'win32', 'run on the actual target OS');
const executable = path.join(bundle, isMac ? 'Contents/MacOS/Fuci' : 'Fuci.exe');
const appRoot = path.join(bundle, isMac ? 'Contents/Resources/app' : 'resources/app');
const report = { result: 'RUNNING', version, commit, platform: process.platform,
  architecture: process.arch, os: os.release(), checks: [], timings: {} };
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const database = path.join(appRoot, 'assets/dictionaries/ecdict.sqlite');
const metadata = require(path.join(appRoot, 'assets/dictionaries/metadata.json'));
const databaseHash = hash(database);
assert.equal(require(path.join(appRoot, 'package.json')).version, version);
assert.equal(require(path.join(appRoot, 'revision.json')).commit, commit);
assert(Number.isSafeInteger(metadata.entries) && metadata.entries > 0);
assert.equal(databaseHash, metadata.databaseSha256);
if (process.env.FUCI_VERIFY_DICTIONARY_SHA) {
  assert.equal(databaseHash, process.env.FUCI_VERIFY_DICTIONARY_SHA, 'dictionary must match the release tag source');
  assert.equal(metadata.entries, Number(process.env.FUCI_VERIFY_DICTIONARY_ENTRIES));
}
report.dictionary = { entries: metadata.entries, sha256: databaseHash };
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fuci-synthetic-profile-'));
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
  route: 'gemini', pair: 'en-zh', geminiApiKey: '', projectId: '', uiLocale: 'zh',
  theme: 'bamboo', panelOpacity: 0.72, openAtLogin: false,
}));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, message, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await pause(25);
  }
  throw new Error(message);
}
function check(name) { report.checks.push(name); console.log(`PASS: ${name}`); }
async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const requests = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const request = requests.get(message.id);
    if (!request) return;
    requests.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { requests.delete(id); reject(new Error(`Debugger timed out: ${method}`)); }, 25000);
    requests.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    send,
    async evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    },
    close() { socket.close(); for (const r of requests.values()) clearTimeout(r.timer); },
  };
}

async function launch(inspect) {
  const rendererPort = await freePort();
  const mainPort = await freePort();
  const env = { ...process.env, NODE_ENV: 'test', FUCI_TEST_DATA: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const child = spawn(executable, [`--remote-debugging-port=${rendererPort}`,
    `--inspect=127.0.0.1:${mainPort}`, '--host-resolver-rules=MAP * ~NOTFOUND'],
  { env, cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false;
  let launchError;
  let stderr = '';
  child.on('error', error => { launchError = error; });
  child.on('exit', () => { exited = true; });
  child.stdout.on('data', () => {});
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-18000); });
  let renderer;
  let main;
  try {
    let rendererTarget;
    let mainTarget;
    await until(async () => {
      if (launchError) throw launchError;
      assert(!exited, `Executable exited before its window was ready: ${stderr}`);
      try {
        rendererTarget = (await (await fetch(`http://127.0.0.1:${rendererPort}/json/list`)).json())
          .find(item => item.type === 'page' && item.url.includes('src/renderer/index.html'));
        mainTarget = (await (await fetch(`http://127.0.0.1:${mainPort}/json/list`)).json())[0];
        return rendererTarget && mainTarget;
      } catch { return false; }
    }, 'Actual packaged executable did not create its window', 25000);
    assert.equal(rendererTarget.url, pathToFileURL(path.join(appRoot, 'src/renderer/index.html')).href);
    renderer = await connect(rendererTarget.webSocketDebuggerUrl);
    main = await connect(mainTarget.webSocketDebuggerUrl);
    await until(() => renderer.evaluate('Boolean(window.fuci && typeof state !== "undefined" && state.bootstrap)'), 'Preload/bootstrap not ready');
    const runtime = await main.evaluate(`({platform: process.platform, arch: process.arch,
      versions: process.versions, appPath: process.mainModule.require('electron').app.getAppPath()})`);
    assert.equal(runtime.platform, process.platform);
    assert.equal(runtime.arch, process.arch);
    assert.equal(path.resolve(runtime.appPath), appRoot);
    report.runtime = runtime;
    await inspect(renderer, main);
    await renderer.evaluate('setTimeout(() => window.fuci.quit(), 50); true');
    // Node waits for an attached main-process inspector before exiting.
    main.close(); main = null;
    renderer.close(); renderer = null;
    await until(() => exited, 'Executable did not quit normally');
  } catch (error) {
    fs.writeFileSync(path.join(output, 'app-stderr.txt'), stderr);
    try {
      const shot = await renderer?.send('Page.captureScreenshot', { format: 'png' });
      if (shot) fs.writeFileSync(path.join(output, 'failure.png'), Buffer.from(shot.data, 'base64'));
    } catch {}
    throw error;
  } finally {
    renderer?.close(); main?.close();
    if (!exited) { child.kill(); await until(() => exited, 'Test process failed to exit').catch(() => {}); }
  }
}

(async () => {
  try {
    await launch(async (renderer, main) => {
      const ui = expression => renderer.evaluate(expression);
      const boot = await ui('window.fuci.bootstrap()');
      assert.equal(boot.version, version);
      assert.equal(await ui('state.mode'), 'idle');
      check('released executable, packaged renderer/preload and clean profile start without an account');
      const db = await main.evaluate(`(() => {
        const { DatabaseSync } = process.mainModule.require('node:sqlite');
        const db = new DatabaseSync(${JSON.stringify(database)}, {readOnly:true});
        try { return {count:db.prepare('SELECT count(*) AS n FROM entries').get().n,
          integrity:db.prepare('PRAGMA quick_check').get().quick_check}; } finally { db.close(); }
      })()`);
      assert.equal(db.count, metadata.entries); assert.equal(db.integrity, 'ok');
      check(`bundled Electron node:sqlite opens all ${metadata.entries} entries read-only and passes quick_check`);
      await main.evaluate(`globalThis.__probeCalls = 0;
        process.mainModule.require('./http').setFetchImplementation(async () => {
          globalThis.__probeCalls++; throw new Error('Controlled offline verification');
        }); true`);
      const calls = () => main.evaluate('globalThis.__probeCalls');
      async function search(word, typed = false) {
        await ui(`input.value=${JSON.stringify(word)}; ${typed
          ? 'input.dispatchEvent(new Event("input",{bubbles:true}))'
          : 'search.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}))'};`);
        await until(() => ui(`state.result?.query===${JSON.stringify(word)} && state.mode==='result'`), `No result for ${word}`);
        return ui('state.result');
      }
      async function screenshot(name) {
        const shot = await renderer.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(output, name + '.png'), Buffer.from(shot.data, 'base64'));
      }
      const started = Date.now();
      for (const [word, gloss, groups] of [['bank','银行',1], ['utility','公用事业',3],
        ['run','运行',5], ['light','照亮',5], ['set','设置',5], ['charge','电荷',3]]) {
        const result = await search(word);
        assert.equal(result.translationEngine, 'offline');
        assert(result.dictionary.entries.length >= groups, `${word}: full groups`);
        assert(result.dictionary.entries.flatMap(entry => entry.senses).some(sense => sense.glossZh.includes(gloss)), word);
      }
      report.timings.sixOfflineLookupsMs = Date.now() - started;
      assert.equal(await calls(), 0);
      await search('run');
      await ui('document.querySelector("details[data-disclosure=more] > summary").click()');
      assert((await ui('document.querySelectorAll(".sense").length')) >= 6, 'render every run definition group');
      assert(await ui('[...document.querySelectorAll(".sense")].every(el=>el.getBoundingClientRect().height>0)'));
      await screenshot('full-offline-run');
      check('six polysemous words retain all definition groups; expanded meanings are visible with zero cloud calls');
      for (const [a,b,ga,gb] of [['chile','Chile','辣椒','智利'], ['us','US','我们','美国'],
        ['may','May','可能','五月'], ['turkey','Turkey','火鸡','土耳其']]) {
        for (const word of [a,b,a,b]) {
          const result = await search(word);
          assert.equal(result.dictionary.headword, word);
          assert(result.translation.includes(word === a ? ga : gb), word);
        }
      }
      await screenshot('case-sensitive-Turkey');
      check('Chile/chile, US/us, May/may and Turkey/turkey remain distinct in alternating queries');
      const saved = await ui(`window.fuci.saveSettings({...state.bootstrap.settings,
        geminiApiKey:'test-placeholder',uiLocale:'zh'})`);
      assert(saved.ok, saved.message);
      await ui(`state.bootstrap.settings=${JSON.stringify(saved.settings)}; paintChrome()`);
      for (const [typo,expected] of [['deciphor','decipher'], ['akknowleage','acknowledge'],
        ['utilty','utility'], ['enviroment','environment'], ['deciphre','decipher'],
        ['deciphxx','decipher'], ['aknowleage','acknowledge'], ['utuloty','utility'],
        ['ackonwledhe','acknowledge'], ['Chlie','Chile'], ['chlie','chile']]) {
        const before = await calls();
        const start = Date.now();
        const result = await search(typo, true);
        report.timings[typo + 'Ms'] = Date.now() - start;
        assert.equal(result.kind, 'spelling', typo);
        assert.equal(result.suggestions[0].word, expected, typo);
        assert.equal(await ui('input.value'), typo);
        await pause(400);
        assert.equal(await calls(), before, 'typing typo must not query cloud');
        if (typo === 'akknowleage') await screenshot('local-spelling-akknowleage');
        await ui(`document.querySelector('[data-spelling="${expected}"]').click()`);
        await until(() => ui(`state.result?.query===${JSON.stringify(expected)} && state.result.translationEngine==='offline'`), 'Suggestion did not open offline');
        await pause(400);
        assert.equal(await calls(), before, 'suggestion click must not query cloud');
        assert.equal(await ui('input.value'), expected);
      }
      check('11 misspellings suggest the correct word; typing and clicking suggestions make zero cloud calls even with API configured');
      for (const word of ['utility','Chile','chile','US','us']) {
        assert.equal((await ui(`window.fuci.lookupLocal({text:${JSON.stringify(word)}})`)).kind, 'word');
      }
      check('known words and case-sensitive entries are not incorrectly flagged as spelling mistakes');
      for (const language of ['en','ja','zh']) {
        const saved = await ui(`window.fuci.saveSettings({...state.bootstrap.settings,uiLocale:${JSON.stringify(language)}})`);
        assert(saved.ok);
        await ui(`state.bootstrap.settings=${JSON.stringify(saved.settings)}; state.locale=${JSON.stringify(language)}; paintChrome()`);
        await search('deciphor');
        assert(await ui('Boolean(document.querySelector("[data-spelling=decipher]"))'));
        await screenshot('spelling-' + language);
        const before = await calls();
        await ui('document.querySelector("[data-spelling=decipher]").click()');
        await until(() => ui('state.result?.query==="decipher" && state.result.translationEngine==="offline"'), 'Localized suggestion did not open offline');
        await pause(400);
        assert.equal(await calls(), before, 'localized suggestion must not query cloud');
      }
      check('spelling suggestions render and remain clickable in Chinese, English and Japanese');
      const beforeFailure = await calls();
      await search('utility', true);
      await until(async () => await calls() > beforeFailure, 'Configured AI request was not attempted');
      await until(() => ui('!state.result.enhancementPending'), 'Offline result did not survive network rejection');
      assert.equal(await ui('state.result.translationEngine'), 'offline');
      assert((await ui('document.getElementById("board-body").textContent')).includes('公用事业'));
      check('a rejected cloud request preserves utility and all local definitions');
      await main.evaluate(`process.mainModule.require('./lookup-cache').clear();
        process.mainModule.require('./http').setFetchImplementation(() => {
          globalThis.__probeCalls++; return new Promise(()=>{});
        }); true`);
      const timeoutStart = Date.now();
      await search('bank');
      await until(() => ui('Boolean(state.result.enhancementNote) && !state.result.enhancementPending'), 'Cloud deadline did not preserve offline card', 20000);
      const deadlineMs = Date.now() - timeoutStart;
      assert(deadlineMs >= 11500 && deadlineMs < 20000);
      report.timings.cloudDeadlineMs = deadlineMs;
      assert.equal(await ui('state.result.translationEngine'), 'offline');
      assert((await ui('document.getElementById("board-body").textContent')).includes('银行'));
      check('actual 12-second cloud deadline preserves offline card during a stalled request');
      await search('utility');
      await search('deciphor', true);
      await pause(450);
      assert.equal(await ui('state.result.kind'), 'spelling');
      assert.equal(await ui('state.result.query'), 'deciphor');
      check('switching from a pending cloud lookup to a typo leaves the spelling suggestion current');
    });
    await launch(async renderer => {
      const boot = await renderer.evaluate('window.fuci.bootstrap()');
      assert.equal(boot.settings.uiLocale, 'zh');
      assert.equal(boot.settings.theme, 'bamboo');
      assert.equal(boot.settings.panelOpacity, 0.72);
      const result = await renderer.evaluate('window.fuci.lookupLocal({text:"akknowleage"})');
      assert.equal(result.suggestions[0].word, 'acknowledge');
      check('released executable restarts with retained synthetic preferences and working spelling suggestions');
    });
    assert.equal(hash(database), databaseHash);
    check('dictionary SHA-256 remains unchanged after lookup, suggestions and restart');
    report.result = 'PASS';
  } catch (error) {
    report.result = 'FAIL'; report.error = error.stack; process.exitCode = 1;
    console.error(error);
  } finally {
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `Result: **${report.result}** (${report.checks.length} check groups, ${report.platform}/${report.architecture})\n\n`);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    console.log(JSON.stringify(report, null, 2));
  }
})();
