import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('deployment timeout defaults, validation, persistence and cancellation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sokkan-timeout-'));
  process.env.DATA_DIR = dir;
  try {
    const { db, setSetting } = await import('../server/db.ts');
    const { DEPLOYMENT_TIMEOUT_KEY, getDeploymentTimeoutMinutes, isValidDeploymentTimeout, deploymentTimeoutSignal } = await import('../server/deploymentTimeout.ts');
    assert.equal(getDeploymentTimeoutMinutes(), 60);
    for (const value of [-1, 1.5, 1441, '60', null]) assert.equal(isValidDeploymentTimeout(value), false);
    for (const value of [0, 1, 60, 1440]) assert.equal(isValidDeploymentTimeout(value), true);
    setSetting(DEPLOYMENT_TIMEOUT_KEY, '120');
    assert.equal(getDeploymentTimeoutMinutes(), 120);
    setSetting(DEPLOYMENT_TIMEOUT_KEY, 'invalid');
    assert.equal(getDeploymentTimeoutMinutes(), 60);
    setSetting(DEPLOYMENT_TIMEOUT_KEY, '0');
    assert.equal(getDeploymentTimeoutMinutes(), 0);
    assert.equal(deploymentTimeoutSignal(0), undefined);
    const { runCommandSafe } = await import('../server/cicd.ts');
    const originalTimeout = AbortSignal.timeout;
    let requestedMs = -1;
    try {
      AbortSignal.timeout = (ms: number) => { requestedMs = ms; return originalTimeout(50); };
      setSetting(DEPLOYMENT_TIMEOUT_KEY, '60');
      await assert.rejects(
        runCommandSafe(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], dir, 'test-deployment'),
        /مهلت 60 دقیقه‌ای/,
      );
      assert.equal(requestedMs, 3_600_000);
      setSetting(DEPLOYMENT_TIMEOUT_KEY, '0');
      requestedMs = -1;
      assert.equal(await runCommandSafe(process.execPath, ['-e', 'process.exit(0)'], dir, 'test-deployment'), 0);
      assert.equal(requestedMs, -1, 'disabled timeout must not create a timer');
    } finally { AbortSignal.timeout = originalTimeout; }
    // Scale down the test only; real settings use whole minutes.
    const signal = deploymentTimeoutSignal(0.001)!;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal, stdio: 'ignore' });
    const error = await new Promise<NodeJS.ErrnoException>(resolve => child.once('error', resolve));
    assert.equal(error.name, 'AbortError');
    await new Promise<void>(resolve => child.once('close', () => resolve()));
    db.close();
  } finally { delete process.env.DATA_DIR; await rm(dir, {recursive: true, force: true}); }
});
