import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateContainerCommand, validateDockerRunArgs } from '../server/containerCommand.ts';

test('container command is argv, never shell text', () => {
  assert.deepEqual(validateContainerCommand(['echo', 'hello; touch /tmp/nope']), ['echo', 'hello; touch /tmp/nope']);
  assert.deepEqual(validateContainerCommand([]), []);
  assert.throws(() => validateContainerCommand('echo hello'));
  assert.throws(() => validateContainerCommand(['abc\0def']));
  assert.throws(() => validateContainerCommand(new Array(65).fill('x')));
});

test('dockerRunArgs rejects host-escaping and limit-overriding docker flags but keeps safe extras', () => {
  assert.deepEqual(validateDockerRunArgs(['--entrypoint', '/bin/sh']), ['--entrypoint', '/bin/sh']);
  assert.deepEqual(validateDockerRunArgs(['--label', 'demo=1']), ['--label', 'demo=1']);
  for (const bad of [
    ['--privileged'],
    ['--cap-add=NET_ADMIN'],
    ['--network', 'host'],
    ['--pid=host'],
    ['--volume', '/:/host'],
    ['-v', '/etc:/host'],
    ['--mount', 'type=bind,source=/,target=/host'],
    ['--env-file', '/app/data/project-envs/victim.env'],
    ['--memory', '0'],
    ['--cpus=64'],
    ['--pids-limit', '0'],
    ['--security-opt=seccomp=unconfined'],
    ['--group-add', '0'],
  ]) {
    assert.throws(() => validateDockerRunArgs(bad), new RegExp(bad[0].split('=')[0]));
  }
});
