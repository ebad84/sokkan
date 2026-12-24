import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import YAML from 'yaml';
import { decryptSecret, generateId, tryDecryptSecret } from './crypto.ts';
import { ensureCaddyNetworkBridge, getCaddyContainerName, readStoredCaddyfile, syncProjectsToCaddyfile } from './caddy.ts';
import {
  db,
  getDataDir,
  getResourcePrivateNetworks,
  getWorkspacesDir,
  pruneOldRecords,
  type DeploymentRow,
  type ProjectRow,
  type ServiceRow,
} from './db.ts';
import { buildSafeChildEnv } from './safeEnv.ts';
import { ensureWorkspaceGroupDir, resolveWorkspaceGroupGid, workspaceGroupArgs } from './workspaceGroup.ts';
import {
  connectContainerToNetwork,
  ensureDockerNetwork,
  getSystemHostMetrics,
  isDockerAvailable,
  isGitAvailable,
  inspectDockerNetwork,
  listDockerContainers,
} from './docker.ts';
import {
  fetchLatestGitHubCommit,
  inspectGitHubRepo,
  parseGitHubRepoUrl,
  validateBranchName,
} from './github.ts';
import { resolveGitHubTokenForRepo } from './githubApp.ts';
import { createNodeBuildFiles } from './nodeBuild.ts';
import { validateContainerCommand, validateDockerRunArgs } from './containerCommand.ts';
import { projectResourceArgs } from './resourceLimits.ts';
import { deploymentTimeoutSignal, getDeploymentTimeoutMinutes } from './deploymentTimeout.ts';
import { assertRealPathInside, prepareFreshCloneWorkspace } from './workspaceSafety.ts';
import { safeGitUpdateArgs } from './gitUpdate.ts';
import { dockerCapture, prepareComposeIngress, verifyComposeIngress } from './composeDeploymentIngress.ts';

export interface DeployProgressEvent {
  current_step: string;
  current_step_label: string;
  progress_percent: number;
  last_log_line: string;
}

export const deployLogBus = new EventEmitter();
deployLogBus.setMaxListeners(100);
const activeBuilds = new Set<string>();
let queueRunning = false;
let pollingInFlight = false;

export function hasActiveBuild(projectId?: string): boolean {
  if (projectId) {
    if (activeBuilds.has(projectId)) return true;
    return Boolean(
      db.prepare("SELECT 1 FROM deployments WHERE project_id = ? AND status = 'building'").get(projectId),
    );
  }
  if (activeBuilds.size > 0) return true;
  return Boolean(
    db.prepare("SELECT 1 FROM deployments WHERE status = 'building'").get(),
  );
}
const progressState = new Map<
  string,
  { step: string; label: string; percent: number; lastLine: string; lastFlushMs: number }
>();

function setDeployProgress(
  deploymentId: string,
  step: string,
  label: string,
  percent: number,
  lastLine?: string,
  forceFlush = true,
): void {
  const prev = progressState.get(deploymentId);
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const finalLine = lastLine !== undefined ? lastLine.slice(0, 240) : (prev?.lastLine ?? "");
  const now = Date.now();
  const shouldFlush = forceFlush || !prev || now - prev.lastFlushMs >= 1000;

  progressState.set(deploymentId, {
    step,
    label,
    percent: clamped,
    lastLine: finalLine,
    lastFlushMs: shouldFlush ? now : (prev?.lastFlushMs ?? now),
  });

  if (shouldFlush) {
    db.prepare(
      "UPDATE deployments SET current_step = ?, current_step_label = ?, progress_percent = ?, last_log_line = ? WHERE id = ?",
    ).run(step, label, clamped, finalLine, deploymentId);
  }

  const payload: DeployProgressEvent = {
    current_step: step,
    current_step_label: label,
    progress_percent: clamped,
    last_log_line: finalLine,
  };
  deployLogBus.emit(`progress:${deploymentId}`, payload);
}

function inferProgressFromLogLine(deploymentId: string, cleanLine: string): void {
  const cur = progressState.get(deploymentId);
  if (!cur) return;

  let nextStep = cur.step;
  let nextLabel = cur.label;
  let nextPercent = cur.percent;
  let stageChanged = false;

  // Classic docker builder: "Step 12/39 : ..."
  const classicStep = cleanLine.match(/^Step\s+(\d+)\/(\d+)\s*:/i);
  if (classicStep) {
    const stepNum = Number(classicStep[1]);
    const total = Math.max(1, Number(classicStep[2]));
    const mapped = 26 + Math.round((stepNum / total) * 46);
    nextStep = "build";
    nextLabel = `بیلد داکر · مرحله ${stepNum} از ${total}`;
    nextPercent = Math.max(cur.percent, Math.min(73, mapped));
    stageChanged = true;
  }

  // BuildKit step: "#14 [api builder 8/12] RUN ..."
  const buildkitStep = cleanLine.match(/^#\d+\s+\[([^\]]+?)\s+(\d+)\/(\d+)\]/);
  if (!stageChanged && buildkitStep) {
    const targetName = buildkitStep[1].trim().split(/\s+/)[0] || "docker";
    const stepNum = Number(buildkitStep[2]);
    const total = Math.max(1, Number(buildkitStep[3]));
    const mapped = 26 + Math.round((stepNum / total) * 46);
    nextStep = "build";
    nextLabel = `بیلد ${targetName} · مرحله ${stepNum} از ${total}`;
    nextPercent = Math.max(cur.percent, Math.min(73, mapped));
    stageChanged = true;
  }

  // Docker compose image building/built
  const imgBuilding = cleanLine.match(/Image\s+(\S+)\s+Building/i);
  if (!stageChanged && imgBuilding) {
    const shortName = imgBuilding[1].split("-").slice(-1)[0] || imgBuilding[1];
    nextStep = "build";
    nextLabel = `در حال ساخت ایمیج ${shortName}...`;
    nextPercent = Math.max(cur.percent, 34);
    stageChanged = true;
  }
  const imgBuilt = cleanLine.match(/Image\s+(\S+)\s+Built/i);
  if (!stageChanged && imgBuilt) {
    const shortName = imgBuilt[1].split("-").slice(-1)[0] || imgBuilt[1];
    nextStep = "build";
    nextLabel = `ایمیج ${shortName} آماده شد`;
    nextPercent = Math.max(cur.percent, Math.min(74, cur.percent + 10));
    stageChanged = true;
  }

  // Docker pull layers
  if (!stageChanged && /\b(Pulling|Downloading|Extracting)\b/i.test(cleanLine)) {
    nextStep = "build";
    nextLabel = "در حال دریافت لایه‌های ایمیج...";
    nextPercent = Math.max(cur.percent, Math.min(68, cur.percent + 2));
  }

  // Docker compose container lifecycle
  const containerMatch = cleanLine.match(/Container\s+(\S+)\s+(Creating|Created|Starting|Started|Waiting|Healthy)/i);
  if (!stageChanged && containerMatch) {
    const rawName = containerMatch[1];
    const shortName = rawName.replace(/^sokkan-/, "");
    const action = containerMatch[2].toLowerCase();
    nextStep = "deploy";
    stageChanged = true;
    if (action === "creating" || action === "created") {
      nextLabel = `ساخت کانتینر ${shortName}...`;
      nextPercent = Math.max(cur.percent, 77);
    } else if (action === "starting" || action === "started") {
      nextLabel = `راه‌اندازی کانتینر ${shortName}...`;
      nextPercent = Math.max(cur.percent, 82);
    } else if (action === "waiting") {
      nextLabel = `انتظار برای سلامت سرویس (Healthcheck): ${shortName}...`;
      nextPercent = Math.max(cur.percent, 86);
    } else if (action === "healthy") {
      nextLabel = `سرویس ${shortName} سالم و آماده شد`;
      nextPercent = Math.max(cur.percent, 90);
    }
  }

  setDeployProgress(deploymentId, nextStep, nextLabel, nextPercent, cleanLine, stageChanged);
}

export const DEFAULT_GHCR_MIRROR = 'mirror-ghcr.pkg.shecan.ir';

function getConfiguredGhcrMirror(): string {
  const raw = (process.env.GHCR_MIRROR || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (raw && /^[a-zA-Z0-9.-]+(?::[0-9]{1,5})?$/.test(raw)) {
    return raw;
  }
  return DEFAULT_GHCR_MIRROR;
}

function rewriteGhcrImageToMirror(imageRef: string, mirrorHost: string): string {
  return imageRef.replace(/^ghcr\.io\//i, `${mirrorHost}/`);
}

export function rewriteComposeGhcrImagesYaml(rawYaml: string, mirrorHost: string): { yaml: string; changed: boolean } {
  const doc = YAML.parseDocument(rawYaml);
  const services = doc.get('services');
  let changed = false;
  if (YAML.isMap(services)) {
    for (const pair of services.items) {
      const svc = pair.value;
      if (!YAML.isMap(svc)) continue;
      const imageVal = svc.get('image');
      if (typeof imageVal === 'string' && /^ghcr\.io\//i.test(imageVal.trim())) {
        svc.set('image', rewriteGhcrImageToMirror(imageVal.trim(), mirrorHost));
        changed = true;
      }
    }
  }
  return { yaml: changed ? doc.toString() : rawYaml, changed };
}

function createMirroredComposeFile(
  workspaceDir: string,
  composeRelPath: string,
  mirrorHost: string,
): { filePath: string; changed: boolean } {
  const fullPath = assertRealPathInside(workspaceDir, composeRelPath, { mustExist: true });
  const raw = fs.readFileSync(fullPath, 'utf8');
  const { yaml: rewritten, changed } = rewriteComposeGhcrImagesYaml(raw, mirrorHost);
  const mirrorRel = `.sokkan-ghcr-mirror-${generateId('m')}.compose.yml`;
  fs.writeFileSync(path.join(workspaceDir, mirrorRel), rewritten, { mode: 0o600, flag: 'wx' });
  return { filePath: mirrorRel, changed };
}

function sanitizeSlug(slug: string): string {
  if (!/^[a-z0-9-]+$/.test(slug)) {
    throw new Error('اسلاگ پروژه فقط می‌تواند شامل حروف کوچک انگلیسی، عدد و خط تیره باشد.');
  }
  return slug;
}

function resolveProjectWorkspace(slug: string): string {
  const safeSlug = sanitizeSlug(slug);
  const baseDir = getWorkspacesDir();
  const target = path.resolve(baseDir, safeSlug);
  if (!target.startsWith(baseDir + path.sep)) {
    throw new Error('مسیر کاری پروژه خارج از دایرکتوری مجاز است.');
  }
  return target;
}

export function resolveProjectWorkspacePath(slug: string): string | null {
  try {
    return resolveProjectWorkspace(slug);
  } catch {
    return null;
  }
}

export function cleanupProjectWorkspace(slug: string): void {
  try {
    const workspaceDir = resolveProjectWorkspace(slug);
    if (fs.existsSync(workspaceDir)) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
    const extEnv = path.join(getDataDir(), 'project-envs', `${sanitizeSlug(slug)}.env`);
    if (fs.existsSync(extEnv)) {
      fs.unlinkSync(extEnv);
    }
  } catch {
    // Ignore cleanup errors for non-existent or invalid workspace paths
  }
}

function resolveConfinedBuildFile(
  workspaceDir: string,
  requestedPath: string,
  fallbackFile: string,
): string {
  const relRaw = (requestedPath || fallbackFile).trim().replace(/^\/+/, '');
  const confined = assertRealPathInside(workspaceDir, relRaw || fallbackFile);
  const realBase = fs.realpathSync(workspaceDir);
  return path.relative(realBase, confined);
}

function scrubSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 6) {
      out = out.split(s).join('***');
      const encoded = encodeURIComponent(s);
      if (encoded !== s) {
        out = out.split(encoded).join('***');
      }
    }
  }
  return out;
}

const MAX_DEPLOY_LOG_BYTES = 2 * 1024 * 1024;
const LOG_FLUSH_INTERVAL_MS = 500;
const logBuffers = new Map<string, { pending: string; totalBytes: number; truncated: boolean; timer: NodeJS.Timeout | null }>();

function flushDeployLogBuffer(deploymentId: string): void {
  const buf = logBuffers.get(deploymentId);
  if (!buf) return;
  if (buf.timer) {
    clearTimeout(buf.timer);
    buf.timer = null;
  }
  if (!buf.pending) return;
  const chunk = buf.pending;
  buf.pending = '';
  try {
    db.prepare('UPDATE deployments SET logs = logs || ? WHERE id = ?').run(chunk, deploymentId);
  } catch (err) {
    console.warn('[cicd] failed to flush deploy logs:', err instanceof Error ? err.message : err);
  }
}

function finalizeDeployLogBuffer(deploymentId: string): void {
  flushDeployLogBuffer(deploymentId);
  logBuffers.delete(deploymentId);
}

function appendDeployLog(deploymentId: string, line: string, secretsToMask: string[] = []): void {
  const safeLine = secretsToMask.length > 0 ? scrubSecrets(line, secretsToMask) : line;
  const trimmed = safeLine.trim();
  let buf = logBuffers.get(deploymentId);
  if (!buf) {
    buf = { pending: '', totalBytes: 0, truncated: false, timer: null };
    logBuffers.set(deploymentId, buf);
  }
  if (buf.totalBytes >= MAX_DEPLOY_LOG_BYTES) {
    if (!buf.truncated) {
      buf.truncated = true;
      const notice = `[${new Date().toISOString().slice(11, 19)}] ... (حجم لاگ به سقف ۲ مگابایت رسید و ادامه خلاصه شد)\n`;
      buf.pending += notice;
      deployLogBus.emit(`log:${deploymentId}`, notice);
      flushDeployLogBuffer(deploymentId);
    }
    return;
  }
  const stamped = `[${new Date().toISOString().slice(11, 19)}] ${safeLine}\n`;
  buf.totalBytes += Buffer.byteLength(stamped, 'utf8');
  buf.pending += stamped;
  if (!buf.timer) {
    buf.timer = setTimeout(() => flushDeployLogBuffer(deploymentId), LOG_FLUSH_INTERVAL_MS);
    buf.timer.unref?.();
  }
  deployLogBus.emit(`log:${deploymentId}`, stamped);
  if (trimmed) {
    inferProgressFromLogLine(deploymentId, trimmed);
  }
}

function attachLineStream(
  stream: NodeJS.ReadableStream,
  deploymentId: string,
  secretsToMask: string[],
): () => void {
  const decoder = new StringDecoder('utf8');
  let remainder = '';
  const flushLine = (line: string) => {
    if (line.trim()) appendDeployLog(deploymentId, line, secretsToMask);
  };
  stream.on('data', (chunk: Buffer) => {
    remainder += decoder.write(chunk);
    const lines = remainder.split(/\r?\n/);
    remainder = lines.pop() ?? '';
    for (const l of lines) flushLine(l);
  });
  return () => {
    remainder += decoder.end();
    if (remainder.trim()) flushLine(remainder);
    remainder = '';
  };
}

export function runCommandSafe(
  cmd: string,
  args: string[],
  cwd: string,
  deploymentId: string,
  extraEnv?: Record<string, string>,
  secretsToMask: string[] = [],
): Promise<number> {
  const minutes = getDeploymentTimeoutMinutes();
  const signal = deploymentTimeoutSignal(minutes);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: false,
      // Changes apply to commands started after saving the setting.
      signal,
      env: buildSafeChildEnv({
        DOCKER_BUILDKIT: '1',
        COMPOSE_DOCKER_CLI_BUILD: '1',
        ...(extraEnv ?? {}),
      }),
    });

    const flushOut = attachLineStream(child.stdout, deploymentId, secretsToMask);
    const flushErr = attachLineStream(child.stderr, deploymentId, secretsToMask);

    child.on('error', (err) => {
      flushOut();
      flushErr();
      reject(signal?.aborted ? new Error(`مهلت ${minutes} دقیقه‌ای اجرای دستور به پایان رسید.`) : err);
    });
    child.on('close', (code) => {
      flushOut();
      flushErr();
      resolve(code ?? 1);
    });
  });
}

function validateDockerImageRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(trimmed) || trimmed.includes('..')) {
    throw new Error('آدرس ایمیج داکر (GHCR) نامعتبر است.');
  }
  return trimmed;
}

function createTempDockerConfigDir(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokkan-docker-cfg-'));
  fs.chmodSync(dir, 0o700);
  return {
    dir,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    },
  };
}

function dockerLoginGhcr(
  username: string,
  token: string,
  cwd: string,
  deploymentId: string,
  dockerConfigDir: string,
  secretsToMask: string[] = [],
): Promise<number> {
  const minutes = getDeploymentTimeoutMinutes();
  const signal = deploymentTimeoutSignal(minutes);
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['login', 'ghcr.io', '-u', username, '--password-stdin'], {
      cwd,
      shell: false,
      signal,
      env: buildSafeChildEnv({ DOCKER_CONFIG: dockerConfigDir }),
    });
    const flushOut = attachLineStream(child.stdout, deploymentId, secretsToMask);
    const flushErr = attachLineStream(child.stderr, deploymentId, secretsToMask);
    child.on('error', (err) => {
      flushOut();
      flushErr();
      reject(signal?.aborted ? new Error(`مهلت ${minutes} دقیقه‌ای ورود به رجیستری به پایان رسید.`) : err);
    });
    child.on('close', (code) => {
      flushOut();
      flushErr();
      resolve(code ?? 1);
    });
    child.stdin.write(token + '\n');
    child.stdin.end();
  });
}

function buildGitAuthEnv(token: string): Record<string, string> {
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

function getProjectEnvFilePath(slug: string): string {
  const safeSlug = sanitizeSlug(slug);
  const envDir = path.join(getDataDir(), 'project-envs');
  if (!fs.existsSync(envDir)) {
    fs.mkdirSync(envDir, { recursive: true, mode: 0o700 });
  }
  return path.join(envDir, `${safeSlug}.env`);
}

function formatEnvFileContent(entries: Array<[string, string]>): string {
  return (
    entries
      .map(([k, v]) => {
        const raw = String(v ?? '').replace(/\0/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        // Docker --env-file treats literal newlines as record separators; escape them cleanly.
        return `${k}=${raw.replace(/\n/g, '\\n')}`;
      })
      .join('\n') + '\n'
  );
}

function parseEnvVarsJson(raw: string): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export async function triggerDeployment(
  projectId: string,
  triggerType: 'manual' | 'webhook' | 'polling',
  requestedByAdminId = '',
): Promise<DeploymentRow> {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
    | ProjectRow
    | undefined;
  if (!project) {
    throw new Error('پروژه پیدا نشد.');
  }

  let parsedRunArgs: string[] = [];
  try {
    parsedRunArgs = validateDockerRunArgs(JSON.parse(project.docker_run_args_json));
  } catch {
    throw new Error('تنظیمات docker_run_args_json پروژه نامعتبر است.');
  }
  const owner = db.prepare('SELECT role, is_active FROM users WHERE id = ?').get(project.owner_user_id) as { role: string; is_active: number } | undefined;
  if (owner && owner.is_active !== 1) {
    throw new Error('مالک این پروژه غیرفعال است؛ تا فعال‌سازی مجدد امکان استقرار وجود ندارد.');
  }
  if ((project.build_mode === 'compose' || project.build_mode === 'nodejs' || parsedRunArgs.length > 0) && !requestedByAdminId && (!owner || owner.role !== 'admin' || owner.is_active !== 1)) {
    throw new Error('استقرار Compose یا گزینه‌های سفارشی Docker نیازمند مدیر فعال است.');
  }

  const dockerUp = await isDockerAvailable();
  const gitUp = await isGitAvailable();
  if (!dockerUp || !gitUp) throw new Error('دیپلوی واقعی نیازمند دسترسی به Docker و Git است.');
  const executionMode = 'vps' as const;

  const deploymentId = generateId('dep');
  const now = new Date().toISOString();

  // Atomic check-and-insert: no awaits are allowed inside this transaction so concurrent
  // webhook/polling requests cannot bypass deduplication and flood the global queue.
  const queuedResult = db.transaction((): { kind: 'existing'; row: DeploymentRow } | { kind: 'created' } => {
    const existingBuilding = db
      .prepare("SELECT id, current_step FROM deployments WHERE project_id = ? AND status = 'building'")
      .all(project.id) as Array<{ id: string; current_step: string }>;
    const queuedAlready = existingBuilding.some((d) => d.current_step === 'queued');
    if (triggerType === 'webhook' && queuedAlready) {
      const existing = db
        .prepare("SELECT * FROM deployments WHERE project_id = ? AND status = 'building' AND current_step = 'queued' ORDER BY started_at DESC LIMIT 1")
        .get(project.id) as DeploymentRow | undefined;
      if (existing) return { kind: 'existing', row: existing };
    }
    if (triggerType !== 'webhook' && (activeBuilds.has(project.id) || existingBuilding.length > 0)) {
      throw new Error('یک فرآیند بیلد و دیپلوی برای این پروژه هم‌اکنون در حال اجرا است.');
    }
    db.prepare(
      `INSERT INTO deployments (id, project_id, trigger_type, status, commit_sha, commit_message, logs, started_at, execution_mode, current_step, current_step_label, progress_percent, last_log_line, requested_by_admin_id)
       VALUES (?, ?, ?, 'building', ?, ?, '', ?, ?, 'queued', 'در صف استقرار', 0, '', ?)`,
    ).run(
      deploymentId,
      project.id,
      triggerType,
      project.last_commit_sha || '',
      project.last_commit_msg || '',
      now,
      executionMode,
      requestedByAdminId,
    );
    db.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?').run(
      'building',
      now,
      project.id,
    );
    return { kind: 'created' };
  }).immediate();

  if (queuedResult.kind === 'existing') {
    return queuedResult.row;
  }

  // A single in-process worker drains the persisted SQLite queue; no extra service.
  void pumpDeployQueue();
  return db.prepare('SELECT * FROM deployments WHERE id = ?').get(deploymentId) as DeploymentRow;
}

async function pumpDeployQueue(): Promise<void> {
  if (queueRunning) return;
  queueRunning = true;
  try {
    for (;;) {
      const job = db.prepare(`SELECT id, project_id, requested_by_admin_id FROM deployments
        WHERE status = 'building' AND current_step = 'queued' ORDER BY started_at, rowid LIMIT 1`).get() as
        | { id: string; project_id: string; requested_by_admin_id: string } | undefined;
      if (!job) break;
      const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(job.project_id) as ProjectRow | undefined;
      if (!project) {
        db.prepare("UPDATE deployments SET status = 'failed', finished_at = ?, current_step = 'failed' WHERE id = ?")
          .run(new Date().toISOString(), job.id);
        continue;
      }
      // Re-check authorization at execution, including queued jobs surviving restarts.
      const admin = job.requested_by_admin_id && db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'admin' AND is_active = 1").get(job.requested_by_admin_id);
      const owner = db.prepare('SELECT role, is_active FROM users WHERE id = ?').get(project.owner_user_id) as { role: string; is_active: number } | undefined;
      if (owner && owner.is_active !== 1) {
        const message = 'حساب مالک پروژه غیرفعال شده است؛ استقرار انجام نشد.';
        db.prepare("UPDATE deployments SET status = 'failed', finished_at = ?, current_step = 'failed', current_step_label = ?, logs = logs || ? WHERE id = ?")
          .run(new Date().toISOString(), message, message, job.id);
        db.prepare("UPDATE projects SET status = 'error', updated_at = ? WHERE id = ?").run(new Date().toISOString(), project.id);
        deployLogBus.emit(`done:${job.id}`, 'failed');
        continue;
      }
      let jobRunArgs: string[] = [];
      try {
        jobRunArgs = validateDockerRunArgs(JSON.parse(project.docker_run_args_json));
      } catch {
        const message = 'تنظیمات docker_run_args_json پروژه نامعتبر است.';
        db.prepare("UPDATE deployments SET status = 'failed', finished_at = ?, current_step = 'failed', current_step_label = ?, logs = logs || ? WHERE id = ?")
          .run(new Date().toISOString(), message, message, job.id);
        db.prepare("UPDATE projects SET status = 'error', updated_at = ? WHERE id = ?").run(new Date().toISOString(), project.id);
        deployLogBus.emit(`done:${job.id}`, 'failed');
        continue;
      }
      if ((project.build_mode === 'compose' || project.build_mode === 'nodejs' || jobRunArgs.length > 0) && !admin && (!owner || owner.role !== 'admin' || owner.is_active !== 1)) {
        const message = 'دسترسی لازم برای استقرار Compose دیگر معتبر نیست.';
        db.prepare("UPDATE deployments SET status = 'failed', finished_at = ?, current_step = 'failed', current_step_label = ?, logs = logs || ? WHERE id = ?")
          .run(new Date().toISOString(), message, message, job.id);
        db.prepare("UPDATE projects SET status = 'error', updated_at = ? WHERE id = ?").run(new Date().toISOString(), project.id);
        deployLogBus.emit(`done:${job.id}`, 'failed');
        continue;
      }
      activeBuilds.add(project.id);
      try {
        // Claim before awaiting: recovery marks interrupted work failed, not queued.
        setDeployProgress(job.id, 'git', 'شروع پایپ‌لاین دیپلوی...', 5);
        await executePipeline(project, job.id, 'vps', Boolean(admin));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'خطای ناشناخته';
        db.prepare("UPDATE deployments SET status = 'failed', finished_at = ?, current_step = 'failed', current_step_label = ?, logs = logs || ? WHERE id = ?")
          .run(new Date().toISOString(), 'خطای استقرار', message, job.id);
        db.prepare("UPDATE projects SET status = 'error', updated_at = ? WHERE id = ?").run(new Date().toISOString(), project.id);
        deployLogBus.emit(`done:${job.id}`, 'failed');
      } finally {
        finalizeDeployLogBuffer(job.id);
        activeBuilds.delete(project.id);
        progressState.delete(job.id);
        try {
          pruneOldRecords();
        } catch {
          // Non-fatal maintenance
        }
      }
    }
  } finally {
    queueRunning = false;
  }
}

async function executePipeline(
  project: ProjectRow,
  deploymentId: string,
  executionMode: 'vps' | 'sandbox',
  adminInitiated: boolean,
): Promise<void> {
  let manualPat = '';
  let envMap: Record<string, string> = {};
  let latestCommitShaForFailure = '';
  let secretsToMask: string[] = [];
  const tempDockerCfg = createTempDockerConfigDir();
  const dockerConfigEnv = { DOCKER_CONFIG: tempDockerCfg.dir };
  try {
    manualPat = decryptSecret(project.github_token_enc);
    envMap = parseEnvVarsJson(decryptSecret(project.env_vars_enc));
  } catch (decErr) {
    tempDockerCfg.cleanup();
    const msg = decErr instanceof Error ? decErr.message : 'خطا در رمزگشایی اسرار پروژه.';
    appendDeployLog(deploymentId, `خطا: ${msg}`);
    flushDeployLogBuffer(deploymentId);
    const doneAt = new Date().toISOString();
    setDeployProgress(deploymentId, 'failed', 'خطای رمزگشایی اسرار', 0);
    db.prepare("UPDATE deployments SET status = 'failed', finished_at = ? WHERE id = ?").run(doneAt, deploymentId);
    db.prepare("UPDATE projects SET status = 'error', updated_at = ? WHERE id = ?").run(doneAt, project.id);
    deployLogBus.emit(`done:${deploymentId}`, 'failed');
    return;
  }
  let token = manualPat;

  try {
    // Validate limits before touching an existing container.
    const resourceArgs = project.build_mode !== 'compose' ? projectResourceArgs() : [];
    const containerCommand = validateContainerCommand(JSON.parse(project.container_command_json));
    const dockerRunArgs = validateDockerRunArgs(JSON.parse(project.docker_run_args_json));
    setDeployProgress(deploymentId, 'git', 'بررسی اتصال و آخرین کامیت گیتهاب...', 8);
    appendDeployLog(deploymentId, `شروع پایپ‌لاین برای «${project.name}» (${project.slug})`);
    const { owner, repo, canonicalUrl } = parseGitHubRepoUrl(project.repo_url);
    const resolvedAuth = await resolveGitHubTokenForRepo(
      owner,
      manualPat,
      project.github_installation_id || undefined,
      adminInitiated || (db.prepare('SELECT role FROM users WHERE id = ? AND is_active = 1').get(project.owner_user_id) as { role: string } | undefined)?.role === 'admin',
    );
    token = resolvedAuth.token;
    const ghcrUsername = resolvedAuth.username || owner;
    if (resolvedAuth.source === 'github_app') {
      appendDeployLog(deploymentId, 'احراز هویت گیتهاب از طریق توکن موقت GitHub App انجام شد.');
    }
    const deployStrategy = project.deploy_strategy === 'github_actions' ? 'github_actions' : 'local';
    const branch = validateBranchName(project.branch);

    appendDeployLog(deploymentId, `بررسی آخرین کامیت در شاخه ${branch} از گیتهاب...`);
    const latestCommit = await fetchLatestGitHubCommit(canonicalUrl, branch, token);
    if (latestCommit) {
      if (latestCommit.sha) latestCommitShaForFailure = latestCommit.sha;
      db.prepare('UPDATE deployments SET commit_sha = ?, commit_message = ? WHERE id = ?').run(
        latestCommit.sha,
        latestCommit.message,
        deploymentId,
      );
      appendDeployLog(
        deploymentId,
        `کامیت شناسایی شد: ${latestCommit.shortSha} — ${latestCommit.message}`,
      );
    }

    if (executionMode === 'sandbox') {
      throw new Error('اجرای پیش‌نمایش (sandbox) غیرفعال است؛ دیپلوی نیازمند Docker و Git است.');
    }

    // Real VPS Execution Mode
    const workspaceDir = resolveProjectWorkspace(project.slug);
    const gitAuthEnv = buildGitAuthEnv(token);
    secretsToMask = token ? [token, Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')] : [];
    const captureCheckedOutSha = async (): Promise<string> => {
      return await new Promise<string>((resolve) => {
        const child = spawn('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir, shell: false, env: buildSafeChildEnv() });
        let out = '';
        child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
        child.on('close', (code) => resolve(code === 0 ? out.trim() : ''));
        child.on('error', () => resolve(''));
      });
    };

    setDeployProgress(deploymentId, 'git', `دریافت سورس‌کد از شاخه ${branch}...`, 15);
    if (!fs.existsSync(path.join(workspaceDir, '.git'))) {
      appendDeployLog(deploymentId, `کلون کردن مخزن در ${workspaceDir}...`, secretsToMask);
      prepareFreshCloneWorkspace(workspaceDir);
      ensureWorkspaceGroupDir(workspaceDir);
      const cloneCode = await runCommandSafe(
        'git',
        ['clone', '--branch', branch, '--single-branch', canonicalUrl, '.'],
        workspaceDir,
        deploymentId,
        gitAuthEnv,
        secretsToMask,
      );
      if (cloneCode !== 0) {
        throw new Error(`عملیات git clone با کد ${cloneCode} متوقف شد.`);
      }
    } else {
      ensureWorkspaceGroupDir(workspaceDir);
      appendDeployLog(deploymentId, `دریافت آپدیت‌های جدید از شاخه ${branch}...`, secretsToMask);
      // Ensure origin URL stays tokenless on disk (.git/config)
      await runCommandSafe(
        'git',
        ['remote', 'set-url', 'origin', canonicalUrl],
        workspaceDir,
        deploymentId,
        undefined,
        secretsToMask,
      );
      const fetchCode = await runCommandSafe(
        'git',
        ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
        workspaceDir,
        deploymentId,
        gitAuthEnv,
        secretsToMask,
      );
      if (fetchCode !== 0) {
        throw new Error(`عملیات git fetch با کد ${fetchCode} ناموفق بود.`);
      }
      // Switch branch cleanly when target branch changed
      const currentBranch = await new Promise<string>((resolve) => {
        const child = spawn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workspaceDir, shell: false, env: buildSafeChildEnv() });
        let out = '';
        child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
        child.on('close', (code) => resolve(code === 0 ? out.trim() : ''));
        child.on('error', () => resolve(''));
      });
      if (currentBranch && currentBranch !== branch) {
        appendDeployLog(deploymentId, `تغییر شاخه کاری از ${currentBranch} به ${branch}...`, secretsToMask);
        const coCode = await runCommandSafe(
          'git',
          ['checkout', '-B', branch, `origin/${branch}`],
          workspaceDir,
          deploymentId,
          undefined,
          secretsToMask,
        );
        if (coCode !== 0) {
          throw new Error(`تغییر شاخه به ${branch} ناموفق بود (کد ${coCode}).`);
        }
      } else {
        // Point FETCH_HEAD at the fetched branch before safe fast-forward merge
        await runCommandSafe(
          'git',
          ['fetch', 'origin', branch],
          workspaceDir,
          deploymentId,
          gitAuthEnv,
          secretsToMask,
        );
        const resetCode = await runCommandSafe(
          'git',
          safeGitUpdateArgs,
          workspaceDir,
          deploymentId,
          undefined,
          secretsToMask,
        );
        if (resetCode !== 0) {
          throw new Error(`به‌روزرسانی امن فایل‌های کاری با کد ${resetCode} ناموفق بود؛ تغییرات محلی یا تاریخچه شاخه (force-push) را بررسی کنید.`);
        }
      }
    }

    const checkedOutSha = await captureCheckedOutSha();
    if (checkedOutSha) {
      latestCommitShaForFailure = checkedOutSha;
      db.prepare('UPDATE deployments SET commit_sha = ? WHERE id = ?').run(checkedOutSha, deploymentId);
    }

    setDeployProgress(deploymentId, 'env', 'آماده‌سازی متغیرهای محیطی و شبکه داکر...', 22);
    // Keep project .env outside workspaceDir so docker build contexts never bake secrets into image layers.
    const externalEnvFilePath = getProjectEnvFilePath(project.slug);
    const validEnvEntries = Object.entries(envMap).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
    let activeEnvFilePath: string | null = null;
    if (validEnvEntries.length > 0) {
      fs.writeFileSync(externalEnvFilePath, formatEnvFileContent(validEnvEntries), { mode: 0o600 });
      activeEnvFilePath = externalEnvFilePath;
      appendDeployLog(deploymentId, `فایل متغیرهای محیطی با ${validEnvEntries.length} متغیر در مسیر امن خارج از فضای ساخت نوشته شد.`);
    } else {
      if (fs.existsSync(externalEnvFilePath)) {
        fs.unlinkSync(externalEnvFilePath);
      }
      const repoEnvPath = path.join(workspaceDir, '.env');
      if (fs.existsSync(repoEnvPath)) {
        try {
          const repoEnvStat = fs.lstatSync(repoEnvPath);
          if (!repoEnvStat.isFile() || repoEnvStat.isSymbolicLink()) {
            throw new Error('symlink or non-regular .env is not allowed');
          }
          if (repoEnvStat.size > 256 * 1024) {
            throw new Error('.env is too large');
          }
          const realRepoEnvPath = assertRealPathInside(workspaceDir, '.env', { mustExist: true });
          const repoEnvContent = fs.readFileSync(realRepoEnvPath, 'utf8');
          fs.writeFileSync(externalEnvFilePath, repoEnvContent, { mode: 0o600 });
          activeEnvFilePath = externalEnvFilePath;
          appendDeployLog(deploymentId, 'از فایل .env موجود در ریپو/ورک‌اسپیس استفاده شد (کپی امن به مسیر مدیریت‌شده).');
        } catch {
          appendDeployLog(deploymentId, 'فایل .env موجود در ریپو نادیده گرفته شد (سیملینک یا مسیر نامعتبر).');
        }
      }
    }
    const composeEnvFileArgs = activeEnvFilePath ? ['--env-file', activeEnvFilePath] : [];

    const privateNets = getResourcePrivateNetworks('project', project.id, project.private_network_id, project.owner_user_id);
    const fallbackNetwork = process.env.DOCKER_NETWORK?.trim() || 'web';
    const primaryNet = privateNets[0]?.docker_name || fallbackNetwork;

    if (privateNets.length > 0) {
      for (const pNet of privateNets) {
        await ensureDockerNetwork(pNet.docker_name, {
          internal: pNet.internal_only === 1,
          subnet: pNet.subnet || undefined,
          ownerUserId: pNet.owner_user_id,
        });
      }
    } else {
      await ensureDockerNetwork(fallbackNetwork);
    }

    const containerName = `sokkan-${project.slug}`;
    // Caddy's shared network is used only by the selected web service, not the entire stack.
    const runCompose = async (composeFile: string, upFlags: string[], composeEnv?: Record<string, string>) => {
      const baseArgs = ['compose', '-p', containerName, ...composeEnvFileArgs, '-f', composeFile];
      const shouldRoute = project.caddy_enabled === 1 && Boolean(project.domain.trim());
      const mergedComposeEnv = { ...dockerConfigEnv, ...(composeEnv ?? {}) };
      const capture = dockerCapture(workspaceDir, mergedComposeEnv, getDeploymentTimeoutMinutes() * 60_000);
      let ingress: Awaited<ReturnType<typeof prepareComposeIngress>> | undefined;
      try {
        if (shouldRoute) {
          ingress = await prepareComposeIngress(
            capture,
            baseArgs,
            project.compose_web_service,
            primaryNet,
            containerName,
            resolveWorkspaceGroupGid(),
            privateNets.slice(1).map((n) => n.docker_name),
          );
          await ensureDockerNetwork(primaryNet);
          const caddyName = getCaddyContainerName();
          const caddyAttached = await connectContainerToNetwork(caddyName, primaryNet);
          const network = await inspectDockerNetwork(primaryNet);
          if (!caddyAttached || !network || !network.containers.some(c => c.name === caddyName || c.id === caddyName)) {
            throw new Error('اتصال Caddy به شبکه مشترک تأیید نشد؛ نام کانتینر و شبکه Caddy را بررسی کنید.');
          }
          appendDeployLog(deploymentId, `سرویس وب Compose: ${ingress.service}؛ شبکه ${primaryNet} و نام ${containerName}.`);
        }
        const effectiveArgs = ingress ? [...baseArgs, '-f', ingress.override] : baseArgs;
        const code = await runCommandSafe('docker', [...effectiveArgs, 'up', ...upFlags], workspaceDir, deploymentId, mergedComposeEnv, secretsToMask);
        if (code !== 0) throw new Error(`اجرای docker compose ناموفق بود (کد ${code}).`);
        if (ingress) {
          await verifyComposeIngress(capture, effectiveArgs, ingress);
          appendDeployLog(deploymentId, 'اتصال شبکه و نام مستعار سرویس وب Compose تأیید شد؛ آماده‌بودن برنامه بررسی نشده است.');
        }
      } finally { ingress?.cleanup(); }
    };

    if (deployStrategy === 'github_actions') {
      const mirrorHost = getConfiguredGhcrMirror();
      const useMirrorExplicit = project.use_ghcr_mirror === 1;

      setDeployProgress(
        deploymentId,
        'build',
        useMirrorExplicit
          ? `دریافت ایمیج آماده از میرور شکن (${mirrorHost})...`
          : 'دریافت ایمیج‌های آماده از GHCR...',
        35,
      );
      appendDeployLog(
        deploymentId,
        useMirrorExplicit
          ? `حالت GitHub Actions فعال است — دریافت مستقیم ایمیج از میرور شکن (${mirrorHost}) بدون بیلد روی VPS...`
          : 'حالت GitHub Actions فعال است — بدون بیلد روی VPS، دریافت مستقیم ایمیج آماده (GHCR)...',
      );
      if (token && !useMirrorExplicit) {
        appendDeployLog(
          deploymentId,
          `احراز هویت در رجیستری ghcr.io (${resolvedAuth.source === 'github_app' ? 'GitHub App' : `حساب ${owner}`})...`,
          secretsToMask,
        );
        const loginCode = await dockerLoginGhcr(
          ghcrUsername,
          token,
          workspaceDir,
          deploymentId,
          tempDockerCfg.dir,
          secretsToMask,
        );
        if (loginCode !== 0) {
          appendDeployLog(
            deploymentId,
            'هشدار: ورود به ghcr.io ناموفق بود (برای ایمیج‌های عمومی مشکلی نیست؛ برای ایمیج خصوصی دسترسی read:packages لازم است).',
          );
        }
      }

      if (project.build_mode === 'compose') {
        const defaultGhcrFile = fs.existsSync(path.join(workspaceDir, 'docker-compose.ghcr.yml'))
          ? 'docker-compose.ghcr.yml'
          : project.build_file_path || 'docker-compose.yml';
        const composeFile = resolveConfinedBuildFile(
          workspaceDir,
          project.actions_compose_file.trim() || defaultGhcrFile,
          'docker-compose.ghcr.yml',
        );
        let activeComposeFile = composeFile;
        let mirrorTempFile: string | null = null;
        let composeEnv: Record<string, string> | undefined;

        try {
          if (useMirrorExplicit) {
            const mirrored = createMirroredComposeFile(workspaceDir, composeFile, mirrorHost);
            activeComposeFile = mirrored.filePath;
            mirrorTempFile = path.join(workspaceDir, mirrored.filePath);
            composeEnv = { GHCR_REGISTRY: mirrorHost };
            appendDeployLog(
              deploymentId,
              `دریافت ایمیج‌ها از طریق میرور شکن (${mirrorHost}) با فایل ${composeFile}...`,
            );
            const pullCode = await runCommandSafe(
              'docker',
              ['compose', '-p', containerName, ...composeEnvFileArgs, '-f', activeComposeFile, 'pull'],
              workspaceDir,
              deploymentId,
              { ...dockerConfigEnv, ...composeEnv },
              secretsToMask,
            );
            if (pullCode !== 0) {
              throw new Error(
                `دریافت ایمیج از میرور شکن (${mirrorHost}) ناموفق بود (کد ${pullCode}). توجه: میرور شکن فقط ایمیج‌های عمومی GHCR را پشتیبانی می‌کند.`,
              );
            }
          } else {
            appendDeployLog(deploymentId, `دریافت ایمیج‌های آماده با ${composeFile} (docker compose pull)...`);
            const pullCode = await runCommandSafe(
              'docker',
              ['compose', '-p', containerName, ...composeEnvFileArgs, '-f', composeFile, 'pull'],
              workspaceDir,
              deploymentId,
              dockerConfigEnv,
              secretsToMask,
            );
            if (pullCode !== 0) {
              // Automatic fallback to Shecan GHCR mirror when direct ghcr.io pull fails
              const mirrored = createMirroredComposeFile(workspaceDir, composeFile, mirrorHost);
              mirrorTempFile = path.join(workspaceDir, mirrored.filePath);
              if (mirrored.changed) {
                setDeployProgress(deploymentId, 'build', `تلاش مجدد با میرور شکن (${mirrorHost})...`, 50);
                appendDeployLog(
                  deploymentId,
                  `دریافت مستقیم از ghcr.io ناموفق بود (کد ${pullCode}) — تلاش خودکار با میرور شکن (${mirrorHost})...`,
                );
                const mirrorPullCode = await runCommandSafe(
                  'docker',
                  ['compose', '-p', containerName, ...composeEnvFileArgs, '-f', mirrored.filePath, 'pull'],
                  workspaceDir,
                  deploymentId,
                  { ...dockerConfigEnv, GHCR_REGISTRY: mirrorHost },
                  secretsToMask,
                );
                if (mirrorPullCode !== 0) {
                  throw new Error(
                    `دریافت ایمیج‌های آماده (docker compose pull) از ghcr.io و میرور شکن ناموفق بود (کد ${mirrorPullCode}).`,
                  );
                }
                activeComposeFile = mirrored.filePath;
                composeEnv = { GHCR_REGISTRY: mirrorHost };
              } else {
                throw new Error(`دریافت ایمیج‌های آماده (docker compose pull) ناموفق بود (کد ${pullCode}).`);
              }
            }
          }

          setDeployProgress(deploymentId, 'deploy', `راه‌اندازی سرویس‌ها (${composeFile})...`, 76);
          appendDeployLog(deploymentId, `اجرای سرویس‌ها بدون بیلد محلی (${composeFile})...`);
          await runCompose(activeComposeFile, ['-d', '--no-build', '--remove-orphans'], composeEnv);
        } finally {
          if (mirrorTempFile && fs.existsSync(mirrorTempFile)) {
            fs.rmSync(mirrorTempFile, { force: true });
          }
        }
      } else {
        const directImageRef = validateDockerImageRef(
          project.ghcr_image.trim() || `ghcr.io/${owner.toLowerCase()}/${repo.toLowerCase()}:latest`,
        );
        const mirroredImageRef = rewriteGhcrImageToMirror(directImageRef, mirrorHost);
        const isGhcrImage = /^ghcr\.io\//i.test(directImageRef);

        let imageToRun = useMirrorExplicit && isGhcrImage ? mirroredImageRef : directImageRef;

        appendDeployLog(deploymentId, `دریافت ایمیج آماده ${imageToRun}...`);
        const pullCode = await runCommandSafe(
          'docker',
          ['pull', imageToRun],
          workspaceDir,
          deploymentId,
          dockerConfigEnv,
          secretsToMask,
        );
        if (pullCode !== 0) {
          if (!useMirrorExplicit && isGhcrImage) {
            appendDeployLog(
              deploymentId,
              `دریافت مستقیم از ghcr.io ناموفق بود (کد ${pullCode}) — تلاش خودکار با میرور شکن (${mirroredImageRef})...`,
            );
            const mirrorPullCode = await runCommandSafe(
              'docker',
              ['pull', mirroredImageRef],
              workspaceDir,
              deploymentId,
              dockerConfigEnv,
              secretsToMask,
            );
            if (mirrorPullCode !== 0) {
              throw new Error(
                `دریافت ایمیج ${directImageRef} (و میرور شکن) ناموفق بود (کد ${mirrorPullCode}).`,
              );
            }
            imageToRun = mirroredImageRef;
          } else {
            throw new Error(`دریافت ایمیج ${imageToRun} ناموفق بود (کد ${pullCode}).`);
          }
        }

        setDeployProgress(deploymentId, 'deploy', `راه‌اندازی کانتینر ${containerName}...`, 78);
        appendDeployLog(deploymentId, `جایگزینی کانتینر ${containerName} روی شبکه ${primaryNet}...`);
        await runCommandSafe('docker', ['rm', '-f', containerName], workspaceDir, deploymentId).catch(
          () => 0,
        );

        const runArgs = [
          'run',
          '-d',
          '--name',
          containerName,
          '--network',
          primaryNet,
          '--network-alias',
          project.slug,
          '--restart',
          'unless-stopped',
          '--label',
          'sokkan.managed=true',
          '--label',
          `sokkan.project=${project.slug}`,
          '--label',
          `sokkan.owner=${project.owner_user_id}`,
        ];
        if (activeEnvFilePath && fs.existsSync(activeEnvFilePath)) {
          runArgs.push('--env-file', activeEnvFilePath);
        }
        runArgs.push(...workspaceGroupArgs(), ...resourceArgs, ...dockerRunArgs, imageToRun, ...containerCommand);

        const runCode = await runCommandSafe('docker', runArgs, workspaceDir, deploymentId);
        if (runCode !== 0) {
          throw new Error(`اجرای کانتینر جدید با خطا مواجه شد (کد ${runCode}).`);
        }

        for (const extraNet of privateNets.slice(1)) {
          appendDeployLog(deploymentId, `اتصال کانتینر به شبکه خصوصی ${extraNet.name} (${extraNet.docker_name})...`);
          const attached = await connectContainerToNetwork(containerName, extraNet.docker_name, [project.slug]);
          if (!attached) {
            throw new Error(`اتصال کانتینر به شبکه ${extraNet.docker_name} ناموفق بود.`);
          }
        }
      }
    } else if (project.build_mode === 'compose') {
      const composeFile = resolveConfinedBuildFile(
        workspaceDir,
        project.build_file_path,
        'docker-compose.yml',
      );
      setDeployProgress(deploymentId, 'build', `ساخت و اجرای سرویس‌ها با BuildKit (${composeFile})...`, 30);
      appendDeployLog(deploymentId, `اجرای docker compose (BuildKit) با فایل ${composeFile}...`);
      await runCompose(composeFile, ['-d', '--build', '--remove-orphans']);
    } else {
      const dockerfileRel = project.build_mode === 'nodejs' ? '' : resolveConfinedBuildFile(workspaceDir, project.build_file_path, 'Dockerfile');
      const contextRel = project.dockerfile_context?.trim() || '.';
      assertRealPathInside(workspaceDir, contextRel, { allowRoot: true, mustExist: true });

      if (project.build_mode === 'nodejs' && contextRel !== '.') throw new Error('حالت Node.js فقط کانتکست ریشه پروژه را پشتیبانی می‌کند.');
      const imageTag = `${containerName}:latest`;
      setDeployProgress(deploymentId, 'build', `ساخت ایمیج داکر ${imageTag} با BuildKit...`, 30);
      appendDeployLog(deploymentId, `ساخت ایمیج داکر ${imageTag} با BuildKit...`);
      const nodeFiles = project.build_mode === 'nodejs' ? createNodeBuildFiles(workspaceDir, project.node_build_command) : null;
      let buildCode: number;
      try {
        buildCode = await runCommandSafe('docker', ['build', '-t', imageTag, '-f', nodeFiles?.dockerfile ?? dockerfileRel, contextRel], workspaceDir, deploymentId, undefined, secretsToMask);
      } finally { nodeFiles?.cleanup(); }
      if (buildCode !== 0) {
        throw new Error(`ساخت ایمیج داکر ناموفق بود (کد ${buildCode}).`);
      }

      appendDeployLog(deploymentId, `جایگزینی کانتینر ${containerName} روی شبکه ${primaryNet}...`);
      await runCommandSafe('docker', ['rm', '-f', containerName], workspaceDir, deploymentId).catch(
        () => 0,
      );

      const runArgs = [
        'run',
        '-d',
        '--name',
        containerName,
        '--network',
        primaryNet,
        '--network-alias',
        project.slug,
        '--restart',
        'unless-stopped',
        '--label',
        'sokkan.managed=true',
        '--label',
        `sokkan.project=${project.slug}`,
        '--label',
        `sokkan.owner=${project.owner_user_id}`,
      ];
      if (activeEnvFilePath && fs.existsSync(activeEnvFilePath)) {
        runArgs.push('--env-file', activeEnvFilePath);
      }
      runArgs.push(...workspaceGroupArgs(), ...resourceArgs, ...dockerRunArgs, imageTag, ...containerCommand);

      const runCode = await runCommandSafe('docker', runArgs, workspaceDir, deploymentId);
      if (runCode !== 0) {
        throw new Error(`اجرای کانتینر جدید با خطا مواجه شد (کد ${runCode}).`);
      }

      for (const extraNet of privateNets.slice(1)) {
        appendDeployLog(deploymentId, `اتصال کانتینر به شبکه خصوصی ${extraNet.name} (${extraNet.docker_name})...`);
        const attached = await connectContainerToNetwork(containerName, extraNet.docker_name, [project.slug]);
        if (!attached) {
          throw new Error(`اتصال کانتینر به شبکه ${extraNet.docker_name} ناموفق بود.`);
        }
      }

      // Clean up dangling image layers left behind by direct docker build (non-fatal)
      await runCommandSafe('docker', ['image', 'prune', '-f'], workspaceDir, deploymentId).catch(() => 0);
    }

    if (project.caddy_enabled === 1 && project.domain.trim()) {
      setDeployProgress(deploymentId, 'caddy', `همگام‌سازی دامنه ${project.domain} در Caddy...`, 94);
      appendDeployLog(deploymentId, `همگام‌سازی دامنه ${project.domain} و Reload کردن Caddy...`);
      try {
        await syncProjectsToCaddyfile(`دیپلوی خودکار ${project.slug}`);
      } catch (caddyErr) {
        const caddyMsg = caddyErr instanceof Error ? caddyErr.message : 'خطای Caddy';
        appendDeployLog(deploymentId, `هشدار Caddy: کانتینر دیپلوی شد ولی مسیر دامنه اعمال نشد: ${caddyMsg}`);
        setDeployProgress(deploymentId, 'caddy', 'کانتینر اجرا شد؛ مسیر Caddy نیاز به بررسی دارد', 97);
      }
    }

    const doneAt = new Date().toISOString();
    setDeployProgress(deploymentId, 'done', 'دیپلوی با موفقیت انجام شد', 100);
    db.prepare('UPDATE deployments SET status = ?, finished_at = ? WHERE id = ?').run(
      'success',
      doneAt,
      deploymentId,
    );
    const resolvedSuccessSha = checkedOutSha || latestCommit?.sha || project.last_commit_sha;
    db.prepare(
      `UPDATE projects SET status = 'running', last_commit_sha = COALESCE(?, last_commit_sha),
       last_failed_commit_sha = '',
       last_commit_msg = COALESCE(?, last_commit_msg), last_deployed_at = ?, updated_at = ? WHERE id = ?`,
    ).run(
      resolvedSuccessSha,
      latestCommit?.message ?? project.last_commit_msg,
      doneAt,
      doneAt,
      project.id,
    );

    appendDeployLog(deploymentId, 'دیپلوی با موفقیت به پایان رسید.');
    flushDeployLogBuffer(deploymentId);
    deployLogBus.emit(`done:${deploymentId}`, 'success');
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'خطای ناشناخته در دیپلوی';
    const errSecrets = token
      ? [token, Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')]
      : secretsToMask;
    const errMsg = errSecrets.length > 0 ? scrubSecrets(rawMsg, errSecrets) : rawMsg;
    appendDeployLog(deploymentId, `خطا: ${errMsg}`, errSecrets);
    flushDeployLogBuffer(deploymentId);
    const doneAt = new Date().toISOString();
    const failedPercent = progressState.get(deploymentId)?.percent ?? 0;
    setDeployProgress(deploymentId, 'failed', 'دیپلوی با خطا متوقف شد', failedPercent);
    db.prepare('UPDATE deployments SET status = ?, finished_at = ? WHERE id = ?').run(
      'failed',
      doneAt,
      deploymentId,
    );
    db.prepare("UPDATE projects SET status = ?, last_failed_commit_sha = COALESCE(NULLIF(?, ''), last_failed_commit_sha), updated_at = ? WHERE id = ?").run(
      'error',
      latestCommitShaForFailure,
      doneAt,
      project.id,
    );
    deployLogBus.emit(`done:${deploymentId}`, 'failed');
  } finally {
    tempDockerCfg.cleanup();
  }
}

export async function runPollingCycle(): Promise<void> {
  if (pollingInFlight) return;
  pollingInFlight = true;
  try {
  const projects = db
    .prepare('SELECT * FROM projects WHERE polling_interval_sec > 0')
    .all() as ProjectRow[];
  const nowMs = Date.now();

  for (const project of projects) {
    if (activeBuilds.has(project.id)) continue;
    if (project.deploy_strategy === 'github_actions') continue;
    const lastPolledMs = project.last_polled_at ? Date.parse(project.last_polled_at) : 0;
    if (nowMs - lastPolledMs < project.polling_interval_sec * 1000) {
      continue;
    }

    db.prepare('UPDATE projects SET last_polled_at = ? WHERE id = ?').run(
      new Date(nowMs).toISOString(),
      project.id,
    );

    try {
      const patDecrypted = tryDecryptSecret(project.github_token_enc);
      if (patDecrypted.error) continue;
      const manualPat = patDecrypted.value;
      const { owner } = parseGitHubRepoUrl(project.repo_url);
      const resolvedAuth = await resolveGitHubTokenForRepo(
        owner,
        manualPat,
        project.github_installation_id || undefined,
        (db.prepare('SELECT role FROM users WHERE id = ? AND is_active = 1').get(project.owner_user_id) as { role: string } | undefined)?.role === 'admin',
      );
      const latest = await fetchLatestGitHubCommit(
        project.repo_url,
        project.branch,
        resolvedAuth.token,
      );
      if (
        latest &&
        latest.sha &&
        project.last_commit_sha &&
        latest.sha !== project.last_commit_sha &&
        latest.sha !== project.last_failed_commit_sha
      ) {
        await triggerDeployment(project.id, 'polling');
      } else if (latest && latest.sha && !project.last_commit_sha) {
        db.prepare('UPDATE projects SET last_commit_sha = ?, last_commit_msg = ? WHERE id = ?').run(
          latest.sha,
          latest.message,
          project.id,
        );
      }
    } catch {
      // Keep polling loop resilient on transient GitHub network errors
    }
  }
  } finally {
    pollingInFlight = false;
  }
}

let schedulerStarted = false;

export function getProjectWorkspaceEnvPath(slug: string): string | null {
  if (!/^[a-z0-9-]+$/.test(slug)) return null;
  return getProjectEnvFilePath(slug);
}

export function syncWorkspaceEnvFile(
  slug: string,
  envMap: Record<string, string>,
  removeIfEmpty = false,
): boolean {
  const envFilePath = getProjectWorkspaceEnvPath(slug);
  if (!envFilePath) return false;

  const validEntries = Object.entries(envMap).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  if (validEntries.length > 0) {
    fs.writeFileSync(envFilePath, formatEnvFileContent(validEntries), { mode: 0o600 });
    return true;
  }
  if (removeIfEmpty && fs.existsSync(envFilePath)) {
    fs.unlinkSync(envFilePath);
    return true;
  }
  return false;
}

/** Extract reverse_proxy upstream hostnames from manual Caddyfile routes. */
function extractReverseProxyHosts(caddyfile: string): string[] {
  const hosts = new Set<string>();
  for (const rawLine of caddyfile.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '');
    const idx = line.indexOf('reverse_proxy');
    if (idx === -1) continue;
    const tokens = line.slice(idx + 'reverse_proxy'.length).trim().split(/\s+/);
    for (const token of tokens) {
      if (!token || token.startsWith('{')) break;
      if (token.startsWith('/') || token.startsWith('@')) continue;
      const clean = token.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      const host = clean.split(':')[0];
      if (host && /^[A-Za-z0-9_.-]+$/.test(host) && host !== 'sokkan-panel') {
        hosts.add(host);
      }
    }
  }
  return Array.from(hosts);
}

let networkReconcileRunning = false;

/**
 * Re-attach Caddy and legacy containers to personal/private networks.
 * Runs periodically so a recreated Caddy container (compose update/recreate) and upgraded
 * containers from the old shared `web` network automatically get their per-owner network membership.
 */
async function reconcileRuntimeNetworks(): Promise<void> {
  if (networkReconcileRunning) return;
  networkReconcileRunning = true;
  try {
    const projects = db.prepare('SELECT * FROM projects').all() as ProjectRow[];
    const services = db.prepare('SELECT * FROM services').all() as ServiceRow[];
    await ensureCaddyNetworkBridge(projects, services).catch((err) => {
      console.warn('[network-reconcile] caddy bridge warning:', err instanceof Error ? err.message : err);
    });
    if (!(await isDockerAvailable())) return;
    const containers = await listDockerContainers();
    const existing = new Set(containers.map((c) => c.name));
    const byName = new Map(containers.map((c) => [c.name, c]));

    // Preserve manual Caddyfile reverse_proxy routes to external containers (e.g. cesa-web)
    // by ensuring Caddy is attached to the same Docker networks as those upstream containers.
    const caddyName = getCaddyContainerName();
    const caddyInfo = byName.get(caddyName);
    if (caddyInfo) {
      const caddyNetworks = new Set(caddyInfo.networks);
      for (const host of extractReverseProxyHosts(readStoredCaddyfile())) {
        const target = byName.get(host);
        if (!target) continue;
        for (const netName of target.networks) {
          if (caddyNetworks.has(netName) || ['host', 'none', 'bridge'].includes(netName)) continue;
          const netInfo = await inspectDockerNetwork(netName);
          if (!netInfo || netInfo.internal) continue;
          const attached = await connectContainerToNetwork(caddyName, netName).catch(() => false);
          if (attached) {
            caddyNetworks.add(netName);
          } else {
            console.warn(`[network-reconcile] failed to attach ${caddyName} to upstream network ${netName}`);
          }
        }
      }
    }
    const attachPersonal = async (
      meta: { id: string; slug: string; owner_user_id: string; private_network_id: string | null },
      resourceType: 'project' | 'service',
    ) => {
      const containerName = `sokkan-${meta.slug}`;
      if (!existing.has(containerName)) return;
      const nets = getResourcePrivateNetworks(resourceType, meta.id, meta.private_network_id, meta.owner_user_id);
      const personal = nets.find((n) => n.is_personal === 1);
      if (!personal) return;
      await ensureDockerNetwork(personal.docker_name, {
        internal: personal.internal_only === 1,
        subnet: personal.subnet || undefined,
        ownerUserId: personal.owner_user_id,
      });
      const ok = await connectContainerToNetwork(containerName, personal.docker_name, [meta.slug]);
      if (!ok) {
        console.warn(`[network-reconcile] failed to attach ${containerName} to ${personal.docker_name}`);
      }
    };
    for (const project of projects) {
      await attachPersonal(project, 'project').catch(() => {});
    }
    for (const service of services) {
      await attachPersonal(service, 'service').catch(() => {});
    }
  } catch (err) {
    console.warn('[network-reconcile] error:', err instanceof Error ? err.message : err);
  } finally {
    networkReconcileRunning = false;
  }
}

export function startBackgroundSchedulers(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;
  void pumpDeployQueue();
  void reconcileRuntimeNetworks();
  setInterval(() => {
    void reconcileRuntimeNetworks();
  }, 30_000);

  // Poll GitHub repos every 30s (checks per-project polling_interval_sec)
  setInterval(() => {
    void runPollingCycle();
  }, 30_000);

  // Sample host metrics every 60s for local historical charts
  const sampleHost = async () => {
    try {
      const m = await getSystemHostMetrics();
      db.prepare(
        `INSERT INTO metric_samples (cpu_percent, mem_percent, mem_used_mb, mem_total_mb, disk_percent, sampled_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(m.cpuLoadPercent, m.memPercent, m.memUsedMb, m.memTotalMb, m.diskPercent, m.sampledAt);
      // Retain last 240 samples (~4 hours)
      db.prepare(
        'DELETE FROM metric_samples WHERE id NOT IN (SELECT id FROM metric_samples ORDER BY id DESC LIMIT 240)',
      ).run();
    } catch {
      // Ignore sample errors
    }
  };
  void sampleHost();
  setInterval(() => {
    void sampleHost();
  }, 60_000);
}
