import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('restart fails interrupted builds but preserves queued work', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sokkan-queue-'));
  process.env.DATA_DIR = dir;
  try {
    const { db, recoverStaleBuilds } = await import('../server/db.ts');
    for (const id of ['p1', 'p2']) {
      db.prepare("INSERT INTO projects (id,name,slug,repo_url,status,created_at,updated_at) VALUES (?,?,?,'https://github.com/a/b','building','2026-01-01','2026-01-01')").run(id,id,id);
    }
    db.prepare("INSERT INTO deployments (id,project_id,trigger_type,status,started_at,current_step) VALUES ('d1','p1','manual','building','2026-01-01','git'),('d2','p2','manual','building','2026-01-01','queued')").run();
    recoverStaleBuilds();
    assert.equal((db.prepare("SELECT status FROM deployments WHERE id='d1'").get() as any).status, 'failed');
    assert.equal((db.prepare("SELECT status FROM deployments WHERE id='d2'").get() as any).status, 'building');
    assert.equal((db.prepare("SELECT status FROM projects WHERE id='p1'").get() as any).status, 'error');
    assert.equal((db.prepare("SELECT status FROM projects WHERE id='p2'").get() as any).status, 'building');
    db.close();
  } finally { delete process.env.DATA_DIR; await rm(dir, {recursive:true,force:true}); }
});
