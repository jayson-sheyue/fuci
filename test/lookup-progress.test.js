'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { lookup, lookupLocal } = require('../src/main/gcp');
const cache = require('../src/main/lookup-cache');
const { setFetchImplementation } = require('../src/main/http');
const { configureSession } = require('../src/main/oauth');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const keySettings = { route: 'gemini', engine: 'gemini', pair: 'en-zh', target: 'zh-CN', geminiApiKey: 'test-placeholder', model: 'test-model' };
const wordResponse = (headword, gloss = '模型补充') => ({ ok: true, json: async () => ({
  candidates: [{ content: { parts: [{ text: JSON.stringify({ headword, entries: [
    { pos: 'n.', posZh: '名词', senses: [{ glossZh: gloss, glossMono: 'An explanation.', examples: [] }] },
  ] }) }] } }],
}) });
const settle = () => new Promise(resolve => setImmediate(resolve));

test.beforeEach(() => { cache.configure(''); cache.clear(); });
test.afterEach(() => { setFetchImplementation((url, options) => fetch(url, options)); cache.clear(); });

test('utility has stable offline source groups; deciphor is an offline miss, decipher is a hit', async () => {
  let calls = 0;
  setFetchImplementation(() => { calls++; return wordResponse('utility'); });
  assert.equal(lookupLocal('deciphor', keySettings).kind, 'spelling');
  assert.equal(lookupLocal('decipher', {}).dictionary.headword, 'decipher');
  assert.equal(calls, 0, 'the immediate local endpoint must not call any cloud service');
  const local = lookupLocal('utility', keySettings);
  assert.equal(local.dictionary.entries.length, 3);
  const words = local.dictionary.entries.flatMap(entry => entry.senses.map(sense => sense.glossZh)).join(' ');
  assert(words.includes('公用事业') && words.includes('实用程序'));
  for (let i = 0; i < 3; i++) {
    const result = await lookup('utility', keySettings);
    assert.deepEqual(result.dictionary, local.dictionary);
  }
  assert.equal(calls, 1, 'repeated queries reuse the cloud cache without changing offline meanings');
  const miss = await lookup('deciphor', keySettings, { forceCloud: true });
  assert.equal(miss.offlineMiss, true);
});

test('spelling suggestions avoid cloud requests even with a saved key or an old AI cache', async () => {
  let calls = 0;
  setFetchImplementation(() => { calls++; throw new Error('Network must stay unused'); });
  cache.put(keySettings, 'word', 'en', 'deciphor', { kind: 'word', dictionary: { headword: 'old AI' } });
  for (const settings of [keySettings, { pair: 'en-zh' }]) {
    const result = await lookup('deciphor', settings);
    assert.equal(result.kind, 'spelling');
    assert.equal(result.suggestions[0].word, 'decipher');
    assert.equal(result.query, 'deciphor');
  }
  assert.equal(calls, 0);
});

test('two errors including the word prefix still produce a local suggestion without cloud access', async () => {
  setFetchImplementation(() => { throw new Error('No cloud calls allowed'); });
  const result = await lookup('akknowleage', keySettings);
  assert.equal(result.kind, 'spelling');
  assert.equal(result.suggestions[0].word, 'acknowledge');
});

test('a cloud-suggested lemma in a cached result receives an explicit offline spelling link', async () => {
  setFetchImplementation(() => { throw new Error('The cached result needs no cloud call'); });
  cache.put(keySettings, 'word', 'en', 'akknowleage', {
    kind: 'word', query: 'akknowleage', translation: '承认',
    dictionary: { headword: 'akknowleage', lemma: 'acknowledge', entries: [{ senses: [{ glossZh: '承认' }] }] },
  });
  const result = await lookup('akknowleage', keySettings, { forceCloud: true });
  assert.equal(result.spellingHints[0].word, 'acknowledge');
});

test('offline lookup works without credentials and never calls a network service', async () => {
  setFetchImplementation(() => { throw new Error('No network allowed'); });
  for (const query of ['bank', 'run', 'chile', 'Chile']) {
    const result = await lookup(query, { pair: 'en-zh' });
    assert.equal(result.kind, 'word');
    assert.equal(result.translationEngine, 'offline');
    assert(result.dictionary.entries.length);
    assert.match(result.enhancementNote, /离线/);
  }
  const notCovered = await lookup('bank', { pair: 'en-ja' });
  assert.equal(notCovered.kind, 'setup');
  const traditional = await lookup('bank', { pair: 'en-zh', target: 'zh-TW' });
  assert.match(traditional.scriptNote, /简体/);
});

test('offline meanings publish before the cloud starts and remain alongside AI details', async () => {
  let release;
  let calls = 0;
  const progress = [];
  setFetchImplementation((_url, options) => {
    calls++;
    assert.equal(progress.length, 1, 'offline definitions precede the first network call');
    assert.equal(progress[0].dictionary.headword, 'bank');
    assert(JSON.parse(options.body).generationConfig.responseSchema);
    return new Promise(resolve => { release = resolve; });
  });
  const pending = lookup('bank', keySettings, { onProgress: result => progress.push(structuredClone(result)) });
  assert.equal(progress[0].enhancementPending, true);
  release(wordResponse('bank', '银行业务的解释'));
  const final = await pending;
  assert.equal(calls, 1, 'word lookup must not spawn pronunciation requests');
  assert.deepEqual(final.dictionary, progress[0].dictionary);
  assert(final.translation.includes('银行'));
  assert.equal(final.aiDictionary.entries[0].senses[0].glossZh, '银行业务的解释');
  assert.equal(final.enhancementPending, false);
  await lookup('bank', keySettings);
  assert.equal(calls, 1, 'a repeated successful lookup reuses the exact-case AI cache');
});

test('cloud-only entries preserve all returned parts of speech and senses without waiting for readings', async () => {
  let calls = 0;
  setFetchImplementation(() => {
    calls++;
    if (calls > 1) return new Promise(() => {}); // Old pronunciation fan-out would block here.
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      headword: 'testword', entries: Array.from({ length: 3 }, (_, i) => ({ pos: `pos${i}`,
        senses: Array.from({ length: 5 }, (_, j) => ({ glossZh: `意味${i}-${j}`, glossMono: 'Meaning', examples: [] })),
      })),
    }) }] } }] }) };
  });
  const result = await lookup('testword', { ...keySettings, pair: 'en-ja' }, { timeoutMs: 500 });
  assert.equal(result.kind, 'word');
  assert.equal(result.dictionary.entries.length, 3);
  assert.deepEqual(result.dictionary.entries.map(entry => entry.senses.length), [5, 5, 5]);
  assert.equal(calls, 1);
});

test('an AI deadline preserves offline meanings, aborts the request and ignores a late response', async () => {
  let release;
  let requestSignal;
  const progress = [];
  setFetchImplementation((_url, options) => { requestSignal = options.signal; return new Promise(resolve => { release = resolve; }); });
  const final = await lookup('Chile', keySettings, { timeoutMs: 20, onProgress: result => progress.push(result) });
  assert(final.translation.includes('智利'));
  assert.match(final.enhancementNote, /超时/);
  assert.equal(final.enhancementPending, false);
  assert(requestSignal.aborted);
  release(wordResponse('Chile', '不应覆盖的旧结果'));
  await settle(); await settle();
  assert.equal(progress.length, 1);
  assert.equal(cache.read(keySettings, 'word', 'en', 'Chile'), null);
  setFetchImplementation(() => wordResponse('Chile', '重试成功'));
  const retry = await lookup('Chile', keySettings);
  assert.equal(retry.aiDictionary.entries[0].senses[0].glossZh, '重试成功');
});

test('a network error preserves offline definitions', async () => {
  setFetchImplementation(() => { throw new Error('fetch failed'); });
  const result = await lookup('run', keySettings);
  assert.equal(result.translationEngine, 'offline');
  assert(result.dictionary.entries.length > 2);
  assert.match(result.enhancementNote, /不可用/);
});

test('canceling or replacing a query prevents late progress and cache writes', async () => {
  let release;
  const progress = [];
  setFetchImplementation(() => new Promise(resolve => { release = resolve; }));
  const controller = new AbortController();
  const first = lookup('chile', keySettings, { signal: controller.signal, onProgress: result => progress.push(result) });
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  setFetchImplementation(() => wordResponse('Chile', '国家智利'));
  const second = await lookup('Chile', keySettings);
  release(wordResponse('chile', '旧请求'));
  await settle(); await settle();
  assert.equal(progress.length, 1);
  assert(second.translation.includes('智利'));
  assert.equal(cache.read(keySettings, 'word', 'en', 'chile'), null);
  assert.equal(cache.read(keySettings, 'word', 'en', 'Chile').translation, '国家智利');
});

test('an entirely uncached cloud timeout returns a bounded error', async () => {
  setFetchImplementation(() => new Promise(() => {}));
  const result = await lookup('fuci-nonexistent-word-9284', keySettings, { timeoutMs: 20 });
  assert.equal(result.kind, 'error');
});

async function withGcpSession(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuci-lookup-gcp-'));
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({
    accessToken: 'mock-local-token', expiresAt: Date.now() + 60000, projectId: 'test-project', source: 'gcloud',
  }));
  configureSession(dir);
  try { await run({ route: 'gcp', projectId: 'test-project', pair: 'en-ja' }); }
  finally { configureSession(''); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('a ready GCP dictionary is not blocked by a slow translation service', async () => {
  await withGcpSession(async settings => {
    setFetchImplementation(url => url.includes('translation.googleapis.com')
      ? new Promise(() => {}) : wordResponse('bank', '銀行'));
    const result = await lookup('bank', settings, { timeoutMs: 300 });
    assert.equal(result.dictionary.entries[0].senses[0].glossZh, '銀行');
    assert.equal(result.translation, '銀行');
    assert.equal(result.translationEngine, 'gemini-word');
  });
});

test('a ready GCP translation survives a dictionary timeout', async () => {
  await withGcpSession(async settings => {
    setFetchImplementation(url => url.includes('translation.googleapis.com')
      ? { ok: true, json: async () => ({ translations: [{ translatedText: '銀行' }] }) }
      : new Promise(() => {}));
    const result = await lookup('bank', settings, { timeoutMs: 20 });
    assert.equal(result.translation, '銀行');
    assert.equal(result.dictionaryPending, false);
    assert.match(result.enhancementNote, /超时/);
  });
});

test('sentence translation appears before slow optional pronunciation and survives its timeout', async () => {
  setFetchImplementation((_url, options) => {
    const body = JSON.parse(options.body);
    const prompt = body.contents[0].parts[0].text;
    if (prompt.startsWith('把下面的文本翻译')) return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '你能说慢一点吗？' }] } }] }) };
    return new Promise(() => {});
  });
  const progress = [];
  const result = await lookup('Could you speak a little more slowly?', keySettings,
    { timeoutMs: 20, onProgress: value => progress.push(value) });
  assert.equal(progress[0].kind, 'sentence');
  assert.equal(result.translation, '你能说慢一点吗？');
  assert.match(result.enhancementNote, /超时/);
  assert.equal(cache.read(keySettings, 'sentence', 'en', 'Could you speak a little more slowly?'), null);
});
