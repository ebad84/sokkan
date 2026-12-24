import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_CADDYFILE,
  db,
  getResourcePrivateNetworks,
  getSetting,
  setSetting,
  type CaddySnapshotRow,
  type ProjectRow,
  type ServiceRow,
} from './db.ts';
import { domainsOverlap } from './domainOverlap.ts';
export { domainsOverlap };
import { connectContainerToNetwork, ensureDockerNetwork, isDockerAvailable } from './docker.ts';

const execFileAsync = promisify(execFile);

const BEGIN_MARKER = '# BEGIN MANAGED ROUTES';
const END_MARKER = '# END MANAGED ROUTES';

export function getCaddyfileDiskPath(): string | null {
  const raw = process.env.CADDYFILE_PATH?.trim();
  if (raw) {
    return path.resolve(raw);
  }
  const defaultVpsPath = '/etc/caddy/Caddyfile';
  if (fs.existsSync(defaultVpsPath)) {
    return defaultVpsPath;
  }
  return null;
}

export function getCaddyAdminUrl(): string | null {
  if (Object.prototype.hasOwnProperty.call(process.env, 'CADDY_ADMIN_URL')) {
    const raw = (process.env.CADDY_ADMIN_URL ?? '').trim();
    return raw ? raw.replace(/\/+$/, '') : null;
  }
  return 'http://127.0.0.1:2019';
}

export function getCaddyContainerConfigPath(diskPath: string | null): string {
  const explicit = process.env.CADDY_CONTAINER_CONFIG_PATH?.trim();
  if (explicit) return explicit;
  const filename = diskPath ? path.basename(diskPath) : 'Caddyfile';
  return path.posix.join('/etc/caddy', filename);
}

export function getCaddyContainerName(): string {
  const raw = process.env.CADDY_CONTAINER_NAME?.trim();
  return raw && /^[a-zA-Z0-9_.-]+$/.test(raw) ? raw : 'caddy';
}

export type CaddyMode = 'admin_api' | 'docker_exec' | 'cli' | 'none';

let caddyStatusCache: { value: { reachable: boolean; mode: CaddyMode }; expiresAt: number } | null = null;
const CADDY_STATUS_CACHE_TTL_MS = 15_000;

export function invalidateCaddyStatusCache(): void {
  caddyStatusCache = null;
}

export async function isCaddyAvailable(options?: { bypassCache?: boolean }): Promise<{ reachable: boolean; mode: CaddyMode }> {
  const now = Date.now();
  if (!options?.bypassCache && caddyStatusCache && caddyStatusCache.expiresAt > now) {
    return caddyStatusCache.value;
  }
  const cacheAndReturn = (value: { reachable: boolean; mode: CaddyMode }) => {
    caddyStatusCache = { value, expiresAt: Date.now() + CADDY_STATUS_CACHE_TTL_MS };
    return value;
  };
  const adminUrl = getCaddyAdminUrl();
  if (adminUrl) {
    try {
      const res = await fetch(`${adminUrl}/config/`, { signal: AbortSignal.timeout(1500) });
      if (res.ok || res.status === 404) {
        return cacheAndReturn({ reachable: true, mode: 'admin_api' });
      }
    } catch {
      // Fallback to Docker Exec / CLI check
    }
  }
  try {
    const containerName = getCaddyContainerName();
    await execFileAsync('docker', ['exec', containerName, 'caddy', 'version'], { timeout: 2500 });
    return cacheAndReturn({ reachable: true, mode: 'docker_exec' });
  } catch {
    // Fallback to local Caddy CLI check
  }
  try {
    await execFileAsync('caddy', ['version'], { timeout: 1500 });
    return cacheAndReturn({ reachable: true, mode: 'cli' });
  } catch {
    return cacheAndReturn({ reachable: false, mode: 'none' });
  }
}

export function validateDomainString(domain: string): boolean {
  const trimmed = domain.trim();
  if (!trimmed || trimmed.length > 253) return false;
  if (/\s/.test(trimmed)) return false;
  if (trimmed.includes('..') || trimmed.startsWith('.') || trimmed.endsWith('.')) return false;
  if (trimmed.includes('://') || trimmed.includes('/') || trimmed.includes('{') || trimmed.includes('}')) return false;
  // Reject bare wildcards or bare port catch-alls (e.g. "*", ":80", ":443")
  if (trimmed === '*' || trimmed.startsWith(':')) return false;
  // Split optional :port suffix
  const portMatch = trimmed.match(/^(.+):(\d{1,5})$/);
  const host = portMatch ? portMatch[1] : trimmed;
  if (portMatch) {
    const port = Number(portMatch[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (port === 80 || port === 443) {
      // Allow explicit host:80 / host:443 only when host is a real hostname (already checked non-empty)
    }
  }
  // Wildcard only allowed as leading "*." on a valid domain with at least two remaining labels
  const withoutWildcard = host.startsWith('*.') ? host.slice(2) : host;
  if (withoutWildcard.includes('*')) return false;
  if (!withoutWildcard || withoutWildcard.startsWith('.') || withoutWildcard.endsWith('.')) return false;
  const labels = withoutWildcard.split('.');
  if (labels.some((l) => !l || l.length > 63 || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(l))) {
    return false;
  }
  // Require at least one dot for non-localhost domains
  if (labels.length < 2 && withoutWildcard.toLowerCase() !== 'localhost') {
    return false;
  }
  return true;
}

export function extractManualCaddyDomains(caddyfileContent: string): string[] {
  if (!caddyfileContent) return [];
  let outside = caddyfileContent;
  const beginIdx = outside.indexOf(BEGIN_MARKER);
  const endIdx = outside.indexOf(END_MARKER);
  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    outside = outside.slice(0, beginIdx) + '\n' + outside.slice(endIdx + END_MARKER.length);
  }
  const domains: string[] = [];
  let depth = 0;
  for (const rawLine of outside.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (depth === 0 && line.endsWith('{')) {
      const header = line.slice(0, -1).trim();
      if (header && !header.startsWith('(') && !header.startsWith(':')) {
        for (const token of header.split(/[,\s]+/)) {
          const clean = token.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
          if (clean) domains.push(clean);
        }
      }
    }
    for (const ch of line) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth = Math.max(0, depth - 1);
    }
  }
  return domains;
}

export function findManualCaddyDomainConflict(domain: string, caddyfileContent: string): string | null {
  const target = domain.trim().toLowerCase().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!target) return null;
  const manualDomains = extractManualCaddyDomains(caddyfileContent);
  for (const m of manualDomains) {
    if (domainsOverlap(m, target)) {
      return m;
    }
  }
  return null;
}

export function renderManagedRoutesBlock(
  projects: ProjectRow[],
  services: ServiceRow[] = [],
): string {
  const activeProjects = projects.filter((p) => p.caddy_enabled === 1 && p.domain.trim().length > 0);
  const activeServices = services.filter((s) => s.caddy_enabled === 1 && s.domain.trim().length > 0);

  if (activeProjects.length === 0 && activeServices.length === 0) {
    return `${BEGIN_MARKER}\n# هنوز دامنه‌ای برای پروژه‌ها یا سرویس‌ها فعال نشده است\n${END_MARKER}`;
  }

  const projectBlocks = activeProjects.map((p) => {
    const safeDomain = p.domain.trim();
    const upstream = `sokkan-${p.slug}:${p.container_port}`;
    const extraLines = p.caddy_extra_directives
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => `  ${l}`)
      .join('\n');

    return `${safeDomain} {
  encode zstd gzip
  reverse_proxy ${upstream}${extraLines ? `\n${extraLines}` : ''}
}`;
  });

  const serviceBlocks = activeServices.map((s) => {
    const safeDomain = s.domain.trim();
    const upstream = `sokkan-${s.slug}:${s.container_port}`;
    return `${safeDomain} {
  encode zstd gzip
  reverse_proxy ${upstream}
}`;
  });

  return `${BEGIN_MARKER}\n${[...projectBlocks, ...serviceBlocks].join('\n\n')}\n${END_MARKER}`;
}

export function mergeManagedRoutesIntoCaddyfile(
  existingContent: string,
  projects: ProjectRow[],
  services: ServiceRow[] = [],
): string {
  const base = existingContent?.trim() ? existingContent : DEFAULT_CADDYFILE;
  const managedBlock = renderManagedRoutesBlock(projects, services);

  const beginIdx = base.indexOf(BEGIN_MARKER);
  const endIdx = base.indexOf(END_MARKER);

  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = base.slice(0, beginIdx).trimEnd();
    const after = base.slice(endIdx + END_MARKER.length).trimStart();
    return `${before}\n\n${managedBlock}${after ? `\n\n${after}` : '\n'}`;
  }

  return `${base.trimEnd()}\n\n${managedBlock}\n`;
}

export function checkCaddySyntaxLocally(content: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  let depth = 0;
  const lines = content.split('\n');

  lines.forEach((line, idx) => {
    const clean = line.replace(/#.*$/, '');
    for (const ch of clean) {
      if (ch === '{') depth += 1;
      if (ch === '}') depth -= 1;
      if (depth < 0) {
        errors.push(`خط ${idx + 1}: آکولاد بسته اضافی '}' وجود دارد.`);
        depth = 0;
      }
    }
  });

  if (depth !== 0) {
    errors.push('تعداد آکولادهای باز و بسته در Caddyfile برابر نیست.');
  }
  if (!content.trim()) {
    errors.push('محتوای Caddyfile نمی‌تواند خالی باشد.');
  }
  return { valid: errors.length === 0, errors };
}

function formatExecError(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const stderr = 'stderr' in err && typeof err.stderr === 'string' ? err.stderr.trim() : '';
    const stdout = 'stdout' in err && typeof err.stdout === 'string' ? err.stdout.trim() : '';
    if (stderr) return stderr;
    if (stdout) return stdout;
  }
  return err instanceof Error ? err.message : fallback;
}

export async function validateCaddyfile(
  content: string,
): Promise<{
  valid: boolean;
  errors: string[];
  validatedBy: 'caddy_api' | 'caddy_docker' | 'caddy_cli' | 'syntax_checker';
  reason?: 'invalid' | 'unavailable';
}> {
  const local = checkCaddySyntaxLocally(content);
  if (!local.valid) {
    return { valid: false, errors: local.errors, validatedBy: 'syntax_checker', reason: 'invalid' };
  }

  const caddyStatus = await isCaddyAvailable();
  if (caddyStatus.reachable && caddyStatus.mode === 'admin_api') {
    const adminUrl = getCaddyAdminUrl();
    if (adminUrl) {
      try {
        const res = await fetch(`${adminUrl}/adapt`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/caddyfile' },
          body: content,
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          const msg = await res.text();
          return {
            valid: false,
            errors: [msg || `خطای اعتبارسنجی Caddy Admin API (${res.status})`],
            validatedBy: 'caddy_api',
            reason: 'invalid',
          };
        }
        return { valid: true, errors: [], validatedBy: 'caddy_api' };
      } catch {
        // Fallback to local
      }
    }
  }

  if (caddyStatus.reachable && caddyStatus.mode === 'docker_exec') {
    const containerName = getCaddyContainerName();
    const diskPath = getCaddyfileDiskPath();
    if (diskPath && fs.existsSync(path.dirname(diskPath))) {
      const tmpName = `.Caddyfile.validate.${crypto.randomBytes(6).toString('hex')}.tmp`;
      const hostTmpPath = path.join(path.dirname(diskPath), tmpName);
      const containerDir = path.posix.dirname(getCaddyContainerConfigPath(diskPath));
      const containerTmpPath = path.posix.join(containerDir, tmpName);
      try {
        fs.writeFileSync(hostTmpPath, content, 'utf8');
        await execFileAsync(
          'docker',
          ['exec', containerName, 'caddy', 'validate', '--config', containerTmpPath, '--adapter', 'caddyfile'],
          { timeout: 8000 },
        );
        return { valid: true, errors: [], validatedBy: 'caddy_docker' };
      } catch (err) {
        return {
          valid: false,
          errors: [formatExecError(err, 'خطا در اعتبارسنجی Caddyfile داخل کانتینر Caddy')],
          validatedBy: 'caddy_docker',
          reason: 'invalid',
        };
      } finally {
        if (fs.existsSync(hostTmpPath)) {
          fs.unlinkSync(hostTmpPath);
        }
      }
    }
  }

  if (caddyStatus.reachable && caddyStatus.mode === 'cli') {
    const tmpPath = path.join('/tmp', `caddy-validate-${crypto.randomBytes(6).toString('hex')}.Caddyfile`);
    try {
      fs.writeFileSync(tmpPath, content, 'utf8');
      await execFileAsync('caddy', ['validate', '--config', tmpPath, '--adapter', 'caddyfile'], {
        timeout: 5000,
      });
      return { valid: true, errors: [], validatedBy: 'caddy_cli' };
    } catch (err) {
      return {
        valid: false,
        errors: [formatExecError(err, 'خطا در اعتبارسنجی Caddyfile')],
        validatedBy: 'caddy_cli',
        reason: 'invalid',
      };
    } finally {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    }
  }

  return {
    valid: false,
    errors: ['Caddy در دسترس نیست؛ اعتبارسنجی واقعی Caddyfile ممکن نشد. لطفاً اتصال کانتینر Caddy را بررسی کنید.'],
    validatedBy: 'syntax_checker',
    reason: 'unavailable',
  };
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

let caddyApplyQueue: Promise<unknown> = Promise.resolve();

function withCaddyApplyLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = caddyApplyQueue.then(fn, fn);
  caddyApplyQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function applyCaddyfile(
  content: string,
  note = 'به‌روزرسانی دستی Caddyfile',
): Promise<{
  ok: boolean;
  appliedToLiveCaddy: boolean;
  validatedBy: string;
  snapshotId: string;
  message: string;
}> {
  return withCaddyApplyLock(async () => {
    const validation = await validateCaddyfile(content);
    if (!validation.valid) {
      const err = new Error(validation.errors.join(' | ')) as Error & { caddyInvalidConfig?: boolean };
      err.caddyInvalidConfig = validation.reason !== 'unavailable';
      throw err;
    }

    const diskPath = getCaddyfileDiskPath();
    const prevDiskContent =
      diskPath && fs.existsSync(diskPath) ? fs.readFileSync(diskPath, 'utf8') : null;
    const prevContent = prevDiskContent ?? getSetting('caddyfile_content') ?? DEFAULT_CADDYFILE;
    let appliedToLiveCaddy = false;
    let wroteDisk = false;

    if (diskPath) {
      const parent = path.dirname(diskPath);
      if (fs.existsSync(parent)) {
        writeFileAtomic(diskPath, content);
        wroteDisk = true;
      }
    }

    const rollbackDisk = () => {
      if (wroteDisk && diskPath && fs.existsSync(path.dirname(diskPath))) {
        try {
          writeFileAtomic(diskPath, prevContent);
        } catch (rollbackErr) {
          console.warn('[caddy] rollback write failed:', rollbackErr instanceof Error ? rollbackErr.message : rollbackErr);
        }
      }
    };

    const caddyStatus = await isCaddyAvailable({ bypassCache: true });
    if (caddyStatus.reachable && caddyStatus.mode === 'admin_api') {
      const adminUrl = getCaddyAdminUrl();
      if (adminUrl) {
        try {
          const res = await fetch(`${adminUrl}/load`, {
            method: 'POST',
            headers: { 'Content-Type': 'text/caddyfile' },
            body: content,
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) {
            const errText = await res.text();
            rollbackDisk();
            throw new Error(`بارگذاری تنظیمات در Caddy با خطا مواجه شد و بازگردانی شد: ${errText}`);
          }
          appliedToLiveCaddy = true;
        } catch (err) {
          rollbackDisk();
          throw err;
        }
      }
    } else if (caddyStatus.reachable && caddyStatus.mode === 'docker_exec' && diskPath) {
      const containerName = getCaddyContainerName();
      const containerConfigPath = getCaddyContainerConfigPath(diskPath);
      try {
        await execFileAsync(
          'docker',
          ['exec', containerName, 'caddy', 'reload', '--config', containerConfigPath, '--adapter', 'caddyfile'],
          { timeout: 10000 },
        );
        appliedToLiveCaddy = true;
      } catch (err) {
        rollbackDisk();
        const msg = formatExecError(err, 'خطا در reload کردن کانتینر Caddy');
        throw new Error(`خطا در اعمال Caddyfile روی کانتینر Caddy و بازگشت خودکار به نسخه قبلی: ${msg}`);
      }
    } else if (caddyStatus.reachable && caddyStatus.mode === 'cli' && diskPath) {
      try {
        await execFileAsync('caddy', ['reload', '--config', diskPath, '--adapter', 'caddyfile'], {
          timeout: 8000,
        });
        appliedToLiveCaddy = true;
      } catch (err) {
        rollbackDisk();
        const msg = formatExecError(err, 'خطا در reload کردن Caddy');
        throw new Error(`خطا در اعمال Caddyfile و بازگشت خودکار به نسخه قبلی: ${msg}`);
      }
    }

    setSetting('caddyfile_content', content);
    const snapshotId = `snap_${crypto.randomBytes(6).toString('hex')}`;
    db.prepare(
      'INSERT INTO caddy_snapshots (id, content, note, applied, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(snapshotId, content, note, appliedToLiveCaddy ? 1 : 0, new Date().toISOString());

    return {
      ok: true,
      appliedToLiveCaddy,
      validatedBy: validation.validatedBy,
      snapshotId,
      message: appliedToLiveCaddy
        ? 'تغییرات روی Caddy زنده سرور با موفقیت اعمال و Reload شد.'
        : 'تنظیمات فقط در فایل و دیتابیس ذخیره شد (اتصال به Caddy زنده برقرار نبود — روی سرور با docker exec caddy caddy reload اعمال کنید).',
    };
  });
}

export async function ensureCaddyNetworkBridge(
  projects: ProjectRow[],
  services: ServiceRow[],
): Promise<void> {
  const dockerUp = await isDockerAvailable();
  if (!dockerUp) return;
  const caddyContainer = getCaddyContainerName();
  const netOptions = new Map<string, { internal: boolean; subnet?: string; ownerUserId: string }>();

  const collectNetworks = (resourceType: 'project' | 'service', meta: ProjectRow | ServiceRow) => {
    if (meta.caddy_enabled !== 1 || !meta.domain.trim()) return;
    for (const n of getResourcePrivateNetworks(resourceType, meta.id, meta.private_network_id, meta.owner_user_id)) {
      if (n.internal_only === 0) {
        netOptions.set(n.docker_name, {
          internal: false,
          subnet: n.subnet || undefined,
          ownerUserId: n.owner_user_id,
        });
      }
    }
  };
  for (const p of projects) collectNetworks('project', p);
  for (const s of services) collectNetworks('service', s);

  for (const [netName, options] of netOptions) {
    await ensureDockerNetwork(netName, options);
    const attached = await connectContainerToNetwork(caddyContainer, netName);
    if (!attached) {
      console.warn(`[caddy] failed to attach ${caddyContainer} to network ${netName}`);
    }
  }
}

/** Current Caddyfile, preferring the on-disk file so manual disk edits are never lost. */
export function readStoredCaddyfile(): string {
  const diskPath = getCaddyfileDiskPath();
  if (diskPath && fs.existsSync(diskPath)) {
    try {
      const text = fs.readFileSync(diskPath, 'utf8');
      if (text.trim()) return text;
    } catch {
      // Fall back to the database copy.
    }
  }
  return getSetting('caddyfile_content') ?? DEFAULT_CADDYFILE;
}

/** Persist a Caddyfile for later manual/live apply when Caddy is unreachable during restore. */
export function storeCaddyfileFallback(content: string): void {
  const diskPath = getCaddyfileDiskPath();
  if (diskPath && fs.existsSync(path.dirname(diskPath))) {
    try {
      writeFileAtomic(diskPath, content);
    } catch {
      // Database copy below still preserves the content.
    }
  }
  setSetting('caddyfile_content', content);
}

export async function syncProjectsToCaddyfile(note = 'همگام‌سازی خودکار مسیرهای پروژه'): Promise<void> {
  const projects = db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all() as ProjectRow[];
  const services = db.prepare('SELECT * FROM services ORDER BY created_at ASC').all() as ServiceRow[];
  await ensureCaddyNetworkBridge(projects, services).catch((err) => {
    console.warn('[caddy] network bridge warning:', err instanceof Error ? err.message : err);
  });
  const current = readStoredCaddyfile();
  const next = mergeManagedRoutesIntoCaddyfile(current, projects, services);
  if (next !== current) {
    await applyCaddyfile(next, note);
  }
}

export function listCaddySnapshots(limit = 20): CaddySnapshotRow[] {
  return db
    .prepare('SELECT * FROM caddy_snapshots ORDER BY created_at DESC LIMIT ?')
    .all(limit) as CaddySnapshotRow[];
}
