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
