import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function until(fn: () => boolean): Promise<void> {
  for (let i=0; i<200; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('timed out waiting for queue');
}

test('deploy queue runs one job at a time and rejects duplicates', {timeout: 15000}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sokkan-queue-run-'));
  const docker = http.createServer((req, res) => { res.writeHead(req.url === '/_ping' ? 200 : 404); res.end('OK'); });
  await new Promise<void>(r => docker.listen(0, '127.0.0.1', r));
  const address = docker.address(); assert(address && typeof address !== 'string');
  process.env.DATA_DIR = dir;
  process.env.DOCKER_HOST = `http://127.0.0.1:${address.port}`;
  const originalFetch = globalThis.fetch;
  const rejectFetch: Array<(error: Error) => void> = [];
  globalThis.fetch = (() => new Promise((_resolve, reject) => { rejectFetch.push(reject); })) as typeof fetch;
  try {
    const { db } = await import('../server/db.ts');
    const { triggerDeployment } = await import('../server/cicd.ts');
    db.prepare("INSERT INTO users (id, username, display_name, role, password_hash, is_active, created_at, updated_at) VALUES ('admin1','admin1','admin1','admin','',1,'2026-01-01','2026-01-01')").run();
    for (const id of ['p1', 'p2', 'p3']) {
      db.prepare("INSERT INTO projects (id,name,slug,repo_url,created_at,updated_at) VALUES (?,?,?,'https://github.com/a/b','2026-01-01','2026-01-01')").run(id,id,id);
    }
    const first = await triggerDeployment('p1', 'manual');
    await until(() => rejectFetch.length === 1);
    const second = await triggerDeployment('p2', 'manual');
    assert.equal(second.current_step, 'queued');
    await assert.rejects(() => triggerDeployment('p2', 'manual'));
    assert.equal(rejectFetch.length, 1);
    rejectFetch[0](new Error('simulated network failure'));
    await until(() => rejectFetch.length === 2);
    assert.equal((db.prepare('SELECT status FROM deployments WHERE id = ?').get(first.id) as any).status, 'failed');
    db.prepare("UPDATE projects SET docker_run_args_json = '[\"--privileged\"]' WHERE id = 'p3'").run();
    const third = await triggerDeployment('p3', 'manual', 'admin1');
    assert.equal(third.current_step, 'queued');
    db.prepare("UPDATE users SET is_active = 0 WHERE id = 'admin1'").run();
    rejectFetch[1](new Error('simulated network failure'));
    await until(() => (db.prepare('SELECT status FROM deployments WHERE id = ?').get(second.id) as any).status === 'failed');
    await until(() => (db.prepare('SELECT status FROM deployments WHERE id = ?').get(third.id) as any).status === 'failed');
    assert.equal(rejectFetch.length, 2, 'revoked privileged job must never execute');
    await new Promise(r => setTimeout(r, 0));
    db.close();
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DATA_DIR; delete process.env.DOCKER_HOST;
    await new Promise<void>(resolve => docker.close(() => resolve()));
    await rm(dir, {recursive:true, force:true});
  }
});
