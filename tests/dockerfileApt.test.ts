import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';

const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const blocks = [...dockerfile.matchAll(/RUN set -eux; \\\n[\s\S]*?rm -rf \/var\/lib\/apt\/lists\/\*/g)].map(m => m[0]);

test('Dockerfile apt stages use strict update and a working mirror fallback', () => {
  assert.equal(blocks.length, 2);
  for (const [index, block] of blocks.entries()) {
    for (const mode of ['normal', 'fallback', 'fail-all']) {
      const dir = mkdtempSync(join(tmpdir(), 'sokkan-apt-test-'));
      try {
        const source = join(dir, 'debian.sources');
        const log = join(dir, 'apt.log');
        writeFileSync(source, 'URIs: http://deb.debian.org/debian http://deb.debian.org/debian-security\n');
        const stub = join(dir, 'apt-get');
        writeFileSync(stub, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_APT_LOG"
if [ "$1" = update ]; then
  case " $* " in *" --error-on=any "*) ;; *) exit 77;; esac
  n=$(grep -c '^update ' "$FAKE_APT_LOG")
  if [ "$FAKE_APT_MODE" = fail-all ]; then exit 100; fi
  if [ "$FAKE_APT_MODE" = fallback ] && [ "$n" = 1 ]; then exit 100; fi
fi
`);
        chmodSync(stub, 0o755);
        const script = block.replace(/^RUN /, '').replace(/\\\n/g, ' ')
          .replaceAll('/etc/apt/sources.list.d/debian.sources', source)
          .replace('rm -rf /var/lib/apt/lists/*', ':');
        const run = () => execFileSync('/bin/sh', ['-c', script], {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_APT_LOG: log, FAKE_APT_MODE: mode },
          stdio: 'pipe',
        });
        if (mode === 'fail-all') assert.throws(run, `stage ${index}`);
        else run();
        const calls = readFileSync(log, 'utf8').trim().split('\n');
        assert.equal(calls.filter(c => c.startsWith('update ')).length, mode === 'normal' ? 1 : 2);
        assert.equal(calls.filter(c => c.startsWith('install ')).length, mode === 'fail-all' ? 0 : 1);
        const uris = readFileSync(source, 'utf8');
        const base = mode === 'normal' ? 'https://deb.debian.org' : 'https://mirror.arvancloud.ir';
        assert.equal(uris, `URIs: ${base}/debian ${base}/debian-security\n`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});


test('Node base bootstraps system CA roots in both build stages', () => {
  assert.match(dockerfile, /FROM nodebase AS builder/);
  assert.match(dockerfile, /FROM nodebase\nWORKDIR/);
  const caLine = dockerfile.split('\n').find(line => line.startsWith('RUN node -e '));
  assert.ok(caLine);
  const dir = mkdtempSync(join(tmpdir(), 'sokkan-ca-test-'));
  try {
    const certDir = join(dir, 'certs');
    const cmd = caLine.slice(4).replaceAll('/etc/ssl/certs', certDir);
    execFileSync('/bin/sh', ['-c', cmd], { stdio: 'pipe' });
    const pem = readFileSync(join(certDir, 'ca-certificates.crt'), 'utf8');
    const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
    assert.equal(certs.length, rootCertificates.length);
    assert.ok(certs.length > 0);
    for (const cert of certs) new X509Certificate(cert);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
