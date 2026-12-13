import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectResourceArgs } from '../server/resourceLimits.ts';

test('direct project containers receive bounded and configurable resource limits', () => {
  assert.deepEqual(projectResourceArgs({}), ['--memory', '512m', '--cpus', '1', '--pids-limit', '256']);
  assert.deepEqual(projectResourceArgs({PROJECT_MEMORY_MB:'1024', PROJECT_CPUS:'0.5', PROJECT_PIDS_LIMIT:'512'}), ['--memory', '1024m', '--cpus', '0.5', '--pids-limit', '512']);
  assert.throws(() => projectResourceArgs({PROJECT_MEMORY_MB:'-1'}));
  assert.throws(() => projectResourceArgs({PROJECT_CPUS:'nan'}));
  assert.throws(() => projectResourceArgs({PROJECT_PIDS_LIMIT:'0'}));
});
