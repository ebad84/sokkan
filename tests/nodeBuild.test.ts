import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createNodeBuildFiles, renderNodeDockerfile, validateNodeBuildCommand } from '../server/nodeBuild.ts';

test('Node build command is an isolated shell argument, validates and cleans up', () => {
  const command = `npm ci && npm run build -- --arg='abc'`;
  const dockerfile = renderNodeDockerfile(command);
  const line = dockerfile.split('\n').find((l) => l.startsWith('RUN '));
  assert.deepEqual(JSON.parse(line!.slice(4)), ['/bin/sh', '-c', command]);
  for (const invalid of ['', '  ', 'one\ntwo', 'a\0b', 'a'.repeat(4097), null]) assert.throws(() => validateNodeBuildCommand(invalid));
  const dir = mkdtempSync(path.join(tmpdir(), 'sokkan-node-'));
  try {
    writeFileSync(path.join(dir, '.dockerignore'), 'custom-secret\n');
    const files = createNodeBuildFiles(dir, command);
    const full = path.join(dir, files.dockerfile);
    assert.equal(readFileSync(full, 'utf8'), dockerfile);
    const ignore = readFileSync(full + '.dockerignore', 'utf8');
    for (const expected of ['custom-secret', '.git', '.env', 'node_modules', '*.sqlite']) assert.match(ignore, new RegExp(expected.replaceAll('.', '\\.').replaceAll('*', '\\*')));
    files.cleanup(); files.cleanup();
    assert(!existsSync(full)); assert(!existsSync(full + '.dockerignore'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
