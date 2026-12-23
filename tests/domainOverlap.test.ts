import { test } from 'node:test';
import assert from 'node:assert/strict';
import { domainsOverlap } from '../server/domainOverlap.ts';

test('domainsOverlap detects exact, wildcard and wildcard-vs-wildcard conflicts', () => {
  assert.equal(domainsOverlap('app.example.com', 'APP.example.com'), true);
  assert.equal(domainsOverlap('*.example.com', 'app.example.com'), true);
  assert.equal(domainsOverlap('app.example.com', '*.example.com'), true);
  assert.equal(domainsOverlap('*.example.com', 'example.com'), false);
  assert.equal(domainsOverlap('*.example.com', '*.sub.example.com'), true);
  assert.equal(domainsOverlap('*.example.com', '*.other.com'), false);
  assert.equal(domainsOverlap('https://app.example.com:443', 'app.example.com'), true);
  assert.equal(domainsOverlap('', 'app.example.com'), false);
});
