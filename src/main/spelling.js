'use strict';

// Optimal-string-alignment distance: insertion, deletion, substitution and an
// adjacent transposition each cost one. Only short single words reach this code.
function spellingDistance(a, b, limit = 2) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let before = null;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(row[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], before[j - 2] + 1);
      }
    }
    before = previous;
    previous = row;
  }
  return previous[b.length];
}

function singleEdits(word) {
  const edits = new Set();
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  for (let i = 0; i <= word.length; i++) {
    const left = word.slice(0, i);
    const right = word.slice(i);
    if (right) edits.add(left + right.slice(1));
    if (right.length > 1) edits.add(left + right[1] + right[0] + right.slice(2));
    for (const char of alphabet) {
      edits.add(left + char + right);
      if (right) edits.add(left + char + right.slice(1));
    }
  }
  edits.delete(word);
  return edits;
}

function adjacentSwap(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length - 1; i++) {
    if (a[i] !== b[i]) return a.slice(0, i) + a[i + 1] + a[i] + a.slice(i + 2) === b;
  }
  return false;
}

function caseShape(word) {
  if (word === word.toUpperCase()) return 'upper';
  return /^[A-Z]/.test(word) ? 'title' : 'lower';
}

function commonPrefix(a, b) {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length++;
  return length;
}

module.exports = { spellingDistance, singleEdits, adjacentSwap, caseShape, commonPrefix };
