import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectResourceArgs, resolveServiceQuota, serviceResourceArgs, serviceVolumeName } from '../server/resourceLimits.ts';

test('direct project containers receive bounded and configurable resource limits', () => {
  assert.deepEqual(projectResourceArgs({}), ['--memory', '512m', '--cpus', '1', '--pids-limit', '256']);
  assert.deepEqual(projectResourceArgs({PROJECT_MEMORY_MB:'1024', PROJECT_CPUS:'0.5', PROJECT_PIDS_LIMIT:'512'}), ['--memory', '1024m', '--cpus', '0.5', '--pids-limit', '512']);
  assert.throws(() => projectResourceArgs({PROJECT_MEMORY_MB:'-1'}));
  assert.throws(() => projectResourceArgs({PROJECT_CPUS:'nan'}));
  assert.throws(() => projectResourceArgs({PROJECT_PIDS_LIMIT:'0'}));
});

test('service containers always receive CPU and PID limits and slug-prefixed volume names are deterministic', () => {
  assert.deepEqual(serviceResourceArgs({}), ['--cpus', '1', '--pids-limit', '256']);
  assert.deepEqual(serviceResourceArgs({SERVICE_CPUS:'0.5', SERVICE_PIDS_LIMIT:'128'}), ['--cpus', '0.5', '--pids-limit', '128']);
  assert.throws(() => serviceResourceArgs({SERVICE_CPUS:'nan'}));
  assert.throws(() => serviceResourceArgs({SERVICE_PIDS_LIMIT:'0'}));
  assert.equal(resolveServiceQuota({}), 25);
  assert.equal(resolveServiceQuota({MAX_SERVICES_PER_USER:'0'}), 0);
  assert.throws(() => resolveServiceQuota({MAX_SERVICES_PER_USER:'-1'}));
  assert.equal(serviceVolumeName('app', 'data'), 'sokkan-svc-app-data');
  assert.equal(serviceVolumeName('app', '../bad name'), 'sokkan-svc-app-..-bad-name');
});
