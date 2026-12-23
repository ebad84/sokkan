import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Docker build prunes dev dependencies with legacy peer deps (vite/esbuild conflict)', () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  const bootstrap = readFileSync(new URL('../server/bootstrap.ts', import.meta.url), 'utf8');
  assert.match(dockerfile, /npm prune --omit=dev --legacy-peer-deps/);
  assert.match(bootstrap, /npm prune --omit=dev --legacy-peer-deps/);
});
