import { validateNodeBuildCommand } from './server/nodeBuild.ts';
import { resolveTrustProxySetting } from './server/safeEnv.ts';
import { validateContainerCommand, validateDockerRunArgs } from './server/containerCommand.ts';
import 'dotenv/config';
import { DEPLOYMENT_TIMEOUT_KEY, getDeploymentTimeoutMinutes, isValidDeploymentTimeout } from './server/deploymentTimeout.ts';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  generateBootstrapScript,
  generatePanelComposeYaml,
  generatePanelDockerfile,
  type BootstrapOptions,
} from './server/bootstrap.ts';
import { domainsOverlap } from './server/domainOverlap.ts';
import {
  applyCaddyfile,
  ensureCaddyNetworkBridge,
  findManualCaddyDomainConflict,
  isCaddyAvailable,
  listCaddySnapshots,
  readStoredCaddyfile,
  renderManagedRoutesBlock,
  storeCaddyfileFallback,
  syncProjectsToCaddyfile,
  validateCaddyfile,
  validateDomainString,
} from './server/caddy.ts';
import { resolveServiceQuota } from './server/resourceLimits.ts';
import {
  cleanupProjectWorkspace,
  deployLogBus,
  getProjectWorkspaceEnvPath,
  hasActiveBuild,
  resolveProjectWorkspacePath,
  startBackgroundSchedulers,
  syncWorkspaceEnvFile,
  triggerDeployment,
} from './server/cicd.ts';
import { isReservedSlug } from './server/workspaceSafety.ts';
import {
  burnDummyPasswordCheck,
  decryptBackupPayload,
  decryptSecret,
  encryptBackupPayload,
  encryptSecret,
  generateId,
  generateRandomHex,
  hashPassword,
  hashPasswordAsync,
  isEncryptedBackupEnvelope,
  maskSecret,
  signSessionToken,
  tryDecryptSecret,
  verifyGitHubSignature,
  verifyPassword,
  verifyPasswordAsync,
  verifyPlainPasscode,
  verifySessionToken,
} from './server/crypto.ts';
import {
  DEFAULT_CADDYFILE,
  claimAdminPasswordAtomic,
  db,
  ensurePersonalNetwork,
  getResourcePrivateNetworks,
  getSetting,
  getWorkspacesDir,
  isNetworkGrantedToUser,
  isTokenJtiRevoked,
  revokeTokenJti,
  setSetting,
  syncPrimaryNetworkAttachment,
  type CaddySnapshotRow,
  type DeploymentRow,
  type NetworkAttachmentRow,
  type PrivateNetworkRow,
  type ProjectRow,
  type ServiceRow,
  type UserRow,
} from './server/db.ts';
import {
  connectContainerToNetwork,
  createDockerNetwork,
  disconnectContainerFromNetwork,
  ensureDockerNetwork,
  getContainerLogs,
  getContainerStats,
  getDockerDiskUsage,
  getHostDiskSnapshot,
  getSystemHostMetrics,
  inspectDockerNetwork,
  isDockerAvailable,
  isGitAvailable,
  listComposeContainersForProject,
  listDockerContainers,
  listOrphanWorkspaceDirs,
  performContainerAction,
  probeTargetInNetwork,
  pruneDockerUnused,
  removeDockerNetwork,
  teardownProjectDockerStack,
} from './server/docker.ts';
import {
  fetchGitHubRepoEnvEntries,
  inspectGitHubRepo,
  parseDotEnvEntries,
  parseGitHubRepoUrl,
  validateBranchName,
} from './server/github.ts';
import {
  SERVICE_TEMPLATES,
  buildConnectionSummary,
  buildServiceEnvWithDefaults,
  deployServiceInstance,
  findServiceTemplate,
  removeServiceContainer,
  serviceVolumeNamesForSlug,
  resolveCommandTemplate,
  serializeService,
} from './server/templates.ts';
import {
  completeInstallationCallback,
  completeManifestCallback,
  consumeGitHubAppState,
  createManifestRequest,
  disconnectGitHubApp,
  escapeHtml,
  getGitHubAppForBackup,
  getGitHubAppPublicStatus,
  listGitHubAppRepositories,
  listGitHubRepoBranches,
  resolveGitHubTokenForRepo,
  restoreGitHubAppFromBackup,
  syncGitHubAppInstallations,
  verifyGitHubAppWebhook,
} from './server/githubApp.ts';
import { checkForUpdates, getLocalVersionInfo } from './server/updater.ts';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: 'admin' | 'member';
}

interface AuthenticatedRequest extends Request {
  authUser?: AuthUser;
}

const app = express();
app.set('trust proxy', resolveTrustProxySetting());
const PORT = Number(process.env.PORT || 3000);
const ALLOW_CROSS_SITE_IFRAME = process.env.ALLOW_CROSS_SITE_IFRAME === 'true';

// Baseline security headers (CSP frame-ancestors enabled unless explicitly embedded cross-site)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (!ALLOW_CROSS_SITE_IFRAME) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  }
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Sliding-window rate limiter for auth endpoints to block brute-force attempts
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_MAX_FAILURES = 15;
const authFailureBuckets = new Map<string, number[]>();

function getClientIpKey(req: Request, scope?: string): string {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  return scope ? `${ip}:${scope.trim().toLowerCase().slice(0, 64)}` : ip;
}

function isAuthRateLimited(req: Request, scope?: string): boolean {
  const key = getClientIpKey(req, scope);
  const now = Date.now();
  const recent = (authFailureBuckets.get(key) ?? []).filter((ts) => now - ts < AUTH_RATE_WINDOW_MS);
  if (recent.length === 0) {
    authFailureBuckets.delete(key);
    return false;
  }
  authFailureBuckets.set(key, recent);
  return recent.length >= AUTH_RATE_MAX_FAILURES;
}

function recordAuthFailure(req: Request, scope?: string): void {
  const key = getClientIpKey(req, scope);
  const now = Date.now();
  const recent = (authFailureBuckets.get(key) ?? []).filter((ts) => now - ts < AUTH_RATE_WINDOW_MS);
  recent.push(now);
  authFailureBuckets.set(key, recent);
  // Periodic bound so map cannot grow indefinitely
  if (authFailureBuckets.size > 5000) {
    for (const [k, list] of authFailureBuckets) {
      if (list.every((ts) => now - ts >= AUTH_RATE_WINDOW_MS)) {
        authFailureBuckets.delete(k);
      }
    }
  }
}

function clearAuthFailures(req: Request, scope?: string): void {
  authFailureBuckets.delete(getClientIpKey(req, scope));
}

// GitHub Webhook route needs exact raw body BEFORE express.json() consumes it
app.post(
  '/api/webhooks/github/:projectId',
  express.raw({ type: 'application/json', limit: '2mb' }),
  async (req: Request, res: Response) => {
    try {
      const projectId = String(req.params.projectId || '');
      const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
        | ProjectRow
        | undefined;
      if (!project || project.auto_deploy_webhook !== 1) {
        res.status(401).json({ error: 'درخواست وب‌هوک نامعتبر است.' });
        return;
      }

      const { value: secret, error: decErr } = tryDecryptSecret(project.webhook_secret_enc);
      if (decErr || !secret) {
        res.status(401).json({ error: 'درخواست وب‌هوک نامعتبر است.' });
        return;
      }

      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const sig = req.header('x-hub-signature-256');
      if (!verifyGitHubSignature(rawBody, sig, secret)) {
        res.status(401).json({ error: 'درخواست وب‌هوک نامعتبر است.' });
        return;
      }

      const eventType = req.header('x-github-event') || 'push';
      if (eventType === 'ping') {
        res.json({ ok: true, message: 'پینگ وب‌هوک با موفقیت دریافت شد.' });
        return;
      }

      const payload = JSON.parse(rawBody.toString('utf8')) as {
        ref?: string;
        source?: string;
        action?: string;
        workflow_run?: { conclusion?: string; head_branch?: string };
      };
      const expectedRef = `refs/heads/${project.branch}`;

      if (eventType === 'workflow_run') {
        if (project.deploy_strategy !== 'github_actions') {
          res.json({
            ok: true,
            ignored: true,
            message: 'رویداد workflow_run برای پروژه با بیلد محلی نادیده گرفته شد.',
          });
          return;
        }
        if (payload.action !== 'completed' || payload.workflow_run?.conclusion !== 'success') {
          res.json({
            ok: true,
            ignored: true,
            message: 'رویداد workflow_run هنوز به پایان موفق نرسیده است.',
          });
          return;
        }
        if (payload.workflow_run?.head_branch && payload.workflow_run.head_branch !== project.branch) {
          res.json({
            ok: true,
            ignored: true,
            message: `شاخه ${payload.workflow_run.head_branch} با شاخه هدف (${project.branch}) تطابق ندارد.`,
          });
          return;
        }
      } else {
        const isActionsTrigger =
          eventType === 'github_actions_deploy' ||
          eventType === 'workflow_dispatch' ||
          payload.source === 'github_actions';
        if (project.deploy_strategy === 'github_actions' && !isActionsTrigger) {
          res.json({
            ok: true,
            ignored: true,
            message:
              'این پروژه در حالت GitHub Actions است؛ رویداد push خام نادیده گرفته شد تا پس از پایان بیلد اکشنز دیپلوی اجرا شود.',
          });
          return;
        }
        if (payload.ref && payload.ref !== expectedRef) {
          res.json({
            ok: true,
            ignored: true,
            message: `رویداد مربوط به شاخه ${payload.ref} نادیده گرفته شد (شاخه هدف: ${expectedRef}).`,
          });
          return;
        }
      }

      const deployment = await triggerDeployment(project.id, 'webhook');
      res.status(202).json({ ok: true, deploymentId: deployment.id });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'خطا در پردازش وب‌هوک گیتهاب',
      });
    }
  },
);

// Global GitHub App Webhook (auto-routes push & workflow_run events to matching projects)
app.post(
  '/api/webhooks/github-app',
  express.raw({ type: 'application/json', limit: '2mb' }),
  async (req: Request, res: Response) => {
    try {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const sig = req.header('x-hub-signature-256') || '';
      if (!verifyGitHubAppWebhook(rawBody, sig)) {
        res.status(401).json({ error: 'امضای دیجیتال وب‌هوک GitHub App نامعتبر است.' });
        return;
      }

      const eventType = req.header('x-github-event') || 'ping';
      if (eventType === 'ping') {
        res.json({ ok: true, message: 'پینگ وب‌هوک GitHub App با موفقیت دریافت شد.' });
        return;
      }

      if (eventType === 'installation' || eventType === 'installation_repositories') {
        void syncGitHubAppInstallations().catch(() => {});
        res.json({ ok: true, synced: true });
        return;
      }

      const payload = JSON.parse(rawBody.toString('utf8')) as {
        ref?: string;
        action?: string;
        repository?: { full_name?: string; clone_url?: string };
        workflow_run?: { conclusion?: string; head_branch?: string };
      };

      const repoFullName = String(payload.repository?.full_name || '').trim().toLowerCase();
      if (!repoFullName || !repoFullName.includes('/')) {
        res.json({ ok: true, ignored: true, message: 'اطلاعات مخزن در رویداد وجود ندارد.' });
        return;
      }
      const targetCanonical = `https://github.com/${repoFullName}.git`;

      const matchingProjects = (
        db
          .prepare('SELECT * FROM projects WHERE LOWER(repo_url) = ? AND auto_deploy_webhook = 1')
          .all(targetCanonical) as ProjectRow[]
      );

      if (matchingProjects.length === 0) {
        res.json({
          ok: true,
          ignored: true,
          message: `هیچ پروژه فعالی در سکان برای مخزن ${repoFullName} ثبت نشده است.`,
        });
        return;
      }

      const triggered: string[] = [];
      for (const project of matchingProjects) {
        const expectedRef = `refs/heads/${project.branch}`;
        if (eventType === 'workflow_run') {
          if (project.deploy_strategy !== 'github_actions') {
            continue;
          }
          if (payload.action !== 'completed' || payload.workflow_run?.conclusion !== 'success') {
            continue;
          }
          if (payload.workflow_run?.head_branch && payload.workflow_run.head_branch !== project.branch) {
            continue;
          }
        } else if (eventType === 'push') {
          if (project.deploy_strategy === 'github_actions') {
            // Wait for workflow_run completion when project builds via GitHub Actions
            continue;
          }
          if (payload.ref && payload.ref !== expectedRef) {
            continue;
          }
        } else {
          continue;
        }

        try {
          const dep = await triggerDeployment(project.id, 'webhook');
          triggered.push(dep.id);
        } catch {
          // Skip projects already building
        }
      }

      res.status(triggered.length > 0 ? 202 : 200).json({
        ok: true,
        triggeredCount: triggered.length,
        deploymentIds: triggered,
      });
    } catch (err) {
      console.warn('[webhook:github-app] error:', err instanceof Error ? err.message : err);
      res.status(400).json({
        error: 'خطا در پردازش وب‌هوک GitHub App',
      });
    }
  },
);

// Allow larger payloads specifically for full disaster-recovery backup imports
app.use('/api/backup/import', express.json({ limit: '10mb' }));
app.use(express.json({ limit: '2mb' }));

function serializeProject(p: ProjectRow) {
  const tokenRes = tryDecryptSecret(p.github_token_enc);
  const webhookRes = tryDecryptSecret(p.webhook_secret_enc);
  const envRes = tryDecryptSecret(p.env_vars_enc);
  const token = tokenRes.value;
  const webhookSecret = webhookRes.value;
  const decryptionError = tokenRes.error || webhookRes.error || envRes.error;
  let envKeys: string[] = [];
  if (!envRes.error) {
    try {
      const parsed = JSON.parse(envRes.value || '{}') as Record<string, string>;
      envKeys = Object.keys(parsed);
    } catch {
      envKeys = [];
    }
  }

  const networks = getResourcePrivateNetworks('project', p.id, p.private_network_id, p.owner_user_id).map((n) => ({
    id: n.id,
    name: n.name,
    slug: n.slug,
    dockerName: n.docker_name,
    internalOnly: n.internal_only === 1,
  }));

  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    repoUrl: p.repo_url,
    branch: p.branch,
    buildMode: p.build_mode,
    nodeBuildCommand: p.node_build_command,
    deployStrategy: p.deploy_strategy === 'github_actions' ? 'github_actions' : 'local',
    ghcrImage: p.ghcr_image || '',
    actionsComposeFile: p.actions_compose_file || '',
    useGhcrMirror: p.use_ghcr_mirror === 1,
    buildFilePath: p.build_file_path,
    composeWebService: p.compose_web_service,
    dockerfileContext: p.dockerfile_context,
    containerCommand: validateContainerCommand(JSON.parse(p.container_command_json)),
    dockerRunArgs: validateContainerCommand(JSON.parse(p.docker_run_args_json)),
    containerPort: p.container_port,
    domain: p.domain,
    caddyEnabled: p.caddy_enabled === 1,
    caddyExtraDirectives: p.caddy_extra_directives,
    autoDeployWebhook: p.auto_deploy_webhook === 1,
    pollingIntervalSec: p.polling_interval_sec,
    lastPolledAt: p.last_polled_at,
    hasGithubToken: Boolean(token),
    githubTokenMasked: maskSecret(token),
    hasWebhookSecret: Boolean(webhookSecret),
    webhookSecretMasked: maskSecret(webhookSecret),
    envKeys,
    lastCommitSha: p.last_commit_sha,
    lastCommitMsg: p.last_commit_msg,
    lastDeployedAt: p.last_deployed_at,
    status: p.status,
    ownerUserId: p.owner_user_id,
    githubInstallationId: p.github_installation_id || 0,
    privateNetworkId: p.private_network_id,
    networks,
    ...(decryptionError ? { decryptionError } : {}),
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

function findDomainConflict(
  domain: string,
  exclude?: { projectId?: string; serviceId?: string },
): string | null {
  const normalized = domain.trim().toLowerCase();
  if (!normalized) return null;
  const projects = db
    .prepare("SELECT id, name, domain FROM projects WHERE caddy_enabled = 1 AND TRIM(domain) != ''")
    .all() as Array<{ id: string; name: string; domain: string }>;
  for (const proj of projects) {
    if (exclude?.projectId && proj.id === exclude.projectId) continue;
    if (domainsOverlap(proj.domain, normalized)) return `پروژه «${proj.name}»`;
  }

  const services = db
    .prepare("SELECT id, name, domain FROM services WHERE caddy_enabled = 1 AND TRIM(domain) != ''")
    .all() as Array<{ id: string; name: string; domain: string }>;
  for (const svc of services) {
    if (exclude?.serviceId && svc.id === exclude.serviceId) continue;
    if (domainsOverlap(svc.domain, normalized)) return `سرویس «${svc.name}»`;
  }

  const caddyfile = readStoredCaddyfile();
  const manualConflict = findManualCaddyDomainConflict(domain, caddyfile);
  if (manualConflict) return `بخش دستی Caddyfile (${manualConflict})`;
  return null;
}

const SESSION_COOKIE_NAME = 'sokkan_session';
const LEGACY_SESSION_COOKIE_NAME = 'sokanyar_session';
const SESSION_TTL_DAYS = (() => {
  const parsed = Number(process.env.SESSION_TTL_DAYS || 30);
  if (!Number.isFinite(parsed)) return 30;
  return Math.max(1, Math.min(90, Math.floor(parsed)));
})();
const SESSION_TTL_MS = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;

function readCookieValue(req: Request, cookieName: string): string {
  const header = req.header('cookie');
  if (!header) return '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === cookieName) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

function isHttpsRequest(req: Request): boolean {
  // req.secure honors the configured trust proxy; never trust a raw client header directly.
  return req.secure;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const https = isHttpsRequest(req);
  const crossSite = https && ALLOW_CROSS_SITE_IFRAME;
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    crossSite ? 'SameSite=None' : 'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (https) {
    parts.push('Secure');
    if (crossSite) {
      parts.push('Partitioned');
    }
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const https = isHttpsRequest(req);
  const crossSite = https && ALLOW_CROSS_SITE_IFRAME;
  const suffix = crossSite
    ? 'SameSite=None; Secure; Partitioned'
    : https
      ? 'SameSite=Lax; Secure'
      : 'SameSite=Lax';
  res.setHeader('Set-Cookie', [
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; ${suffix}; Max-Age=0`,
    `${LEGACY_SESSION_COOKIE_NAME}=; Path=/; HttpOnly; ${suffix}; Max-Age=0`,
  ]);
}

function extractPanelToken(req: Request): { token: string; fromCookie: boolean } {
  const customHeader = req.header('x-panel-token')?.trim();
  if (customHeader) {
    return { token: customHeader, fromCookie: false };
  }
  const authHeader = req.header('authorization') ?? '';
  if (authHeader.startsWith('Bearer ')) {
    return { token: authHeader.slice('Bearer '.length).trim(), fromCookie: false };
  }
  const cookieToken =
    readCookieValue(req, SESSION_COOKIE_NAME) || readCookieValue(req, LEGACY_SESSION_COOKIE_NAME);
  if (cookieToken) {
    return { token: cookieToken, fromCookie: true };
  }
  return { token: '', fromCookie: false };
}

function isSameOriginMutation(req: Request): boolean {
  const origin = req.header('origin');
  if (!origin) return false;
  const host = (req.header('x-forwarded-host') || req.header('host') || '').split(',')[0].trim().toLowerCase();
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function getAuthState() {
  const envPasscode = process.env.PANEL_ADMIN_PASSCODE?.trim() ?? '';
  const claimedHash = getSetting('admin_password_hash');
  const adminRow = db
    .prepare("SELECT id, password_hash FROM users WHERE id = 'usr_admin' OR username = 'admin' LIMIT 1")
    .get() as { id: string; password_hash: string } | undefined;
  const adminHasPassword = Boolean(claimedHash || (adminRow && adminRow.password_hash));
  return {
    envPasscodeActive: envPasscode.length > 0,
    needsSetup: envPasscode.length === 0 && !adminHasPassword,
  };
}

function sessionVersion(userId: string): number {
  return Number(getSetting(`session_version:${userId}`) || '0');
}

function revokeUserSessions(userId: string): void {
  setSetting(`session_version:${userId}`, String(sessionVersion(userId) + 1));
}

function resolveSessionUser(token: string): AuthUser | null {
  const payload = verifySessionToken(token);
  if (!payload) return null;
  if (payload.jti && isTokenJtiRevoked(payload.jti)) return null;

  const envPasscode = process.env.PANEL_ADMIN_PASSCODE?.trim() ?? '';
  const targetUserId = payload.userId || (payload.role === 'admin' ? 'usr_admin' : '');
  if (!targetUserId) return null;
  if ((payload.sessionVersion ?? 0) !== sessionVersion(targetUserId)) return null;

  if (envPasscode.length > 0 && targetUserId === 'usr_admin') {
    return {
      id: 'usr_admin',
      username: 'admin',
      displayName: 'مدیر کل سیستم',
      role: 'admin',
    };
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId) as UserRow | undefined;
  if (!user || user.is_active !== 1) {
    return null;
  }
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role === 'admin' ? 'admin' : 'member',
  };
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const { token, fromCookie } = extractPanelToken(req);
  if (!token) {
    res.status(401).json({ error: 'احراز هویت کاربری الزامی است.' });
    return;
  }
  if (
    fromCookie &&
    !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase()) &&
    !req.header('x-requested-with') &&
    !isSameOriginMutation(req)
  ) {
    res.status(403).json({ error: 'درخواست نامعتبر (Origin غیرمجاز).' });
    return;
  }
  const user = resolveSessionUser(token);
  if (!user) {
    res.status(401).json({ error: 'نشست کاربری منقضی شده، غیرفعال شده یا نامعتبر است.' });
    return;
  }
  req.authUser = user;
  next();
}

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.authUser || req.authUser.role !== 'admin') {
    res.status(403).json({ error: 'انجام این عملیات فقط برای مدیر کل سیستم مجاز است.' });
    return;
  }
  next();
}

function canAccessResource(user: AuthUser, ownerUserId: string): boolean {
  return user.role === 'admin' || ownerUserId === user.id;
}

function canAccessNetwork(user: AuthUser, net: PrivateNetworkRow): boolean {
  return (
    user.role === 'admin' ||
    net.owner_user_id === user.id ||
    isNetworkGrantedToUser(net.id, user.id)
  );
}

function validatePrivateNetworkAssignment(
  user: AuthUser,
  networkId: string | null | undefined,
): PrivateNetworkRow | null {
  if (!networkId || !networkId.trim()) return null;
  const net = db
    .prepare('SELECT * FROM private_networks WHERE id = ?')
    .get(networkId.trim()) as PrivateNetworkRow | undefined;
  if (!net) {
    throw new Error('شبکه خصوصی انتخاب‌شده پیدا نشد.');
  }
  if (!canAccessNetwork(user, net)) {
    throw new Error('شما مجوز استفاده از این شبکه خصوصی را ندارید.');
  }
  return net;
}

function isValidPrivateSubnet(subnet: string): boolean {
  const trimmed = subnet.trim();
  const match = trimmed.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(16|20|22|24|25|26|27|28)$/);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function getUserOwnedContainerSlugs(userId: string): Set<string> {
  const projs = db.prepare('SELECT slug FROM projects WHERE owner_user_id = ?').all(userId) as Array<{
    slug: string;
  }>;
  const svcs = db.prepare('SELECT slug FROM services WHERE owner_user_id = ?').all(userId) as Array<{
    slug: string;
  }>;
  const set = new Set<string>();
  for (const p of projs) set.add(`sokkan-${p.slug}`);
  for (const s of svcs) set.add(`sokkan-${s.slug}`);
  return set;
}

function canAccessContainer(
  user: AuthUser,
  containerName: string,
  ownerLabel?: string,
): boolean {
  if (user.role === 'admin') return true;
  if (['caddy', 'sokkan-panel', 'kuma'].includes(containerName)) {
    return false;
  }
  return Boolean(ownerLabel && ownerLabel === user.id);
}

// Public Health & Auth Routes
app.get('/api/health', (_req, res) => {
  const versionInfo = getLocalVersionInfo();
  res.json({
    ok: true,
    version: versionInfo.version,
    commitSha: process.env.SOKKAN_COMMIT_SHA || versionInfo.commitSha || '',
    time: new Date().toISOString(),
  });
});

app.get('/api/auth/status', (req, res) => {
  const { envPasscodeActive, needsSetup } = getAuthState();
  const { token } = extractPanelToken(req);
  const user = token ? resolveSessionUser(token) : null;
  const caddyUser = (req.header('x-forwarded-user') ?? '').trim();
  res.json({
    authenticated: Boolean(user),
    needsSetup,
    envPasscodeActive,
    setupTokenRequired: Boolean((process.env.PANEL_SETUP_TOKEN ?? '').trim()),
    caddyUser: caddyUser || undefined,
    user: user || undefined,
  });
});

app.post('/api/auth/setup', async (req, res) => {
  if (isAuthRateLimited(req)) {
    res.status(429).json({ error: 'تعداد تلاش‌های ناموفق بیش از حد مجاز است. لطفاً چند دقیقه دیگر دوباره تلاش کنید.' });
    return;
  }
  const { envPasscodeActive, needsSetup } = getAuthState();
  if (envPasscodeActive || !needsSetup) {
    recordAuthFailure(req);
    res.status(409).json({ error: 'رمز مدیر قبلاً تنظیم شده است.' });
    return;
  }
  const setupToken = process.env.PANEL_SETUP_TOKEN?.trim() ?? '';
  if (setupToken) {
    const provided =
      (typeof req.body?.setupToken === 'string' ? req.body.setupToken : '') ||
      req.header('x-setup-token') ||
      '';
    if (!verifyPlainPasscode(provided.trim(), setupToken)) {
      recordAuthFailure(req);
      res.status(403).json({ error: 'توکن راه‌اندازی اولیه نامعتبر است.' });
      return;
    }
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 8) {
    res.status(400).json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد.' });
    return;
  }
  const hash = await hashPasswordAsync(password);
  const claimed = claimAdminPasswordAtomic(hash);
  if (!claimed) {
    recordAuthFailure(req);
    res.status(409).json({ error: 'رمز مدیر قبلاً ثبت شده است.' });
    return;
  }
  clearAuthFailures(req);
  const exp = Date.now() + SESSION_TTL_MS;
  const user: AuthUser = {
    id: 'usr_admin',
    username: 'admin',
    displayName: 'مدیر کل سیستم',
    role: 'admin',
  };
  const token = signSessionToken({
    userId: user.id,
    sessionVersion: sessionVersion(user.id),
    username: user.username,
    role: user.role,
    exp,
  });
  setSessionCookie(req, res, token);
  res.status(201).json({ token, expiresAt: exp, user });
});

app.post('/api/auth/login', async (req, res) => {
  const rawUsername = typeof req.body?.username === 'string' ? req.body.username : 'admin';
  const username = rawUsername.trim().toLowerCase() || 'admin';
  if (isAuthRateLimited(req, username)) {
    res.status(429).json({
      error: 'تعداد تلاش‌های ناموفق ورود بیش از حد مجاز است. لطفاً ۱۵ دقیقه دیگر مجدداً تلاش کنید.',
    });
    return;
  }

  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) {
    res.status(400).json({ error: 'رمز عبور را وارد کنید.' });
    return;
  }

  const envPasscode = process.env.PANEL_ADMIN_PASSCODE?.trim() ?? '';
  let authenticatedUser: AuthUser | null = null;

  if (username === 'admin' && envPasscode.length > 0) {
    if (verifyPlainPasscode(password, envPasscode)) {
      authenticatedUser = {
        id: 'usr_admin',
        username: 'admin',
        displayName: 'مدیر کل سیستم',
        role: 'admin',
      };
    }
  } else {
    const row = db
      .prepare('SELECT * FROM users WHERE LOWER(username) = ?')
      .get(username) as UserRow | undefined;

    if (row) {
      if (row.password_hash) {
        const ok = await verifyPasswordAsync(password, row.password_hash);
        if (ok && row.is_active === 1) {
          authenticatedUser = {
            id: row.id,
            username: row.username,
            displayName: row.display_name,
            role: row.role === 'admin' ? 'admin' : 'member',
          };
        }
      } else {
        await burnDummyPasswordCheck(password);
      }
    } else if (username === 'admin') {
      const legacyHash = getSetting('admin_password_hash');
      if (legacyHash && (await verifyPasswordAsync(password, legacyHash))) {
        authenticatedUser = {
          id: 'usr_admin',
          username: 'admin',
          displayName: 'مدیر کل سیستم',
          role: 'admin',
        };
      } else if (!legacyHash) {
        await burnDummyPasswordCheck(password);
      }
    } else {
      await burnDummyPasswordCheck(password);
    }
  }

  if (!authenticatedUser) {
    recordAuthFailure(req, username);
    res.status(401).json({ error: 'نام کاربری یا رمز عبور نادرست است.' });
    return;
  }

  clearAuthFailures(req, username);
  const exp = Date.now() + SESSION_TTL_MS;
  const token = signSessionToken({
    userId: authenticatedUser.id,
    sessionVersion: sessionVersion(authenticatedUser.id),
    username: authenticatedUser.username,
    role: authenticatedUser.role,
    exp,
  });
  setSessionCookie(req, res, token);
  res.json({ token, expiresAt: exp, user: authenticatedUser });
});

app.post('/api/auth/logout', requireAuth, (req: AuthenticatedRequest, res) => {
  const { token } = extractPanelToken(req);
  const payload = token ? verifySessionToken(token) : null;
  if (payload?.jti) {
    revokeTokenJti(payload.jti, payload.exp);
  }
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/auth/change-password', requireAuth, async (req: AuthenticatedRequest, res) => {
  const user = req.authUser!;
  if (isAuthRateLimited(req, `pwd:${user.id}`)) {
    res.status(429).json({ error: 'تعداد تلاش‌های ناموفق بیش از حد مجاز است.' });
    return;
  }
  const envPasscode = process.env.PANEL_ADMIN_PASSCODE?.trim() ?? '';
  if (user.id === 'usr_admin' && envPasscode.length > 0) {
    res.status(400).json({
      error: 'رمز مدیر از طریق متغیر محیطی PANEL_ADMIN_PASSCODE تنظیم شده و از اینجا قابل تغییر نیست.',
    });
    return;
  }

  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  if (newPassword.length < 8) {
    res.status(400).json({ error: 'رمز عبور جدید باید حداقل ۸ کاراکتر باشد.' });
    return;
  }

  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id) as UserRow | undefined;
  if (!row || !(await verifyPasswordAsync(currentPassword, row.password_hash))) {
    recordAuthFailure(req, `pwd:${user.id}`);
    res.status(401).json({ error: 'رمز عبور فعلی نادرست است.' });
    return;
  }
  clearAuthFailures(req, `pwd:${user.id}`);

  const nextHash = await hashPasswordAsync(newPassword);
  const now = new Date().toISOString();
  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
    nextHash,
    now,
    user.id,
  );
  if (user.id === 'usr_admin') {
    setSetting('admin_password_hash', nextHash);
  }
  revokeUserSessions(user.id);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

// Admin Users Management
app.get('/api/settings/deployment', requireAuth, requireAdmin, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ timeoutMinutes: getDeploymentTimeoutMinutes() });
});

app.patch('/api/settings/deployment', requireAuth, requireAdmin, (req, res) => {
  const value: unknown = req.body?.timeoutMinutes;
  if (!isValidDeploymentTimeout(value)) {
    res.status(400).json({ error: 'زمان باید عدد صحیح بین ۰ تا ۱۴۴۰ دقیقه باشد؛ صفر محدودیت را غیرفعال می‌کند.' });
    return;
  }
  setSetting(DEPLOYMENT_TIMEOUT_KEY, String(value));
  res.json({ timeoutMinutes: value });
});

app.get('/api/users', requireAuth, requireAdmin, (_req, res) => {
  const rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as UserRow[];
  const serialized = rows.map((u) => {
    const networksCount = (
      db
        .prepare('SELECT COUNT(*) as c FROM private_networks WHERE owner_user_id = ?')
        .get(u.id) as { c: number }
    ).c;
    const projectsCount = (
      db
        .prepare('SELECT COUNT(*) as c FROM projects WHERE owner_user_id = ?')
        .get(u.id) as { c: number }
    ).c;
    const servicesCount = (
      db
        .prepare('SELECT COUNT(*) as c FROM services WHERE owner_user_id = ?')
        .get(u.id) as { c: number }
    ).c;
    return {
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      role: u.role,
      isActive: u.is_active === 1,
      networksCount,
      projectsCount,
      servicesCount,
      createdAt: u.created_at,
      updatedAt: u.updated_at,
    };
  });
  res.json(serialized);
});

app.post('/api/users', requireAuth, requireAdmin, (req, res) => {
  try {
    const body = req.body ?? {};
    const username = String(body.username || '').trim().toLowerCase();
    const displayName = String(body.displayName || '').trim() || username;
    const password = typeof body.password === 'string' ? body.password : '';
    const role: 'admin' | 'member' = body.role === 'admin' ? 'admin' : 'member';

    if (!/^[a-z0-9_.-]{3,32}$/.test(username)) {
      res.status(400).json({
        error: 'نام کاربری باید بین ۳ تا ۳۲ کاراکتر و شامل حروف کوچک انگلیسی، عدد، خط تیره یا نقطه باشد.',
      });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: 'رمز عبور کاربر باید حداقل ۸ کاراکتر باشد.' });
      return;
    }

    const exists = db.prepare('SELECT id FROM users WHERE LOWER(username) = ?').get(username);
    if (exists) {
      res.status(409).json({ error: `نام کاربری «${username}» قبلاً ثبت شده است.` });
      return;
    }

    const id = generateId('usr');
    const now = new Date().toISOString();
    const hash = hashPassword(password);

    db.prepare(
      `INSERT INTO users (id, username, display_name, role, password_hash, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(id, username, displayName, role, hash, now, now);
    ensurePersonalNetwork(id);

    res.status(201).json({
      id,
      username,
      displayName,
      role,
      isActive: true,
      networksCount: 0,
      projectsCount: 0,
      servicesCount: 0,
      createdAt: now,
      updatedAt: now,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'خطا در ایجاد کاربر' });
  }
});

app.patch('/api/users/:id', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  if (!existing) {
    res.status(404).json({ error: 'کاربر پیدا نشد.' });
    return;
  }

  const body = req.body ?? {};
  const nextDisplayName =
    body.displayName !== undefined ? String(body.displayName).trim() || existing.display_name : existing.display_name;
  const nextRole: 'admin' | 'member' =
    body.role === 'admin' || body.role === 'member' ? body.role : existing.role;
  const nextActive =
    body.isActive !== undefined ? (body.isActive ? 1 : 0) : existing.is_active;

  if (existing.id === 'usr_admin' && (nextRole !== 'admin' || nextActive !== 1)) {
    res.status(400).json({ error: 'امکان غیرفعال کردن یا تغییر نقش مدیر اصلی سیستم وجود ندارد.' });
    return;
  }
  if (req.authUser?.id === id && (nextRole !== 'admin' || nextActive !== 1)) {
    res.status(400).json({ error: 'نمی‌توانید حساب کاربری فعلی خودتان را غیرفعال یا از حالت ادمین خارج کنید.' });
    return;
  }

  let nextHash = existing.password_hash;
  if (typeof body.password === 'string' && body.password.length > 0) {
    const envPasscode = process.env.PANEL_ADMIN_PASSCODE?.trim() ?? '';
    if (id === 'usr_admin' && envPasscode.length > 0) {
      res.status(400).json({
        error: 'رمز مدیر اصلی از طریق متغیر محیطی PANEL_ADMIN_PASSCODE تنظیم شده و از پنل قابل تغییر نیست.',
      });
      return;
    }
    if (body.password.length < 8) {
      res.status(400).json({ error: 'رمز عبور جدید باید حداقل ۸ کاراکتر باشد.' });
      return;
    }
    nextHash = hashPassword(body.password);
  }

  const now = new Date().toISOString();
  db.prepare(
    'UPDATE users SET display_name = ?, role = ?, is_active = ?, password_hash = ?, updated_at = ? WHERE id = ?',
  ).run(nextDisplayName, nextRole, nextActive, nextHash, now, id);

  if (nextHash !== existing.password_hash || nextRole !== existing.role || nextActive !== existing.is_active) {
    revokeUserSessions(id);
  }
  if (id === 'usr_admin' && nextHash !== existing.password_hash) {
    setSetting('admin_password_hash', nextHash);
  }

  res.json({ ok: true });
});

app.delete('/api/users/:id', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  if (id === 'usr_admin' || id === req.authUser?.id) {
    res.status(400).json({ error: 'امکان حذف مدیر اصلی یا حساب کاربری فعلی وجود ندارد.' });
    return;
  }
  const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  if (!existing) {
    res.status(404).json({ error: 'کاربر پیدا نشد.' });
    return;
  }

  const pCount = (db.prepare('SELECT COUNT(*) as c FROM projects WHERE owner_user_id = ?').get(id) as { c: number }).c;
  const sCount = (db.prepare('SELECT COUNT(*) as c FROM services WHERE owner_user_id = ?').get(id) as { c: number }).c;
  const nCount = (db.prepare('SELECT COUNT(*) as c FROM private_networks WHERE owner_user_id = ? AND is_personal = 0').get(id) as { c: number }).c;
  if (pCount > 0 || sCount > 0 || nCount > 0) {
    res.status(409).json({
      error: `این کاربر هنوز دارای ${nCount} شبکه خصوصی، ${pCount} پروژه و ${sCount} سرویس فعال است. ابتدا منابع او را حذف کنید.`,
    });
    return;
  }

  const personalNetworks = db
    .prepare('SELECT * FROM private_networks WHERE owner_user_id = ? AND is_personal = 1')
    .all(id) as PrivateNetworkRow[];
  for (const personal of personalNetworks) {
    db.prepare('UPDATE projects SET private_network_id = NULL WHERE private_network_id = ?').run(personal.id);
    db.prepare('UPDATE services SET private_network_id = NULL WHERE private_network_id = ?').run(personal.id);
  }
  db.prepare('DELETE FROM network_grants WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM private_networks WHERE owner_user_id = ? AND is_personal = 1').run(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  if (personalNetworks.length > 0 && (await isDockerAvailable().catch(() => false))) {
    for (const personal of personalNetworks) {
      await removeDockerNetwork(personal.docker_name).catch(() => {});
    }
  }
  res.json({ ok: true });
});

// Private Networks Management (User-Scoped + Admin Overview)
async function serializePrivateNetwork(net: PrivateNetworkRow, viewer: AuthUser) {
  const owner = db
    .prepare('SELECT username, display_name FROM users WHERE id = ?')
    .get(net.owner_user_id) as { username: string; display_name: string } | undefined;

  const attachedProjects =
    net.is_personal === 1
      ? (db
          .prepare(
            `SELECT DISTINCT p.* FROM projects p
             LEFT JOIN network_attachments na
               ON na.resource_type = 'project' AND na.resource_id = p.id
             WHERE p.owner_user_id = ? OR p.private_network_id = ? OR na.network_id = ?
             ORDER BY p.created_at DESC`,
          )
          .all(net.owner_user_id, net.id, net.id) as ProjectRow[])
      : (db
          .prepare(
            `SELECT DISTINCT p.* FROM projects p
             LEFT JOIN network_attachments na
               ON na.resource_type = 'project' AND na.resource_id = p.id
             WHERE p.private_network_id = ? OR na.network_id = ?
             ORDER BY p.created_at DESC`,
          )
          .all(net.id, net.id) as ProjectRow[]);

  const attachedServices =
    net.is_personal === 1
      ? (db
          .prepare(
            `SELECT DISTINCT s.* FROM services s
             LEFT JOIN network_attachments na
               ON na.resource_type = 'service' AND na.resource_id = s.id
             WHERE s.owner_user_id = ? OR s.private_network_id = ? OR na.network_id = ?
             ORDER BY s.created_at DESC`,
          )
          .all(net.owner_user_id, net.id, net.id) as ServiceRow[])
      : (db
          .prepare(
            `SELECT DISTINCT s.* FROM services s
             LEFT JOIN network_attachments na
               ON na.resource_type = 'service' AND na.resource_id = s.id
             WHERE s.private_network_id = ? OR na.network_id = ?
             ORDER BY s.created_at DESC`,
          )
          .all(net.id, net.id) as ServiceRow[]);

  const grants = db
    .prepare(
      `SELECT g.user_id, u.username FROM network_grants g
       LEFT JOIN users u ON u.id = g.user_id
       WHERE g.network_id = ? ORDER BY g.created_at ASC`,
    )
    .all(net.id) as Array<{ user_id: string; username: string | null }>;

  const fullView = viewer.role === 'admin' || net.owner_user_id === viewer.id;
  const visibleProjects = fullView
    ? attachedProjects
    : attachedProjects.filter((p) => p.owner_user_id === viewer.id);
  const visibleServices = fullView
    ? attachedServices
    : attachedServices.filter((svc) => svc.owner_user_id === viewer.id);

  const dockerInspect = await inspectDockerNetwork(net.docker_name);
  const ipByContainer = new Map<string, string>();
  if (dockerInspect) {
    for (const c of dockerInspect.containers) {
      ipByContainer.set(c.name, c.ipv4Address);
    }
  }

  return {
    id: net.id,
    name: net.name,
    slug: net.slug,
    dockerName: net.docker_name,
    ownerUserId: net.owner_user_id,
    ownerUsername: owner?.username ?? 'admin',
    ownerDisplayName: owner?.display_name ?? 'مدیر کل سیستم',
    description: net.description,
    subnet: dockerInspect?.subnet || net.subnet,
    internalOnly: net.internal_only === 1,
    isPersonal: net.is_personal === 1,
    grants: fullView ? grants.map((g) => ({ userId: g.user_id, username: g.username || g.user_id })) : [],
    dockerExists: Boolean(dockerInspect),
    dockerContainerCount: dockerInspect?.containers.length ?? 0,
    projects: visibleProjects.map((p) => {
      const containerName = `sokkan-${p.slug}`;
      return {
        id: p.id,
        name: p.name,
        slug: p.slug,
        containerName,
        containerPort: p.container_port,
        domain: p.domain,
        caddyEnabled: p.caddy_enabled === 1,
        status: p.status,
        ownerUserId: p.owner_user_id,
        internalHost: `${containerName}:${p.container_port}`,
        aliasHost: `${p.slug}:${p.container_port}`,
        ipv4Address: ipByContainer.get(containerName) || null,
        isPrimaryNetwork: p.private_network_id === net.id,
      };
    }),
    services: visibleServices.map((s) => {
      const serialized = serializeService(s);
      const canSeeSecrets = viewer.role === 'admin' || s.owner_user_id === viewer.id;
      return {
        id: s.id,
        templateId: s.template_id,
        name: s.name,
        slug: s.slug,
        category: s.category,
        containerName: serialized.containerName,
        containerPort: s.container_port,
        domain: s.domain,
        caddyEnabled: s.caddy_enabled === 1,
        status: s.status,
        ownerUserId: s.owner_user_id,
        internalHost: serialized.internalHost,
        aliasHost: `${s.slug}:${s.container_port}`,
        connectionUrl: canSeeSecrets ? serialized.connectionUrl : '',
        ipv4Address: ipByContainer.get(serialized.containerName) || null,
        isPrimaryNetwork: s.private_network_id === net.id,
      };
    }),
    createdAt: net.created_at,
    updatedAt: net.updated_at,
  };
}

app.get('/api/networks', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.authUser!;
    ensurePersonalNetwork(user.id);
    if (user.role === 'admin') {
      const allUsers = db.prepare('SELECT id FROM users').all() as Array<{ id: string }>;
      for (const u of allUsers) {
        try {
          ensurePersonalNetwork(u.id);
        } catch {
          // Non-fatal; retried lazily later.
        }
      }
    }
    const rows =
      user.role === 'admin'
        ? (db.prepare('SELECT * FROM private_networks ORDER BY (owner_user_id = ?) DESC, is_personal DESC, created_at DESC').all(user.id) as PrivateNetworkRow[])
        : (db
            .prepare(
              `SELECT * FROM private_networks
               WHERE owner_user_id = ?
                  OR id IN (SELECT network_id FROM network_grants WHERE user_id = ?)
               ORDER BY is_personal DESC, created_at DESC`,
            )
            .all(user.id, user.id) as PrivateNetworkRow[]);

    const serialized = await Promise.all(rows.map((net) => serializePrivateNetwork(net, user)));
    res.json(serialized);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'خطا در دریافت لیست شبکه‌های خصوصی',
    });
  }
});

app.post('/api/networks', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.authUser!;
    const body = req.body ?? {};
    const name = String(body.name || '').trim();
    const rawSlug = String(body.slug || name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');

    if (!name) {
      res.status(400).json({ error: 'نام نمایشی شبکه الزامی است.' });
      return;
    }
    if (!rawSlug || !/^[a-z0-9-]{2,36}$/.test(rawSlug) || isReservedSlug(rawSlug) || rawSlug.startsWith('owner-')) {
      res.status(400).json({
        error: 'شناسه انگلیسی شبکه نامعتبر یا رزروشده است (باید بین ۲ تا ۳۶ کاراکتر و شامل حروف کوچک، عدد و خط تیره باشد).',
      });
      return;
    }

    const dockerName = `sokkan-net-${rawSlug}`;
    const duplicate = db
      .prepare('SELECT id FROM private_networks WHERE slug = ? OR docker_name = ?')
      .get(rawSlug, dockerName);
    if (duplicate) {
      res.status(409).json({ error: `شبکه‌ای با شناسه «${rawSlug}» از قبل وجود دارد.` });
      return;
    }

    const subnet = typeof body.subnet === 'string' ? body.subnet.trim() : '';
    if (subnet && !isValidPrivateSubnet(subnet)) {
      res.status(400).json({
        error: 'رنج Subnet باید در محدوده IP خصوصی (مانند 172.28.10.0/24 یا 10.20.0.0/24) باشد.',
      });
      return;
    }

    const description = String(body.description || '').trim();
    const internalOnly = Boolean(body.internalOnly);

    const dockerUp = await isDockerAvailable();
    if (dockerUp) {
      await createDockerNetwork(dockerName, {
        internal: internalOnly,
        subnet: subnet || undefined,
        ownerUserId: user.id,
      });
    }

    const id = generateId('net');
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO private_networks (
        id, name, slug, docker_name, owner_user_id, description, subnet, internal_only, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, name, rawSlug, dockerName, user.id, description, subnet, internalOnly ? 1 : 0, now, now);

    const created = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as PrivateNetworkRow;
    res.status(201).json(await serializePrivateNetwork(created, user));
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در ایجاد شبکه خصوصی',
    });
  }
});

app.patch('/api/networks/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const existing = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as
    | PrivateNetworkRow
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, existing.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز ویرایش این شبکه خصوصی را ندارید.' });
    return;
  }
  if (existing.is_personal === 1) {
    res.status(400).json({ error: 'شبکه شخصی هر کاربر به‌صورت خودکار مدیریت می‌شود و قابل ویرایش نیست.' });
    return;
  }

  const body = req.body ?? {};
  const name = body.name !== undefined ? String(body.name).trim() || existing.name : existing.name;
  const description =
    body.description !== undefined ? String(body.description).trim() : existing.description;

  db.prepare('UPDATE private_networks SET name = ?, description = ?, updated_at = ? WHERE id = ?').run(
    name,
    description,
    new Date().toISOString(),
    id,
  );

  const updated = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as PrivateNetworkRow;
  res.json(await serializePrivateNetwork(updated, req.authUser!));
});

app.delete('/api/networks/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const existing = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as
    | PrivateNetworkRow
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, existing.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز حذف این شبکه خصوصی را ندارید.' });
    return;
  }
  if (existing.is_personal === 1) {
    res.status(400).json({ error: 'شبکه شخصی هر کاربر قابل حذف نیست.' });
    return;
  }

  const dockerUp = await isDockerAvailable();
  if (dockerUp) {
    await removeDockerNetwork(existing.docker_name);
  }

  db.prepare('UPDATE projects SET private_network_id = NULL WHERE private_network_id = ?').run(id);
  db.prepare('UPDATE services SET private_network_id = NULL WHERE private_network_id = ?').run(id);
  db.prepare('DELETE FROM private_networks WHERE id = ?').run(id);
  res.json({ ok: true });
});

app.get('/api/networks/:id/grants', requireAuth, (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const net = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as PrivateNetworkRow | undefined;
  if (!net) {
    res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, net.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز مشاهده دسترسی‌های این شبکه را ندارید.' });
    return;
  }
  const grants = db
    .prepare(
      `SELECT g.user_id, u.username, u.display_name, g.created_at
       FROM network_grants g LEFT JOIN users u ON u.id = g.user_id
       WHERE g.network_id = ? ORDER BY g.created_at ASC`,
    )
    .all(net.id) as Array<{ user_id: string; username: string | null; display_name: string | null; created_at: string }>;
  res.json(grants.map((g) => ({ userId: g.user_id, username: g.username || g.user_id, displayName: g.display_name || '' })));
});

app.post('/api/networks/:id/grants', requireAuth, (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const net = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as PrivateNetworkRow | undefined;
  if (!net) {
    res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, net.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز مدیریت دسترسی‌های این شبکه را ندارید.' });
    return;
  }
  const targetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  const targetUsername = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
  const target = targetUserId
    ? (db.prepare('SELECT id, username FROM users WHERE id = ?').get(targetUserId) as { id: string; username: string } | undefined)
    : targetUsername
      ? (db.prepare('SELECT id, username FROM users WHERE LOWER(username) = ?').get(targetUsername) as { id: string; username: string } | undefined)
      : undefined;
  if (!target) {
    res.status(404).json({ error: 'کاربر موردنظر پیدا نشد.' });
    return;
  }
  if (target.id === net.owner_user_id) {
    res.status(400).json({ error: 'مالک شبکه از قبل به آن دسترسی دارد.' });
    return;
  }
  db.prepare(
    `INSERT INTO network_grants (network_id, user_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT(network_id, user_id) DO NOTHING`,
  ).run(net.id, target.id, new Date().toISOString());
  res.status(201).json({ ok: true, userId: target.id, username: target.username });
});

app.delete('/api/networks/:id/grants/:userId', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const targetUserId = String(req.params.userId || '');
    const net = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as PrivateNetworkRow | undefined;
    if (!net) {
      res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
      return;
    }
    if (!canAccessResource(req.authUser!, net.owner_user_id)) {
      res.status(403).json({ error: 'شما مجوز مدیریت دسترسی‌های این شبکه را ندارید.' });
      return;
    }

    // Revoke existing access: remove attachments and primary-network assignments of the revoked user's resources.
    const affectedProjects = db
      .prepare(
        `SELECT DISTINCT p.id, p.slug FROM projects p
         LEFT JOIN network_attachments na
           ON na.resource_type = 'project' AND na.resource_id = p.id AND na.network_id = ?
         WHERE p.owner_user_id = ? AND (p.private_network_id = ? OR na.id IS NOT NULL)`,
      )
      .all(net.id, targetUserId, net.id) as Array<{ id: string; slug: string }>;
    const affectedServices = db
      .prepare(
        `SELECT DISTINCT s.id, s.slug FROM services s
         LEFT JOIN network_attachments na
           ON na.resource_type = 'service' AND na.resource_id = s.id AND na.network_id = ?
         WHERE s.owner_user_id = ? AND (s.private_network_id = ? OR na.id IS NOT NULL)`,
      )
      .all(net.id, targetUserId, net.id) as Array<{ id: string; slug: string }>;

    for (const [resourceType, resources] of [
      ['project', affectedProjects],
      ['service', affectedServices],
    ] as const) {
      for (const item of resources) {
        db.prepare(
          'DELETE FROM network_attachments WHERE network_id = ? AND resource_type = ? AND resource_id = ?',
        ).run(net.id, resourceType, item.id);
        const table = resourceType === 'project' ? 'projects' : 'services';
        const row = db.prepare(`SELECT private_network_id FROM ${table} WHERE id = ?`).get(item.id) as
          | { private_network_id: string | null }
          | undefined;
        if (row?.private_network_id === net.id) {
          const fallback = db
            .prepare(
              'SELECT network_id FROM network_attachments WHERE resource_type = ? AND resource_id = ? LIMIT 1',
            )
            .get(resourceType, item.id) as { network_id: string } | undefined;
          db.prepare(`UPDATE ${table} SET private_network_id = ?, updated_at = ? WHERE id = ?`).run(
            fallback?.network_id ?? null,
            new Date().toISOString(),
            item.id,
          );
        }
        if (await isDockerAvailable()) {
          const containerNames = await resolveProjectContainerNames(item.slug).catch(
            () => [`sokkan-${item.slug}`],
          );
          for (const containerName of containerNames) {
            await disconnectContainerFromNetwork(containerName, net.docker_name).catch(() => {});
          }
        }
      }
    }

    db.prepare('DELETE FROM network_grants WHERE network_id = ? AND user_id = ?').run(net.id, targetUserId);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'حذف دسترسی کاربر ناموفق بود',
    });
  }
});

app.post('/api/networks/:id/attach', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const net = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as
      | PrivateNetworkRow
      | undefined;
    if (!net) {
      res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
      return;
    }
    if (!canAccessNetwork(req.authUser!, net)) {
      res.status(403).json({ error: 'شما مجوز تغییر این شبکه خصوصی را ندارید.' });
      return;
    }

    const resourceType = req.body?.resourceType === 'service' ? 'service' : 'project';
    const resourceId = String(req.body?.resourceId || '').trim();
    if (!resourceId) {
      res.status(400).json({ error: 'شناسه سرویس یا پروژه الزامی است.' });
      return;
    }

    const row =
      resourceType === 'project'
        ? (db.prepare('SELECT * FROM projects WHERE id = ?').get(resourceId) as ProjectRow | undefined)
        : (db.prepare('SELECT * FROM services WHERE id = ?').get(resourceId) as ServiceRow | undefined);

    if (!row) {
      res.status(404).json({ error: 'پروژه یا سرویس انتخاب‌شده پیدا نشد.' });
      return;
    }
    if (!canAccessResource(req.authUser!, row.owner_user_id)) {
      res.status(403).json({ error: 'شما مجوز اتصال این منبع به شبکه خصوصی را ندارید.' });
      return;
    }
    if (net.is_personal === 1 && net.owner_user_id === row.owner_user_id) {
      res.status(400).json({ error: 'شبکه شخصی مالک به‌صورت خودکار به همه منابع او متصل است.' });
      return;
    }

    const dockerUp = await isDockerAvailable();
    if (dockerUp) {
      await ensureDockerNetwork(net.docker_name, {
        internal: net.internal_only === 1,
        subnet: net.subnet || undefined,
        ownerUserId: net.owner_user_id,
      });
      const directName = `sokkan-${row.slug}`;
      const containerNames = await resolveProjectContainerNames(row.slug);
      for (const containerName of containerNames) {
        const aliases = containerName === directName ? [row.slug] : [];
        const attached = await connectContainerToNetwork(containerName, net.docker_name, aliases);
        if (!attached) {
          res.status(502).json({ error: 'اتصال کانتینر به شبکه خصوصی ناموفق بود.' });
          return;
        }
      }
    }

    const now = new Date().toISOString();
    const attId = generateId('att');
    db.prepare(
      `INSERT INTO network_attachments (id, network_id, resource_type, resource_id, alias, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(network_id, resource_type, resource_id) DO NOTHING`,
    ).run(attId, net.id, resourceType, row.id, row.slug, now);

    if (!row.private_network_id) {
      db.prepare(
        `UPDATE ${resourceType === 'project' ? 'projects' : 'services'} SET private_network_id = ?, updated_at = ? WHERE id = ?`,
      ).run(net.id, now, row.id);
    }

    const refreshed = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(net.id) as PrivateNetworkRow;
    res.json(await serializePrivateNetwork(refreshed, req.authUser!));
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در اتصال منبع به شبکه خصوصی',
    });
  }
});

app.post('/api/networks/:id/detach', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const net = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as
      | PrivateNetworkRow
      | undefined;
    if (!net) {
      res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
      return;
    }
    if (!canAccessNetwork(req.authUser!, net)) {
      res.status(403).json({ error: 'شما مجوز تغییر این شبکه خصوصی را ندارید.' });
      return;
    }

    const resourceType = req.body?.resourceType === 'service' ? 'service' : 'project';
    const resourceId = String(req.body?.resourceId || '').trim();
    const row =
      resourceType === 'project'
        ? (db.prepare('SELECT * FROM projects WHERE id = ?').get(resourceId) as ProjectRow | undefined)
        : (db.prepare('SELECT * FROM services WHERE id = ?').get(resourceId) as ServiceRow | undefined);

    if (
      !row ||
      (!canAccessResource(req.authUser!, row.owner_user_id) &&
        !canAccessResource(req.authUser!, net.owner_user_id))
    ) {
      res.status(404).json({ error: 'منبع موردنظر پیدا نشد.' });
      return;
    }
    if (net.is_personal === 1 && net.owner_user_id === row.owner_user_id) {
      res.status(400).json({ error: 'شبکه شخصی مالک به‌صورت خودکار به همه منابع او متصل است.' });
      return;
    }

    db.prepare(
      'DELETE FROM network_attachments WHERE network_id = ? AND resource_type = ? AND resource_id = ?',
    ).run(net.id, resourceType, row.id);

    if (row.private_network_id === net.id) {
      const fallbackAtt = db
        .prepare(
          'SELECT network_id FROM network_attachments WHERE resource_type = ? AND resource_id = ? LIMIT 1',
        )
        .get(resourceType, row.id) as { network_id: string } | undefined;
      db.prepare(
        `UPDATE ${resourceType === 'project' ? 'projects' : 'services'} SET private_network_id = ?, updated_at = ? WHERE id = ?`,
      ).run(fallbackAtt?.network_id ?? null, new Date().toISOString(), row.id);
    }

    const dockerUp = await isDockerAvailable();
    if (dockerUp) {
      const containerNames = await resolveProjectContainerNames(row.slug);
      for (const containerName of containerNames) {
        await disconnectContainerFromNetwork(containerName, net.docker_name).catch(() => {});
      }
    }

    const refreshed = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(net.id) as PrivateNetworkRow;
    res.json(await serializePrivateNetwork(refreshed, req.authUser!));
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در قطع اتصال از شبکه خصوصی',
    });
  }
});

app.post('/api/networks/:id/inject-env', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const net = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as
      | PrivateNetworkRow
      | undefined;
    if (!net) {
      res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
      return;
    }
    if (!canAccessNetwork(req.authUser!, net)) {
      res.status(403).json({ error: 'شما مجوز دسترسی به این شبکه خصوصی را ندارید.' });
      return;
    }

    const sourceType = req.body?.sourceType === 'project' ? 'project' : 'service';
    const sourceId = String(req.body?.sourceId || '').trim();
    const targetProjectId = String(req.body?.targetProjectId || '').trim();
    const redeploy = Boolean(req.body?.redeploy);

    const targetProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(targetProjectId) as
      | ProjectRow
      | undefined;
    if (!targetProject || !canAccessResource(req.authUser!, targetProject.owner_user_id)) {
      res.status(404).json({ error: 'پروژه مقصد پیدا نشد.' });
      return;
    }

    let suggestedKey = 'SERVICE_URL';
    let injectedValue = '';

    if (sourceType === 'service') {
      const svc = db.prepare('SELECT * FROM services WHERE id = ?').get(sourceId) as
        | ServiceRow
        | undefined;
      if (!svc || !canAccessResource(req.authUser!, svc.owner_user_id)) {
        res.status(404).json({ error: 'سرویس مبدا پیدا نشد.' });
        return;
      }
      let envMap: Record<string, string> = {};
      try {
        envMap = JSON.parse(decryptSecret(svc.env_vars_enc) || '{}') as Record<string, string>;
      } catch {
        envMap = {};
      }
      const summary = buildConnectionSummary(svc, envMap);
      injectedValue =
        svc.category === 'database' ? summary.connectionUrl : `http://sokkan-${svc.slug}:${svc.container_port}`;
      suggestedKey =
        svc.template_id === 'postgres' || svc.template_id === 'mariadb'
          ? 'DATABASE_URL'
          : svc.template_id === 'redis'
            ? 'REDIS_URL'
            : svc.template_id === 'mongodb'
              ? 'MONGODB_URI'
              : `${svc.slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_URL`;
    } else {
      const srcProj = db.prepare('SELECT * FROM projects WHERE id = ?').get(sourceId) as
        | ProjectRow
        | undefined;
      if (!srcProj || !canAccessResource(req.authUser!, srcProj.owner_user_id)) {
        res.status(404).json({ error: 'پروژه مبدا پیدا نشد.' });
        return;
      }
      injectedValue = `http://sokkan-${srcProj.slug}:${srcProj.container_port}`;
      suggestedKey = `${srcProj.slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_URL`;
    }

    const customKey = typeof req.body?.envVarName === 'string' ? req.body.envVarName.trim() : '';
    const finalKey = customKey || suggestedKey;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(finalKey)) {
      res.status(400).json({ error: 'نام متغیر محیطی معتبر نیست.' });
      return;
    }

    const currentEnv = JSON.parse(decryptSecret(targetProject.env_vars_enc) || '{}') as Record<
      string,
      string
    >;
    currentEnv[finalKey] = injectedValue;

    const dockerUp = await isDockerAvailable();
    if (dockerUp) {
      await ensureDockerNetwork(net.docker_name, {
        internal: net.internal_only === 1,
        subnet: net.subnet || undefined,
        ownerUserId: net.owner_user_id,
      });
      const directTargetName = `sokkan-${targetProject.slug}`;
      const targetContainerNames = await resolveProjectContainerNames(targetProject.slug);
      for (const containerName of targetContainerNames) {
        const aliases = containerName === directTargetName ? [targetProject.slug] : [];
        const attached = await connectContainerToNetwork(containerName, net.docker_name, aliases);
        if (!attached) {
          res.status(502).json({ error: 'اتصال کانتینر پروژه به شبکه خصوصی ناموفق بود.' });
          return;
        }
      }
    }

    // Ensure target project is attached to this private network so DNS resolves cleanly
    const now = new Date().toISOString();
    const attId = generateId('att');
    db.prepare(
      `INSERT INTO network_attachments (id, network_id, resource_type, resource_id, alias, created_at)
       VALUES (?, ?, 'project', ?, ?, ?)
       ON CONFLICT(network_id, resource_type, resource_id) DO NOTHING`,
    ).run(attId, net.id, targetProject.id, targetProject.slug, now);

    if (!targetProject.private_network_id) {
      db.prepare('UPDATE projects SET private_network_id = ?, updated_at = ? WHERE id = ?').run(
        net.id,
        now,
        targetProject.id,
      );
    }

    db.prepare('UPDATE projects SET env_vars_enc = ?, updated_at = ? WHERE id = ?').run(
      encryptSecret(JSON.stringify(currentEnv)),
      now,
      targetProject.id,
    );

    let deploymentId: string | undefined;
    if (redeploy) {
      const dep = await triggerDeployment(targetProject.id, 'manual', req.authUser!.role === 'admin' ? req.authUser!.id : '');
      deploymentId = dep.id;
    }

    res.json({
      ok: true,
      envVarName: finalKey,
      targetProjectName: targetProject.name,
      deploymentId,
      message: `متغیر ${finalKey} به پروژه «${targetProject.name}» روی شبکه «${net.name}» تزریق شد.`,
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در اتصال سرویس به پروژه',
    });
  }
});

app.post('/api/networks/:id/test-request', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const net = db.prepare('SELECT * FROM private_networks WHERE id = ?').get(id) as
      | PrivateNetworkRow
      | undefined;
    if (!net) {
      res.status(404).json({ error: 'شبکه خصوصی پیدا نشد.' });
      return;
    }
    if (!canAccessNetwork(req.authUser!, net)) {
      res.status(403).json({ error: 'شما مجوز تست اتصال در این شبکه را ندارید.' });
      return;
    }

    const targetType = req.body?.targetType === 'project' ? 'project' : 'service';
    const targetId = String(req.body?.targetId || '').trim();
    const methodRaw = String(req.body?.method || 'GET').toUpperCase();
    const method: 'GET' | 'POST' | 'TCP' =
      methodRaw === 'POST' ? 'POST' : methodRaw === 'TCP' ? 'TCP' : 'GET';
    const reqPath = typeof req.body?.path === 'string' && req.body.path.trim() ? req.body.path.trim() : '/';
    if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@/?%-]*$/.test(reqPath)) {
      res.status(400).json({ error: 'مسیر درخواست (Path) باید با / شروع شده و فقط شامل کاراکترهای مجاز URL باشد.' });
      return;
    }

    const isAttached = Boolean(
      db
        .prepare(
          'SELECT id FROM network_attachments WHERE network_id = ? AND resource_type = ? AND resource_id = ?',
        )
        .get(net.id, targetType, targetId),
    );

    const row =
      targetType === 'project'
        ? (db.prepare('SELECT * FROM projects WHERE id = ?').get(targetId) as ProjectRow | undefined)
        : (db.prepare('SELECT * FROM services WHERE id = ?').get(targetId) as ServiceRow | undefined);

    if (!row || !canAccessResource(req.authUser!, row.owner_user_id)) {
      res.status(404).json({ error: 'سرویس یا پروژه مقصد پیدا نشد.' });
      return;
    }
    const autoPersonalMember = net.is_personal === 1 && row.owner_user_id === net.owner_user_id;
    if (!isAttached && row.private_network_id !== net.id && !autoPersonalMember) {
      res.status(400).json({ error: 'این سرویس هنوز به این شبکه خصوصی متصل نشده است.' });
      return;
    }

    const result = await probeTargetInNetwork({
      networkName: net.docker_name,
      containerName: `sokkan-${row.slug}`,
      port: row.container_port,
      method,
      reqPath,
      containerStatusHint: row.status,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در ارسال درخواست تست شبکه',
    });
  }
});

// Protected System Status & Telemetry
app.get('/api/system/status', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.authUser!;
    const [dockerUp, gitUp, caddyStatus, hostMetrics] = await Promise.all([
      isDockerAvailable(),
      isGitAvailable(),
      isCaddyAvailable(),
      getSystemHostMetrics(),
    ]);

    const recentSamples = db
      .prepare('SELECT cpu_percent, mem_percent, disk_percent, sampled_at FROM metric_samples ORDER BY id DESC LIMIT 30')
      .all()
      .reverse();

    const projectCount =
      user.role === 'admin'
        ? (db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number }).c
        : (db.prepare('SELECT COUNT(*) as c FROM projects WHERE owner_user_id = ?').get(user.id) as { c: number }).c;

    const serviceCount =
      user.role === 'admin'
        ? (db.prepare('SELECT COUNT(*) as c FROM services').get() as { c: number }).c
        : (db.prepare('SELECT COUNT(*) as c FROM services WHERE owner_user_id = ?').get(user.id) as { c: number }).c;

    const networkCount =
      user.role === 'admin'
        ? (db.prepare('SELECT COUNT(*) as c FROM private_networks').get() as { c: number }).c
        : (db.prepare('SELECT COUNT(*) as c FROM private_networks WHERE owner_user_id = ?').get(user.id) as { c: number }).c;

    const deploymentCount =
      user.role === 'admin'
        ? (db.prepare('SELECT COUNT(*) as c FROM deployments').get() as { c: number }).c
        : (db
            .prepare(
              'SELECT COUNT(*) as c FROM deployments d INNER JOIN projects p ON d.project_id = p.id WHERE p.owner_user_id = ?',
            )
            .get(user.id) as { c: number }).c;

    res.json({
      executionMode: dockerUp && gitUp ? 'vps' : 'sandbox',
      appVersion: getLocalVersionInfo(),
      capabilities: {
        dockerAvailable: dockerUp,
        gitAvailable: gitUp,
        caddyReachable: caddyStatus.reachable,
        caddyMode: caddyStatus.mode,
      },
      counts: {
        projects: projectCount,
        services: serviceCount,
        networks: networkCount,
        deployments: deploymentCount,
      },
      hostMetrics,
      recentSamples,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'خطا در خواندن وضعیت سرور',
    });
  }
});

// Check for Sokkan updates against GitHub repository
app.post('/api/system/check-update', requireAuth, async (_req: AuthenticatedRequest, res) => {
  try {
    const result = await checkForUpdates();
    res.json(result);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'خطا در بررسی نسخه جدید سکان',
    });
  }
});

// One-Click GitHub App Integration (Manifest Flow + Installations + Repo Picker)
app.get('/api/github/app/status', requireAuth, (_req: AuthenticatedRequest, res) => {
  res.json(getGitHubAppPublicStatus());
});

app.post('/api/github/app/manifest', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
  try {
    const body = req.body ?? {};
    const clientOrigin = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : undefined;
    const appName = typeof body.appName === 'string' ? body.appName.trim() : undefined;
    const organization = typeof body.organization === 'string' ? body.organization.trim() : undefined;
    const result = createManifestRequest({
      userId: req.authUser!.id,
      clientOrigin,
      appName,
      organization,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در آماده‌سازی اتصال به گیتهاب',
    });
  }
});

app.get(['/api/github/app/callback', '/api/github/app/callback/'], async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  try {
    const { token: sessionTok } = extractPanelToken(req);
    const sessionUser = sessionTok ? resolveSessionUser(sessionTok) : null;
    const { status, installUrl, baseUrl } = await completeManifestCallback(code, state, sessionUser?.id);
    const targetOrigin = (() => {
      try { return new URL(baseUrl).origin; } catch { return ''; }
    })();
    const safeInstallUrl = escapeHtml(installUrl);
    const safeName = escapeHtml(status.name || status.slug);
    res.send(`<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head><meta charset="utf-8" /><title>اتصال سکان به گیتهاب</title></head>
<body style="background:#0B0F17;color:#F8FAFC;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;">
  <div style="max-width:460px;background:#111827;border:1px solid #1F2937;border-radius:14px;padding:28px;">
    <h2 style="margin:0 0 10px;font-size:18px;color:#38BDF8;">اپلیکیشن گیتهاب «${safeName}» ساخته شد</h2>
    <p style="margin:0 0 18px;font-size:13px;color:#94A3B8;line-height:1.7;">
      در حال انتقال خودکار به مرحله انتخاب مخازن...
    </p>
    <a href="${safeInstallUrl}" style="display:inline-block;padding:10px 18px;background:#0EA5E9;color:#020617;font-weight:700;border-radius:8px;text-decoration:none;font-size:13px;">
      ادامه و انتخاب مخازن در گیتهاب
    </a>
  </div>
  <script>
    try {
      if (window.opener && ${JSON.stringify(targetOrigin)}) {
        window.opener.postMessage({ type: 'SOKKAN_GITHUB_APP_EVENT', stage: 'created' }, ${JSON.stringify(targetOrigin)});
      }
    } catch (e) {}
    setTimeout(function () {
      window.location.href = ${JSON.stringify(installUrl)};
    }, 600);
  </script>
</body>
</html>`);
  } catch (err) {
    const safeErr = escapeHtml(err instanceof Error ? err.message : 'خطا در تکمیل اتصال گیتهاب');
    res.status(400).send(`<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head><meta charset="utf-8" /><title>خطا در اتصال گیتهاب</title></head>
<body style="background:#0B0F17;color:#F8FAFC;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;">
  <div style="max-width:460px;background:#111827;border:1px solid #7F1D1D;border-radius:14px;padding:28px;">
    <h2 style="margin:0 0 10px;font-size:17px;color:#F87171;">اتصال به گیتهاب تکمیل نشد</h2>
    <p style="margin:0 0 16px;font-size:13px;color:#CBD5E1;line-height:1.7;">${safeErr}</p>
    <button onclick="window.close()" style="padding:8px 16px;background:#1F2937;color:#F8FAFC;border:none;border-radius:8px;cursor:pointer;font-size:13px;">بستن پنجره</button>
  </div>
</body>
</html>`);
  }
});

app.get(['/api/github/app/installed', '/api/github/app/installed/'], async (req, res) => {
  const installationId = Number(req.query.installation_id || 0);
  const stateParam = typeof req.query.state === 'string' ? req.query.state : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  try {
    const { token: sessionTok } = extractPanelToken(req);
    const sessionUser = sessionTok ? resolveSessionUser(sessionTok) : null;
    const storedState = stateParam ? consumeGitHubAppState(stateParam, 'install') : null;
    if (!storedState && (!sessionUser || sessionUser.role !== 'admin')) {
      throw new Error('نشست تایید نصب گیتهاب نامعتبر است. لطفاً از داخل پنل مدیریت اقدام کنید.');
    }
    const targetOrigin = (() => {
      if (storedState?.baseUrl) {
        try { return new URL(storedState.baseUrl).origin; } catch { return ''; }
      }
      return '';
    })();
    const status = await completeInstallationCallback(installationId);
    const accounts = escapeHtml(status.installations.map((i) => '@' + i.accountLogin).join('، '));
    res.send(`<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head><meta charset="utf-8" /><title>گیتهاب متصل شد</title></head>
<body style="background:#0B0F17;color:#F8FAFC;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;">
  <div style="max-width:460px;background:#111827;border:1px solid #065F46;border-radius:14px;padding:28px;">
    <h2 style="margin:0 0 10px;font-size:18px;color:#34D399;">اتصال یک‌کلیکی گیتهاب با موفقیت انجام شد</h2>
    <p style="margin:0 0 16px;font-size:13px;color:#CBD5E1;line-height:1.7;">
      حساب متصل‌شده: ${accounts || 'تایید شد'}. این پنجره به‌صورت خودکار بسته می‌شود...
    </p>
    <button onclick="window.close()" style="padding:8px 16px;background:#0EA5E9;color:#020617;font-weight:700;border:none;border-radius:8px;cursor:pointer;font-size:13px;">بازگشت به سکان</button>
  </div>
  <script>
    try {
      if (window.opener && ${JSON.stringify(targetOrigin)}) {
        window.opener.postMessage({ type: 'SOKKAN_GITHUB_APP_EVENT', stage: 'installed' }, ${JSON.stringify(targetOrigin)});
        setTimeout(function () { window.close(); }, 900);
      } else if (window.opener) {
        setTimeout(function () { window.close(); }, 900);
      } else {
        setTimeout(function () { window.location.href = '/'; }, 1200);
      }
    } catch (e) {}
  </script>
</body>
</html>`);
  } catch (err) {
    const safeErr = escapeHtml(err instanceof Error ? err.message : 'خطا در تایید نصب GitHub App');
    res.status(400).send(`<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head><meta charset="utf-8" /><title>خطا در تایید نصب</title></head>
<body style="background:#0B0F17;color:#F8FAFC;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;">
  <div style="max-width:460px;background:#111827;border:1px solid #7F1D1D;border-radius:14px;padding:28px;">
    <h2 style="margin:0 0 10px;font-size:17px;color:#F87171;">تایید نصب گیتهاب ناموفق بود</h2>
    <p style="margin:0 0 16px;font-size:13px;color:#CBD5E1;line-height:1.7;">${safeErr}</p>
    <button onclick="window.close()" style="padding:8px 16px;background:#1F2937;color:#F8FAFC;border:none;border-radius:8px;cursor:pointer;font-size:13px;">بستن پنجره</button>
  </div>
</body>
</html>`);
  }
});

app.post('/api/github/app/sync', requireAuth, requireAdmin, async (_req: AuthenticatedRequest, res) => {
  try {
    const status = await syncGitHubAppInstallations();
    res.json(status);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در همگام‌سازی اتصال گیتهاب',
    });
  }
});

app.get('/api/github/app/repos', requireAuth, requireAdmin, async (_req: AuthenticatedRequest, res) => {
  try {
    const repos = await listGitHubAppRepositories();
    res.json({ repos });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در دریافت لیست مخازن گیتهاب',
    });
  }
});

app.get('/api/github/app/branches', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const owner = typeof req.query.owner === 'string' ? req.query.owner.trim() : '';
    const repo = typeof req.query.repo === 'string' ? req.query.repo.trim() : '';
    const installationId = Number(req.query.installationId || 0) || undefined;
    const branches = await listGitHubRepoBranches(owner, repo, installationId);
    res.json({ branches });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در دریافت لیست شاخه‌ها',
    });
  }
});

app.delete('/api/github/app', requireAuth, requireAdmin, (_req: AuthenticatedRequest, res) => {
  disconnectGitHubApp();
  res.json({ ok: true });
});

// GitHub Repository Inspector
app.post('/api/github/inspect', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const repoUrl = typeof req.body?.repoUrl === 'string' ? req.body.repoUrl : '';
    const branch = typeof req.body?.branch === 'string' ? req.body.branch : undefined;
    const explicitToken = typeof req.body?.githubToken === 'string' ? req.body.githubToken.trim() : '';
    const installationId = Number(req.body?.installationId || 0) || undefined;
    const { owner } = parseGitHubRepoUrl(repoUrl);
    const resolved = await resolveGitHubTokenForRepo(owner, explicitToken, installationId, req.authUser!.role === 'admin');
    const result = await inspectGitHubRepo(repoUrl, branch, resolved.token || undefined);
    res.json({ ...result, authSource: resolved.source, installationId: resolved.installationId });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در بررسی مخزن گیتهاب',
    });
  }
});

// Projects CRUD & CI/CD (User-Scoped)
app.get('/api/projects', requireAuth, (req: AuthenticatedRequest, res) => {
  const user = req.authUser!;
  const rows =
    user.role === 'admin'
      ? (db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as ProjectRow[])
      : (db
          .prepare('SELECT * FROM projects WHERE owner_user_id = ? ORDER BY created_at DESC')
          .all(user.id) as ProjectRow[]);
  res.json(rows.map(serializeProject));
});

app.post('/api/projects', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.authUser!;
    const body = req.body ?? {};
    const { canonicalUrl, repo } = parseGitHubRepoUrl(String(body.repoUrl || ''));
    const name = String(body.name || '').trim() || repo;
    const rawSlug = String(body.slug || repo)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!name || !rawSlug || rawSlug.length > 56 || !/^[a-z0-9][a-z0-9-]{0,55}$/.test(rawSlug)) {
      res.status(400).json({ error: 'نام پروژه و شناسه انگلیسی معتبر (حروف کوچک و خط تیره) الزامی است.' });
      return;
    }

    if (isReservedSlug(rawSlug)) {
      res.status(400).json({
        error: `شناسه «${rawSlug}» برای سرویس‌های سیستمی سکان رزرو شده است. لطفاً شناسه دیگری انتخاب کنید.`,
      });
      return;
    }
    const existingWorkspace = resolveProjectWorkspacePath(rawSlug);
    if (existingWorkspace && fs.existsSync(existingWorkspace)) {
      res.status(409).json({ error: 'فضای کاری با این شناسه از قبل وجود دارد. برای جلوگیری از استفاده یا حذف ناخواسته داده‌ها، شناسه دیگری انتخاب کنید یا ابتدا فضای موجود را ایمن بررسی کنید.' }); return;
    }

    const svcSlugConflict = db.prepare('SELECT id FROM services WHERE slug = ?').get(rawSlug);
    if (svcSlugConflict) {
      res.status(409).json({
        error: `شناسه «${rawSlug}» قبلاً توسط یک سرویس آماده استفاده شده است. لطفاً شناسه دیگری انتخاب کنید.`,
      });
      return;
    }

    const branch = validateBranchName(String(body.branch || 'main'));
    const buildMode = body.buildMode === 'compose' || body.buildMode === 'nodejs' ? body.buildMode : 'dockerfile';
    const nodeBuildCommand = buildMode === 'nodejs' ? validateNodeBuildCommand(body.nodeBuildCommand ?? 'npm ci && npm run build') : '';
    if ((buildMode === 'compose' || buildMode === 'nodejs') && user.role !== 'admin') {
      res.status(403).json({ error: 'استقرار Compose یا Node.js تنها برای مدیران مجاز است.' });
      return;
    }
    const deployStrategy = body.deployStrategy === 'github_actions' ? 'github_actions' : 'local';
    if (buildMode === 'nodejs' && deployStrategy !== 'local') { res.status(400).json({ error: 'بیلد Node.js فقط روی سرور پشتیبانی می‌شود.' }); return; }
    const ghcrImage = typeof body.ghcrImage === 'string' ? body.ghcrImage.trim() : '';
    if (ghcrImage && (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(ghcrImage) || ghcrImage.includes('..'))) {
      res.status(400).json({ error: 'فرمت آدرس ایمیج GHCR نامعتبر است.' });
      return;
    }
    const actionsComposeFile =
      typeof body.actionsComposeFile === 'string' ? body.actionsComposeFile.trim() : '';
    const useGhcrMirror = body.useGhcrMirror === true;
    const buildFilePath = String(body.buildFilePath || (buildMode === 'compose' ? 'docker-compose.yml' : 'Dockerfile')).trim();
    const dockerfileContext = String(body.dockerfileContext || '.').trim();
    const composeWebService = typeof body.composeWebService === 'string' ? body.composeWebService.trim() : '';
    if (composeWebService && user.role !== 'admin') { res.status(403).json({ error: 'تنها مدیر می‌تواند سرویس وب Compose را تنظیم کند.' }); return; }
    if (composeWebService && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(composeWebService)) {
      res.status(400).json({ error: 'نام سرویس وب Compose نامعتبر است.' }); return;
    }
    if (buildMode === 'compose' && !composeWebService) {
      res.status(400).json({
        error: 'نام سرویس وب Compose الزامی است (تنظیمات پروژه ← نام سرویس وب در Compose، فقط ادمین). برای پروژه چندسرویسی نام سرویس عمومی مثل web یا api را وارد کنید.',
      });
      return;
    }
    const containerPort = Number(body.containerPort || 3000);
    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
      res.status(400).json({ error: 'شماره پورت کانتینر باید بین ۱ تا ۶۵۵۳۵ باشد.' });
      return;
    }

    const domain = String(body.domain || '').trim().toLowerCase();
    const caddyEnabled = body.caddyEnabled !== false;
    if (domain && !validateDomainString(domain)) {
      res.status(400).json({ error: 'فرمت دامنه وارد شده برای Caddy معتبر نیست.' });
      return;
    }
    if (domain && caddyEnabled) {
      const conflictOwner = findDomainConflict(domain);
      if (conflictOwner) {
        res.status(409).json({
          error: `دامنه «${domain}» قبلاً به ${conflictOwner} متصل شده است.`,
        });
        return;
      }
    }

    const privateNet = validatePrivateNetworkAssignment(
      user,
      typeof body.privateNetworkId === 'string' ? body.privateNetworkId : null,
    );

    const requestedExtraDirectives = String(body.caddyExtraDirectives || '');
    if (requestedExtraDirectives.trim() && user.role !== 'admin') {
      res.status(403).json({
        error: 'تنها مدیر کل سیستم می‌تواند دستورالعمل‌های سفارشی Caddyfile را تنظیم کند.',
      });
      return;
    }
    const caddyExtraDirectives = user.role === 'admin' ? requestedExtraDirectives : '';
    const autoDeployWebhook = body.autoDeployWebhook !== false;
    const defaultPolling = body.autoDeployWebhook !== false ? 0 : 300;
    const rawPollingCreate = body.pollingIntervalSec !== undefined ? Number(body.pollingIntervalSec) : defaultPolling;
    const pollingIntervalSec = Number.isFinite(rawPollingCreate) ? Math.max(0, Math.min(86400, Math.round(rawPollingCreate))) : defaultPolling;
    const githubToken = typeof body.githubToken === 'string' ? body.githubToken.trim() : '';
    const webhookSecretInput =
      typeof body.webhookSecret === 'string' && body.webhookSecret.trim()
        ? body.webhookSecret.trim()
        : generateRandomHex(20);

    const envVarsObj =
      body.envVars && typeof body.envVars === 'object' ? (body.envVars as Record<string, string>) : {};
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(envVarsObj)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        cleanEnv[k] = String(v ?? '');
      }
    }

    const id = generateId('prj');
    const now = new Date().toISOString();
    const githubInstallationId =
      Number.isInteger(Number(body.githubInstallationId)) && Number(body.githubInstallationId) > 0
        ? Number(body.githubInstallationId)
        : 0;

    db.prepare(
      `INSERT INTO projects (
        id, name, slug, repo_url, branch, build_mode, deploy_strategy, ghcr_image, actions_compose_file, use_ghcr_mirror,
        build_file_path, dockerfile_context,
        container_port, domain, caddy_enabled, caddy_extra_directives, auto_deploy_webhook,
        polling_interval_sec, github_token_enc, webhook_secret_enc, env_vars_enc,
        last_commit_sha, last_commit_msg, status, owner_user_id, github_installation_id, private_network_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?, ?)`,
    ).run(
      id,
      name,
      rawSlug,
      canonicalUrl,
      branch,
      buildMode,
      deployStrategy,
      ghcrImage,
      actionsComposeFile,
      useGhcrMirror ? 1 : 0,
      buildFilePath,
      dockerfileContext,
      containerPort,
      domain,
      caddyEnabled ? 1 : 0,
      caddyExtraDirectives,
      autoDeployWebhook ? 1 : 0,
      pollingIntervalSec,
      encryptSecret(githubToken),
      encryptSecret(webhookSecretInput),
      encryptSecret(JSON.stringify(cleanEnv)),
      String(body.lastCommitSha || ''),
      String(body.lastCommitMsg || ''),
      user.id,
      githubInstallationId,
      privateNet?.id ?? null,
      now,
      now,
    );

    if (nodeBuildCommand) db.prepare('UPDATE projects SET node_build_command = ? WHERE id = ?').run(nodeBuildCommand, id);
    if (composeWebService) db.prepare('UPDATE projects SET compose_web_service = ? WHERE id = ?').run(composeWebService, id);

    if (privateNet) {
      syncPrimaryNetworkAttachment('project', id, rawSlug, privateNet.id, null);
    }

    let caddyWarning: string | undefined;
    if (caddyEnabled && domain) {
      try {
        await syncProjectsToCaddyfile(`افزودن مسیر پروژه ${rawSlug}`);
      } catch (caddyErr) {
        caddyWarning =
          caddyErr instanceof Error ? caddyErr.message : 'همگام‌سازی خودکار Caddy با خطا مواجه شد.';
      }
    }

    const created = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow;
    res.status(201).json({
      project: serializeProject(created),
      generatedWebhookSecret: webhookSecretInput,
      caddyWarning,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'خطا در ایجاد پروژه';
    res.status(400).json({ error: msg.includes('UNIQUE') ? 'این شناسه پروژه قبلاً ثبت شده است.' : msg });
  }
});

app.get('/api/projects/:id/env', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.authUser!;
    const id = String(req.params.id || '');
    const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    if (!existing) {
      res.status(404).json({ error: 'پروژه پیدا نشد.' });
      return;
    }
    if (!canAccessResource(user, existing.owner_user_id)) {
      res.status(403).json({ error: 'شما مجوز مشاهده متغیرهای محیطی این پروژه را ندارید.' });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    const source = typeof req.query.source === 'string' ? req.query.source.trim().toLowerCase() : 'saved';
    const workspaceEnvPath = getProjectWorkspaceEnvPath(existing.slug);
    const workspaceEnvExists = Boolean(workspaceEnvPath && fs.existsSync(workspaceEnvPath));

    let entries: Array<{ key: string; value: string }> = [];
    let fileName: string | null = null;

    if (source === 'workspace') {
      if (!workspaceEnvPath || !fs.existsSync(workspaceEnvPath)) {
        res.status(404).json({
          error: 'فایل .env در فضای کاری سرور برای این پروژه پیدا نشد (احتمالاً هنوز دیپلوی نشده یا فایلی وجود ندارد).',
        });
        return;
      }
      const rawDisk = fs.readFileSync(workspaceEnvPath, 'utf8');
      entries = parseDotEnvEntries(rawDisk);
      fileName = '.env';
    } else if (source === 'repo') {
      const manualPat = decryptSecret(existing.github_token_enc);
      const { owner } = parseGitHubRepoUrl(existing.repo_url);
      const resolvedAuth = await resolveGitHubTokenForRepo(
        owner,
        manualPat,
        existing.github_installation_id || undefined,
        user.role === 'admin',
      );
      const repoEnv = await fetchGitHubRepoEnvEntries(
        existing.repo_url,
        existing.branch,
        resolvedAuth.token,
      );
      if (!repoEnv.fileName) {
        res.status(404).json({
          error: 'هیچ فایل .env یا .env.example در ریشه مخزن گیتهاب پیدا نشد.',
        });
        return;
      }
      entries = repoEnv.entries;
      fileName = repoEnv.fileName;
    } else {
      const envMap = safeJsonObject(decryptSecret(existing.env_vars_enc));
      entries = Object.entries(envMap).map(([key, value]) => ({
        key,
        value: String(value ?? '').replace(/[\r\n]+/g, ' '),
      }));
    }

    const rawEnvText = entries.map((e) => `${e.key}=${formatDotEnvValue(e.value)}`).join('\n');

    const wantDownload = req.query.download === '1' || req.query.download === 'true';
    if (wantDownload) {
      const safeSlug = existing.slug.replace(/[^a-zA-Z0-9._-]/g, '') || 'project';
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeSlug}.env"`);
      res.send(rawEnvText ? `${rawEnvText}\n` : '');
      return;
    }

    res.json({
      projectId: existing.id,
      slug: existing.slug,
      source,
      fileName,
      workspaceEnvExists,
      count: entries.length,
      entries,
      rawEnvText,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'خطا در خواندن متغیرهای محیطی پروژه',
    });
  }
});

function formatDotEnvValue(rawValue: string): string {
  const cleaned = String(rawValue ?? '').replace(/[\r\n]+/g, ' ');
  if (cleaned === '') return '';
  const needsQuotes =
    /^\s|\s$/.test(cleaned) || cleaned.includes('"') || cleaned.includes("'");
  if (!needsQuotes) return cleaned;
  return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

app.patch('/api/projects/:id/env', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.authUser!;
    const id = String(req.params.id || '');
    const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    if (!existing) {
      res.status(404).json({ error: 'پروژه پیدا نشد.' });
      return;
    }
    if (!canAccessResource(user, existing.owner_user_id)) {
      res.status(403).json({ error: 'شما مجوز ویرایش متغیرهای محیطی این پروژه را ندارید.' });
      return;
    }

    const body = req.body ?? {};
    const hasRawText = typeof body.rawEnvText === 'string';
    const hasEnvObj =
      body.envVars !== undefined &&
      body.envVars !== null &&
      typeof body.envVars === 'object' &&
      !Array.isArray(body.envVars);

    if (!hasRawText && !hasEnvObj) {
      res.status(400).json({ error: 'لیست متغیرها یا متن فایل .env نامعتبر است.' });
      return;
    }

    const replaceMode = body.replaceEnvVars !== false;
    const nextEnv: Record<string, string> = replaceMode
      ? {}
      : safeJsonObject(decryptSecret(existing.env_vars_enc));

    if (hasRawText) {
      const parsed = parseDotEnvEntries(body.rawEnvText);
      for (const item of parsed) {
        nextEnv[item.key] = item.value;
      }
    } else if (hasEnvObj) {
      for (const [k, v] of Object.entries(body.envVars as Record<string, string | null>)) {
        const cleanKey = k.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) continue;
        if (v === null) {
          delete nextEnv[cleanKey];
        } else {
          nextEnv[cleanKey] = String(v ?? '').replace(/[\r\n]+/g, ' ');
        }
      }
    }

    const now = new Date().toISOString();
    db.prepare('UPDATE projects SET env_vars_enc = ?, updated_at = ? WHERE id = ?').run(
      encryptSecret(JSON.stringify(nextEnv)),
      now,
      id,
    );

    try {
      syncWorkspaceEnvFile(existing.slug, nextEnv, replaceMode);
    } catch {
      // Non-fatal: workspace .env will also be written on next deploy
    }

    let deployment: DeploymentRow | undefined;
    if (body.redeploy === true) {
      deployment = await triggerDeployment(id, 'manual', req.authUser!.role === 'admin' ? req.authUser!.id : '');
    }

    const updated = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      project: serializeProject(updated),
      count: Object.keys(nextEnv).length,
      redeployed: body.redeploy === true,
      deployment,
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در ذخیره متغیرهای محیطی پروژه',
    });
  }
});

app.patch('/api/projects/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.authUser!;
    const id = String(req.params.id || '');
    const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    if (!existing) {
      res.status(404).json({ error: 'پروژه پیدا نشد.' });
      return;
    }
    if (!canAccessResource(user, existing.owner_user_id)) {
      res.status(403).json({ error: 'شما مجوز ویرایش این پروژه را ندارید.' });
      return;
    }

    const body = req.body ?? {};
    const name = body.name !== undefined ? String(body.name).trim() : existing.name;
    const branch = body.branch !== undefined ? validateBranchName(String(body.branch)) : existing.branch;
    const buildMode =
      body.buildMode === 'compose' || body.buildMode === 'dockerfile' || body.buildMode === 'nodejs'
        ? body.buildMode
        : existing.build_mode;
    if ((buildMode === 'compose' || buildMode === 'nodejs') && user.role !== 'admin') {
      res.status(403).json({ error: 'استقرار Compose یا Node.js تنها برای مدیران مجاز است.' });
      return;
    }
    if (buildMode !== existing.build_mode && (buildMode === 'nodejs' || existing.build_mode === 'nodejs')) { res.status(400).json({ error: 'تغییر به حالت Node.js یا خروج از آن در پروژه موجود پشتیبانی نمی‌شود.' }); return; }
    const deployStrategy =
      body.deployStrategy === 'github_actions' || body.deployStrategy === 'local'
        ? body.deployStrategy
        : existing.deploy_strategy || 'local';
    if (body.nodeBuildCommand !== undefined && user.role !== 'admin') { res.status(403).json({ error: 'تنها مدیر می‌تواند دستور بیلد را تغییر دهد.' }); return; }
    const nodeBuildCommand = buildMode === 'nodejs' ? validateNodeBuildCommand(body.nodeBuildCommand ?? (existing.node_build_command || 'npm ci && npm run build')) : '';
    if (buildMode === 'nodejs' && deployStrategy !== 'local') { res.status(400).json({ error: 'بیلد Node.js فقط روی سرور پشتیبانی می‌شود.' }); return; }
    const ghcrImage =
      body.ghcrImage !== undefined ? String(body.ghcrImage).trim() : existing.ghcr_image || '';
    if (ghcrImage && (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(ghcrImage) || ghcrImage.includes('..'))) {
      res.status(400).json({ error: 'فرمت آدرس ایمیج GHCR نامعتبر است.' });
      return;
    }
    const actionsComposeFile =
      body.actionsComposeFile !== undefined
        ? String(body.actionsComposeFile).trim()
        : existing.actions_compose_file || '';
    const useGhcrMirror =
      body.useGhcrMirror !== undefined ? (body.useGhcrMirror ? 1 : 0) : existing.use_ghcr_mirror;
    const buildFilePath =
      body.buildFilePath !== undefined ? String(body.buildFilePath).trim() : existing.build_file_path;
    const dockerfileContext =
      body.dockerfileContext !== undefined ? String(body.dockerfileContext).trim() || '.' : existing.dockerfile_context;
    const composeWebService = body.composeWebService !== undefined ? String(body.composeWebService).trim() : existing.compose_web_service;
    if (body.composeWebService !== undefined && user.role !== 'admin') {
      res.status(403).json({ error: 'تنها مدیر می‌تواند سرویس وب Compose را تغییر دهد.' }); return;
    }
    if (composeWebService && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(composeWebService)) {
      res.status(400).json({ error: 'نام سرویس وب Compose نامعتبر است.' }); return;
    }
    if (buildMode === 'compose' && !composeWebService) {
      res.status(400).json({
        error: 'نام سرویس وب Compose الزامی است (تنظیمات پروژه ← نام سرویس وب در Compose، فقط ادمین). برای پروژه چندسرویسی نام سرویس عمومی مثل web یا api را وارد کنید.',
      });
      return;
    }
    if (body.dockerRunArgs !== undefined && user.role !== 'admin') {
      res.status(403).json({ error: 'تنها مدیر می‌تواند گزینه‌های سفارشی docker run را تغییر دهد.' });
      return;
    }
    const dockerRunArgs = body.dockerRunArgs !== undefined
      ? validateDockerRunArgs(body.dockerRunArgs)
      : validateContainerCommand(JSON.parse(existing.docker_run_args_json));
    const containerCommand = body.containerCommand !== undefined
      ? validateContainerCommand(body.containerCommand)
      : validateContainerCommand(JSON.parse(existing.container_command_json));
    const containerPort =
      body.containerPort !== undefined ? Number(body.containerPort) : existing.container_port;
    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
      res.status(400).json({ error: 'پورت نامعتبر است.' });
      return;
    }
    const domain = body.domain !== undefined ? String(body.domain).trim().toLowerCase() : existing.domain;
    if (domain && !validateDomainString(domain)) {
      res.status(400).json({ error: 'فرمت دامنه نامعتبر است.' });
      return;
    }
    const caddyEnabled =
      body.caddyEnabled !== undefined ? (body.caddyEnabled ? 1 : 0) : existing.caddy_enabled;
    if (domain && caddyEnabled === 1) {
      const conflictOwner = findDomainConflict(domain, { projectId: id });
      if (conflictOwner) {
        res.status(409).json({
          error: `دامنه «${domain}» قبلاً به ${conflictOwner} متصل شده است.`,
        });
        return;
      }
    }

    let nextPrivateNetworkId = existing.private_network_id;
    if (body.privateNetworkId !== undefined) {
      const assigned = validatePrivateNetworkAssignment(
        user,
        typeof body.privateNetworkId === 'string' ? body.privateNetworkId : null,
      );
      nextPrivateNetworkId = assigned?.id ?? null;
    }

    let caddyExtraDirectives = existing.caddy_extra_directives;
    if (body.caddyExtraDirectives !== undefined) {
      const requested = String(body.caddyExtraDirectives);
      if (user.role !== 'admin' && requested !== existing.caddy_extra_directives) {
        res.status(403).json({
          error: 'تنها مدیر کل سیستم می‌تواند دستورالعمل‌های سفارشی Caddyfile را تغییر دهد.',
        });
        return;
      }
      if (user.role === 'admin') {
        caddyExtraDirectives = requested;
      }
    }
    const autoDeployWebhook =
      body.autoDeployWebhook !== undefined
        ? body.autoDeployWebhook
          ? 1
          : 0
        : existing.auto_deploy_webhook;
    const parsedPolling = body.pollingIntervalSec !== undefined ? Number(body.pollingIntervalSec) : NaN;
    const pollingIntervalSec =
      body.pollingIntervalSec !== undefined && Number.isFinite(parsedPolling)
        ? Math.max(0, Math.min(86400, Math.round(parsedPolling)))
        : existing.polling_interval_sec;

    const githubTokenEnc =
      body.clearGithubToken === true || body.githubToken === null
        ? ''
        : typeof body.githubToken === 'string' && body.githubToken.trim()
          ? encryptSecret(body.githubToken.trim())
          : existing.github_token_enc;

    const webhookSecretEnc =
      typeof body.webhookSecret === 'string' && body.webhookSecret.trim()
        ? encryptSecret(body.webhookSecret.trim())
        : existing.webhook_secret_enc;

    let envVarsEnc = existing.env_vars_enc;
    let updatedEnvMap: Record<string, string> | null = null;
    let envReplaceMode = false;
    if (body.envVars && typeof body.envVars === 'object' && !Array.isArray(body.envVars)) {
      envReplaceMode = body.replaceEnvVars === true;
      const nextEnv: Record<string, string> = envReplaceMode
        ? {}
        : safeJsonObject(decryptSecret(existing.env_vars_enc));
      for (const [k, v] of Object.entries(body.envVars as Record<string, string | null>)) {
        const cleanKey = k.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) continue;
        if (v === null) {
          delete nextEnv[cleanKey];
        } else {
          nextEnv[cleanKey] = String(v ?? '').replace(/[\r\n]+/g, ' ');
        }
      }
      updatedEnvMap = nextEnv;
      envVarsEnc = encryptSecret(JSON.stringify(nextEnv));
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE projects SET
        name = ?, branch = ?, build_mode = ?, deploy_strategy = ?, ghcr_image = ?, actions_compose_file = ?, use_ghcr_mirror = ?,
        build_file_path = ?, dockerfile_context = ?, container_command_json = ?, docker_run_args_json = ?, container_port = ?,
        domain = ?, caddy_enabled = ?, caddy_extra_directives = ?, auto_deploy_webhook = ?,
        polling_interval_sec = ?, github_token_enc = ?, webhook_secret_enc = ?, env_vars_enc = ?,
        private_network_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      name,
      branch,
      buildMode,
      deployStrategy,
      ghcrImage,
      actionsComposeFile,
      useGhcrMirror,
      buildFilePath,
      dockerfileContext,
      JSON.stringify(containerCommand),
      JSON.stringify(dockerRunArgs),
      containerPort,
      domain,
      caddyEnabled,
      caddyExtraDirectives,
      autoDeployWebhook,
      pollingIntervalSec,
      githubTokenEnc,
      webhookSecretEnc,
      envVarsEnc,
      nextPrivateNetworkId,
      now,
      id,
    );

    if (buildMode === 'nodejs') db.prepare('UPDATE projects SET node_build_command = ? WHERE id = ?').run(nodeBuildCommand, id);
    if (body.composeWebService !== undefined) db.prepare('UPDATE projects SET compose_web_service = ? WHERE id = ?').run(composeWebService, id);

    if (updatedEnvMap) {
      try {
        syncWorkspaceEnvFile(existing.slug, updatedEnvMap, envReplaceMode);
      } catch {
        // Non-fatal: workspace .env will also be written on next deploy
      }
    }

    if (body.privateNetworkId !== undefined && nextPrivateNetworkId !== existing.private_network_id) {
      syncPrimaryNetworkAttachment(
        'project',
        id,
        existing.slug,
        nextPrivateNetworkId,
        existing.private_network_id,
      );
      const dockerUp = await isDockerAvailable();
      if (dockerUp) {
        if (existing.private_network_id) {
          const oldNet = db
            .prepare('SELECT docker_name FROM private_networks WHERE id = ?')
            .get(existing.private_network_id) as { docker_name: string } | undefined;
          if (oldNet) {
            await disconnectContainerFromNetwork(`sokkan-${existing.slug}`, oldNet.docker_name);
          }
        }
        if (nextPrivateNetworkId) {
          const newNet = db
            .prepare('SELECT * FROM private_networks WHERE id = ?')
            .get(nextPrivateNetworkId) as PrivateNetworkRow | undefined;
          if (newNet) {
            await ensureDockerNetwork(newNet.docker_name, {
              internal: newNet.internal_only === 1,
              subnet: newNet.subnet || undefined,
              ownerUserId: newNet.owner_user_id,
            });
            await connectContainerToNetwork(`sokkan-${existing.slug}`, newNet.docker_name, [
              existing.slug,
            ]);
          }
        }
      }
    }

    let caddyWarning: string | undefined;
    try {
      await syncProjectsToCaddyfile(`به‌روزرسانی تنظیمات پروژه ${existing.slug}`);
    } catch (caddyErr) {
      caddyWarning =
        caddyErr instanceof Error ? caddyErr.message : 'همگام‌سازی خودکار Caddy با خطا مواجه شد.';
    }
    const updated = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow;
    res.json({ ...serializeProject(updated), caddyWarning });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در ویرایش پروژه',
    });
  }
});

app.delete('/api/projects/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
  if (!existing) {
    res.status(404).json({ error: 'پروژه پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, existing.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز حذف این پروژه را ندارید.' });
    return;
  }
  if (hasActiveBuild(id)) {
    res.status(409).json({ error: 'یک فرآیند بیلد برای این پروژه در حال اجرا است؛ تا پایان آن صبر کنید.' });
    return;
  }

  const removeVolumes =
    req.query.removeVolumes === '1' ||
    req.query.removeVolumes === 'true' ||
    req.body?.removeVolumes === true;

  const removeWorkspace = req.query.removeWorkspace === '1' || req.query.removeWorkspace === 'true' || req.body?.removeWorkspace === true;

  // Stop the stack before any explicitly requested workspace deletion.
  let cleanup = null;
  const dockerUp = await isDockerAvailable();
  if (dockerUp) {
    const workspaceDir = resolveProjectWorkspacePath(existing.slug);
    cleanup = await teardownProjectDockerStack({
      slug: existing.slug,
      workspaceDir,
      composeFileCandidates: [
        existing.actions_compose_file,
        'docker-compose.ghcr.yml',
        existing.build_file_path,
        'docker-compose.yml',
        'compose.yml',
      ],
      removeVolumes,
    }).catch(() => null);
  }
  if (removeWorkspace) cleanupProjectWorkspace(existing.slug);

  db.prepare("DELETE FROM network_attachments WHERE resource_type = 'project' AND resource_id = ?").run(id);
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  await syncProjectsToCaddyfile(`حذف مسیر پروژه ${existing.slug}`).catch(() => {});
  res.json({ ok: true, removeVolumes, removeWorkspace, cleanup });
});

app.post('/api/projects/:id/rotate-webhook', requireAuth, (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
  if (!existing) {
    res.status(404).json({ error: 'پروژه پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, existing.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز تغییر کلید وب‌هوک این پروژه را ندارید.' });
    return;
  }
  const newSecret = generateRandomHex(20);
  db.prepare('UPDATE projects SET webhook_secret_enc = ?, updated_at = ? WHERE id = ?').run(
    encryptSecret(newSecret),
    new Date().toISOString(),
    id,
  );
  res.json({ webhookSecret: newSecret });
});

app.post('/api/projects/:id/deploy', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    if (!existing) {
      res.status(404).json({ error: 'پروژه پیدا نشد.' });
      return;
    }
    if (!canAccessResource(req.authUser!, existing.owner_user_id)) {
      res.status(403).json({ error: 'شما مجوز اجرای دیپلوی برای این پروژه را ندارید.' });
      return;
    }
    const dep = await triggerDeployment(id, 'manual', req.authUser!.role === 'admin' ? req.authUser!.id : '');
    res.status(202).json(dep);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در شروع دیپلوی',
    });
  }
});

// Deployments & Streaming Logs (User-Scoped)
app.get('/api/deployments', requireAuth, (req: AuthenticatedRequest, res) => {
  const user = req.authUser!;
  const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
  if (projectId) {
    const proj = db.prepare('SELECT owner_user_id FROM projects WHERE id = ?').get(projectId) as
      | { owner_user_id: string }
      | undefined;
    if (!proj || !canAccessResource(user, proj.owner_user_id)) {
      res.json([]);
      return;
    }
    const rows = db
      .prepare(
        `SELECT id, project_id, trigger_type, status, commit_sha, commit_message, '' AS logs,
                started_at, finished_at, execution_mode, current_step, current_step_label,
                progress_percent, last_log_line, requested_by_admin_id
         FROM deployments WHERE project_id = ? ORDER BY started_at DESC LIMIT 40`,
      )
      .all(projectId) as DeploymentRow[];
    res.json(rows);
    return;
  }

  const rows =
    user.role === 'admin'
      ? (db
          .prepare(
            `SELECT id, project_id, trigger_type, status, commit_sha, commit_message, '' AS logs,
                    started_at, finished_at, execution_mode, current_step, current_step_label,
                    progress_percent, last_log_line, requested_by_admin_id
             FROM deployments ORDER BY started_at DESC LIMIT 40`,
          )
          .all() as DeploymentRow[])
      : (db
          .prepare(
            `SELECT d.id, d.project_id, d.trigger_type, d.status, d.commit_sha, d.commit_message, '' AS logs,
                    d.started_at, d.finished_at, d.execution_mode, d.current_step, d.current_step_label,
                    d.progress_percent, d.last_log_line, d.requested_by_admin_id
             FROM deployments d
             INNER JOIN projects p ON d.project_id = p.id
             WHERE p.owner_user_id = ?
             ORDER BY d.started_at DESC LIMIT 40`,
          )
          .all(user.id) as DeploymentRow[]);
  res.json(rows);
});

app.get('/api/deployments/:id', requireAuth, (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const row = db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as
    | DeploymentRow
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'رکورد دیپلوی پیدا نشد.' });
    return;
  }
  const proj = db.prepare('SELECT owner_user_id FROM projects WHERE id = ?').get(row.project_id) as
    | { owner_user_id: string }
    | undefined;
  if (!proj || !canAccessResource(req.authUser!, proj.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز مشاهده این لاگ دیپلوی را ندارید.' });
    return;
  }
  res.json(row);
});

app.get('/api/deployments/:id/stream', requireAuth, (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const row = db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as
    | DeploymentRow
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'رکورد دیپلوی پیدا نشد.' });
    return;
  }
  const proj = db.prepare('SELECT owner_user_id FROM projects WHERE id = ?').get(row.project_id) as
    | { owner_user_id: string }
    | undefined;
  if (!proj || !canAccessResource(req.authUser!, proj.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز مشاهده این لاگ دیپلوی را ندارید.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  res.write(
    `event: init\ndata: ${JSON.stringify({
      logs: row.logs || "",
      status: row.status,
      started_at: row.started_at,
      finished_at: row.finished_at,
      current_step: row.current_step || "",
      current_step_label: row.current_step_label || "",
      progress_percent: row.progress_percent ?? 0,
      last_log_line: row.last_log_line || "",
    })}\n\n`,
  );

  if (row.status === 'success' || row.status === 'failed') {
    res.write(
      `event: done\ndata: ${JSON.stringify({
        status: row.status,
        finished_at: row.finished_at,
        current_step: row.current_step || (row.status === "success" ? "done" : "failed"),
        current_step_label: row.current_step_label || "",
        progress_percent: row.status === "success" ? 100 : (row.progress_percent ?? 0),
      })}\n\n`,
    );
    res.end();
    return;
  }

  const keepAlive = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, 15_000);
  keepAlive.unref?.();

  const onLog = (chunk: string) => {
    if (!res.writableEnded) {
      res.write(`event: log\ndata: ${JSON.stringify({ chunk })}\n\n`);
    }
  };
  const onProgress = (progress: Record<string, unknown>) => {
    if (!res.writableEnded) {
      res.write(`event: progress\ndata: ${JSON.stringify(progress)}\n\n`);
    }
  };
  const onDone = (status: string) => {
    if (!res.writableEnded) {
      const latest = db
        .prepare("SELECT finished_at, current_step, current_step_label, progress_percent FROM deployments WHERE id = ?")
        .get(id) as
        | { finished_at: string | null; current_step: string; current_step_label: string; progress_percent: number }
        | undefined;
      res.write(
        `event: done\ndata: ${JSON.stringify({
          status,
          finished_at: latest?.finished_at ?? new Date().toISOString(),
          current_step: latest?.current_step ?? (status === "success" ? "done" : "failed"),
          current_step_label: latest?.current_step_label ?? "",
          progress_percent: status === "success" ? 100 : (latest?.progress_percent ?? 0),
        })}\n\n`,
      );
      cleanup();
      res.end();
    } else {
      cleanup();
    }
  };
  const cleanup = () => {
    clearInterval(keepAlive);
    deployLogBus.off(`log:${id}`, onLog);
    deployLogBus.off(`progress:${id}`, onProgress);
    deployLogBus.off(`done:${id}`, onDone);
  };

  deployLogBus.on(`log:${id}`, onLog);
  deployLogBus.on(`progress:${id}`, onProgress);
  deployLogBus.on(`done:${id}`, onDone);
  req.on('close', cleanup);
});

// Docker Containers Control (Admin sees all; Member sees only own containers)
app.get('/api/containers', requireAuth, async (req: AuthenticatedRequest, res) => {
  const dockerUp = await isDockerAvailable();
  if (!dockerUp) {
    res.json({ dockerAvailable: false, containers: [] });
    return;
  }
  try {
    const user = req.authUser!;
    const adoptedIds = new Set((db.prepare('SELECT container_id FROM adopted_containers').all() as Array<{ container_id: string }>).map(row => row.container_id));
    const allContainers = (await listDockerContainers()).map(c => ({ ...c, adopted: adoptedIds.has(c.id) }));
    const containers =
      user.role === 'admin'
        ? allContainers
        : allContainers.filter((c) => canAccessContainer(user, c.name, c.ownerUserId));
    res.json({ dockerAvailable: true, containers });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'خطا در ارتباط با داکر',
    });
  }
});

async function resolveProjectContainerNames(slug: string): Promise<string[]> {
  const directName = `sokkan-${slug}`;
  const names = new Set<string>();
  const containers = await listDockerContainers();
  if (containers.some((c) => c.name === directName || c.id === directName)) {
    names.add(directName);
  }
  for (const name of await listComposeContainersForProject(directName)) {
    names.add(name);
  }
  return Array.from(names);
}

async function assertContainerAccess(user: AuthUser, containerId: string): Promise<boolean> {
  if (user.role === 'admin') return true;
  const all = await listDockerContainers();
  const target = all.find((c) => c.id === containerId || c.shortId === containerId || c.name === containerId);
  if (!target) return false;
  return canAccessContainer(user, target.name, target.ownerUserId);
}

// Registration is deliberately non-destructive: it never creates, replaces,
// reconfigures, connects or removes the Docker container.
app.post('/api/containers/:id/adopt', requireAuth, requireAdmin, async (req, res) => {
  try {
    const requested = String(req.params.id || '');
    const target = (await listDockerContainers()).find(c => c.id === requested || c.shortId === requested || c.name === requested);
    if (!target) { res.status(404).json({ error: 'کانتینر پیدا نشد.' }); return; }
    if (target.managedByPanel) { res.status(409).json({ error: 'این کانتینر از قبل توسط سکان مدیریت می‌شود.' }); return; }
    db.prepare('INSERT INTO adopted_containers(container_id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(container_id) DO UPDATE SET name = excluded.name').run(target.id, target.name, new Date().toISOString());
    res.json({ ok: true, id: target.id, name: target.name });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'ثبت کانتینر ناموفق بود.' });
  }
});

app.delete('/api/containers/:id/adopt', requireAuth, requireAdmin, (req, res) => {
  const id = String(req.params.id || '');
  db.prepare('DELETE FROM adopted_containers WHERE container_id = ?').run(id);
  res.json({ ok: true });
});

app.post('/api/containers/:id/:action', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const action = String(req.params.action || '');
    if (!['start', 'stop', 'restart', 'remove'].includes(action)) {
      res.status(400).json({ error: 'عملیات نامعتبر است.' });
      return;
    }
    const allowed = await assertContainerAccess(req.authUser!, id);
    if (!allowed) {
      res.status(403).json({ error: 'شما مجوز کنترل این کانتینر را ندارید.' });
      return;
    }
    await performContainerAction(id, action as 'start' | 'stop' | 'restart' | 'remove');
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در اجرای دستور داکر',
    });
  }
});

app.get('/api/containers/:id/logs', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const allowed = await assertContainerAccess(req.authUser!, id);
    if (!allowed) {
      res.status(403).json({ error: 'شما مجوز مشاهده لاگ این کانتینر را ندارید.' });
      return;
    }
    const parsedTail = Number(req.query.tail);
    const tail = Number.isFinite(parsedTail) ? Math.max(10, Math.min(1000, Math.round(parsedTail))) : 200;
    const logs = await getContainerLogs(id, tail);
    res.json({ logs });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در خواندن لاگ کانتینر',
    });
  }
});

app.get('/api/containers/:id/stats', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const allowed = await assertContainerAccess(req.authUser!, id);
    if (!allowed) {
      res.status(403).json({ error: 'شما مجوز مشاهده آمار این کانتینر را ندارید.' });
      return;
    }
    const stats = await getContainerStats(id);
    res.json(stats);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در دریافت آمار مصرف منابع کانتینر',
    });
  }
});

app.get('/api/docker/disk-usage', requireAuth, requireAdmin, async (_req, res) => {
  const dockerUp = await isDockerAvailable();
  const hostDisk = await getHostDiskSnapshot('/');
  const activeSlugs = (
    db.prepare('SELECT slug FROM projects').all() as Array<{ slug: string }>
  ).map((r) => r.slug);
  const orphanWorkspacesCount = listOrphanWorkspaceDirs(getWorkspacesDir(), activeSlugs).length;

  if (!dockerUp) {
    res.json({ dockerAvailable: false, categories: [], hostDisk, orphanWorkspacesCount });
    return;
  }
  const categories = await getDockerDiskUsage();
  res.json({ dockerAvailable: true, categories, hostDisk, orphanWorkspacesCount });
});

app.post('/api/docker/prune', requireAuth, requireAdmin, async (req, res) => {
  if (hasActiveBuild()) {
    res.status(409).json({ error: 'در حین اجرای بیلد فعال امکان پاک‌سازی فضای داکر وجود ندارد.' });
    return;
  }
  const dockerUp = await isDockerAvailable();
  if (!dockerUp) {
    res.status(400).json({ error: 'سوکت داکر در این محیط متصل نیست.' });
    return;
  }

  req.setTimeout(0);
  res.setTimeout(0);

  const mode = req.body?.mode === 'volumes' ? 'volumes' : 'standard';
  const wantsStream = req.query.stream === '1' || req.query.stream === 'true';
  const workspacesDir = getWorkspacesDir();
  const activeProjectSlugs = (
    db.prepare('SELECT slug FROM projects').all() as Array<{ slug: string }>
  ).map((r) => r.slug);

  if (wantsStream) {
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const writeEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`${JSON.stringify(payload)}\n`);
      }
    };

    // Keep-alive pings prevent reverse proxies (Caddy/Nginx/Cloudflare) from timing out long Docker prunes
    const heartbeat = setInterval(() => {
      writeEvent({ type: 'ping', ts: Date.now() });
    }, 4000);
    req.on('close', () => clearInterval(heartbeat));

    try {
      const result = await pruneDockerUnused({
        mode,
        workspacesDir,
        activeProjectSlugs,
        onStep: (step, label) => writeEvent({ type: 'step', step, label }),
      });
      writeEvent({ type: 'step', step: 'refresh', label: 'بروزرسانی آمار فضای دیسک و کانتینرها...' });
      const [categories, hostDisk] = await Promise.all([
        getDockerDiskUsage(),
        getHostDiskSnapshot('/'),
      ]);
      const remainingOrphans = listOrphanWorkspaceDirs(workspacesDir, activeProjectSlugs).length;
      writeEvent({
        type: 'done',
        result: {
          ok: true,
          mode,
          ...result,
          categories,
          hostDisk,
          orphanWorkspacesCount: remainingOrphans,
        },
      });
      res.end();
    } catch (err) {
      writeEvent({
        type: 'error',
        error: err instanceof Error ? err.message : 'خطا در پاک‌سازی فضای داکر',
      });
      res.end();
    } finally {
      clearInterval(heartbeat);
    }
    return;
  }

  try {
    const result = await pruneDockerUnused({ mode, workspacesDir, activeProjectSlugs });
    const [categories, hostDisk] = await Promise.all([
      getDockerDiskUsage(),
      getHostDiskSnapshot('/'),
    ]);
    const remainingOrphans = listOrphanWorkspaceDirs(workspacesDir, activeProjectSlugs).length;
    res.json({
      ok: true,
      mode,
      ...result,
      categories,
      hostDisk,
      orphanWorkspacesCount: remainingOrphans,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'خطا در پاک‌سازی فضای داکر',
    });
  }
});

// One-Click Ready Apps & Databases (User-Scoped)
app.get('/api/templates', requireAuth, (_req, res) => {
  res.json(SERVICE_TEMPLATES);
});

app.get('/api/services', requireAuth, (req: AuthenticatedRequest, res) => {
  const user = req.authUser!;
  const rows =
    user.role === 'admin'
      ? (db.prepare('SELECT * FROM services ORDER BY created_at DESC').all() as ServiceRow[])
      : (db
          .prepare('SELECT * FROM services WHERE owner_user_id = ? ORDER BY created_at DESC')
          .all(user.id) as ServiceRow[]);
  res.json(rows.map(serializeService));
});

app.post('/api/services', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.authUser!;
    const body = req.body ?? {};
    const templateId = String(body.templateId || '').trim();
    const template = findServiceTemplate(templateId);
    if (!template) {
      res.status(400).json({ error: 'قالب سرویس انتخاب‌شده نامعتبر است.' });
      return;
    }

    const rawSlug = String(body.slug || template.defaultSlug)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!rawSlug || !/^[a-z0-9][a-z0-9-]{0,55}$/.test(rawSlug)) {
      res.status(400).json({ error: 'شناسه کانتینر (انگلیسی با حروف کوچک و خط تیره) الزامی است.' });
      return;
    }

    if (isReservedSlug(rawSlug)) {
      res.status(400).json({
        error: `شناسه «${rawSlug}» برای سرویس‌های سیستمی سکان رزرو شده است. لطفاً شناسه دیگری انتخاب کنید.`,
      });
      return;
    }
    const slugUsedInProjects = db.prepare('SELECT id FROM projects WHERE slug = ?').get(rawSlug);
    if (slugUsedInProjects) {
      res.status(409).json({ error: `شناسه «${rawSlug}» قبلاً در پروژه‌ها استفاده شده است.` });
      return;
    }

    const serviceQuota = resolveServiceQuota();
    if (user.role !== 'admin' && serviceQuota > 0) {
      const ownedServices = (
        db.prepare('SELECT COUNT(*) as c FROM services WHERE owner_user_id = ?').get(user.id) as { c: number }
      ).c;
      if (ownedServices >= serviceQuota) {
        res.status(429).json({
          error: `سهمیه تعداد سرویس‌های شما (${serviceQuota} سرویس) تکمیل شده است.`,
        });
        return;
      }
    }

    const name = String(body.name || '').trim() || template.name;
    const domain = template.supportsDomain ? String(body.domain || '').trim().toLowerCase() : '';
    const caddyEnabled = template.supportsDomain && domain.length > 0 && body.caddyEnabled !== false;
    if (domain && !validateDomainString(domain)) {
      res.status(400).json({ error: 'فرمت دامنه وارد شده معتبر نیست.' });
      return;
    }
    if (domain && caddyEnabled) {
      const conflictOwner = findDomainConflict(domain);
      if (conflictOwner) {
        res.status(409).json({
          error: `دامنه «${domain}» قبلاً به ${conflictOwner} متصل شده است.`,
        });
        return;
      }
    }

    const privateNet = validatePrivateNetworkAssignment(
      user,
      typeof body.privateNetworkId === 'string' ? body.privateNetworkId : null,
    );

    const rawSvcMem = body.memLimitMb !== undefined ? Number(body.memLimitMb) : template.defaultMemLimitMb;
    const memLimitMb = Number.isFinite(rawSvcMem) ? Math.max(64, Math.min(16384, Math.round(rawSvcMem))) : template.defaultMemLimitMb;
    const inputEnv =
      body.envVars && typeof body.envVars === 'object' ? (body.envVars as Record<string, string>) : {};
    const finalEnv = buildServiceEnvWithDefaults(template, inputEnv, domain);
    const resolvedCmd = resolveCommandTemplate(template.commandTemplate, finalEnv);

    const id = generateId('svc');
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO services (
        id, template_id, name, slug, image, category, container_port, domain,
        caddy_enabled, mem_limit_mb, env_vars_enc, volumes_json, command_json,
        status, last_message, owner_user_id, private_network_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'deploying', '', ?, ?, ?, ?)`,
    ).run(
      id,
      template.id,
      name,
      rawSlug,
      template.image,
      template.category,
      template.containerPort,
      domain,
      caddyEnabled ? 1 : 0,
      memLimitMb,
      encryptSecret(JSON.stringify(finalEnv)),
      JSON.stringify(template.volumes),
      JSON.stringify(resolvedCmd),
      user.id,
      privateNet?.id ?? null,
      now,
      now,
    );

    if (privateNet) {
      syncPrimaryNetworkAttachment('service', id, rawSlug, privateNet.id, null);
    }

    const inserted = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow;
    const deployResult = await deployServiceInstance(inserted);

    db.prepare('UPDATE services SET status = ?, last_message = ?, updated_at = ? WHERE id = ?').run(
      deployResult.status,
      deployResult.message,
      new Date().toISOString(),
      id,
    );

    if (caddyEnabled && domain && deployResult.status === 'running') {
      await syncProjectsToCaddyfile(`افزودن مسیر سرویس آماده ${rawSlug}`).catch((err) => {
        const msg = err instanceof Error ? err.message : 'خطا در همگام‌سازی Caddy';
        db.prepare('UPDATE services SET last_message = ? WHERE id = ?').run(
          `${deployResult.message} (هشدار Caddy: ${msg})`,
          id,
        );
      });
    }

    const finalRow = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow;
    res.status(201).json({
      service: serializeService(finalRow),
      generatedEnv: finalEnv,
      executionMode: deployResult.executionMode,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'خطا در راه‌اندازی سرویس آماده';
    res.status(400).json({ error: msg.includes('UNIQUE') ? 'این شناسه سرویس قبلاً ثبت شده است.' : msg });
  }
});

app.get('/api/services/:id/env', requireAuth, (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const row = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow | undefined;
    if (!row) {
      res.status(404).json({ error: 'سرویس پیدا نشد.' });
      return;
    }
    if (!canAccessResource(req.authUser!, row.owner_user_id)) {
      res.status(403).json({ error: 'شما مجوز مشاهده متغیرهای محیطی این سرویس را ندارید.' });
      return;
    }
    const envMap = safeJsonObject(decryptSecret(row.env_vars_enc));
    const entries = Object.entries(envMap).map(([key, value]) => ({
      key,
      value: String(value ?? '').replace(/[\r\n]+/g, ' '),
    }));
    const rawEnvText = entries.map((e) => `${e.key}=${formatDotEnvValue(e.value)}`).join('\n');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      serviceId: row.id,
      slug: row.slug,
      count: entries.length,
      entries,
      rawEnvText,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'خطا در خواندن متغیرهای محیطی سرویس',
    });
  }
});

app.patch('/api/services/:id/env', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const row = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow | undefined;
    if (!row) {
      res.status(404).json({ error: 'سرویس پیدا نشد.' });
      return;
    }
    if (!canAccessResource(req.authUser!, row.owner_user_id)) {
      res.status(403).json({ error: 'شما مجوز ویرایش متغیرهای محیطی این سرویس را ندارید.' });
      return;
    }

    const body = req.body ?? {};
    const hasRawText = typeof body.rawEnvText === 'string';
    const hasEnvObj =
      body.envVars !== undefined &&
      body.envVars !== null &&
      typeof body.envVars === 'object' &&
      !Array.isArray(body.envVars);
    if (!hasRawText && !hasEnvObj) {
      res.status(400).json({ error: 'لیست متغیرها یا متن فایل .env نامعتبر است.' });
      return;
    }

    const replaceMode = body.replaceEnvVars !== false;
    const nextEnv: Record<string, string> = replaceMode
      ? {}
      : safeJsonObject(decryptSecret(row.env_vars_enc));
    if (hasRawText) {
      for (const item of parseDotEnvEntries(body.rawEnvText)) {
        nextEnv[item.key] = item.value;
      }
    } else if (hasEnvObj) {
      for (const [k, v] of Object.entries(body.envVars as Record<string, string | null>)) {
        const cleanKey = k.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) continue;
        if (v === null) {
          delete nextEnv[cleanKey];
        } else {
          nextEnv[cleanKey] = String(v ?? '').replace(/[\r\n]+/g, ' ');
        }
      }
    }

    const template = findServiceTemplate(row.template_id);
    const nextCmdJson = template
      ? JSON.stringify(resolveCommandTemplate(template.commandTemplate, nextEnv))
      : row.command_json;

    const now = new Date().toISOString();
    db.prepare('UPDATE services SET env_vars_enc = ?, command_json = ?, updated_at = ? WHERE id = ?').run(
      encryptSecret(JSON.stringify(nextEnv)),
      nextCmdJson,
      now,
      id,
    );

    let updatedRow = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow;
    let executionMode: 'vps' | 'unavailable' | undefined;
    if (body.redeploy === true) {
      const deployResult = await deployServiceInstance(updatedRow);
      executionMode = deployResult.executionMode;
      db.prepare('UPDATE services SET status = ?, last_message = ?, updated_at = ? WHERE id = ?').run(
        deployResult.status,
        deployResult.message,
        new Date().toISOString(),
        id,
      );
      updatedRow = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow;
      if (deployResult.status === 'running' && updatedRow.caddy_enabled === 1 && updatedRow.domain) {
        await syncProjectsToCaddyfile(`به‌روزرسانی متغیرهای سرویس ${updatedRow.slug}`).catch(() => {});
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      service: serializeService(updatedRow),
      count: Object.keys(nextEnv).length,
      redeployed: body.redeploy === true,
      executionMode,
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در ذخیره متغیرهای محیطی سرویس',
    });
  }
});

app.post('/api/services/:id/redeploy', requireAuth, async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const row = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow | undefined;
  if (!row) {
    res.status(404).json({ error: 'سرویس پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, row.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز کنترل این سرویس را ندارید.' });
    return;
  }
  const deployResult = await deployServiceInstance(row);
  db.prepare('UPDATE services SET status = ?, last_message = ?, updated_at = ? WHERE id = ?').run(
    deployResult.status,
    deployResult.message,
    new Date().toISOString(),
    id,
  );
  if (row.caddy_enabled === 1 && row.domain) {
    await syncProjectsToCaddyfile(`به‌روزرسانی سرویس آماده ${row.slug}`).catch(() => {});
  }
  const updated = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow;
  res.json({ service: serializeService(updated), executionMode: deployResult.executionMode });
});

app.post('/api/services/:id/:action', requireAuth, async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  const action = String(req.params.action || '');
  if (!['start', 'stop', 'restart'].includes(action)) {
    res.status(400).json({ error: 'عملیات نامعتبر است.' });
    return;
  }
  const row = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow | undefined;
  if (!row) {
    res.status(404).json({ error: 'سرویس پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, row.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز کنترل این سرویس را ندارید.' });
    return;
  }
  try {
    const dockerUp = await isDockerAvailable();
    if (!dockerUp) {
      res.status(503).json({ error: 'موتور داکر در دسترس نیست؛ عملیات انجام نشد.' });
      return;
    }
    await performContainerAction(`sokkan-${row.slug}`, action as 'start' | 'stop' | 'restart');
    const nextStatus = action === 'stop' ? 'stopped' : 'running';
    db.prepare('UPDATE services SET status = ?, updated_at = ? WHERE id = ?').run(
      nextStatus,
      new Date().toISOString(),
      id,
    );
    const updated = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow;
    res.json({ ok: true, service: serializeService(updated) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'اجرای عملیات ناموفق بود.' });
  }
});

app.delete('/api/services/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
  const id = String(req.params.id || '');
  const row = db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow | undefined;
  if (!row) {
    res.status(404).json({ error: 'سرویس پیدا نشد.' });
    return;
  }
  if (!canAccessResource(req.authUser!, row.owner_user_id)) {
    res.status(403).json({ error: 'شما مجوز حذف این سرویس را ندارید.' });
    return;
  }
  const removeVolumes = req.query.removeVolumes === '1' || req.query.removeVolumes === 'true';
  const volumeNames = serviceVolumeNamesForSlug(row.slug, row.volumes_json);
  const volResult = await removeServiceContainer(row.slug, { removeVolumes, volumeNames });
  db.prepare("DELETE FROM network_attachments WHERE resource_type = 'service' AND resource_id = ?").run(id);
  db.prepare('DELETE FROM services WHERE id = ?').run(id);
  if (row.caddy_enabled === 1 && row.domain) {
    await syncProjectsToCaddyfile(`حذف مسیر سرویس آماده ${row.slug}`).catch(() => {});
  }
  res.json({
    ok: true,
    volumesKept: volResult.volumesKept,
    volumesRemoved: volResult.volumesRemoved,
    warnings: volResult.warnings,
  });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'حذف سرویس ناموفق بود.' });
  }
});

// Caddyfile Global & Managed Routes (Admin Only for Global Caddyfile Management)
app.get('/api/caddy', requireAuth, requireAdmin, async (_req, res) => {
  const content = readStoredCaddyfile();
  const projects = db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all() as ProjectRow[];
  const services = db.prepare('SELECT * FROM services ORDER BY created_at ASC').all() as ServiceRow[];
  const managedPreview = renderManagedRoutesBlock(projects, services);
  const snapshots = listCaddySnapshots(20);
  const caddyStatus = await isCaddyAvailable();

  res.json({
    content,
    managedPreview,
    snapshots,
    caddyStatus,
    routes: [
      ...projects.map((p) => ({
        projectId: p.id,
        sourceType: 'project' as const,
        name: p.name,
        slug: p.slug,
        domain: p.domain,
        upstream: `sokkan-${p.slug}:${p.container_port}`,
        containerPort: p.container_port,
        caddyEnabled: p.caddy_enabled === 1,
        caddyExtraDirectives: p.caddy_extra_directives,
      })),
      ...services
        .filter((s) => s.domain.trim().length > 0)
        .map((s) => ({
          projectId: s.id,
          sourceType: 'service' as const,
          name: `${s.name} (سرویس آماده)`,
          slug: s.slug,
          domain: s.domain,
          upstream: `sokkan-${s.slug}:${s.container_port}`,
          containerPort: s.container_port,
          caddyEnabled: s.caddy_enabled === 1,
          caddyExtraDirectives: '',
        })),
    ],
  });
});

app.post('/api/caddy/validate', requireAuth, requireAdmin, async (req, res) => {
  const content = typeof req.body?.content === 'string' ? req.body.content : '';
  const result = await validateCaddyfile(content);
  res.json(result);
});

app.post('/api/caddy/apply', requireAuth, requireAdmin, async (req, res) => {
  try {
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const note = typeof req.body?.note === 'string' && req.body.note.trim() ? req.body.note.trim() : 'ویرایش دستی Caddyfile';
    const result = await applyCaddyfile(content, note);
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در اعمال تنظیمات Caddyfile',
    });
  }
});

app.post('/api/caddy/sync-routes', requireAuth, requireAdmin, async (_req, res) => {
  try {
    await syncProjectsToCaddyfile('همگام‌سازی خودکار مسیرهای پروژه');
    res.json({ ok: true, content: getSetting('caddyfile_content') ?? DEFAULT_CADDYFILE });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در همگام‌سازی مسیرهای Caddy',
    });
  }
});

app.post('/api/caddy/rollback/:snapshotId', requireAuth, requireAdmin, async (req, res) => {
  try {
    const snapshotId = String(req.params.snapshotId || '');
    const snap = db
      .prepare('SELECT * FROM caddy_snapshots WHERE id = ?')
      .get(snapshotId) as { id: string; content: string; note: string } | undefined;
    if (!snap) {
      res.status(404).json({ error: 'نسخه اسنپ‌شات پیدا نشد.' });
      return;
    }
    const result = await applyCaddyfile(snap.content, `بازگشت به نسخه قبلی (${snap.note})`);
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در بازگشت به نسخه قبلی',
    });
  }
});

// VPS Zero-to-One Provisioning & Backup/Restore (Admin Only)
app.post('/api/provisioning/generate', requireAuth, requireAdmin, (req, res) => {
  const body = req.body ?? {};
  const opts: BootstrapOptions = {
    panelDomain: String(body.panelDomain || 'panel.example.com'),
    caddyEmail: String(body.caddyEmail || 'admin@example.com'),
    dockerNetwork: String(body.dockerNetwork || 'web').replace(/[^a-zA-Z0-9_-]/g, '') || 'web',
    panelPort: Math.max(1024, Math.min(65535, Number(body.panelPort || 3000))),
    basicAuthUser: String(body.basicAuthUser || 'admin'),
    configureUfw: body.configureUfw !== false,
    panelRepoOrImage: String(body.panelRepoOrImage || 'sokkan-panel:latest'),
  };
  res.json({
    bootstrapScript: generateBootstrapScript(opts),
    dockerComposeYaml: generatePanelComposeYaml(opts),
    dockerfile: generatePanelDockerfile(),
  });
});

function safeJsonObject(raw: string): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        out[k] = String(v ?? '');
      }
    }
    return out;
  } catch {
    return {};
  }
}

function safeJsonArray<T>(raw: string): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function buildFullBackupPayload(): Record<string, unknown> {
  const users = db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as UserRow[];
  const privateNetworks = db
    .prepare('SELECT * FROM private_networks WHERE is_personal = 0 ORDER BY created_at ASC')
    .all() as PrivateNetworkRow[];
  const exportedNetworkIds = new Set(privateNetworks.map((n) => n.id));
  const personalNetworkOwners = db
    .prepare('SELECT id, owner_user_id FROM private_networks WHERE is_personal = 1 ORDER BY created_at ASC')
    .all() as Array<{ id: string; owner_user_id: string }>;
  const networkAttachments = (
    db.prepare('SELECT * FROM network_attachments ORDER BY created_at ASC').all() as NetworkAttachmentRow[]
  ).filter(
    (att) =>
      exportedNetworkIds.has(att.network_id) ||
      personalNetworkOwners.some((pn) => pn.id === att.network_id),
  );
  const networkGrants = db
    .prepare(
      `SELECT g.network_id, g.user_id, g.created_at, pn.owner_user_id AS network_owner, pn.is_personal
       FROM network_grants g INNER JOIN private_networks pn ON pn.id = g.network_id
       ORDER BY g.created_at ASC`,
    )
    .all() as Array<{
      network_id: string;
      user_id: string;
      created_at: string;
      network_owner: string;
      is_personal: number;
    }>;
  const projects = db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all() as ProjectRow[];
  const services = db.prepare('SELECT * FROM services ORDER BY created_at ASC').all() as ServiceRow[];
  const caddyfile = readStoredCaddyfile();
  const caddySnapshots = db
    .prepare('SELECT * FROM caddy_snapshots ORDER BY created_at DESC LIMIT 20')
    .all() as CaddySnapshotRow[];

  return {
    schemaVersion: 2,
    app: 'sokkan',
    exportedAt: new Date().toISOString(),
    includesSecrets: true,
    deploymentTimeoutMinutes: getDeploymentTimeoutMinutes(),
    securityNote:
      'این فایل پشتیبان کامل شامل تمام کاربران و هش رمز عبور، شبکه‌های خصوصی، توکن‌های گیتهاب، کلیدهای وب‌هوک، متغیرهای محیطی (.env)، رمز سرویس‌ها و دیتابیس‌ها، تنظیمات Caddyfile است. آن را در جای امن نگهداری کنید.',
    users: users.map((u) => ({
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      role: u.role,
      passwordHash: u.password_hash,
      isActive: u.is_active === 1,
      createdAt: u.created_at,
      updatedAt: u.updated_at,
    })),
    privateNetworks: privateNetworks.map((n) => ({
      id: n.id,
      name: n.name,
      slug: n.slug,
      dockerName: n.docker_name,
      ownerUserId: n.owner_user_id,
      description: n.description,
      subnet: n.subnet,
      internalOnly: n.internal_only === 1,
      createdAt: n.created_at,
      updatedAt: n.updated_at,
    })),
    networkAttachments: networkAttachments.map((a) => ({
      id: a.id,
      networkId: a.network_id,
      resourceType: a.resource_type,
      resourceId: a.resource_id,
      alias: a.alias,
      createdAt: a.created_at,
    })),
    personalNetworkOwners: personalNetworkOwners.map((n) => ({
      id: n.id,
      ownerUserId: n.owner_user_id,
    })),
    networkGrants: networkGrants.map((g) => ({
      networkId: g.network_id,
      userId: g.user_id,
      createdAt: g.created_at,
      ...(g.is_personal === 1 ? { personalOwnerUserId: g.network_owner } : {}),
    })),
    services: services.map((s) => ({
      id: s.id,
      templateId: s.template_id,
      name: s.name,
      slug: s.slug,
      image: s.image,
      category: s.category,
      containerPort: s.container_port,
      domain: s.domain,
      caddyEnabled: s.caddy_enabled === 1,
      memLimitMb: s.mem_limit_mb,
      envVars: safeJsonObject(decryptSecret(s.env_vars_enc)),
      volumes: safeJsonArray<{ name: string; mountPath: string }>(s.volumes_json),
      command: safeJsonArray<string>(s.command_json),
      status: s.status,
      lastMessage: s.last_message,
      ownerUserId: s.owner_user_id,
      privateNetworkId: s.private_network_id,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    })),
    projects: projects.map((p) => {
      const envVars = safeJsonObject(decryptSecret(p.env_vars_enc));
      return {
        id: p.id,
        name: p.name,
        slug: p.slug,
        repoUrl: p.repo_url,
        branch: p.branch,
        buildMode: p.build_mode,
        nodeBuildCommand: p.node_build_command,
        deployStrategy: p.deploy_strategy || 'local',
        ghcrImage: p.ghcr_image || '',
        actionsComposeFile: p.actions_compose_file || '',
        useGhcrMirror: p.use_ghcr_mirror === 1,
        buildFilePath: p.build_file_path,
        composeWebService: p.compose_web_service,
        dockerfileContext: p.dockerfile_context,
        containerCommand: validateContainerCommand(JSON.parse(p.container_command_json)),
        dockerRunArgs: validateContainerCommand(JSON.parse(p.docker_run_args_json)),
        containerPort: p.container_port,
        domain: p.domain,
        caddyEnabled: p.caddy_enabled === 1,
        caddyExtraDirectives: p.caddy_extra_directives,
        autoDeployWebhook: p.auto_deploy_webhook === 1,
        pollingIntervalSec: p.polling_interval_sec,
        githubToken: decryptSecret(p.github_token_enc),
        webhookSecret: decryptSecret(p.webhook_secret_enc),
        envVars,
        envKeys: Object.keys(envVars),
        lastCommitSha: p.last_commit_sha,
        lastCommitMsg: p.last_commit_msg,
        lastDeployedAt: p.last_deployed_at,
        ownerUserId: p.owner_user_id,
        githubInstallationId: p.github_installation_id || 0,
        privateNetworkId: p.private_network_id,
        createdAt: p.created_at,
        updatedAt: p.updated_at,
      };
    }),
    githubApp: getGitHubAppForBackup(),
    caddyfile,
    caddySnapshots: caddySnapshots.map((snap) => ({
      id: snap.id,
      content: snap.content,
      note: snap.note,
      applied: snap.applied === 1,
      createdAt: snap.created_at,
    })),
  };
}

app.get('/api/backup/export', requireAuth, requireAdmin, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(400).json({
    error: 'خروجی پشتیبان بدون رمزنگاری غیرفعال است. از POST /api/backup/export با passphrase حداقل ۸ کاراکتری استفاده کنید.',
  });
});

app.post('/api/backup/export', requireAuth, requireAdmin, (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase.trim() : '';
    if (passphrase.length < 8) {
      res.status(400).json({ error: 'برای خروجی پشتیبان رمز عبور حداقل ۸ کاراکتری الزامی است.' });
      return;
    }
    const payload = buildFullBackupPayload();
    const envelope = encryptBackupPayload(payload, passphrase);
    res.json(envelope);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در تهیه فایل پشتیبان',
    });
  }
});

app.post('/api/backup/import', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const rawBody = req.body;
    if (!rawBody || typeof rawBody !== 'object') {
      res.status(400).json({ error: 'فرمت فایل پشتیبان معتبر نیست.' });
      return;
    }

    const isWrapped = 'backup' in rawBody && typeof rawBody.backup === 'object' && rawBody.backup !== null;
    const rawBackup = isWrapped ? (rawBody.backup as Record<string, unknown>) : (rawBody as Record<string, unknown>);
    const passphrase =
      isWrapped && typeof rawBody.passphrase === 'string' ? rawBody.passphrase.trim() : '';
    const requestedMode: 'replace' | 'merge' =
      isWrapped && rawBody.mode === 'merge'
        ? 'merge'
        : isWrapped && rawBody.mode === 'replace'
          ? 'replace'
          : rawBackup.schemaVersion === 1
            ? 'merge'
            : 'replace';
    const redeployServices = Boolean(isWrapped && rawBody.redeployServices === true);

    let data: Record<string, unknown>;
    if (isEncryptedBackupEnvelope(rawBackup)) {
      data = decryptBackupPayload(rawBackup, passphrase);
    } else {
      data = rawBackup;
    }

    const schemaVersion = Number(data.schemaVersion);
    if ((schemaVersion !== 1 && schemaVersion !== 2) || !Array.isArray(data.projects)) {
      res.status(400).json({ error: 'نسخه یا ساختار فایل پشتیبان پشتیبانی نمی‌شود.' });
      return;
    }
    if (requestedMode === 'replace' && hasActiveBuild()) {
      res.status(409).json({ error: 'در حین اجرای بیلد فعال، بازیابی با حالت جایگزینی (replace) مجاز نیست.' });
      return;
    }

    const now = new Date().toISOString();
    const warnings: string[] = [];
    const counts = {
      users: 0,
      privateNetworks: 0,
      networkAttachments: 0,
      services: 0,
      projects: 0,
      caddySnapshots: 0,
      githubAppRestored: false,
      caddyfileRestored: false,
      servicesRedeployed: 0,
    };

    // Capture current root admin before any replace so we can never lock out the panel
    const fallbackAdminRow = db
      .prepare("SELECT * FROM users WHERE id = 'usr_admin' OR username = 'admin'")
      .get() as UserRow | undefined;

    const cleanEnvMap = (input: unknown): Record<string, string> => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
          out[k] = String(v ?? '');
        }
      }
      return out;
    };

    const runRestoreTx = db.transaction(() => {
      if (data.deploymentTimeoutMinutes !== undefined) {
        if (isValidDeploymentTimeout(data.deploymentTimeoutMinutes)) {
          setSetting(DEPLOYMENT_TIMEOUT_KEY, String(data.deploymentTimeoutMinutes));
        } else {
          warnings.push('زمان پایپ‌لاین در پشتیبان نامعتبر بود و تغییر نکرد.');
        }
      }
      if (schemaVersion === 2 && requestedMode === 'replace') {
        const previousUsers = db.prepare('SELECT id FROM users').all() as Array<{ id: string }>;
        for (const u of previousUsers) {
          revokeUserSessions(u.id);
        }
        db.prepare('DELETE FROM network_attachments').run();
        db.prepare('DELETE FROM deployments').run();
        db.prepare('DELETE FROM projects').run();
        db.prepare('DELETE FROM services').run();
        db.prepare('DELETE FROM private_networks').run();
        db.prepare('DELETE FROM caddy_snapshots').run();
        db.prepare('DELETE FROM github_apps').run();
        db.prepare('DELETE FROM users').run();
        db.prepare("DELETE FROM settings WHERE key = 'admin_password_hash'").run();
      }

      // 1. Restore Users (with password hashes, roles, and active status)
      const rawUsers = Array.isArray(data.users) ? (data.users as Array<Record<string, unknown>>) : [];
      let hasRootAdmin = false;
      for (const rawU of rawUsers) {
        const username = String(rawU.username || '').trim().toLowerCase();
        if (!/^[a-z0-9_.-]{3,32}$/.test(username)) continue;
        const id =
          typeof rawU.id === 'string' && rawU.id.trim()
            ? rawU.id.trim()
            : username === 'admin'
              ? 'usr_admin'
              : generateId('usr');
        const displayName = String(rawU.displayName || username).trim() || username;
        const role: 'admin' | 'member' =
          id === 'usr_admin' || username === 'admin' || rawU.role === 'admin' ? 'admin' : 'member';
        const rawHash = typeof rawU.passwordHash === 'string' ? rawU.passwordHash.trim() : '';
        const passwordHash = rawHash.startsWith('scrypt$') ? rawHash : '';
        const isActive = id === 'usr_admin' || rawU.isActive !== false ? 1 : 0;
        const createdAt = typeof rawU.createdAt === 'string' && rawU.createdAt ? rawU.createdAt : now;
        const updatedAt = typeof rawU.updatedAt === 'string' && rawU.updatedAt ? rawU.updatedAt : now;

        const existingUser = db
          .prepare('SELECT id FROM users WHERE id = ? OR LOWER(username) = ?')
          .get(id, username) as { id: string } | undefined;

        if (existingUser) {
          if (requestedMode === 'replace') {
            db.prepare(
              `UPDATE users SET display_name = ?, role = ?, password_hash = ?, is_active = ?, updated_at = ?
               WHERE id = ?`,
            ).run(displayName, role, passwordHash, isActive, updatedAt, existingUser.id);
            counts.users += 1;
          }
        } else {
          db.prepare(
            `INSERT INTO users (id, username, display_name, role, password_hash, is_active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(id, username, displayName, role, passwordHash, isActive, createdAt, updatedAt);
          counts.users += 1;
        }

        if (id === 'usr_admin' || username === 'admin') {
          hasRootAdmin = true;
          if (passwordHash) {
            setSetting('admin_password_hash', passwordHash);
          }
        }
      }

      if (!hasRootAdmin && fallbackAdminRow) {
        const existsNow = db.prepare("SELECT id FROM users WHERE id = 'usr_admin'").get();
        if (!existsNow) {
          db.prepare(
            `INSERT INTO users (id, username, display_name, role, password_hash, is_active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            fallbackAdminRow.id,
            fallbackAdminRow.username,
            fallbackAdminRow.display_name,
            fallbackAdminRow.role,
            fallbackAdminRow.password_hash,
            fallbackAdminRow.is_active,
            fallbackAdminRow.created_at,
            fallbackAdminRow.updated_at,
          );
          if (fallbackAdminRow.password_hash) {
            setSetting('admin_password_hash', fallbackAdminRow.password_hash);
          }
        }
      }

      const activeAdminExists = Boolean(
        db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND is_active = 1 LIMIT 1").get(),
      );
      if (!activeAdminExists && fallbackAdminRow) {
        const existingFallback = db
          .prepare('SELECT id FROM users WHERE id = ?')
          .get(fallbackAdminRow.id) as { id: string } | undefined;
        if (existingFallback) {
          db.prepare("UPDATE users SET role = 'admin', is_active = 1, updated_at = ? WHERE id = ?").run(
            now,
            fallbackAdminRow.id,
          );
        } else {
          db.prepare(
            `INSERT INTO users (id, username, display_name, role, password_hash, is_active, created_at, updated_at)
             VALUES (?, ?, ?, 'admin', ?, 1, ?, ?)`,
          ).run(
            fallbackAdminRow.id,
            fallbackAdminRow.username,
            fallbackAdminRow.display_name,
            fallbackAdminRow.password_hash,
            fallbackAdminRow.created_at,
            fallbackAdminRow.updated_at,
          );
        }
      }
      const rootAdminAfterRestore = db
        .prepare("SELECT password_hash FROM users WHERE id = 'usr_admin' OR username = 'admin' LIMIT 1")
        .get() as { password_hash: string } | undefined;
      if (rootAdminAfterRestore?.password_hash) {
        setSetting('admin_password_hash', rootAdminAfterRestore.password_hash);
      } else {
        db.prepare("DELETE FROM settings WHERE key = 'admin_password_hash'").run();
      }

      const validUserIds = new Set(
        (db.prepare('SELECT id FROM users').all() as Array<{ id: string }>).map((u) => u.id),
      );
      const resolveOwnerId = (candidate: unknown): string => {
        const c = typeof candidate === 'string' ? candidate.trim() : '';
        return c && validUserIds.has(c) ? c : 'usr_admin';
      };

      const personalNetworkIdMap = new Map<string, string>();
      const rawPersonalOwners = Array.isArray(data.personalNetworkOwners)
        ? (data.personalNetworkOwners as Array<Record<string, unknown>>)
        : [];
      for (const item of rawPersonalOwners) {
        const oldId = typeof item.id === 'string' ? item.id.trim() : '';
        const ownerId = typeof item.ownerUserId === 'string' ? item.ownerUserId.trim() : '';
        if (!oldId || !ownerId || !validUserIds.has(ownerId)) continue;
        try {
          personalNetworkIdMap.set(oldId, ensurePersonalNetwork(ownerId).id);
        } catch {
          // Skip unmappable personal networks.
        }
      }

      // 2. Restore Private Networks
      const rawNetworks = Array.isArray(data.privateNetworks)
        ? (data.privateNetworks as Array<Record<string, unknown>>)
        : [];
      for (const rawNet of rawNetworks) {
        const slug = String(rawNet.slug || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        if (!slug || !/^[a-z0-9-]+$/.test(slug)) continue;
        const dockerName =
          typeof rawNet.dockerName === 'string' && /^sokkan-net-[a-z0-9-]+$/.test(rawNet.dockerName)
            ? rawNet.dockerName
            : `sokkan-net-${slug}`;
        if (rawNet.isPersonal === true) continue;
        const id =
          typeof rawNet.id === 'string' && rawNet.id.trim()
            ? rawNet.id.trim()
            : generateId('net');
        const subnet =
          typeof rawNet.subnet === 'string' && rawNet.subnet.trim() && isValidPrivateSubnet(rawNet.subnet)
            ? rawNet.subnet.trim()
            : '';
        const existingNet = db
          .prepare('SELECT id FROM private_networks WHERE id = ? OR slug = ? OR docker_name = ?')
          .get(id, slug, dockerName);
        if (existingNet) continue;

        db.prepare(
          `INSERT INTO private_networks (
            id, name, slug, docker_name, owner_user_id, description, subnet, internal_only, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          String(rawNet.name || slug).trim(),
          slug,
          dockerName,
          resolveOwnerId(rawNet.ownerUserId),
          String(rawNet.description || '').trim(),
          subnet,
          rawNet.internalOnly === true ? 1 : 0,
          typeof rawNet.createdAt === 'string' && rawNet.createdAt ? rawNet.createdAt : now,
          typeof rawNet.updatedAt === 'string' && rawNet.updatedAt ? rawNet.updatedAt : now,
        );
        counts.privateNetworks += 1;
      }

      const validNetworkIds = new Set(
        (db.prepare('SELECT id FROM private_networks').all() as Array<{ id: string }>).map((n) => n.id),
      );
      const resolveNetId = (candidate: unknown): string | null => {
        const c = typeof candidate === 'string' ? candidate.trim() : '';
        if (!c) return null;
        const mapped = personalNetworkIdMap.get(c) ?? c;
        return validNetworkIds.has(mapped) ? mapped : null;
      };

      // 3. Restore Ready Services (with full decrypted envVars re-encrypted under target server key)
      const rawServices = Array.isArray(data.services)
        ? (data.services as Array<Record<string, unknown>>)
        : [];
      for (const rawSvc of rawServices) {
        const slug = String(rawSvc.slug || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        if (!slug || slug.length > 56 || !/^[a-z0-9][a-z0-9-]{0,55}$/.test(slug)) continue;
        if (isReservedSlug(slug)) {
          warnings.push(`سرویس با شناسه رزروشده «${slug}» نادیده گرفته شد.`);
          continue;
        }

        const existingSvc = db.prepare('SELECT id FROM services WHERE slug = ?').get(slug);
        if (existingSvc) continue;
        if (db.prepare('SELECT id FROM projects WHERE slug = ?').get(slug)) {
          warnings.push(`سرویس «${slug}» به دلیل تداخل شناسه با یک پروژه نادیده گرفته شد.`);
          continue;
        }

        const id =
          typeof rawSvc.id === 'string' && rawSvc.id.trim()
            ? rawSvc.id.trim()
            : generateId('svc');
        const port = Number(rawSvc.containerPort || 80);
        const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 80;
        const domain = String(rawSvc.domain || '').trim().toLowerCase();
        const safeDomain = domain && validateDomainString(domain) ? domain : '';
        const rawMemLimit = Number(rawSvc.memLimitMb);
        const memLimit = Number.isFinite(rawMemLimit) ? Math.max(64, Math.min(16384, Math.round(rawMemLimit))) : 256;
        const serviceImage = String(rawSvc.image || '').trim();
        if (!serviceImage || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(serviceImage) || serviceImage.includes('..')) {
          warnings.push(`سرویس «${slug}» ایمیج نامعتبر دارد و نادیده گرفته شد.`);
          continue;
        }
        const envObj = cleanEnvMap(rawSvc.envVars);
        const volumes = Array.isArray(rawSvc.volumes)
          ? rawSvc.volumes.filter((v): v is { name: string; mountPath: string } => {
              if (!v || typeof v !== 'object') return false;
              const rec = v as Record<string, unknown>;
              if (typeof rec.name !== 'string' || typeof rec.mountPath !== 'string') return false;
              return rec.mountPath.startsWith('/') && !rec.mountPath.includes(':') && !rec.mountPath.includes('..');
            })
          : [];
        const command = Array.isArray(rawSvc.command)
          ? rawSvc.command.map((c) => String(c))
          : [];
        const primaryNetId = resolveNetId(rawSvc.privateNetworkId);

        db.prepare(
          `INSERT INTO services (
            id, template_id, name, slug, image, category, container_port, domain, caddy_enabled,
            mem_limit_mb, env_vars_enc, volumes_json, command_json, status, last_message,
            owner_user_id, private_network_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          String(rawSvc.templateId || 'custom'),
          String(rawSvc.name || slug),
          slug,
          serviceImage,
          String(rawSvc.category || 'app'),
          safePort,
          safeDomain,
          rawSvc.caddyEnabled === true && safeDomain ? 1 : 0,
          memLimit,
          encryptSecret(JSON.stringify(envObj)),
          JSON.stringify(volumes),
          JSON.stringify(command),
          'idle',
          'بازیابی‌شده از فایل پشتیبان (آماده راه‌اندازی روی سرور)',
          resolveOwnerId(rawSvc.ownerUserId),
          primaryNetId,
          typeof rawSvc.createdAt === 'string' && rawSvc.createdAt ? rawSvc.createdAt : now,
          typeof rawSvc.updatedAt === 'string' && rawSvc.updatedAt ? rawSvc.updatedAt : now,
        );
        if (primaryNetId) {
          syncPrimaryNetworkAttachment('service', id, slug, primaryNetId, null);
        }
        counts.services += 1;
      }

      // 4. Restore Projects (preserving original ID, GitHub token, webhook secret, envVars, owner & network)
      for (const rawProj of data.projects as Array<Record<string, unknown>>) {
        const slug = String(rawProj.slug || '').trim().toLowerCase();
        if (!slug || slug.length > 56 || !/^[a-z0-9][a-z0-9-]{0,55}$/.test(slug)) continue;
        if (isReservedSlug(slug)) {
          warnings.push(`پروژه با شناسه رزروشده «${slug}» نادیده گرفته شد.`);
          continue;
        }
        const existingProj = db.prepare('SELECT id FROM projects WHERE slug = ?').get(slug);
        const existingSvcConflict = db.prepare('SELECT id FROM services WHERE slug = ?').get(slug);
        if (existingProj || existingSvcConflict) {
          if (existingSvcConflict) warnings.push(`پروژه «${slug}» به دلیل تداخل شناسه با یک سرویس نادیده گرفته شد.`);
          continue;
        }

        let canonicalUrl: string;
        let branch: string;
        try {
          canonicalUrl = parseGitHubRepoUrl(String(rawProj.repoUrl || '')).canonicalUrl;
          branch = validateBranchName(String(rawProj.branch || 'main'));
        } catch {
          warnings.push(`پروژه «${slug}» به دلیل آدرس مخزن یا شاخه نامعتبر رد شد.`);
          continue;
        }

        const port = Number(rawProj.containerPort || 3000);
        const domain = String(rawProj.domain || '').trim().toLowerCase();
        if (domain && !validateDomainString(domain)) {
          warnings.push(`پروژه «${slug}» به دلیل دامنه نامعتبر رد شد.`);
          continue;
        }

        const rawId = typeof rawProj.id === 'string' && rawProj.id.trim() ? rawProj.id.trim() : '';
        const idConflict = rawId ? db.prepare('SELECT id FROM projects WHERE id = ?').get(rawId) : null;
        const id =
          rawId && !idConflict
            ? rawId
            : generateId('prj');

        const githubToken = typeof rawProj.githubToken === 'string' ? rawProj.githubToken.trim() : '';
        const webhookSecret =
          typeof rawProj.webhookSecret === 'string' && rawProj.webhookSecret.trim()
            ? rawProj.webhookSecret.trim()
            : generateRandomHex(20);
        const envVarsObj = cleanEnvMap(rawProj.envVars);
        const primaryNetId = resolveNetId(rawProj.privateNetworkId);

        db.prepare(
          `INSERT INTO projects (
            id, name, slug, repo_url, branch, build_mode, deploy_strategy, ghcr_image, actions_compose_file, use_ghcr_mirror,
            build_file_path, dockerfile_context,
            container_port, domain, caddy_enabled, caddy_extra_directives, auto_deploy_webhook,
            polling_interval_sec, github_token_enc, webhook_secret_enc, env_vars_enc,
            last_commit_sha, last_commit_msg, last_deployed_at, status, owner_user_id, github_installation_id, private_network_id,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?, ?)`,
        ).run(
          id,
          String(rawProj.name || slug),
          slug,
          canonicalUrl,
          branch,
          rawProj.buildMode === 'compose' || rawProj.buildMode === 'nodejs' ? rawProj.buildMode : 'dockerfile',
          rawProj.buildMode !== 'nodejs' && rawProj.deployStrategy === 'github_actions' ? 'github_actions' : 'local',
          typeof rawProj.ghcrImage === 'string' ? rawProj.ghcrImage.trim() : '',
          typeof rawProj.actionsComposeFile === 'string' ? rawProj.actionsComposeFile.trim() : '',
          rawProj.useGhcrMirror === true ? 1 : 0,
          String(rawProj.buildFilePath || 'Dockerfile'),
          String(rawProj.dockerfileContext || '.'),
          Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3000,
          domain,
          rawProj.caddyEnabled !== false ? 1 : 0,
          String(rawProj.caddyExtraDirectives || ''),
          rawProj.autoDeployWebhook !== false ? 1 : 0,
          (() => { const n = Number(rawProj.pollingIntervalSec); return Number.isFinite(n) ? Math.max(0, Math.min(86400, Math.round(n))) : (rawProj.autoDeployWebhook === false ? 300 : 0); })(),
          encryptSecret(githubToken),
          encryptSecret(webhookSecret),
          encryptSecret(JSON.stringify(envVarsObj)),
          String(rawProj.lastCommitSha || ''),
          String(rawProj.lastCommitMsg || ''),
          typeof rawProj.lastDeployedAt === 'string' ? rawProj.lastDeployedAt : null,
          resolveOwnerId(rawProj.ownerUserId),
          Number.isInteger(Number(rawProj.githubInstallationId)) && Number(rawProj.githubInstallationId) > 0
            ? Number(rawProj.githubInstallationId)
            : 0,
          primaryNetId,
          typeof rawProj.createdAt === 'string' && rawProj.createdAt ? rawProj.createdAt : now,
          typeof rawProj.updatedAt === 'string' && rawProj.updatedAt ? rawProj.updatedAt : now,
        );

        if (rawProj.buildMode === 'nodejs') {
          try {
            db.prepare('UPDATE projects SET node_build_command = ? WHERE id = ?').run(
              validateNodeBuildCommand(rawProj.nodeBuildCommand ?? 'npm ci && npm run build'),
              id,
            );
          } catch {
            warnings.push(`فرمان ساخت Node.js پروژه «${slug}» نامعتبر بود و نادیده گرفته شد.`);
          }
        }
        if (primaryNetId) {
          syncPrimaryNetworkAttachment('project', id, slug, primaryNetId, null);
        }
        if (typeof rawProj.composeWebService === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(rawProj.composeWebService.trim())) {
          db.prepare('UPDATE projects SET compose_web_service = ? WHERE id = ?').run(rawProj.composeWebService.trim(), id);
        } else if (rawProj.buildMode === 'compose') {
          warnings.push(`پروژه Compose «${slug}» نام سرویس وب ندارد؛ پس از بازیابی توسط ادمین در تنظیمات پروژه تکمیل شود.`);
        }
        if (rawProj.containerCommand !== undefined) {
          try {
            db.prepare('UPDATE projects SET container_command_json = ? WHERE id = ?')
              .run(JSON.stringify(validateContainerCommand(rawProj.containerCommand)), id);
          } catch {
            warnings.push(`فرمان کانتینر پروژه «${slug}» نامعتبر بود و نادیده گرفته شد.`);
          }
        }

        if (rawProj.dockerRunArgs !== undefined) {
          try {
            db.prepare('UPDATE projects SET docker_run_args_json = ? WHERE id = ?')
              .run(JSON.stringify(validateDockerRunArgs(rawProj.dockerRunArgs)), id);
          } catch {
            warnings.push(`گزینه‌های docker run پروژه «${slug}» نامعتبر بود و نادیده گرفته شد.`);
          }
        }

        counts.projects += 1;
      }

      // 5. Restore Network Attachments
      const validProjectIds = new Set(
        (db.prepare('SELECT id FROM projects').all() as Array<{ id: string }>).map((p) => p.id),
      );
      const validServiceIds = new Set(
        (db.prepare('SELECT id FROM services').all() as Array<{ id: string }>).map((s) => s.id),
      );
      const rawAttachments = Array.isArray(data.networkAttachments)
        ? (data.networkAttachments as Array<Record<string, unknown>>)
        : [];
      for (const rawAtt of rawAttachments) {
        const rawNetId = typeof rawAtt.networkId === 'string' ? rawAtt.networkId.trim() : '';
        const netId = personalNetworkIdMap.get(rawNetId) ?? rawNetId;
        const rType = rawAtt.resourceType === 'service' ? 'service' : rawAtt.resourceType === 'project' ? 'project' : null;
        const rId = typeof rawAtt.resourceId === 'string' ? rawAtt.resourceId.trim() : '';
        if (!netId || !rType || !rId || !validNetworkIds.has(netId)) continue;
        if (rType === 'project' && !validProjectIds.has(rId)) continue;
        if (rType === 'service' && !validServiceIds.has(rId)) continue;

        const attId =
          typeof rawAtt.id === 'string' && rawAtt.id.trim()
            ? rawAtt.id.trim()
            : generateId('att');
        const info = db
          .prepare(
            `INSERT OR IGNORE INTO network_attachments (id, network_id, resource_type, resource_id, alias, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            attId,
            netId,
            rType,
            rId,
            String(rawAtt.alias || ''),
            typeof rawAtt.createdAt === 'string' && rawAtt.createdAt ? rawAtt.createdAt : now,
          );
        if (info.changes > 0) counts.networkAttachments += 1;
      }

      const rawGrants = Array.isArray(data.networkGrants)
        ? (data.networkGrants as Array<Record<string, unknown>>)
        : [];
      for (const rawGrant of rawGrants) {
        let netId = typeof rawGrant.networkId === 'string' ? rawGrant.networkId.trim() : '';
        const userId = typeof rawGrant.userId === 'string' ? rawGrant.userId.trim() : '';
        const personalOwner =
          typeof rawGrant.personalOwnerUserId === 'string' ? rawGrant.personalOwnerUserId.trim() : '';
        if (netId && personalNetworkIdMap.has(netId)) {
          netId = personalNetworkIdMap.get(netId) as string;
        }
        if ((!netId || !validNetworkIds.has(netId)) && personalOwner && validUserIds.has(personalOwner)) {
          try {
            netId = ensurePersonalNetwork(personalOwner).id;
          } catch {
            continue;
          }
        }
        if (!netId || !userId || !validUserIds.has(userId)) continue;
        if (!validNetworkIds.has(netId)) {
          const exists = db.prepare('SELECT 1 FROM private_networks WHERE id = ?').get(netId);
          if (!exists) continue;
        }
        db.prepare(
          `INSERT INTO network_grants (network_id, user_id, created_at) VALUES (?, ?, ?)
           ON CONFLICT(network_id, user_id) DO NOTHING`,
        ).run(
          netId,
          userId,
          typeof rawGrant.createdAt === 'string' && rawGrant.createdAt ? rawGrant.createdAt : now,
        );
      }

      // 6. Restore GitHub App (private key, webhook secret, installations re-encrypted under new key)
      if (data.githubApp && typeof data.githubApp === 'object') {
        if (restoreGitHubAppFromBackup(data.githubApp)) {
          counts.githubAppRestored = true;
        }
      }

      // 7. Restore Caddy Snapshots History
      const rawSnapshots = Array.isArray(data.caddySnapshots)
        ? (data.caddySnapshots as Array<Record<string, unknown>>)
        : [];
      for (const snap of rawSnapshots) {
        if (typeof snap.content !== 'string' || !snap.content.trim()) continue;
        const snapId =
          typeof snap.id === 'string' && snap.id.trim()
            ? snap.id.trim()
            : generateId('snap');
        const info = db
          .prepare(
            `INSERT OR IGNORE INTO caddy_snapshots (id, content, note, applied, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            snapId,
            snap.content,
            String(snap.note || 'اسنپ‌شات بازیابی‌شده'),
            snap.applied === true ? 1 : 0,
            typeof snap.createdAt === 'string' && snap.createdAt ? snap.createdAt : now,
          );
        if (info.changes > 0) counts.caddySnapshots += 1;
      }
    });

    runRestoreTx();
    for (const restoredUser of db.prepare('SELECT id FROM users').all() as Array<{ id: string }>) {
      try {
        ensurePersonalNetwork(restoredUser.id);
      } catch {
        // Personal networks are also created lazily on next use.
      }
    }

    // Post-transaction: ensure Docker private networks & optionally re-deploy ready services on VPS
    const dockerUp = await isDockerAvailable();
    if (dockerUp) {
      const allNets = db.prepare('SELECT * FROM private_networks').all() as PrivateNetworkRow[];
      for (const net of allNets) {
        try {
          await ensureDockerNetwork(net.docker_name, {
            internal: net.internal_only === 1,
            subnet: net.subnet || undefined,
            ownerUserId: net.owner_user_id,
          });
        } catch (netErr) {
          warnings.push(
            `ساخت شبکه داکر «${net.docker_name}» با هشدار مواجه شد: ${netErr instanceof Error ? netErr.message : 'خطای داکر'}`,
          );
        }
      }

      try {
        const restoredProjects = db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all() as ProjectRow[];
        const restoredServices = db.prepare('SELECT * FROM services ORDER BY created_at ASC').all() as ServiceRow[];
        await ensureCaddyNetworkBridge(restoredProjects, restoredServices);
      } catch (bridgeErr) {
        warnings.push(
          `اتصال Caddy به شبکه‌های بازیابی‌شده ناموفق بود: ${bridgeErr instanceof Error ? bridgeErr.message : 'خطای نامشخص'}`,
        );
      }

      if (redeployServices) {
        const allServices = db.prepare('SELECT * FROM services ORDER BY created_at ASC').all() as ServiceRow[];
        for (const svc of allServices) {
          const dep = await deployServiceInstance(svc);
          db.prepare('UPDATE services SET status = ?, last_message = ?, updated_at = ? WHERE id = ?').run(
            dep.status,
            dep.message,
            new Date().toISOString(),
            svc.id,
          );
          if (dep.status === 'running') {
            counts.servicesRedeployed += 1;
          } else {
            warnings.push(`راه‌اندازی خودکار سرویس «${svc.name}» ناموفق بود: ${dep.message}`);
          }
        }
      }
    }

    // Apply restored Caddyfile (or fall back to saving in DB with warning if live Caddy reload fails)
    if (typeof data.caddyfile === 'string' && data.caddyfile.trim()) {
      try {
        await applyCaddyfile(data.caddyfile, 'بازیابی کامل از فایل پشتیبان سرور');
        counts.caddyfileRestored = true;
      } catch (caddyErr) {
        counts.caddyfileRestored = false;
        const invalidConfig = Boolean((caddyErr as { caddyInvalidConfig?: boolean })?.caddyInvalidConfig);
        if (!invalidConfig) {
          storeCaddyfileFallback(data.caddyfile);
          warnings.push(
            `Caddyfile پشتیبان در دیسک/دیتابیس ذخیره شد ولی اعمال زنده انجام نشد (بعداً به‌صورت دستی اعمال کنید): ${caddyErr instanceof Error ? caddyErr.message : 'خطای Caddy'}`,
          );
        } else {
          warnings.push(
            `Caddyfile پشتیبان نامعتبر بود و اعمال/ذخیره نشد: ${caddyErr instanceof Error ? caddyErr.message : 'خطای Caddy'}`,
          );
        }
      }
    } else if (counts.projects > 0 || counts.services > 0) {
      await syncProjectsToCaddyfile('همگام‌سازی مسیرها پس از بازیابی پشتیبان').catch(() => {});
    }

    // Refresh current admin session token so user remains signed in cleanly even after replace mode
    const activeAdmin = db
      .prepare("SELECT * FROM users WHERE (id = ? OR id = 'usr_admin') AND role = 'admin' AND is_active = 1 ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1")
      .get(req.authUser?.id || 'usr_admin', req.authUser?.id || 'usr_admin') as UserRow | undefined;
    let refreshedToken: string | undefined;
    let refreshedUser: AuthUser | undefined;
    if (activeAdmin) {
      refreshedUser = {
        id: activeAdmin.id,
        username: activeAdmin.username,
        displayName: activeAdmin.display_name,
        role: activeAdmin.role === 'admin' ? 'admin' : 'member',
      };
      const exp = Date.now() + SESSION_TTL_MS;
      refreshedToken = signSessionToken({
        userId: refreshedUser.id,
        sessionVersion: sessionVersion(refreshedUser.id),
        username: refreshedUser.username,
        role: refreshedUser.role,
        exp,
      });
      setSessionCookie(req, res, refreshedToken);
    }

    res.json({
      ok: true,
      schemaVersion,
      mode: requestedMode,
      importedCount: counts.projects,
      restored: counts,
      warnings,
      token: refreshedToken,
      user: refreshedUser,
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'خطا در بازیابی فایل پشتیبان',
    });
  }
});

async function startServer() {
  startBackgroundSchedulers();

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
    });
    app.use(vite.middlewares);

    app.use('*', async (req, res, next) => {
      if (req.originalUrl.startsWith('/api/')) {
        next();
        return;
      }
      try {
        const indexPath = path.resolve(process.cwd(), 'index.html');
        let html = fs.readFileSync(indexPath, 'utf8');
        html = await vite.transformIndexHtml(req.originalUrl, html);
        res.status(200).setHeader('Content-Type', 'text/html').end(html);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.originalUrl.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Sokkan PaaS server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
