/** Validate argv for the command passed after the image, without a shell. */
export function validateContainerCommand(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64 || value.some(x => typeof x !== 'string' || x.length > 4096 || x.includes('\0'))) {
    throw new Error('فرمان باید آرایه‌ای از حداکثر ۶۴ رشته معتبر باشد.');
  }
  return value as string[];
}

// Dangerous docker run flags that are never allowed in project "extra run args".
// The list intentionally excludes documented admin features such as --entrypoint.
const DENIED_DOCKER_RUN_FLAGS = new Set([
  '--privileged',
  '--cap-add',
  '--security-opt',
  '--device',
  '--device-cgroup-rule',
  '--device-read-bps',
  '--device-write-bps',
  '--device-read-iops',
  '--device-write-iops',
  '--network',
  '--net',
  '--network-alias',
  '--net-alias',
  '--ipc',
  '--pid',
  '--uts',
  '--userns',
  '--userns-remap',
  '--cgroup-parent',
  '--cgroupns',
  '-v',
  '--volume',
  '--volumes-from',
  '--mount',
  '--env-file',
  '--name',
  '--memory',
  '-m',
  '--memory-swap',
  '--memory-reservation',
  '--memory-swappiness',
  '--cpus',
  '-c',
  '--cpu-shares',
  '--cpu-period',
  '--cpu-quota',
  '--cpu-rt-period',
  '--cpu-rt-runtime',
  '--cpuset-cpus',
  '--cpuset-mems',
  '--pids-limit',
  '--ulimit',
  '--oom-kill-disable',
  '--blkio-weight',
  '--group-add',
  '--runtime',
]);

/** Validate admin-supplied extra `docker run` flags before the image name. */
export function validateDockerRunArgs(value: unknown): string[] {
  const args = validateContainerCommand(value);
  for (const arg of args) {
    if (!arg.startsWith('-')) continue;
    // Reject all single-dash shorthand flags (e.g. -v/:/host, -m0, -c64) to avoid attached-value bypasses.
    if (!arg.startsWith('--')) {
      throw new Error(`پرچم کوتاه docker run غیرمجاز است: ${arg}`);
    }
    const eqIndex = arg.indexOf('=');
    const flag = (eqIndex === -1 ? arg : arg.slice(0, eqIndex)).toLowerCase();
    if (DENIED_DOCKER_RUN_FLAGS.has(flag)) {
      throw new Error(`پرچم docker run غیرمجاز است: ${flag}`);
    }
  }
  return args;
}
