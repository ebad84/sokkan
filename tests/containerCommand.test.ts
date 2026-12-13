import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateContainerCommand } from '../server/containerCommand.ts';

test('container command is argv, never shell text', () => {
  assert.deepEqual(validateContainerCommand(['echo', 'hello; touch /tmp/nope']), ['echo', 'hello; touch /tmp/nope']);
  assert.deepEqual(validateContainerCommand([]), []);
  assert.throws(() => validateContainerCommand('echo hello'));
  assert.throws(() => validateContainerCommand(['abc\0def']));
  assert.throws(() => validateContainerCommand(new Array(65).fill('x')));
});
