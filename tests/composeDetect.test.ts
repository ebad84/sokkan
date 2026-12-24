import test from 'node:test';
import assert from 'node:assert/strict';
import { pickComposeWebService } from '../src/lib/composeDetect.ts';

test('pickComposeWebService detects the single web service with build and exposed port', () => {
  const services = [
    { name: 'db', ports: [], hasBuild: false, image: 'postgres:16' },
    { name: 'web', ports: [8000], hasBuild: true },
  ];
  assert.equal(pickComposeWebService(services), 'web');
});

test('pickComposeWebService prefers conventional names and single candidates but avoids ambiguity', () => {
  assert.equal(pickComposeWebService([{ name: 'only', ports: [], hasBuild: true }]), 'only');
  assert.equal(pickComposeWebService([]), '');
  assert.equal(pickComposeWebService(undefined), '');
  assert.equal(
    pickComposeWebService([
      { name: 'api', ports: [8000], hasBuild: true },
      { name: 'worker', ports: [], hasBuild: true },
    ]),
    'api',
  );
  assert.equal(
    pickComposeWebService([
      { name: 'web', ports: [3000], hasBuild: true },
      { name: 'api', ports: [8000], hasBuild: true },
    ]),
    'web',
  );
  assert.equal(
    pickComposeWebService([
      { name: 'frontend-a', ports: [3000], hasBuild: true },
      { name: 'frontend-b', ports: [3001], hasBuild: true },
    ]),
    '',
  );
  assert.equal(
    pickComposeWebService([
      { name: 'db', ports: [], hasBuild: false, image: 'postgres:16' },
      { name: 'cache', ports: [], hasBuild: false, image: 'redis:7' },
    ]),
    '',
  );
});
