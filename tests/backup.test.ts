import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('SQLite online backup captures committed WAL data while source is open', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sokkan-backup-'));
  const source = new Database(path.join(dir, 'source.db'));
  try {
    source.pragma('journal_mode = WAL');
    source.pragma('wal_autocheckpoint = 0');
    source.exec('CREATE TABLE example (value TEXT); INSERT INTO example VALUES (\'latest\');');
    await source.backup(path.join(dir, 'snapshot.db'));
    const copy = new Database(path.join(dir, 'snapshot.db'), { readonly: true });
    try { assert.deepEqual(copy.prepare('SELECT value FROM example').get(), {value:'latest'}); }
    finally { copy.close(); }
  } finally { source.close(); await rm(dir, {recursive:true, force:true}); }
});
