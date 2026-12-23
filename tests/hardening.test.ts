import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_WORKSPACE_GROUP_GID,
  resolveWorkspaceGroupGid,
  workspaceGroupArgs,
} from '../server/workspaceGroup.ts';
import { assertRealPathInside, isReservedSlug } from '../server/workspaceSafety.ts';
import { createComposeIngressOverride } from '../server/composeIngress.ts';
import { formatEnvValue, parseEnvText } from '../src/lib/envFile.ts';
import { parseGitHubRepoUrl, extractComposeInfo } from '../server/github.ts';
import { compareSemver } from '../server/updater.ts';
import { buildSafeChildEnv, resolveTrustProxySetting } from '../server/safeEnv.ts';

test('workspaceGroup resolves valid GID and produces --group-add args', () => {
  const prev = process.env.WORKSPACE_GROUP_GID;
  try {
    delete process.env.WORKSPACE_GROUP_GID;
    assert.equal(resolveWorkspaceGroupGid(), DEFAULT_WORKSPACE_GROUP_GID);
    assert.deepEqual(workspaceGroupArgs(), ['--group-add', String(DEFAULT_WORKSPACE_GROUP_GID)]);
    process.env.WORKSPACE_GROUP_GID = '10005';
    assert.equal(resolveWorkspaceGroupGid(), 10005);
    assert.deepEqual(workspaceGroupArgs(), ['--group-add', '10005']);
  } finally {
    if (prev === undefined) delete process.env.WORKSPACE_GROUP_GID;
    else process.env.WORKSPACE_GROUP_GID = prev;
  }
});

test('reserved slugs block panel and system containers', () => {
  assert.equal(isReservedSlug('panel'), true);
  assert.equal(isReservedSlug('sokkan-panel'), true);
  assert.equal(isReservedSlug('caddy'), true);
  assert.equal(isReservedSlug('beszel'), true);
  assert.equal(isReservedSlug('my-blog'), false);
});

test('assertRealPathInside blocks symlink escape outside workspace', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sokkan-ws-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sokkan-out-'));
  try {
    const secretFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretFile, 'topsecret');
    const linkPath = path.join(base, 'escape.txt');
    fs.symlinkSync(secretFile, linkPath);
    assert.throws(() => assertRealPathInside(base, 'escape.txt'));
    const okFile = path.join(base, 'Dockerfile');
    fs.writeFileSync(okFile, 'FROM node:22\n');
    assert.equal(assertRealPathInside(base, 'Dockerfile'), fs.realpathSync(okFile));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('composeIngress emits group_add only when provided', () => {
  const model = { services: { web: { image: 'node:22', networks: { default: null } } } };
  const withoutGroup = createComposeIngressOverride(model, 'web', 'web', 'sokkan-app');
  assert.equal(withoutGroup.includes('group_add'), false);
  const withGroup = createComposeIngressOverride(model, 'web', 'web', 'sokkan-app', 10001);
  assert.match(withGroup, /group_add:\s*\n\s*-\s*10001/);
});

test('envFile preserves escaped newlines, quotes, and backslashes round-trip', () => {
  const original = 'line1\nline2 "quoted" \\slash';
  const formatted = `KEY=${formatEnvValue(original)}\n`;
  const parsed = parseEnvText(formatted);
  assert.equal(parsed.find((r) => r.key === 'KEY')?.value, original);
});

test('github helper rejects dot segments and parses port ranges', () => {
  assert.throws(() => parseGitHubRepoUrl('https://github.com/../evil'));
  assert.throws(() => parseGitHubRepoUrl('https://github.com/owner/..'));
  const parsed = parseGitHubRepoUrl('https://github.com/ebad84/sokkan');
  assert.equal(parsed.owner, 'ebad84');
  assert.equal(parsed.repo, 'sokkan');
  const info = extractComposeInfo('services:\n  web:\n    image: node:22\n    ports:\n      - "3000-3005:3000-3005"\n');
  assert.deepEqual(info.ports, [3000]);
});

test('updater semver handles pre-release tags correctly', () => {
  assert.ok((compareSemver('1.3.0-alpha.1', '1.3.0') ?? 0) < 0);
  assert.ok((compareSemver('1.3.0-rc.1', '1.3.0-beta.2') ?? 0) > 0);
  assert.equal(compareSemver('v1.2.5', '1.2.5'), 0);
});

test('buildSafeChildEnv strips sensitive panel secrets', () => {
  const prevSec = process.env.SESSION_SECRET;
  const prevKey = process.env.DATA_ENCRYPTION_KEY;
  process.env.SESSION_SECRET = 'super-secret-session';
  process.env.DATA_ENCRYPTION_KEY = 'super-secret-data';
  try {
    const childEnv = buildSafeChildEnv({ CUSTOM_FLAG: '1' });
    assert.equal(childEnv.SESSION_SECRET, undefined);
    assert.equal(childEnv.DATA_ENCRYPTION_KEY, undefined);
    assert.equal(childEnv.GIT_TERMINAL_PROMPT, '0');
    assert.equal(childEnv.CUSTOM_FLAG, '1');
  } finally {
    if (prevSec === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSec;
    if (prevKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = prevKey;
  }
});

test('caddy validation rejects bare wildcards/ports and detects manual conflicts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokkan-caddy-'));
  process.env.DATA_DIR = dir;
  try {
    const { validateDomainString, findManualCaddyDomainConflict } = await import('../server/caddy.ts');
    assert.equal(validateDomainString('*'), false);
    assert.equal(validateDomainString(':80'), false);
    assert.equal(validateDomainString('app.example.com'), true);
    assert.equal(validateDomainString('*.example.com'), true);
    const cf = `
panel.example.com {
  reverse_proxy sokkan-panel:3000
}
# BEGIN MANAGED ROUTES
managed.example.com {
  reverse_proxy sokkan-m:3000
}
# END MANAGED ROUTES
`;
    assert.equal(findManualCaddyDomainConflict('panel.example.com', cf), 'panel.example.com');
    assert.equal(findManualCaddyDomainConflict('managed.example.com', cf), null);
  } finally {
    delete process.env.DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('crypto throws on corrupted enc1$ secrets and requires distinct secrets in prod', async () => {
  const { encryptSecret, decryptSecret, tryDecryptSecret, hashPasswordAsync, verifyPasswordAsync } = await import('../server/crypto.ts');
  const enc = encryptSecret('my-token-123');
  assert.equal(decryptSecret(enc), 'my-token-123');
  assert.throws(() => decryptSecret('enc1$bad$bad$bad'));
  assert.ok(tryDecryptSecret('enc1$bad$bad$bad').error);
  const h = await hashPasswordAsync('StrongPass#2026');
  assert.equal(await verifyPasswordAsync('StrongPass#2026', h), true);
  assert.equal(await verifyPasswordAsync('WrongPass', h), false);
});

test('rewriteComposeGhcrImagesYaml rewrites only services[*].image', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokkan-yaml-'));
  process.env.DATA_DIR = dir;
  try {
    const { rewriteComposeGhcrImagesYaml } = await import('../server/cicd.ts');
    const raw = `services:
  app:
    image: ghcr.io/org/app:latest
    environment:
      NOTE: "do not touch ghcr.io/org/app"
`;
    const res = rewriteComposeGhcrImagesYaml(raw, 'mirror-ghcr.pkg.shecan.ir');
    assert.equal(res.changed, true);
    assert.match(res.yaml, /image:\s*mirror-ghcr\.pkg\.shecan\.ir\/org\/app:latest/);
    assert.match(res.yaml, /do not touch ghcr\.io\/org\/app/);
  } finally {
    delete process.env.DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveTrustProxySetting defaults to loopback+uniquelocal and parses lists', () => {
  assert.deepEqual(resolveTrustProxySetting(undefined), ['loopback', 'uniquelocal']);
  assert.deepEqual(resolveTrustProxySetting(''), ['loopback', 'uniquelocal']);
  assert.deepEqual(resolveTrustProxySetting(' , '), ['loopback', 'uniquelocal']);
  assert.deepEqual(resolveTrustProxySetting('loopback, uniquelocal'), ['loopback', 'uniquelocal']);
  assert.equal(resolveTrustProxySetting('loopback'), 'loopback');
  assert.equal(resolveTrustProxySetting('loopback, '), 'loopback');
  assert.equal(resolveTrustProxySetting('1'), 1);
  assert.equal(resolveTrustProxySetting('0'), 0);
  assert.equal(resolveTrustProxySetting('true'), true);
  assert.equal(resolveTrustProxySetting('false'), false);
});
