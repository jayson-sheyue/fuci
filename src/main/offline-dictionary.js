'use strict';

const path = require('path');
const { inflateSync } = require('zlib');
const { DatabaseSync } = require('node:sqlite');
const overrides = require('../../assets/dictionaries/case-overrides.json');
const { spellingDistance, singleEdits, adjacentSwap, caseShape, commonPrefix } = require('./spelling');

const POS = { 'n.': '名词', 'v.': '动词', 'vt.': '及物动词', 'vi.': '不及物动词',
  'a.': '形容词', 'adj.': '形容词', 'adv.': '副词', 'ad.': '副词', 'pron.': '代词',
  'prep.': '介词', 'conj.': '连词', 'interj.': '感叹词', 'aux.': '助动词', 'num.': '数词' };

function sourceLines(text) {
  return String(text || '').replace(/\\n/g, '\n').split('\n').map(line => line.trim()).filter(Boolean);
}

function toDictionary(word, raw) {
  const entries = [];
  for (const line of sourceLines(raw.translation)) {
    const match = line.match(/^([a-z]+\.)\s+(.*)$/i);
    const pos = match ? match[1] : '—';
    let entry = entries.find(item => item.pos === pos);
    if (!entry) { entry = { pos, posZh: POS[pos] || '释义', senses: [] }; entries.push(entry); }
    entry.senses.push({ glossZh: match ? match[2] : line, glossMono: '', glossReading: '', examples: [] });
  }
  const forms = [];
  const labels = { p: '过去式', d: '过去分词', i: '现在分词', '3': '第三人称单数', s: '复数', r: '比较级', t: '最高级' };
  let lemma = '';
  for (const part of String(raw.exchange || '').split('/')) {
    const [code, form] = part.split(':');
    if (code === '0' && form !== word) lemma = form || '';
    if (labels[code] && form) forms.push({ label: labels[code], form, reading: '' });
  }
  return { headword: word, phonetic: raw.phonetic || '', lemma, entries, inflections: forms,
    monoLabel: '英英', source: 'ECDICT', definitionText: sourceLines(raw.definition).join('\n') };
}

function createOfflineDictionary(dbPath) {
  let db;
  let exact;
  let folded;
  let probe;
  let prefix;
  let unavailable = false;
  const suggestions = new Map();
  function open() {
    if (db) return;
    db = new DatabaseSync(dbPath, { readOnly: true });
    exact = db.prepare('SELECT word, data FROM entries WHERE word = ? COLLATE BINARY');
    folded = db.prepare('SELECT word, data FROM entries WHERE word = ? COLLATE NOCASE ORDER BY word LIMIT 8');
    probe = db.prepare('SELECT word FROM entries WHERE word = ? COLLATE NOCASE LIMIT 8');
    prefix = db.prepare('SELECT word FROM entries WHERE word >= ? COLLATE NOCASE AND word < ? COLLATE NOCASE AND length(word) BETWEEN ? AND ? ORDER BY word COLLATE NOCASE LIMIT ?');
  }
  const service = {
    lookup(text) {
      const query = String(text || '').trim();
      if (!query) return null;
      const override = Object.hasOwn(overrides, query) ? overrides[query] : null;
      const relatedWords = Object.entries(overrides)
        .filter(([word]) => word !== query && word.toLowerCase() === query.toLowerCase())
        .map(([word, value]) => ({ word, gloss: value.gloss }));
      if (override) return {
        headword: query, phonetic: override.phonetic, lemma: '', inflections: [],
        source: 'Fuci case corrections', monoLabel: '英英', relatedWords,
        entries: [{ pos: override.pos, posZh: override.posZh, senses: [
          { glossZh: override.gloss, glossMono: '', glossReading: '', examples: [] },
        ] }],
      };
      if (unavailable) return null;
      try {
        open();
        let row = exact.get(query);
        const candidates = row ? [] : folded.all(query);
        // Case folding supplies a candidate only; the actual source headword is retained.
        row ||= candidates[0];
        if (!row) return null;
        const [phonetic, translation, definition, exchange, pos] = JSON.parse(inflateSync(row.data).toString('utf8'));
        const dictionary = toDictionary(row.word, { phonetic, translation, definition, exchange, pos });
        if (!dictionary.entries.length) return null;
        dictionary.relatedWords = candidates.slice(1).map(item => ({ word: item.word, gloss: '' }));
        return dictionary;
      } catch {
        // A missing/corrupt optional asset must not break cloud lookup.
        unavailable = true;
        console.warn('Offline dictionary unavailable; cloud lookup remains available.');
        return null;
      }
    },
    suggest(text) {
      const query = String(text || '').trim();
      // Do not propose replacements for real words, phrases, IDs or very short inputs.
      if (!/^[A-Za-z]{3,32}$/.test(query) || service.lookup(query) || unavailable) return [];
      if (suggestions.has(query)) return structuredClone(suggestions.get(query));
      try {
        open();
        const needle = query.toLowerCase();
        const limit = needle.length <= 4 ? 1 : 2;
        const candidates = new Set();
        for (const edit of singleEdits(needle)) {
          for (const row of probe.all(edit)) candidates.add(row.word);
        }
        for (const word of Object.keys(overrides)) {
          if (spellingDistance(needle, word.toLowerCase(), limit) <= limit) candidates.add(word);
        }
        // Only when one-edit probes miss: inspect a bounded, indexed prefix range.
        // Never scan the full 770k-entry dictionary for every keystroke.
        if (!candidates.size) {
          const start = needle.slice(0, 2);
          const end = start[0] + String.fromCharCode(start.charCodeAt(1) + 1);
          for (const row of prefix.all(start, end, needle.length - limit, needle.length + limit, 1200)) candidates.add(row.word);
          if (limit > 1) {
            // A typo may affect the beginning too (akknowleage → acknowledge).
            // Probe selective corrected prefixes instead of requiring the original
            // first two letters to be right or scanning the entire dictionary.
            for (const corrected of singleEdits(needle.slice(0, 4))) {
              const upper = corrected.slice(0, -1) + String.fromCharCode(corrected.charCodeAt(corrected.length - 1) + 1);
              for (const row of prefix.all(corrected, upper, needle.length - limit, needle.length + limit, 40)) candidates.add(row.word);
            }
          }
        }
        const ranked = [...candidates].filter(word => /^[A-Za-z]{2,33}$/.test(word)).map(word => ({
          word, distance: spellingDistance(needle, word.toLowerCase(), limit),
          swap: adjacentSwap(needle, word.toLowerCase()) ? 0 : 1,
          casePenalty: caseShape(word) === caseShape(query) ? 0 : 1,
          sharedPrefix: commonPrefix(needle, word.toLowerCase()),
        })).filter(item => item.distance > 0 && item.distance <= limit)
          .sort((a, b) => a.distance - b.distance || a.swap - b.swap || a.casePenalty - b.casePenalty
            || b.sharedPrefix - a.sharedPrefix
            || Math.abs(a.word.length - query.length) - Math.abs(b.word.length - query.length)
            || a.word.localeCompare(b.word, 'en'));
        const result = [];
        for (const item of ranked) {
          const dictionary = service.lookup(item.word);
          if (!dictionary) continue;
          result.push({ word: dictionary.headword, gloss: dictionary.entries[0].senses[0].glossZh });
          if (result.length === 3) break;
        }
        suggestions.set(query, result);
        if (suggestions.size > 128) suggestions.delete(suggestions.keys().next().value);
        return structuredClone(result);
      } catch {
        return []; // Cloud lookup and exact local lookup remain independent of suggestions.
      }
    },
    close() { db?.close(); db = null; unavailable = false; suggestions.clear(); },
  };
  return service;
}

const dictionary = createOfflineDictionary(path.join(__dirname, '../../assets/dictionaries/ecdict.sqlite'));

module.exports = {
  lookupOffline: text => dictionary.lookup(text),
  suggestOffline: text => dictionary.suggest(text),
  createOfflineDictionary,
};
