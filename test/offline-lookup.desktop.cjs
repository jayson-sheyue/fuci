'use strict';

// Actual Electron window + preload + IPC, with an isolated profile and controlled
// cloud responses. No real account, token, paid API, or installed app is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(require('electron'), [__filename], { stdio: 'inherit', env, timeout: 60000 });
  process.exit(0);
}

const { app, BrowserWindow, net } = require('electron');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuci-offline-ui-'));
const root = process.env.FUCI_APP_ROOT || path.resolve(__dirname, '..');
process.env.NODE_ENV = 'test';
process.env.FUCI_TEST_DATA = dir;
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ pair: 'en-zh', route: 'gemini', projectId: '', geminiApiKey: '', uiLocale: 'zh' }));
net.fetch = async () => { throw new Error('Controlled offline desktop verification'); };
app.setLoginItemSettings = () => {}; // Startup registration is outside this test; leave OS preferences alone.
require(path.join(root, 'src/main/index.js'));
const { setFetchImplementation } = require(path.join(root, 'src/main/http.js'));
const cache = require(path.join(root, 'src/main/lookup-cache.js'));
let win;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ui = script => win.webContents.executeJavaScript(script);

async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error('Desktop condition timed out');
}

async function search(word) {
  await ui(`input.value = ${JSON.stringify(word)}; search.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));`);
  await until(() => ui(`state.result?.query === ${JSON.stringify(word)} && state.mode === 'result'`));
}

function response(word, lemma = '') {
  return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({
    headword: word, lemma, phonetic: '/test/', entries: [{ pos: 'n.', posZh: '名词', senses: [
      { glossZh: '可控 AI 补充', glossMono: 'An additional explanation.', examples: [] },
    ] }],
  }) }] } }] }) };
}

async function save(patch) {
  const saved = await ui(`window.fuci.saveSettings({ ...state.bootstrap.settings, ${Object.entries(patch).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(', ')} })`);
  assert(saved.ok, saved.message);
  await ui(`state.bootstrap.settings = ${JSON.stringify(saved.settings)}; state.locale = ${JSON.stringify(saved.settings.uiLocale)}; paintChrome();`);
}

(async () => {
  try {
    await app.whenReady();
    await until(async () => {
      win = BrowserWindow.getAllWindows()[0];
      return win && !win.webContents.isLoading() && await ui('Boolean(state.bootstrap)');
    });
    assert.equal(await ui('state.mode'), 'idle', 'no cloud-account wall at first launch');
    let networkCalls = 0;
    setFetchImplementation(() => { networkCalls++; throw new Error('Offline'); });
    const firstStart = Date.now();
    await search('bank');
    const firstLookupMs = Date.now() - firstStart;
    assert((await ui('document.querySelector(".translation").textContent')).includes('银行'));
    assert.equal(networkCalls, 0);

    await search('chile');
    assert((await ui('document.querySelector(".translation").textContent')).includes('辣椒'));
    await ui('document.querySelector("[data-lookup=Chile]").click()');
    await until(() => ui('state.result?.query === "Chile"'));
    assert((await ui('document.querySelector(".translation").textContent')).includes('智利'));
    await search('run');
    assert(await ui('Boolean(document.querySelector("details[data-disclosure=more]"))'));
    await ui('document.querySelector("details[data-disclosure=more] > summary").click()');
    assert(await ui('document.querySelector("details[data-disclosure=more]").open'));
    assert(await ui('[...document.querySelectorAll(".sense")].every(el => el.getBoundingClientRect().height > 0)'));

    // A real delayed lookup: interacting with the offline card must survive AI arrival.
    await save({ geminiApiKey: 'test-placeholder', model: 'test-model', route: 'gemini' });
    let release;
    let typedCloudCalls = 0;
    setFetchImplementation(() => { typedCloudCalls++; return new Promise(resolve => { release = resolve; }); });
    await ui(`globalThis.typedOfflineRenderMs = null;
      const started = performance.now();
      const observer = new MutationObserver(() => {
        if (document.querySelector('.head')?.textContent === 'utility' && state.mode === 'result') {
          globalThis.typedOfflineRenderMs = performance.now() - started;
          observer.disconnect();
        }
      });
      observer.observe(document.getElementById('board-body'), { childList: true, subtree: true });
      input.value = "utility"; input.dispatchEvent(new Event("input", { bubbles: true }));`);
    await until(() => ui('state.result?.query === "utility" && state.mode === "result"'), 280);
    const typedOfflineMs = await ui('globalThis.typedOfflineRenderMs');
    assert.equal(typedCloudCalls, 0, 'local data renders before the 320ms cloud debounce');
    assert((await ui('document.querySelector(".lookup-source").textContent')).includes('3 个释义分组'));
    assert((await ui('document.querySelector(".summary-label").textContent')).includes('摘要'));
    assert((await ui('document.getElementById("board-body").textContent')).includes('公用事业'));
    assert((await ui('document.getElementById("board-body").textContent')).includes('实用程序'));
    await ui('globalThis.typedHead = document.querySelector(".head");');
    await until(() => Boolean(release));
    assert(await ui('document.querySelector(".head") === typedHead'), 'cloud debounce must not clear the local card');
    release(response('utility'));
    await until(() => ui('Boolean(state.result?.aiDictionary) && !state.result.enhancementPending'));
    assert(await ui('document.querySelector(".head") === typedHead'));

    // Editing input invalidates a pending result before the next cloud request starts.
    cache.clear();
    const typedPending = new Map();
    setFetchImplementation((_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      return new Promise(resolve => typedPending.set(JSON.parse(prompt.match(/输入：([^\n]+)/)[1]), resolve));
    });
    await search('utility'); await until(() => typedPending.has('utility'));
    await ui('input.value = "decipher"; input.dispatchEvent(new Event("input", { bubbles: true }));');
    await until(() => ui('state.result?.query === "decipher"'), 280);
    typedPending.get('utility')(response('utility'));
    await sleep(30);
    assert.equal(await ui('state.result.query'), 'decipher');
    assert.equal(await ui('Boolean(state.result.aiDictionary)'), false);
    await ui('document.getElementById("clear").click()');

    let clearedCloudCalls = 0;
    setFetchImplementation(() => { clearedCloudCalls++; return response('utility'); });
    await ui('input.value = "utility"; input.dispatchEvent(new Event("input", { bubbles: true }));');
    await until(() => ui('state.result?.query === "utility" && state.mode === "result"'), 280);
    await ui('document.getElementById("clear").click()');
    await sleep(360);
    assert.equal(clearedCloudCalls, 0, 'clear must cancel the pending cloud debounce too');
    assert.equal(await ui('state.mode'), 'idle');

    // Suggestions and their selected offline entry must not send even one cloud request.
    let missRelease;
    let missCalls = 0;
    setFetchImplementation(() => { missCalls++; return new Promise(resolve => { missRelease = resolve; }); });
    await ui('input.value = "deciphor"; input.dispatchEvent(new Event("input", { bubbles: true }));');
    await until(() => ui('state.result?.kind === "spelling" && state.result.query === "deciphor"'));
    assert((await ui('document.getElementById("board-body").textContent')).includes('你是不是想查'));
    assert.equal(await ui('input.value'), 'deciphor', 'suggestions never silently change the original input');
    await ui('globalThis.keptSuggestion = document.querySelector("[data-spelling=decipher]"); keptSuggestion.focus();');
    await sleep(360);
    assert.equal(missCalls, 0);
    assert(await ui('document.querySelector("[data-spelling=decipher]") === keptSuggestion && document.activeElement === keptSuggestion'));
    await ui('document.getElementById("gear").click()');
    assert.equal(await ui('state.mode'), 'settings');
    await ui('document.getElementById("close-settings").click()');
    await until(() => ui('state.mode === "result" && state.result?.kind === "spelling"'));
    await ui('document.querySelector("[data-spelling=decipher]").click()');
    await until(() => ui('state.result?.query === "decipher" && state.result.kind === "word"'));
    await sleep(360);
    assert.equal(missCalls, 0, 'selecting a spelling suggestion only queries the offline dictionary');
    assert.equal(await ui('input.value'), 'decipher');
    assert.equal(await ui('state.result.translationEngine'), 'offline');

    // Only the explicit original-spelling button may start a cloud query.
    await search('deciphor');
    await ui('document.querySelector("[data-search-original]").click()');
    await until(() => Boolean(missRelease));
    assert.equal(missCalls, 1);
    assert((await ui('document.getElementById("board-body").textContent')).includes('未命中离线词库'));
    missRelease(response('decipher'));
    await until(() => ui('state.result?.query === "deciphor" && state.result.kind === "word"'));
    assert((await ui('document.querySelector(".lookup-source").textContent')).includes('未命中离线词库'));

    // Two errors, including the first two letters: reproduce the reported screenshot.
    let prefixCalls = 0;
    let prefixRelease;
    setFetchImplementation(() => { prefixCalls++; return new Promise(resolve => { prefixRelease = resolve; }); });
    await search('akknowleage');
    assert.equal(await ui('state.result.kind'), 'spelling');
    assert(await ui('Boolean(document.querySelector("[data-spelling=acknowledge]"))'));
    await sleep(360);
    assert.equal(prefixCalls, 0);
    await ui('document.querySelector("[data-spelling=acknowledge]").click()');
    await until(() => ui('state.result?.query === "acknowledge" && state.result.translationEngine === "offline"'));
    await sleep(360);
    assert.equal(prefixCalls, 0);

    // A cloud-returned lemma must become a conspicuous, clickable offline hint too.
    await search('akknowleage');
    await ui('document.querySelector("[data-search-original]").click()');
    await until(() => Boolean(prefixRelease));
    prefixRelease(response('akknowleage', 'acknowledge'));
    await until(() => ui('Boolean(document.querySelector(".spelling-recovery"))'));
    assert((await ui('document.querySelector(".spelling-recovery").textContent')).includes('acknowledge'));
    await ui('document.querySelector(".spelling-recovery [data-spelling=acknowledge]").click()');
    await until(() => ui('state.result?.query === "acknowledge" && state.result.translationEngine === "offline"'));
    assert.equal(prefixCalls, 1, 'the hint click itself must not trigger another cloud call');

    release = null;
    setFetchImplementation(() => new Promise(resolve => { release = resolve; }));
    await search('run');
    await until(() => Boolean(release));
    await ui('document.querySelector("details[data-disclosure=more] > summary").click(); globalThis.keptHead = document.querySelector(".head"); globalThis.keptSpeaker = document.querySelector(".speak"); document.getElementById("board-body").scrollTop = 35;');
    release(response('run'));
    await until(() => ui('Boolean(state.result?.aiDictionary) && !state.result.enhancementPending'));
    assert(await ui('document.querySelector(".head") === keptHead && document.querySelector(".speak") === keptSpeaker'));
    assert(await ui('document.querySelector("details[data-disclosure=more]").open'));
    assert(await ui('document.getElementById("board-body").scrollTop >= 30'));
    await ui('document.querySelector(".ai-supplement > summary").click()');
    assert(await ui('document.querySelector(".ai-supplement").open'));
    assert((await ui('document.querySelector(".ai-supplement").textContent')).includes('可控 AI 补充'));

    // Pending cloud work must not close a settings page that the user opened.
    release = null;
    await search('bank');
    await until(() => Boolean(release));
    await ui('document.getElementById("gear").click()');
    assert.equal(await ui('state.mode'), 'settings');
    release(response('bank'));
    await until(() => ui('Boolean(state.result?.aiDictionary)'));
    assert.equal(await ui('state.mode'), 'settings');
    await ui('document.getElementById("close-settings").click()');
    await until(() => ui('state.mode === "result"'));

    // Actual IPC uses the production 12-second deadline (not a shortened test option).
    cache.clear(); release = null;
    const timeoutStart = Date.now();
    await search('bank');
    await until(() => ui('Boolean(state.result?.enhancementNote) && !state.result.enhancementPending'), 14000);
    const deadlineMs = Date.now() - timeoutStart;
    assert(deadlineMs >= 11500 && deadlineMs < 14000);
    assert((await ui('state.result.enhancementNote')).includes('超时'));
    assert((await ui('document.querySelector(".translation").textContent')).includes('银行'));
    release(response('bank'));
    await sleep(50);
    assert.equal(await ui('Boolean(state.result?.aiDictionary)'), false);

    // Replace A by B, then deliberately return A late through the real IPC job guard.
    const pending = new Map();
    setFetchImplementation((_url, options) => {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      const word = JSON.parse(prompt.match(/输入：([^\n]+)/)[1]);
      return new Promise(resolve => pending.set(word, resolve));
    });
    await search('chile'); await until(() => pending.has('chile'));
    await search('Chile'); await until(() => pending.has('Chile'));
    pending.get('Chile')(response('Chile'));
    await until(() => ui('state.result?.query === "Chile" && Boolean(state.result.aiDictionary)'));
    pending.get('chile')(response('chile'));
    await sleep(50);
    assert.equal(await ui('state.result.query'), 'Chile');
    assert((await ui('state.result.translation')).includes('智利'));
    assert.equal(cache.read({ ...JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')), engine: 'gemini' }, 'word', 'en', 'chile'), null);

    await search('bank'); await until(() => pending.has('bank'));
    await ui('document.getElementById("clear").click()');
    assert.equal(await ui('state.mode'), 'idle');
    pending.get('bank')(response('bank'));
    await sleep(50);
    assert.equal(await ui('state.mode'), 'idle');
    assert(await ui('document.getElementById("board").hidden'));

    // Real screenshots of the same offline flow in each supported UI language.
    for (const locale of ['zh', 'en', 'ja']) {
      await save({ geminiApiKey: '', projectId: '', route: 'gemini', uiLocale: locale });
      await search('run');
      await until(() => ui('!state.result.enhancementPending'));
      const sourceLabel = { zh: '离线词典', en: 'Offline', ja: 'オフライン' }[locale];
      await until(() => ui(`document.querySelector('.lookup-source')?.textContent.includes(${JSON.stringify(sourceLabel)})`));
      const summaryLabel = { zh: '词义摘要', en: 'Meaning summary', ja: '意味の要約' }[locale];
      assert((await ui('document.querySelector(".summary-label").textContent')).includes(summaryLabel));
      const target = locale === 'zh' ? path.join(root, 'docs/offline-lookup.png') : path.join(root, `docs/${locale}/offline-lookup.png`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await sleep(150);
      fs.writeFileSync(target, (await win.capturePage()).toPNG());
      assert(await ui('document.getElementById("board-body").scrollWidth <= document.getElementById("board-body").clientWidth + 1'));
      await search('deciphor');
      await until(() => ui('state.result?.kind === "spelling"'));
      const question = { zh: '你是不是想查', en: 'Did you mean', ja: 'こちらの単語ですか' }[locale];
      assert((await ui('document.querySelector(".spelling-question").textContent')).includes(question));
      const spellingTarget = locale === 'zh' ? path.join(root, 'docs/spelling-suggestions.png') : path.join(root, `docs/${locale}/spelling-suggestions.png`);
      await sleep(150);
      fs.writeFileSync(spellingTarget, (await win.capturePage()).toPNG());
      assert(await ui('document.getElementById("board-body").scrollWidth <= document.getElementById("board-body").clientWidth + 1'));
      if (process.env.FUCI_CAPTURE_DEMO === '1') {
        await ui('document.querySelector("[data-spelling=decipher]").click()');
        await until(() => ui('state.result?.query === "decipher" && state.result.translationEngine === "offline"'));
        await sleep(150);
        const selected = path.join(root, `dist/verification/${locale}-spelling-selected.png`);
        fs.mkdirSync(path.dirname(selected), { recursive: true });
        fs.writeFileSync(selected, (await win.capturePage()).toPNG());
        const gif = locale === 'zh' ? path.join(root, 'docs/offline-spelling.gif') : path.join(root, `docs/${locale}/offline-spelling.gif`);
        execFileSync('python3', [path.join(root, 'scripts/encode-demo-gif.py'), spellingTarget, selected, gif]);
      }
    }
    console.log(JSON.stringify({ result: 'PASS', firstOfflineWindowLookupMs: firstLookupMs, typedOfflineMs, actualIpcDeadlineMs: deadlineMs,
      checked: ['no-account startup', 'offline search', 'case-related link', 'all senses disclosure', 'typing before cloud debounce', 'source and summary labels', 'local spelling suggestions and zero-network selection', 'akknowleage two-error prefix correction', 'cloud lemma spelling hint', 'explicit original spelling cloud action', 'suggestion focus and settings restoration', 'utility/deciphor/decipher', 'edit invalidates old response', 'AI details disclosure', 'stable offline DOM/scroll', 'settings during AI', '12s deadline', 'late-response replacement', 'clear during AI', 'three UI locales'],
      platform: `${process.platform}-${process.arch}`, node: process.versions.node, electron: process.versions.electron }));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  }
})();
