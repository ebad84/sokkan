import fs from 'node:fs';

export const DEFAULT_WORKSPACE_GROUP_GID = 10001;

/** Parse WORKSPACE_GROUP_GID; 0 disables group-add and setgid management. */
export function resolveWorkspaceGroupGid(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKSPACE_GROUP_GID?.trim();
  if (!raw) return DEFAULT_WORKSPACE_GROUP_GID;
  const num = Number(raw);
  if (num === 0) return 0;
  if (!Number.isInteger(num) || num < 1000 || num > 65535) {
    throw new Error('WORKSPACE_GROUP_GID must be 0 or an integer between 1000 and 65535.');
  }
  return num;
}

export function workspaceGroupArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const gid = resolveWorkspaceGroupGid(env);
  return gid > 0 ? ['--group-add', String(gid)] : [];
}

/**
 * Non-recursively apply shared group + setgid (2775) to a workspace directory.
 * Never follows symlinks and never runs recursively.
 */
export function ensureWorkspaceGroupDir(dirPath: string, gid = resolveWorkspaceGroupGid()): void {
  if (gid <= 0) return;
  if (!fs.existsSync(dirPath)) return;
  const stat = fs.lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      fs.chownSync(dirPath, stat.uid, gid);
    }
    fs.chmodSync(dirPath, 0o2775);
  } catch {
    // Non-fatal on non-POSIX or unprivileged hosts
  }
}
