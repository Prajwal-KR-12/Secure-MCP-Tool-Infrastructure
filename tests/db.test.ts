import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db.js';

test('embedded database creates missing parent directories and persists data', async () => {
  const root = await mkdtemp(resolve('.db-test-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = join(root, 'missing-parent', 'postgres');
  try {
    const db = await openDatabase('');
    try {
      await db.query('CREATE TABLE startup_check (value text)');
      await db.query('INSERT INTO startup_check VALUES ($1)', ['persisted']);
    } finally { await db.close(); }
    const reopened = await openDatabase('');
    try {
      assert.equal((await reopened.query('SELECT value FROM startup_check')).rows[0]?.value, 'persisted');
    } finally { await reopened.close(); }
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});
