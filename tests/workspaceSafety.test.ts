import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareFreshCloneWorkspace } from '../server/workspaceSafety.ts';

test('fresh clone refuses to delete existing data or follow workspace symlinks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokkan-workspace-'));
  try {
    const target = path.join(dir, 'new');
    prepareFreshCloneWorkspace(target);
    prepareFreshCloneWorkspace(target);
    const db = path.join(target, 'database.sqlite');
    fs.writeFileSync(db, 'existing data');
    assert.throws(() => prepareFreshCloneWorkspace(target), /کلون متوقف شد/);
    assert.equal(fs.readFileSync(db, 'utf8'), 'existing data');
    const link = path.join(dir, 'link');
    fs.symlinkSync(target, link);
    assert.throws(() => prepareFreshCloneWorkspace(link));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
