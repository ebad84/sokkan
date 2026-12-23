/** Defaults for directly deployed app containers. Compose owns its own limits. */
export function projectResourceArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const memory = Number(env.PROJECT_MEMORY_MB || 512);
  const cpus = Number(env.PROJECT_CPUS || 1);
  const pids = Number(env.PROJECT_PIDS_LIMIT || 256);
  if (!Number.isInteger(memory) || memory < 64 || memory > 32768) throw new Error('PROJECT_MEMORY_MB must be between 64 and 32768.');
  if (!Number.isFinite(cpus) || cpus < 0.1 || cpus > 64) throw new Error('PROJECT_CPUS must be between 0.1 and 64.');
  if (!Number.isInteger(pids) || pids < 32 || pids > 65536) throw new Error('PROJECT_PIDS_LIMIT must be between 32 and 65536.');
  return ['--memory', `${memory}m`, '--cpus', String(cpus), '--pids-limit', String(pids)];
}

/** CPU/PID limits for one-click template service containers (memory is per-service). */
export function serviceResourceArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const cpus = Number(env.SERVICE_CPUS || 1);
  const pids = Number(env.SERVICE_PIDS_LIMIT || 256);
  if (!Number.isFinite(cpus) || cpus < 0.1 || cpus > 64) throw new Error('SERVICE_CPUS must be between 0.1 and 64.');
  if (!Number.isInteger(pids) || pids < 32 || pids > 65536) throw new Error('SERVICE_PIDS_LIMIT must be between 32 and 65536.');
  return ['--cpus', String(cpus), '--pids-limit', String(pids)];
}

/** Maximum number of services a non-admin user may create (0 disables quota). */
export function resolveServiceQuota(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MAX_SERVICES_PER_USER?.trim();
  if (!raw) return 25;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10000) {
    throw new Error('MAX_SERVICES_PER_USER must be an integer between 0 and 10000.');
  }
  return parsed;
}

/** Deterministic, collision-free volume name for a template service volume. */
export function serviceVolumeName(slug: string, volumeName: string): string {
  return `sokkan-svc-${slug}-${volumeName}`.replace(/[^a-zA-Z0-9_.-]/g, '-');
}
