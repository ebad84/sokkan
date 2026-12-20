import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  const port = addr.port;
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  return port;
}

test('API enforces permissions and revokes sessions', { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sokkan-test-'));
  const port = await availablePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(), stdio: 'ignore', env: { ...process.env, NODE_ENV: 'production', PORT: String(port),
      DATA_DIR: dir, WORKSPACES_DIR: path.join(dir, 'workspaces'),
      SESSION_SECRET: 'test-session-secret-at-least-32-characters',
      DATA_ENCRYPTION_KEY: 'test-data-secret-at-least-32-characters',
      PANEL_ADMIN_PASSCODE: '', DOCKER_HOST: 'unix:///nonexistent-sokkan-test.sock' },
  });
  t.after(async () => { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let n = 0; n < 100; n++) {
    try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) throw new Error(`server exited: ${child.exitCode}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(ready, 'server did not start');
  const request = async (route: string, method = 'GET', body?: unknown, token?: string) => {
    const response = await fetch(base + route, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-panel-token': token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() as any };
  };
  const adminSetup = await request('/api/auth/setup', 'POST', { password: 'Admin-pass-123' });
  assert.equal(adminSetup.status, 201);
  const admin = adminSetup.data.token as string;
  assert.equal((await request('/api/users', 'POST', { username: 'member', password: 'Member-pass-123', role: 'member' }, admin)).status, 201);
  const login = await request('/api/auth/login', 'POST', { username: 'member', password: 'Member-pass-123' });
  assert.equal(login.status, 200);
  const member = login.data.token as string;
  assert.equal((await request('/api/settings/deployment', 'GET', undefined, member)).status, 403);
  assert.equal((await request('/api/settings/deployment', 'PATCH', { timeoutMinutes: 60 }, member)).status, 403);
  assert.deepEqual((await request('/api/settings/deployment', 'GET', undefined, admin)).data, { timeoutMinutes: 60 });
  for (const invalid of [-1, 1.5, 1441, '60', null]) {
    assert.equal((await request('/api/settings/deployment', 'PATCH', { timeoutMinutes: invalid }, admin)).status, 400);
  }
  assert.deepEqual((await request('/api/settings/deployment', 'PATCH', { timeoutMinutes: 0 }, admin)).data, { timeoutMinutes: 0 });
  assert.deepEqual((await request('/api/settings/deployment', 'PATCH', { timeoutMinutes: 120 }, admin)).data, { timeoutMinutes: 120 });
  assert.deepEqual((await request('/api/settings/deployment', 'GET', undefined, admin)).data, { timeoutMinutes: 120 });
  assert.equal((await request('/api/backup/export', 'GET', undefined, admin)).status, 400, 'plaintext GET backup export must be disabled');
  assert.equal((await request('/api/backup/export', 'POST', {}, admin)).status, 400, 'backup export must require passphrase');
  const exportEncrypted = async (tok: string) => {
    const res = await request('/api/backup/export', 'POST', { passphrase: 'Backup-Password-123!' }, tok);
    assert.equal(res.status, 200);
    const { decryptBackupPayload } = await import('../server/crypto.ts');
    return decryptBackupPayload(res.data, 'Backup-Password-123!') as any;
  };
  assert.equal((await exportEncrypted(admin)).deploymentTimeoutMinutes, 120);
  assert.equal((await request('/api/projects', 'POST', { repoUrl: 'example/panel', slug: 'panel', caddyEnabled: false }, admin)).status, 400, 'reserved slug must be rejected');
  assert.equal((await request('/api/github/app/repos', 'GET', undefined, member)).status, 403);
  assert.equal((await request('/api/github/app/branches', 'GET', undefined, member)).status, 403);
  assert.equal((await request('/api/projects', 'POST', { repoUrl: 'example/test', buildMode: 'compose' }, member)).status, 403);
  assert.equal((await request('/api/projects', 'POST', { repoUrl: 'example/node', buildMode: 'nodejs' }, member)).status, 403);
  assert.equal((await request('/api/projects', 'POST', { repoUrl: 'example/nodebad', buildMode: 'nodejs', deployStrategy: 'github_actions' }, admin)).status, 400);
  const nodeProject = await request('/api/projects', 'POST', { repoUrl: 'example/node', buildMode: 'nodejs', nodeBuildCommand: 'npm ci && npm run build', caddyEnabled: false }, admin);
  assert.equal(nodeProject.status, 201);
  const nodeId = nodeProject.data.project.id;
  assert.equal(nodeProject.data.project.nodeBuildCommand, 'npm ci && npm run build');
  assert.equal((await request(`/api/projects/${nodeId}`, 'PATCH', {nodeBuildCommand:'pnpm build'}, member)).status, 403);
  assert.equal((await request(`/api/projects/${nodeId}`, 'PATCH', {nodeBuildCommand:'npm run build:prod'}, admin)).data.nodeBuildCommand, 'npm run build:prod');
  assert.equal((await request(`/api/projects/${nodeId}`, 'PATCH', {nodeBuildCommand:''}, admin)).status, 400);
  assert.equal((await request(`/api/projects/${nodeId}`, 'PATCH', {deployStrategy:'github_actions'}, admin)).status, 400);
  assert.equal((await request(`/api/projects/${nodeId}`, 'PATCH', {buildMode:'compose'}, admin)).status, 400);
  assert.equal((await exportEncrypted(admin)).projects.find((p: any)=>p.id===nodeId).nodeBuildCommand, 'npm run build:prod');
  const project = await request('/api/projects', 'POST', { repoUrl: 'example/test', buildMode: 'dockerfile', caddyEnabled: false }, admin);
  assert.equal(project.status, 201);
  const projectId = project.data.project.id;
  const composeProject = await request('/api/projects', 'POST', { repoUrl: 'example/compose-demo', buildMode: 'compose', composeWebService: 'api', caddyEnabled: false }, admin);
  assert.equal(composeProject.status, 201);
  const composeId = composeProject.data.project.id;
  assert.equal(composeProject.data.project.composeWebService, 'api');
  assert.equal((await request(`/api/projects/${composeId}`, 'PATCH', {composeWebService:'../bad'}, admin)).status, 400);
  assert.equal((await request(`/api/projects/${composeId}`, 'PATCH', {composeWebService:'web'}, admin)).data.composeWebService, 'web');
  assert.equal((await exportEncrypted(admin)).projects.find((p: any)=>p.id===composeId).composeWebService, 'web');
  const preserved = path.join(dir, 'workspaces', 'compose-demo');
  await mkdir(preserved, {recursive:true});
  await writeFile(path.join(preserved,'database.sqlite'), 'keep me');
  assert.equal((await request(`/api/projects/${composeId}`, 'DELETE', undefined, admin)).data.removeWorkspace, false);
  assert.equal(await readFile(path.join(preserved,'database.sqlite'),'utf8'), 'keep me');
  assert.equal((await request('/api/projects', 'POST', {repoUrl:'example/compose-demo', caddyEnabled:false}, admin)).status, 409);
  const deletionProject = await request('/api/projects', 'POST', {repoUrl:'example/explicit-delete', caddyEnabled:false}, admin);
  assert.equal(deletionProject.status, 201);
  const deleteWorkspace = path.join(dir, 'workspaces', 'explicit-delete');
  await mkdir(deleteWorkspace, {recursive:true}); await writeFile(path.join(deleteWorkspace,'data'),'x');
  assert.equal((await request(`/api/projects/${deletionProject.data.project.id}?removeWorkspace=1`, 'DELETE', undefined, admin)).data.removeWorkspace,true);
  await assert.rejects(readFile(path.join(deleteWorkspace,'data')));
  const memberProject = await request('/api/projects', 'POST', { repoUrl: 'example/member-repo', buildMode: 'dockerfile', caddyEnabled: false }, member);
  assert.equal(memberProject.status, 201);
  const memberProjectId = memberProject.data.project.id;
  assert.equal((await request(`/api/projects/${memberProjectId}`, 'PATCH', { dockerRunArgs: ['--privileged'] }, member)).status, 403);
  assert.equal((await request(`/api/projects/${memberProjectId}`, 'PATCH', { composeWebService: 'api' }, member)).status, 403);
  const adminOverride = await request(`/api/projects/${memberProjectId}`, 'PATCH', { dockerRunArgs: ['--entrypoint', '/bin/sh'] }, admin);
  assert.equal(adminOverride.status, 200);
  assert.deepEqual(adminOverride.data.dockerRunArgs, ['--entrypoint', '/bin/sh']);
  const memberDeploy = await request(`/api/projects/${memberProjectId}/deploy`, 'POST', {}, member);
  assert.equal(memberDeploy.status, 400);
  assert.match(memberDeploy.data.error, /مدیر/);
  const update = await request(`/api/projects/${projectId}`, 'PATCH', { containerCommand: ['node', 'server.js'] }, admin);
  assert.equal(update.status, 200);
  assert.deepEqual(update.data.containerCommand, ['node', 'server.js']);
  const badCommand = await request(`/api/projects/${projectId}`, 'PATCH', { containerCommand: ['node', { bad: true }] }, admin);
  assert.equal(badCommand.status, 400);
  const deploy = await request(`/api/projects/${project.data.project.id}/deploy`, 'POST', {}, admin);
  assert.equal(deploy.status, 400, 'missing Docker must fail, not produce a fake success');
  assert.equal((await request('/api/auth/logout', 'POST', {}, member)).status, 200);
  assert.equal((await request('/api/projects', 'GET', undefined, member)).status, 401);
  assert.equal((await request('/api/auth/change-password', 'POST', { currentPassword: 'Admin-pass-123', newPassword: 'Admin-new-pass-123' }, admin)).status, 200);
  assert.equal((await request('/api/users', 'GET', undefined, admin)).status, 401);
  const newAdmin = (await request('/api/auth/login', 'POST', { username: 'admin', password: 'Admin-new-pass-123' })).data.token as string;
  const backedProject = await request('/api/projects', 'POST', {repoUrl:'example/compose-backup', buildMode:'compose', composeWebService:'api', caddyEnabled:false}, newAdmin);
  assert.equal(backedProject.status, 201);
  const backup = (await request('/api/backup/export', 'POST', { passphrase: 'Backup-Password-123!' }, newAdmin)).data;
  assert.equal((await request('/api/settings/deployment', 'PATCH', { timeoutMinutes: 30 }, newAdmin)).status, 200);
  const restored = await request('/api/backup/import', 'POST', { backup, passphrase: 'Backup-Password-123!', mode: 'replace' }, newAdmin);
  assert.equal(restored.status, 200);
  assert.equal((await request('/api/settings/deployment', 'GET', undefined, restored.data.token)).data.timeoutMinutes, 120);
  const restoredBackup = await exportEncrypted(restored.data.token);
  assert.equal(restoredBackup.projects.find((p: any) => p.slug === 'compose-backup').composeWebService, 'api');
  assert.equal(restoredBackup.projects.find((p: any) => p.slug === 'node').nodeBuildCommand, 'npm run build:prod');
  assert.equal(restoredBackup.projects.find((p: any) => p.slug === 'node').buildMode, 'nodejs');

});
