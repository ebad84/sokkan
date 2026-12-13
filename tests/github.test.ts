import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseGitHubRepoUrl, validateBranchName } from '../server/github.ts';
import { verifyGitHubSignature } from '../server/crypto.ts';

test('GitHub URL parsing and webhook signature reject tampering', () => {
  assert.equal(parseGitHubRepoUrl('https://github.com/example/repo').canonicalUrl, 'https://github.com/example/repo.git');
  assert.throws(() => parseGitHubRepoUrl('https://evil.example/example/repo'));
  assert.throws(() => validateBranchName('--upload-pack=oops'));
  const raw = Buffer.from('{"ref":"refs/heads/main"}');
  const signature = 'sha256=' + crypto.createHmac('sha256', 'unit-secret').update(raw).digest('hex');
  assert.equal(verifyGitHubSignature(raw, signature, 'unit-secret'), true);
  assert.equal(verifyGitHubSignature(Buffer.from('{}'), signature, 'unit-secret'), false);
});

test('GitHub App manifest uses scoped permissions and rejects invalid callback state', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sokkan-github-'));
  process.env.DATA_DIR = dir;
  const app = await import('../server/githubApp.ts');
  const database = await import('../server/db.ts');
  try {
    const request = app.createManifestRequest({ userId: 'usr_admin', clientOrigin: 'https://panel.example.com', appName: 'test-sokkan' });
    const manifest = JSON.parse(request.manifestJson);
    assert.deepEqual(manifest.default_permissions, { contents: 'read', metadata: 'read', packages: 'read', actions: 'read' });
    assert.deepEqual(manifest.default_events, ['push', 'workflow_run']);
    assert.equal(manifest.hook_attributes.url, 'https://panel.example.com/api/webhooks/github-app');
    await assert.rejects(app.completeManifestCallback('fake-code-123', 'invalid-state'));
  } finally { database.db.close(); await rm(dir, {recursive:true, force:true}); }
});
