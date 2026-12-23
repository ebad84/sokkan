import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function validateNodeBuildCommand(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\0\r\n]/.test(value)) {
    throw new Error('دستور بیلد باید یک خط غیرخالی و حداکثر ۴۰۹۶ نویسه باشد.');
  }
  return value.trim();
}

export function renderNodeDockerfile(command: string): string {
  return `FROM node:22.22-bookworm AS builder\nWORKDIR /app\nCOPY . .\nRUN ${JSON.stringify(['/bin/sh', '-c', validateNodeBuildCommand(command)])}\nFROM node:22.22-bookworm-slim\nWORKDIR /app\nENV NODE_ENV=production\nCOPY --from=builder /app /app\nCMD ["npm", "start"]\n`;
}

export function createNodeBuildFiles(workspace: string, command: string): { dockerfile: string; cleanup: () => void } {
  const dockerfile = `.sokkan-build-${randomBytes(16).toString('hex')}.Dockerfile`;
  const fullPath = path.join(workspace, dockerfile);
  const ignorePath = `${fullPath}.dockerignore`;
  const sourceIgnore = path.join(workspace, '.dockerignore');
  const originalIgnore = fs.existsSync(sourceIgnore) ? fs.readFileSync(sourceIgnore, 'utf8') : '';
  const ignores = '\n.git\n.env\n.env.*\n!.env.example\nnode_modules\n*.sqlite\n*.sqlite3\n*.db\n*.db-*\n*.sqlite-*\n*.sqlite3-*\n.sokkan-build-*.Dockerfile*\n';
  let dockerCreated = false, ignoreCreated = false;
  const cleanup = () => { if (ignoreCreated) fs.rmSync(ignorePath, { force: true }); if (dockerCreated) fs.rmSync(fullPath, { force: true }); };
  try {
    fs.writeFileSync(fullPath, renderNodeDockerfile(command), { flag: 'wx', mode: 0o600 }); dockerCreated = true;
    fs.writeFileSync(ignorePath, originalIgnore + ignores, { flag: 'wx', mode: 0o600 }); ignoreCreated = true;
    return { dockerfile, cleanup };
  } catch (e) { cleanup(); throw e; }
}
