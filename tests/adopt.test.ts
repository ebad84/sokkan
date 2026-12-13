import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address(); assert(addr && typeof addr !== 'string'); return addr.port;
}
test('register existing container without modifying Docker', { timeout: 30000 }, async t => {
  const id = 'a'.repeat(64);
  const calls: string[] = [];
  const docker = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === '/_ping') { res.writeHead(200); res.end('OK'); return; }
    if (req.url === '/containers/json?all=1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ Id: id, Names: ['/external-test'], Image: 'nginx:test', State: 'running', Labels: {}, NetworkSettings: { Networks: {} } }])); return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  const dockerPort = await listen(docker);
  const reserve = http.createServer(); const port = await listen(reserve);
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const dir = await mkdtemp(path.join(tmpdir(), 'sokkan-adopt-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], { cwd: process.cwd(), stdio: 'ignore', env: {
    ...process.env, NODE_ENV: 'production', PORT: String(port), DATA_DIR: dir,
    WORKSPACES_DIR: path.join(dir, 'workspaces'), DOCKER_HOST: `http://127.0.0.1:${dockerPort}`,
    SESSION_SECRET: 'test-session-secret-at-least-32-characters', DATA_ENCRYPTION_KEY: 'test-data-secret-at-least-32-characters', PANEL_ADMIN_PASSCODE: '',
  }});
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); } await new Promise<void>(resolve => docker.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let n=0; n<100; n++) { try { if ((await fetch(`${base}/api/health`)).ok) { ready=true; break; } } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
  assert(ready);
  const req = async (route: string, method='GET', body?: unknown, token?: string) => {
    const response = await fetch(base + route, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { 'x-panel-token': token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() as any };
  };
  const setup = await req('/api/auth/setup', 'POST', { password: 'Admin-pass-123' });
  const admin = setup.data.token as string; assert.equal(setup.status, 201);
  assert.equal((await req('/api/users', 'POST', { username: 'member', password: 'Member-pass-123', role: 'member' }, admin)).status, 201);
  const member = (await req('/api/auth/login', 'POST', { username: 'member', password: 'Member-pass-123' })).data.token as string;
  assert.equal((await req(`/api/containers/${id}/adopt`, 'POST', undefined, member)).status, 403);
  assert.equal((await req(`/api/containers/${id}/adopt`, 'POST', undefined, admin)).status, 200);
  assert.equal((await req('/api/containers', 'GET', undefined, admin)).data.containers[0].adopted, true);
  assert.equal((await req(`/api/containers/${id}/adopt`, 'DELETE', undefined, admin)).status, 200);
  assert.equal((await req('/api/containers', 'GET', undefined, admin)).data.containers[0].adopted, false);
  assert.equal(calls.filter(call => !call.startsWith('GET ')).length, 0, 'registration must not mutate the Docker engine');
});
