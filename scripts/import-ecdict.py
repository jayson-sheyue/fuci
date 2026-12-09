#!/usr/bin/env python3
"""Build the bundled, read-only dictionary. No network access is performed here."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import sqlite3
import zlib


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('csv', type=Path)
    parser.add_argument('--license', required=True, type=Path)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--output', type=Path, default=Path(__file__).resolve().parents[1] / 'assets/dictionaries')
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    dest = args.output / 'ecdict.sqlite'
    temporary = dest.with_suffix('.sqlite.tmp')
    temporary.unlink(missing_ok=True)
    count = 0
    try:
        with sqlite3.connect(temporary) as db:
            db.execute('PRAGMA journal_mode=OFF')
            db.execute('CREATE TABLE entries (word TEXT PRIMARY KEY COLLATE BINARY, data BLOB NOT NULL) WITHOUT ROWID')
            with args.csv.open(encoding='utf-8-sig', newline='') as source:
                for row in csv.DictReader(source):
                    word = row['word'].strip()
                    if not word:
                        continue
                    # Preserve source definitions verbatim, including their original grouping.
                    # A fixed tuple avoids repeating field names 770k times.
                    payload = [row.get(k, '') for k in ('phonetic', 'translation', 'definition', 'exchange', 'pos')]
                    data = zlib.compress(json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
                    db.execute('INSERT INTO entries VALUES (?, ?)', (word, data))
                    count += 1
            db.execute('CREATE INDEX entries_folded ON entries(word COLLATE NOCASE)')
            db.execute('PRAGMA user_version=1')
            db.commit()
            db.execute('VACUUM')
        temporary.replace(dest)
    finally:
        temporary.unlink(missing_ok=True)
    (args.output / 'ECDICT-LICENSE.txt').write_bytes(args.license.read_bytes())
    metadata = {
        'name': 'ECDICT', 'formatVersion': 1,
        'upstream': 'https://github.com/skywind3000/ECDICT',
        'commit': args.commit, 'sourceFile': 'ecdict.csv',
        'sourceSha256': sha256(args.csv), 'databaseSha256': sha256(dest),
        'entries': count, 'license': 'MIT',
        'licenseFile': 'ECDICT-LICENSE.txt',
        'notes': 'Source senses are not exhaustive. English and Chinese definition lists are independent, not aligned translations.',
    }
    (args.output / 'metadata.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'entries': count, 'databaseBytes': dest.stat().st_size, 'databaseSha256': metadata['databaseSha256']}))


if __name__ == '__main__':
    main()
