'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { lookupOffline, suggestOffline, createOfflineDictionary } = require('../src/main/offline-dictionary');

test('bundled dictionary matches its manifest, contains the full import and is readable', () => {
  const dir = path.join(__dirname, '../assets/dictionaries');
  const metadata = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8'));
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'ecdict.sqlite'))).digest('hex'), metadata.databaseSha256);
  const db = new DatabaseSync(path.join(dir, 'ecdict.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM entries').get().n, metadata.entries);
    assert(metadata.entries > 770000);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally { db.close(); }
  assert.match(fs.readFileSync(path.join(dir, 'ECDICT-LICENSE.txt'), 'utf8'), /MIT License/);
});

test('ordinary words and proper names remain distinct in both query orders', () => {
  for (const [a, b, glossA, glossB] of [
    ['chile', 'Chile', '辣椒', '智利'], ['us', 'US', '我们', '美国'],
    ['may', 'May', '可能', '五月'], ['turkey', 'Turkey', '火鸡', '土耳其'],
  ]) {
    for (const words of [[a, b], [b, a], [a, b, a]]) {
      for (const word of words) {
        const dictionary = lookupOffline(word);
        assert.equal(dictionary.headword, word);
        assert.match(dictionary.entries[0].senses[0].glossZh, new RegExp(word === a ? glossA : glossB));
        assert(dictionary.relatedWords.some(item => item.word === (word === a ? b : a)));
      }
    }
  }
});

test('offline import retains every source meaning and keeps English definitions separate', () => {
  const run = lookupOffline('run');
  assert(run.entries.length > 2);
  const glosses = run.entries.flatMap(entry => entry.senses.map(sense => sense.glossZh)).join('\n');
  for (const gloss of ['奔跑', '管理', '经营', '熔化', '过去式', '运行']) assert(glosses.includes(gloss));
  assert(run.definitionText.includes('baseball'));
  assert(run.entries.every(entry => entry.senses.every(sense => sense.glossMono === '')));
  assert(run.inflections.some(form => form.form === 'ran'));
  assert(lookupOffline('bank').entries[0].senses[0].glossZh.includes('银行'));
  assert.equal(lookupOffline('fuci-nonexistent-word-9284'), null);
  assert.equal(lookupOffline(''), null);
  assert.equal(lookupOffline('toString'), null);
});

test('a missing optional database does not crash lookup', () => {
  const dictionary = createOfflineDictionary(path.join(__dirname, 'no-such-dictionary.sqlite'));
  try { assert.equal(dictionary.lookup('bank'), null); } finally { dictionary.close(); }
});

test('local spelling suggestions handle substitutions, missing letters and adjacent swaps', () => {
  for (const [query, expected] of [['deciphor', 'decipher'], ['utilty', 'utility'], ['enviroment', 'environment'], ['deciphre', 'decipher'], ['deciphxx', 'decipher'], ['akknowleage', 'acknowledge'], ['aknowleage', 'acknowledge'], ['utuloty', 'utility'], ['ackonwledhe', 'acknowledge']]) {
    const choices = suggestOffline(query);
    assert.equal(choices[0]?.word, expected, query);
    assert(choices.length <= 3);
    for (const choice of choices) assert(lookupOffline(choice.word), 'every suggestion must be readable offline');
  }
  const first = suggestOffline('deciphor');
  first[0].word = 'mutated';
  assert.equal(suggestOffline('deciphor')[0].word, 'decipher', 'caller mutations cannot poison the suggestion cache');
});

test('suggestions do not replace known words, mix proper names, or process sentences and oversized input', () => {
  for (const query of ['utility', 'Chile', 'chile', 'US', 'us', '', 'ab', 'two words', '查词', 'x'.repeat(33), 'https://example.com', 'zzzzzzzz']) {
    assert.deepEqual(suggestOffline(query), [], query);
  }
  assert.equal(suggestOffline('Chlie')[0].word, 'Chile');
  assert.equal(suggestOffline('chlie')[0].word, 'chile');
});
