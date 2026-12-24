import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileText,
  GitBranch,
  Globe,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { apiFetch, streamDeploymentLogs } from '../api';
import { pickComposeWebService } from '../lib/composeDetect';
import {
  PIPELINE_STEPS,
  extractLastLogLine,
  formatElapsedClock,
  formatElapsedPersian,
  getElapsedSeconds,
  getPipelineStepIndex,
  useLiveNow,
} from '../lib/deployProgress';
import {
  parseEnvText,
  rowsToEnvRecord,
  serializeEnvRows,
  type EnvEntryRow,
} from '../lib/envFile';
import {
  EnvEditorPanel,
  mergeEditableEnvRows,
  toEditableEnvRows,
  type EditableEnvRow,
  type EnvImportMode,
} from './EnvEditorPanel';
import { GitHubAppPanel, GitHubRepoPicker } from './GitHubAppPanel';
import type {
  Deployment,
  GitHubAppRepo,
  GitHubAppStatus,
  GitHubInspectionResult,
  PrivateNetwork,
  Project,
} from '../types';

function extractOwnerRepoFromUrl(rawUrl: string): { owner: string; repo: string } | null {
  const trimmed = rawUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!trimmed) return null;
  const normalized = trimmed
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return { owner: parts[0].trim().toLowerCase(), repo: parts[1].trim().toLowerCase() };
}

function buildSampleActionsWorkflow(opts: {
  branch: string;
  buildMode: 'dockerfile' | 'compose' | 'nodejs';
  buildFilePath: string;
  ghcrImage: string;
  repoUrl: string;
}): string {
  const parsed = extractOwnerRepoFromUrl(opts.repoUrl);
  const defaultImg = parsed
    ? `ghcr.io/${parsed.owner}/${parsed.repo}:latest`
    : 'ghcr.io/OWNER/REPO:latest';
  const imageRef = opts.ghcrImage.trim() || defaultImg;
  const branch = opts.branch.trim() || 'main';
  if (opts.buildMode === 'compose') {
    return `name: Build & Deploy to Sokkan

on:
  push:
    branches: [${branch}]
  workflow_dispatch:

permissions:
  contents: read
  packages: write

jobs:
  build-and-push:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/setup-buildx-action@v3
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}
      # ایمیج‌های سرویس‌های خود را بسازید و روی GHCR پوش کنید
      # سپس docker-compose.ghcr.yml باید از همان ایمیج‌ها با pull_policy: always استفاده کند
      - name: Trigger Sokkan Deploy
        env:
          WEBHOOK_URL: \${{ secrets.SOKKAN_WEBHOOK_URL }}
          WEBHOOK_SECRET: \${{ secrets.SOKKAN_WEBHOOK_SECRET }}
        run: |
          if [ -z "\${WEBHOOK_URL:-}" ] || [ -z "\${WEBHOOK_SECRET:-}" ]; then
            echo "SOKKAN_WEBHOOK_URL or SOKKAN_WEBHOOK_SECRET is not set; skipping webhook trigger."
            exit 0
          fi
          BODY="{\"ref\":\"refs/heads/\${GITHUB_REF_NAME}\",\"source\":\"github_actions\",\"sha\":\"\${GITHUB_SHA}\"}"
          SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | awk '{print $NF}')"
          curl -fsS -X POST "$WEBHOOK_URL" \
            -H "Content-Type: application/json" \
            -H "X-GitHub-Event: github_actions_deploy" \
            -H "X-Hub-Signature-256: $SIG" \
            -d "$BODY"`;
  }
  const dockerfile = opts.buildFilePath.trim() || 'Dockerfile';
  return `name: Build & Deploy to Sokkan

on:
  push:
    branches: [${branch}]
  workflow_dispatch:

permissions:
  contents: read
  packages: write

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/setup-buildx-action@v3
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          context: .
          file: ${dockerfile}
          push: true
          tags: ${imageRef}
          cache-from: type=gha
          cache-to: type=gha,mode=max
      - name: Trigger Sokkan Deploy
        env:
          WEBHOOK_URL: \${{ secrets.SOKKAN_WEBHOOK_URL }}
          WEBHOOK_SECRET: \${{ secrets.SOKKAN_WEBHOOK_SECRET }}
        run: |
          if [ -z "\${WEBHOOK_URL:-}" ] || [ -z "\${WEBHOOK_SECRET:-}" ]; then
            echo "SOKKAN_WEBHOOK_URL or SOKKAN_WEBHOOK_SECRET is not set; skipping webhook trigger."
            exit 0
          fi
          BODY="{\"ref\":\"refs/heads/\${GITHUB_REF_NAME}\",\"source\":\"github_actions\",\"sha\":\"\${GITHUB_SHA}\"}"
          SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | awk '{print $NF}')"
          curl -fsS -X POST "$WEBHOOK_URL" \
            -H "Content-Type: application/json" \
            -H "X-GitHub-Event: github_actions_deploy" \
            -H "X-Hub-Signature-256: $SIG" \
            -d "$BODY"`;
}

function extractRepoNameFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!trimmed) return '';
  // Accept https://github.com/owner/repo, git@github.com:owner/repo, or owner/repo
  const normalized = trimmed
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length < 2) return '';
  return parts[1].trim();
}

function toContainerSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

interface DeploymentDrawerProps {
  deploymentId: string | null;
  projects: Project[];
  onClose: () => void;
  onDeploymentFinished: () => void;
}

export function DeploymentDrawer({
  deploymentId,
  projects,
  onClose,
  onDeploymentFinished,
}: DeploymentDrawerProps) {
  const [deployment, setDeployment] = useState<Deployment | null>(null);
  const [logs, setLogs] = useState('');
  const [status, setStatus] = useState<string>('building');
  const [currentStep, setCurrentStep] = useState<string>('git');
  const [currentStepLabel, setCurrentStepLabel] = useState<string>('');
  const [progressPercent, setProgressPercent] = useState<number>(5);
  const [startedAt, setStartedAt] = useState<string>('');
  const [finishedAt, setFinishedAt] = useState<string | null>(null);
  const [error, setError] = useState('');
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const onDeploymentFinishedRef = useRef(onDeploymentFinished);
  onDeploymentFinishedRef.current = onDeploymentFinished;

  const isBuilding = status === 'building';
  const nowMs = useLiveNow(Boolean(deploymentId) && isBuilding);

  useEffect(() => {
    if (!deploymentId) return;
    let cancelled = false;
    setError('');
    setLogs('');
    setCurrentStep('git');
    setCurrentStepLabel('در حال اتصال به جریان پایپ‌لاین...');
    setProgressPercent(5);
    setFinishedAt(null);
    let stopStream: (() => void) | undefined;

    const init = async () => {
      try {
        const dep = await apiFetch<Deployment>(`/api/deployments/${encodeURIComponent(deploymentId)}`);
        if (cancelled) return;
        setDeployment(dep);
        setStatus(dep.status);
        setStartedAt(dep.started_at);
        setFinishedAt(dep.finished_at);
        setCurrentStep(dep.current_step || (dep.status === 'success' ? 'done' : 'git'));
        setCurrentStepLabel(
          dep.current_step_label ||
            (dep.status === 'success'
              ? 'دیپلوی با موفقیت انجام شد'
              : dep.status === 'failed'
                ? 'دیپلوی با خطا متوقف شد'
                : 'در حال اجرای پایپ‌لاین...'),
        );
        setProgressPercent(dep.status === 'success' ? 100 : (dep.progress_percent ?? 10));

        if (dep.status === 'building') {
          stopStream = streamDeploymentLogs(deploymentId, {
            onInit: (initLogs, initStatus, meta) => {
              if (cancelled) return;
              setLogs(initLogs);
              setStatus(initStatus);
              if (meta?.started_at) setStartedAt(meta.started_at);
              if (meta?.finished_at !== undefined) setFinishedAt(meta.finished_at);
              if (meta?.current_step) setCurrentStep(meta.current_step);
              if (meta?.current_step_label) setCurrentStepLabel(meta.current_step_label);
              if (meta?.progress_percent !== undefined) setProgressPercent(meta.progress_percent);
            },
            onChunk: (chunk) => {
              if (cancelled) return;
              setLogs((prev) => prev + chunk);
            },
            onProgress: (prog) => {
              if (cancelled) return;
              if (prog.current_step) setCurrentStep(prog.current_step);
              if (prog.current_step_label) setCurrentStepLabel(prog.current_step_label);
              if (prog.progress_percent !== undefined) setProgressPercent(prog.progress_percent);
            },
            onDone: (finalStatus, meta) => {
              if (cancelled) return;
              setStatus(finalStatus);
              setFinishedAt(meta?.finished_at ?? new Date().toISOString());
              if (meta?.current_step) setCurrentStep(meta.current_step);
              if (meta?.current_step_label) setCurrentStepLabel(meta.current_step_label);
              if (finalStatus === 'success') {
                setProgressPercent(100);
              } else if (meta?.progress_percent !== undefined) {
                setProgressPercent(meta.progress_percent);
              }
              onDeploymentFinishedRef.current();
            },
            onError: (msg) => {
              if (!cancelled) setError(msg);
            },
          });
        } else {
          setLogs(dep.logs);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'خطا در دریافت اطلاعات دیپلوی');
        }
      }
    };

    void init();
    return () => {
      cancelled = true;
      if (stopStream) stopStream();
    };
  }, [deploymentId]);

  useEffect(() => {
    const el = logEndRef.current?.parentElement;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 120) {
      logEndRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [logs]);

  if (!deploymentId) return null;

  const project = deployment ? projects.find((p) => p.id === deployment.project_id) : null;
  const elapsedSec = getElapsedSeconds(startedAt || deployment?.started_at, finishedAt, nowMs);
  const activeStepIdx = getPipelineStepIndex(currentStep);
  const displayPercent = status === 'success' ? 100 : Math.max(4, Math.min(99, progressPercent));

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
      <div className="w-full max-w-4xl bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden flex flex-col max-h-[88vh]">
        <div className="px-5 py-4 border-b border-[#1F2937] flex items-center justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100 flex-wrap">
              <Terminal className="w-4 h-4 text-sky-400 shrink-0" />
              <span>لاگ پایپ‌لاین دیپلوی</span>
              {project && <span className="text-slate-400">· {project.name}</span>}
            </div>
            <div className="text-xs text-slate-400 flex items-center gap-2 flex-wrap">
              <span
                className={`inline-flex items-center gap-1.5 font-medium ${
                  status === 'success'
                    ? 'text-emerald-400'
                    : status === 'failed'
                      ? 'text-red-400'
                      : 'text-amber-400'
                }`}
              >
                {status === 'building' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {status === 'success' && <CheckCircle2 className="w-3.5 h-3.5" />}
                {status === 'failed' && <XCircle className="w-3.5 h-3.5" />}
                {status === 'success'
                  ? 'موفق'
                  : status === 'failed'
                    ? 'ناموفق'
                    : 'در حال اجرا...'}
              </span>
              {(startedAt || deployment?.started_at) && (
                <>
                  <span>·</span>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border font-mono tabular-nums ${
                      status === 'building'
                        ? 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                        : 'bg-[#0B0F17] text-slate-300 border-[#1F2937]'
                    }`}
                  >
                    <Clock className="w-3 h-3" />
                    <span>{formatElapsedClock(elapsedSec)}</span>
                    <span className="font-sans text-[11px] opacity-90">
                      ({formatElapsedPersian(elapsedSec)}
                      {status === 'building' ? ' گذشته' : ''})
                    </span>
                  </span>
                </>
              )}
              {deployment?.commit_sha && (
                <>
                  <span>·</span>
                  <span className="font-mono tabular-nums">{deployment.commit_sha.slice(0, 7)}</span>
                </>
              )}
              {deployment && (
                <>
                  <span>·</span>
                  <span>
                    {deployment.execution_mode === 'vps'
                      ? 'اجرای واقعی روی VPS'
                      : 'حالت پیش‌نمایش (بدون داکر)'}
                  </span>
                </>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-100 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Live Progress & Pipeline Stepper */}
        <div className="px-5 py-3.5 bg-[#0D131F] border-b border-[#1F2937] space-y-3">
          <div className="flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              {status === 'building' ? (
                <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0" />
              ) : status === 'success' ? (
                <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
              ) : (
                <span className="w-2 h-2 rounded-full bg-red-400 shrink-0" />
              )}
              <span className="text-slate-200 font-medium truncate">
                {currentStepLabel || (status === 'building' ? 'در حال اجرای پایپ‌لاین...' : 'پایان اجرا')}
              </span>
            </div>
            <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
              {displayPercent}%
            </span>
          </div>

          <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${
                status === 'success'
                  ? 'bg-emerald-500'
                  : status === 'failed'
                    ? 'bg-red-500'
                    : 'bg-gradient-to-l from-sky-400 to-amber-400'
              }`}
              style={{ width: `${displayPercent}%` }}
            />
          </div>

          <div className="grid grid-cols-5 gap-2">
            {PIPELINE_STEPS.map((step, idx) => {
              const isCompleted = status === 'success' || idx < activeStepIdx;
              const isCurrent = status === 'building' && idx === activeStepIdx;
              const isFailedHere = status === 'failed' && idx === activeStepIdx;
              return (
                <div
                  key={step.id}
                  className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] transition-colors ${
                    isCompleted
                      ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                      : isFailedHere
                        ? 'bg-red-500/10 border-red-500/30 text-red-300'
                        : isCurrent
                          ? 'bg-amber-500/10 border-amber-500/35 text-amber-200'
                          : 'bg-[#0B0F17] border-[#1F2937] text-slate-500'
                  }`}
                >
                  {isCompleted ? (
                    <Check className="w-3 h-3 shrink-0 text-emerald-400" />
                  ) : isFailedHere ? (
                    <X className="w-3 h-3 shrink-0 text-red-400" />
                  ) : isCurrent ? (
                    <Loader2 className="w-3 h-3 shrink-0 animate-spin text-amber-400" />
                  ) : (
                    <span className="w-2 h-2 rounded-full bg-slate-700 shrink-0" />
                  )}
                  <span className="truncate">{step.label}</span>
                </div>
              );
            })}
          </div>
        </div>

        {error && (
          <div className="px-5 py-2.5 bg-red-500/10 border-b border-red-500/20 text-xs text-red-400">
            {error}
          </div>
        )}
        <pre className="p-5 bg-[#0B0F17] text-xs font-mono text-slate-200 overflow-auto flex-1 whitespace-pre-wrap leading-relaxed">
          {logs || 'در انتظار خروجی پایپ‌لاین...'}
          <div ref={logEndRef} />
        </pre>
      </div>
    </div>
  );
}

interface ProjectsPageProps {
  projects: Project[];
  deployments: Deployment[];
  networks: PrivateNetwork[];
  isAdmin: boolean;
  openAddModalTrigger: number;
  onRefresh: () => void;
  onInspectDeployment: (deploymentId: string) => void;
}

export function ProjectsPage({
  projects,
  deployments,
  networks,
  isAdmin,
  openAddModalTrigger,
  onRefresh,
  onInspectDeployment,
}: ProjectsPageProps) {
  const envLoadRequestRef = useRef(0);
  const [timeoutMinutes, setTimeoutMinutes] = useState('');
  const [timeoutLoaded, setTimeoutLoaded] = useState(false);
  const [timeoutSaving, setTimeoutSaving] = useState(false);
  const [timeoutMessage, setTimeoutMessage] = useState('');
  const [timeoutError, setTimeoutError] = useState('');
  const loadDeploymentTimeout = useCallback(async () => {
    setTimeoutError('');
    try {
      const data = await apiFetch<{ timeoutMinutes: number }>('/api/settings/deployment');
      setTimeoutMinutes(String(data.timeoutMinutes));
      setTimeoutLoaded(true);
    } catch (err) {
      setTimeoutLoaded(false);
      setTimeoutError(err instanceof Error ? err.message : 'خطا در دریافت زمان پایپ‌لاین');
    }
  }, []);
  useEffect(() => { if (isAdmin) void loadDeploymentTimeout(); }, [isAdmin, loadDeploymentTimeout]);
  const saveDeploymentTimeout = async (e: FormEvent) => {
    e.preventDefault();
    setTimeoutSaving(true);
    setTimeoutMessage('');
    setTimeoutError('');
    try {
      const data = await apiFetch<{ timeoutMinutes: number }>('/api/settings/deployment', {
        method: 'PATCH', body: JSON.stringify({ timeoutMinutes: Number(timeoutMinutes) }),
      });
      setTimeoutMinutes(String(data.timeoutMinutes));
      setTimeoutMessage('تنظیمات ذخیره شد.');
    } catch (err) {
      setTimeoutError(err instanceof Error ? err.message : 'خطا در ذخیره زمان پایپ‌لاین');
    } finally { setTimeoutSaving(false); }
  };
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'running' | 'building' | 'error'>('all');
  const hasBuildingProject =
    projects.some((p) => p.status === 'building') ||
    deployments.some((d) => d.status === 'building');
  const liveNowMs = useLiveNow(hasBuildingProject);
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [deleteTargetProject, setDeleteTargetProject] = useState<Project | null>(null);
  const [deleteRemoveVolumes, setDeleteRemoveVolumes] = useState(false);
  const [deleteRemoveWorkspace, setDeleteRemoveWorkspace] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);
  const [actionError, setActionError] = useState('');
  const [deployingId, setDeployingId] = useState<string | null>(null);

  // GitHub App one-click integration state
  const [ghAppStatus, setGhAppStatus] = useState<GitHubAppStatus | null>(null);
  const [ghAppRepos, setGhAppRepos] = useState<GitHubAppRepo[]>([]);
  const [loadingGhRepos, setLoadingGhRepos] = useState(false);

  // Add project form state
  const [repoUrl, setRepoUrl] = useState('');
  const [githubToken, setGithubToken] = useState('');
  const [selectedInstallationId, setSelectedInstallationId] = useState(0);
  const [selectedRepoFullName, setSelectedRepoFullName] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspectResult, setInspectResult] = useState<GitHubInspectionResult | null>(null);
  const [inspectError, setInspectError] = useState('');

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [slugTouched, setSlugTouched] = useState(false);
  const [branch, setBranch] = useState('main');
  const [buildMode, setBuildMode] = useState<'dockerfile' | 'compose' | 'nodejs'>('dockerfile');
  const [nodeBuildCommand, setNodeBuildCommand] = useState('npm ci && npm run build');
  const [deployStrategy, setDeployStrategy] = useState<'local' | 'github_actions'>('local');
  const [ghcrImage, setGhcrImage] = useState('');
  const [actionsComposeFile, setActionsComposeFile] = useState('docker-compose.ghcr.yml');
  const [useGhcrMirror, setUseGhcrMirror] = useState(false);
  const [buildFilePath, setBuildFilePath] = useState('Dockerfile');
  const [composeWebService, setComposeWebService] = useState('');
  const [containerPort, setContainerPort] = useState(3000);
  const [domain, setDomain] = useState('');
  const [privateNetworkId, setPrivateNetworkId] = useState('');
  const [caddyEnabled, setCaddyEnabled] = useState(true);
  const [autoDeployWebhook, setAutoDeployWebhook] = useState(true);
  const [pollingIntervalSec, setPollingIntervalSec] = useState(0);
  const [addEnvRows, setAddEnvRows] = useState<EditableEnvRow[]>([]);
  const [addEnvRawText, setAddEnvRawText] = useState('');
  const [addEnvMode, setAddEnvMode] = useState<'list' | 'raw'>('list');
  const [addEnvShowAll, setAddEnvShowAll] = useState(true);
  const [addEnvNotice, setAddEnvNotice] = useState('');
  const [creating, setCreating] = useState(false);

  // Created webhook secret banner
  const [createdWebhookInfo, setCreatedWebhookInfo] = useState<{
    projectId: string;
    projectName: string;
    secret: string;
    usedGithubApp?: boolean;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Dedicated Project .env Quick Modal state
  const [envModalProject, setEnvModalProject] = useState<Project | null>(null);
  const [envModalRows, setEnvModalRows] = useState<EditableEnvRow[]>([]);
  const [envModalRawText, setEnvModalRawText] = useState('');
  const [envModalMode, setEnvModalMode] = useState<'list' | 'raw'>('list');
  const [envModalShowAll, setEnvModalShowAll] = useState(true);
  const [envModalLoading, setEnvModalLoading] = useState(false);
  const [envModalSaving, setEnvModalSaving] = useState(false);
  const [envModalWorkspaceExists, setEnvModalWorkspaceExists] = useState(false);
  const [envModalImporting, setEnvModalImporting] = useState<'workspace' | 'repo' | null>(null);
  const [envModalError, setEnvModalError] = useState('');
  const [envModalNotice, setEnvModalNotice] = useState('');

  // Edit project modal state
  const [editDomain, setEditDomain] = useState('');
  const [editPort, setEditPort] = useState(3000);
  const [editContainerCommand, setEditContainerCommand] = useState('[]');
  const [editNodeBuildCommand, setEditNodeBuildCommand] = useState('');
  const [editDockerRunArgs, setEditDockerRunArgs] = useState('[]');
  const [editComposeWebService, setEditComposeWebService] = useState('');
  const [editBranch, setEditBranch] = useState('main');
  const [editDeployStrategy, setEditDeployStrategy] = useState<'local' | 'github_actions'>('local');
  const [editGhcrImage, setEditGhcrImage] = useState('');
  const [editActionsComposeFile, setEditActionsComposeFile] = useState('');
  const [editUseGhcrMirror, setEditUseGhcrMirror] = useState(false);
  const [editGithubToken, setEditGithubToken] = useState('');
  const [editClearGithubToken, setEditClearGithubToken] = useState(false);
  const [editPrivateNetworkId, setEditPrivateNetworkId] = useState('');
  const [editPolling, setEditPolling] = useState(300);
  const [editWebhook, setEditWebhook] = useState(true);
  const [editCaddyEnabled, setEditCaddyEnabled] = useState(true);
  const [editExtraDirectives, setEditExtraDirectives] = useState('');
  const [editEnvRows, setEditEnvRows] = useState<EditableEnvRow[]>([]);
  const [editEnvMode, setEditEnvMode] = useState<'list' | 'raw'>('list');
  const [editEnvRawText, setEditEnvRawText] = useState('');
  const [editEnvShowAll, setEditEnvShowAll] = useState(true);
  const [editEnvWorkspaceExists, setEditEnvWorkspaceExists] = useState(false);
  const [editEnvImporting, setEditEnvImporting] = useState<'workspace' | 'repo' | null>(null);
  const [editEnvNotice, setEditEnvNotice] = useState('');
  const [editRotatedSecret, setEditRotatedSecret] = useState('');
  const [editError, setEditError] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [envPreviewLoading, setEnvPreviewLoading] = useState(false);
  const [envPreviewLoaded, setEnvPreviewLoaded] = useState(false);
  const [envPreviewError, setEnvPreviewError] = useState('');

  const loadGitHubAppRepos = useCallback(async () => {
    setLoadingGhRepos(true);
    try {
      const data = await apiFetch<{ repos: GitHubAppRepo[] }>('/api/github/app/repos');
      setGhAppRepos(data.repos ?? []);
    } catch {
      setGhAppRepos([]);
    } finally {
      setLoadingGhRepos(false);
    }
  }, []);

  const loadGitHubAppStatus = useCallback(async () => {
    try {
      const st = await apiFetch<GitHubAppStatus>('/api/github/app/status');
      setGhAppStatus(st);
      if (st.connected && st.installed) {
        void loadGitHubAppRepos();
      } else {
        setGhAppRepos([]);
      }
    } catch {
      setGhAppStatus(null);
    }
  }, [loadGitHubAppRepos]);

  useEffect(() => {
    void loadGitHubAppStatus();
  }, [loadGitHubAppStatus]);

  useEffect(() => {
    if (openAddModalTrigger > 0) {
      setShowAddModal(true);
    }
  }, [openAddModalTrigger]);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const inspectRepoWithParams = async (
    targetUrl: string,
    targetBranch?: string,
    installationId?: number,
    preserveNames = false,
  ) => {
    setInspecting(true);
    setInspectError('');
    setInspectResult(null);
    try {
      const res = await apiFetch<
        GitHubInspectionResult & { authSource?: string; installationId?: number }
      >('/api/github/inspect', {
        method: 'POST',
        body: JSON.stringify({
          repoUrl: targetUrl,
          branch: targetBranch?.trim() || undefined,
          githubToken: githubToken.trim() || undefined,
          installationId: installationId || selectedInstallationId || undefined,
        }),
      });
      setInspectResult(res);
      if (res.installationId && res.installationId > 0) {
        setSelectedInstallationId(res.installationId);
      }
      if (!preserveNames) {
        if (!nameTouched || !name.trim()) setName(res.repo);
        if (!slugTouched || !slug.trim()) {
          setSlug(toContainerSlug(res.repo));
        }
      }
      setBranch(res.defaultBranch);
      const detectedCompose = res.detectedBuildMode === 'compose';
      setBuildMode(detectedCompose ? 'compose' : 'dockerfile');
      setBuildFilePath(res.detectedBuildFile || 'Dockerfile');
      if (detectedCompose) {
        const suggested = pickComposeWebService(res.composeServices ?? []);
        setComposeWebService((prev) => suggested || (preserveNames ? prev : ''));
      } else {
        setComposeWebService('');
      }
      if (res.owner && res.repo) {
        setGhcrImage(`ghcr.io/${res.owner.toLowerCase()}/${res.repo.toLowerCase()}:latest`);
      }
      if (res.rootFiles.includes('docker-compose.ghcr.yml')) {
        setActionsComposeFile('docker-compose.ghcr.yml');
      }
      if (res.detectedPorts.length > 0) {
        setContainerPort(res.detectedPorts[0]);
      }
      if (res.envEntries && res.envEntries.length > 0) {
        const loaded = toEditableEnvRows(res.envEntries);
        setAddEnvRows(loaded);
        setAddEnvRawText(serializeEnvRows(loaded));
        setAddEnvNotice(
          `${res.envEntries.length} متغیر از فایل ${res.envFileName || '.env'} مخزن خوانده شد.`,
        );
      } else if (res.envExampleKeys.length > 0) {
        const loaded = toEditableEnvRows(res.envExampleKeys.map((k) => ({ key: k, value: '' })));
        setAddEnvRows(loaded);
        setAddEnvRawText(serializeEnvRows(loaded));
      }
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : 'خطا در بررسی مخزن گیتهاب');
    } finally {
      setInspecting(false);
    }
  };

  const handleInspectRepo = async () => {
    await inspectRepoWithParams(repoUrl, branch, selectedInstallationId);
  };

  const handleSelectAppRepo = (repo: GitHubAppRepo) => {
    setSelectedRepoFullName(repo.fullName);
    setSelectedInstallationId(repo.installationId);
    setRepoUrl(repo.htmlUrl || `https://github.com/${repo.fullName}`);
    setBranch(repo.defaultBranch || 'main');
    setName(repo.name);
    setSlug(toContainerSlug(repo.name));
    setNameTouched(false);
    setSlugTouched(false);
    setGhcrImage(`ghcr.io/${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}:latest`);
    void inspectRepoWithParams(
      repo.htmlUrl || `https://github.com/${repo.fullName}`,
      repo.defaultBranch,
      repo.installationId,
      true,
    );
  };

  const resetAddForm = () => {
    setRepoUrl('');
    setGithubToken('');
    setSelectedInstallationId(0);
    setSelectedRepoFullName('');
    setInspectResult(null);
    setInspectError('');
    setName('');
    setSlug('');
    setNameTouched(false);
    setSlugTouched(false);
    setBranch('main');
    setBuildMode('dockerfile');
    setComposeWebService('');
    setDeployStrategy('local');
    setGhcrImage('');
    setActionsComposeFile('docker-compose.ghcr.yml');
    setUseGhcrMirror(false);
    setBuildFilePath('Dockerfile');
    setContainerPort(3000);
    setDomain('');
    setPrivateNetworkId('');
    setCaddyEnabled(true);
    setAutoDeployWebhook(true);
    setPollingIntervalSec(300);
    setAddEnvRows([]);
    setAddEnvRawText('');
    setAddEnvMode('list');
    setAddEnvShowAll(true);
    setAddEnvNotice('');
  };

  const handleSwitchAddEnvMode = (nextMode: 'list' | 'raw') => {
    if (nextMode === addEnvMode) return;
    if (nextMode === 'raw') {
      setAddEnvRawText(serializeEnvRows(addEnvRows));
    } else {
      setAddEnvRows(toEditableEnvRows(parseEnvText(addEnvRawText)));
    }
    setAddEnvMode(nextMode);
  };

  const handleImportAddEnvEntries = (
    incoming: EnvEntryRow[],
    mode: EnvImportMode,
    sourceLabel: string,
  ) => {
    if (incoming.length === 0) {
      setAddEnvNotice(`هیچ متغیر معتبری در ${sourceLabel} پیدا نشد.`);
      return;
    }
    const nextRows =
      mode === 'replace'
        ? toEditableEnvRows(incoming)
        : mergeEditableEnvRows(
            addEnvMode === 'raw' ? toEditableEnvRows(parseEnvText(addEnvRawText)) : addEnvRows,
            incoming,
          );
    setAddEnvRows(nextRows);
    setAddEnvRawText(serializeEnvRows(nextRows));
    setAddEnvNotice(
      mode === 'replace'
        ? `کل متغیرها با ${incoming.length} متغیر از ${sourceLabel} جایگزین شد.`
        : `${incoming.length} متغیر از ${sourceLabel} با لیست فعلی ادغام شد.`,
    );
  };

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault();
    setInspectError('');
    if (buildMode === 'compose' && !composeWebService.trim()) {
      setInspectError(
        'برای پروژه Compose، «نام سرویس وب در Compose» (تنظیمات پروژه، فقط ادمین) الزامی است؛ مثلاً web یا api.',
      );
      return;
    }
    setCreating(true);
    try {
      const effectiveRows = addEnvMode === 'raw' ? parseEnvText(addEnvRawText) : addEnvRows;
      const envVars = rowsToEnvRecord(effectiveRows);

      const usedGithubApp = Boolean(selectedInstallationId > 0 && !githubToken.trim());
      const res = await apiFetch<{
        project: Project;
        generatedWebhookSecret: string;
        caddyWarning?: string;
      }>(
        '/api/projects',
        {
          method: 'POST',
          body: JSON.stringify({
            name,
            slug,
            repoUrl,
            branch,
            buildMode,
            ...(buildMode === 'nodejs' ? { nodeBuildCommand } : {}),
            deployStrategy,
            ghcrImage,
            actionsComposeFile,
            useGhcrMirror,
            buildFilePath,
            ...(buildMode === 'compose' ? { composeWebService } : {}),
            containerPort,
            domain,
            privateNetworkId: privateNetworkId || null,
            caddyEnabled,
            autoDeployWebhook,
            pollingIntervalSec,
            githubToken,
            githubInstallationId: selectedInstallationId || 0,
            envVars,
            lastCommitSha: inspectResult?.latestCommit?.sha ?? '',
            lastCommitMsg: inspectResult?.latestCommit?.message ?? '',
          }),
        },
      );

      setShowAddModal(false);
      resetAddForm();
      if (res.caddyWarning) {
        setActionError(`پروژه ثبت شد اما هشدار Caddy رخ داد: ${res.caddyWarning}`);
      }
      setCreatedWebhookInfo({
        projectId: res.project.id,
        projectName: res.project.name,
        secret: res.generatedWebhookSecret,
        usedGithubApp,
      });
      onRefresh();
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : 'خطا در ثبت پروژه');
    } finally {
      setCreating(false);
    }
  };

  const handleDeploy = async (projectId: string) => {
    setDeployingId(projectId);
    setActionError('');
    try {
      const dep = await apiFetch<Deployment>(`/api/projects/${encodeURIComponent(projectId)}/deploy`, {
        method: 'POST',
      });
      onRefresh();
      onInspectDeployment(dep.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'خطا در شروع دیپلوی');
    } finally {
      setDeployingId(null);
    }
  };

  const openDeleteModal = (project: Project) => {
    setDeleteTargetProject(project);
    setDeleteRemoveVolumes(false);
    setDeleteRemoveWorkspace(false);
    setActionError('');
  };

  const handleDeleteProject = async () => {
    if (!deleteTargetProject) return;
    setDeletingProject(true);
    setActionError('');
    try {
      const params = new URLSearchParams();
      if (deleteRemoveVolumes) params.set('removeVolumes', '1');
      if (deleteRemoveWorkspace) params.set('removeWorkspace', '1');
      const qs = params.size ? `?${params}` : '';
      await apiFetch(`/api/projects/${encodeURIComponent(deleteTargetProject.id)}${qs}`, {
        method: 'DELETE',
      });
      setDeleteTargetProject(null);
      setDeleteRemoveVolumes(false);
      setDeleteRemoveWorkspace(false);
      onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'حذف پروژه ناموفق بود');
    } finally {
      setDeletingProject(false);
    }
  };

  const fetchProjectEnv = async (
    projectId: string,
    source: 'saved' | 'workspace' | 'repo' = 'saved',
  ) => {
    const query = source === 'saved' ? '' : `?source=${encodeURIComponent(source)}`;
    return apiFetch<{
      projectId: string;
      slug: string;
      source?: string;
      fileName?: string | null;
      workspaceEnvExists?: boolean;
      count: number;
      entries: Array<{ key: string; value: string }>;
      rawEnvText: string;
    }>(`/api/projects/${encodeURIComponent(projectId)}/env${query}`);
  };

  const openProjectEnvModal = async (p: Project) => {
    setEnvModalProject(p);
    setEnvModalRows([]);
    setEnvModalRawText('');
    setEnvModalMode('list');
    setEnvModalShowAll(true);
    setEnvModalWorkspaceExists(false);
    setEnvModalImporting(null);
    setEnvModalError('');
    setEnvModalNotice('');
    setEnvModalLoading(true);
    try {
      const res = await fetchProjectEnv(p.id, 'saved');
      const loadedRows = toEditableEnvRows(res.entries ?? []);
      setEnvModalRows(loadedRows);
      setEnvModalRawText(res.rawEnvText ?? serializeEnvRows(loadedRows));
      setEnvModalWorkspaceExists(Boolean(res.workspaceEnvExists));
    } catch (err) {
      setEnvModalError(err instanceof Error ? err.message : 'خطا در خواندن متغیرهای محیطی پروژه');
    } finally {
      setEnvModalLoading(false);
    }
  };

  const handleSwitchEnvModalMode = (nextMode: 'list' | 'raw') => {
    if (nextMode === envModalMode) return;
    if (nextMode === 'raw') {
      setEnvModalRawText(serializeEnvRows(envModalRows));
    } else {
      setEnvModalRows(toEditableEnvRows(parseEnvText(envModalRawText)));
    }
    setEnvModalMode(nextMode);
  };

  const handleImportEnvModalEntries = (
    incoming: EnvEntryRow[],
    mode: EnvImportMode,
    sourceLabel: string,
  ) => {
    setEnvModalError('');
    if (incoming.length === 0) {
      setEnvModalNotice(`هیچ متغیر معتبری در ${sourceLabel} پیدا نشد.`);
      return;
    }
    const nextRows =
      mode === 'replace'
        ? toEditableEnvRows(incoming)
        : mergeEditableEnvRows(
            envModalMode === 'raw' ? toEditableEnvRows(parseEnvText(envModalRawText)) : envModalRows,
            incoming,
          );
    setEnvModalRows(nextRows);
    setEnvModalRawText(serializeEnvRows(nextRows));
    setEnvModalNotice(
      mode === 'replace'
        ? `کل متغیرها با ${incoming.length} متغیر از ${sourceLabel} جایگزین شد. برای ثبت نهایی دکمه ذخیره را بزنید.`
        : `${incoming.length} متغیر از ${sourceLabel} ادغام شد. برای ثبت نهایی دکمه ذخیره را بزنید.`,
    );
  };

  const handleImportEnvModalFromSource = async (
    source: 'workspace' | 'repo',
    mode: EnvImportMode,
  ) => {
    if (!envModalProject) return;
    setEnvModalImporting(source);
    setEnvModalError('');
    setEnvModalNotice('');
    try {
      const res = await fetchProjectEnv(envModalProject.id, source);
      const label =
        source === 'workspace'
          ? 'فایل .env سرور'
          : `فایل ${res.fileName || '.env'} مخزن گیتهاب`;
      handleImportEnvModalEntries(res.entries ?? [], mode, label);
    } catch (err) {
      setEnvModalError(err instanceof Error ? err.message : 'خواندن فایل .env ناموفق بود');
    } finally {
      setEnvModalImporting(null);
    }
  };

  const handleSaveProjectEnvModal = async (redeploy: boolean) => {
    if (!envModalProject) return;
    setEnvModalSaving(true);
    setEnvModalError('');
    try {
      const effectiveRows =
        envModalMode === 'raw' ? parseEnvText(envModalRawText) : envModalRows;
      const envVars = rowsToEnvRecord(effectiveRows);
      const res = await apiFetch<{
        project: Project;
        count: number;
        redeployed: boolean;
        deployment?: Deployment;
      }>(`/api/projects/${encodeURIComponent(envModalProject.id)}/env`, {
        method: 'PATCH',
        body: JSON.stringify({ envVars, replaceEnvVars: true, redeploy }),
      });
      setEnvModalProject(null);
      onRefresh();
      if (redeploy && res.deployment?.id) {
        onInspectDeployment(res.deployment.id);
      }
    } catch (err) {
      setEnvModalError(err instanceof Error ? err.message : 'ذخیره متغیرهای پروژه ناموفق بود');
    } finally {
      setEnvModalSaving(false);
    }
  };

  const loadEditEnvVars = async (projectId: string) => {
    const requestId = ++envLoadRequestRef.current;
    setEnvPreviewLoading(true);
    setEnvPreviewError('');
    try {
      const res = await fetchProjectEnv(projectId, 'saved');
      if (envLoadRequestRef.current !== requestId) return;
      const loadedRows = toEditableEnvRows(res.entries ?? []);
      setEditEnvRows(loadedRows);
      setEditEnvRawText(res.rawEnvText ?? serializeEnvRows(loadedRows));
      setEditEnvWorkspaceExists(Boolean(res.workspaceEnvExists));
      setEnvPreviewLoaded(true);
    } catch (err) {
      if (envLoadRequestRef.current !== requestId) return;
      setEnvPreviewError(err instanceof Error ? err.message : 'خطا در دریافت متغیرهای محیطی');
    } finally {
      if (envLoadRequestRef.current === requestId) {
        setEnvPreviewLoading(false);
      }
    }
  };

  const openEditModal = (p: Project) => {
    setEditingProject(p);
    setEditDomain(p.domain);
    setEditPort(p.containerPort);
    setEditContainerCommand(JSON.stringify(p.containerCommand ?? []));
    setEditNodeBuildCommand(p.nodeBuildCommand || 'npm ci && npm run build');
    setEditDockerRunArgs(JSON.stringify(p.dockerRunArgs ?? []));
    setEditComposeWebService(p.composeWebService || '');
    setEditBranch(p.branch);
    setEditDeployStrategy(p.deployStrategy === 'github_actions' ? 'github_actions' : 'local');
    setEditGhcrImage(p.ghcrImage || '');
    setEditActionsComposeFile(p.actionsComposeFile || '');
    setEditUseGhcrMirror(Boolean(p.useGhcrMirror));
    setEditGithubToken('');
    setEditClearGithubToken(false);
    setEditPrivateNetworkId(p.privateNetworkId ?? '');
    setEditPolling(p.pollingIntervalSec);
    setEditWebhook(p.autoDeployWebhook);
    setEditCaddyEnabled(p.caddyEnabled);
    setEditExtraDirectives(p.caddyExtraDirectives);
    setEditEnvRows([]);
    setEditEnvRawText('');
    setEditEnvMode('list');
    setEditEnvShowAll(true);
    setEditEnvWorkspaceExists(false);
    setEditEnvImporting(null);
    setEditEnvNotice('');
    setEditRotatedSecret('');
    setEditError('');
    setEnvPreviewLoaded(false);
    setEnvPreviewError('');
    void loadEditEnvVars(p.id);
  };

  const handleSwitchEditEnvMode = (nextMode: 'list' | 'raw') => {
    if (nextMode === editEnvMode) return;
    if (nextMode === 'raw') {
      setEditEnvRawText(serializeEnvRows(editEnvRows));
    } else {
      setEditEnvRows(toEditableEnvRows(parseEnvText(editEnvRawText)));
    }
    setEditEnvMode(nextMode);
  };

  const applyImportedEditEnvEntries = (
    incoming: EnvEntryRow[],
    mode: EnvImportMode,
    sourceLabel: string,
  ) => {
    setEnvPreviewError('');
    if (incoming.length === 0) {
      setEditEnvNotice(`هیچ متغیر معتبری در ${sourceLabel} پیدا نشد.`);
      return;
    }
    const nextRows =
      mode === 'replace'
        ? toEditableEnvRows(incoming)
        : mergeEditableEnvRows(
            editEnvMode === 'raw' ? toEditableEnvRows(parseEnvText(editEnvRawText)) : editEnvRows,
            incoming,
          );
    setEditEnvRows(nextRows);
    setEditEnvRawText(serializeEnvRows(nextRows));
    setEnvPreviewLoaded(true);
    setEditEnvNotice(
      mode === 'replace'
        ? `کل متغیرها با ${incoming.length} متغیر از ${sourceLabel} جایگزین شد (برای ثبت نهایی «ذخیره» را بزنید).`
        : `${incoming.length} متغیر از ${sourceLabel} ادغام شد (برای ثبت نهایی «ذخیره» را بزنید).`,
    );
  };

  const handleImportEditEnvFromSource = async (
    source: 'workspace' | 'repo',
    mode: EnvImportMode,
  ) => {
    if (!editingProject) return;
    setEditEnvImporting(source);
    setEnvPreviewError('');
    setEditEnvNotice('');
    try {
      const res = await fetchProjectEnv(editingProject.id, source);
      const label =
        source === 'workspace'
          ? 'فایل .env فضای کاری سرور'
          : `فایل ${res.fileName || '.env'} مخزن گیتهاب`;
      applyImportedEditEnvEntries(res.entries ?? [], mode, label);
    } catch (err) {
      setEnvPreviewError(err instanceof Error ? err.message : 'خواندن فایل .env ناموفق بود');
    } finally {
      setEditEnvImporting(null);
    }
  };

  const handleSaveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingProject) return;
    setEditError('');
    setActionError('');
    if (isAdmin && editingProject.buildMode === 'compose' && !editComposeWebService.trim()) {
      setEditError(
        'نام سرویس وب Compose الزامی است (تنظیمات پروژه ← نام سرویس وب در Compose، فقط ادمین). برای پروژه چندسرویسی نام سرویس عمومی مثل web یا api را وارد کنید.',
      );
      return;
    }
    setSavingEdit(true);
    try {
      const effectiveRows: EnvEntryRow[] =
        editEnvMode === 'raw' ? parseEnvText(editEnvRawText) : editEnvRows;
      const finalEnvVars = rowsToEnvRecord(effectiveRows);

      const updated = await apiFetch<Project & { caddyWarning?: string }>(
        `/api/projects/${encodeURIComponent(editingProject.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            domain: editDomain,
            containerPort: editPort,
            containerCommand: JSON.parse(editContainerCommand),
            ...(isAdmin && editingProject.buildMode === 'nodejs' ? { nodeBuildCommand: editNodeBuildCommand } : {}),
            ...(isAdmin && editingProject.buildMode === 'compose' ? { composeWebService: editComposeWebService } : {}),
            ...(isAdmin ? { dockerRunArgs: JSON.parse(editDockerRunArgs) } : {}),
            branch: editBranch,
            deployStrategy: editDeployStrategy,
            ghcrImage: editGhcrImage,
            actionsComposeFile: editActionsComposeFile,
            useGhcrMirror: editUseGhcrMirror,
            ...(editClearGithubToken ? { clearGithubToken: true } : editGithubToken.trim() ? { githubToken: editGithubToken.trim() } : {}),
            privateNetworkId: editPrivateNetworkId || null,
            pollingIntervalSec: editPolling,
            autoDeployWebhook: editWebhook,
            caddyEnabled: editCaddyEnabled,
            ...(isAdmin ? { caddyExtraDirectives: editExtraDirectives } : {}),
            ...(envPreviewLoaded ? { envVars: finalEnvVars, replaceEnvVars: true } : {}),
          }),
        },
      );
      if (updated.caddyWarning) {
        setActionError(`تنظیمات پروژه ذخیره شد اما هشدار Caddy رخ داد: ${updated.caddyWarning}`);
      }
      setEditingProject(null);
      onRefresh();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'خطا در ذخیره تغییرات');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleRotateSecret = async () => {
    if (!editingProject) return;
    setEditError('');
    try {
      const res = await apiFetch<{ webhookSecret: string }>(
        `/api/projects/${encodeURIComponent(editingProject.id)}/rotate-webhook`,
        { method: 'POST' },
      );
      setEditRotatedSecret(res.webhookSecret);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'خطا در تولید کلید جدید');
    }
  };

  const filtered = projects.filter((p) => {
    const q = search.trim().toLowerCase();
    const matchSearch =
      !q ||
      p.name.toLowerCase().includes(q) ||
      p.slug.toLowerCase().includes(q) ||
      p.repoUrl.toLowerCase().includes(q) ||
      p.domain.toLowerCase().includes(q);
    const matchStatus = statusFilter === 'all' || p.status === statusFilter;
    return matchSearch && matchStatus;
  });

  const webhookOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <div className="space-y-6">
      {isAdmin && (
        <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-5 space-y-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">مهلت دستورات دیپلوی</h3>
            <p className="text-xs text-slate-400 mt-1">برای هر دستور جداگانه اعمال می‌شود؛ عدد ۰ محدودیت را غیرفعال می‌کند. تغییر روی دستورهای بعدی اعمال می‌شود، نه دستور در حال اجرا.</p>
          </div>
          {timeoutLoaded ? (
            <form onSubmit={saveDeploymentTimeout} className="flex flex-wrap items-end gap-3">
              <label className="text-xs text-slate-300">زمان (دقیقه)
                <input type="number" min="0" max="1440" step="1" required dir="ltr" value={timeoutMinutes}
                  onChange={(e) => setTimeoutMinutes(e.target.value)}
                  className="block w-28 mt-1 bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100" />
              </label>
              <button type="submit" disabled={timeoutSaving} className="bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs rounded-lg px-4 py-2.5 cursor-pointer">
                {timeoutSaving ? 'در حال ذخیره...' : 'ذخیره'}
              </button>
            </form>
          ) : timeoutError ? (
            <button type="button" onClick={() => void loadDeploymentTimeout()} className="text-xs text-sky-400 cursor-pointer">تلاش مجدد</button>
          ) : <p className="text-xs text-slate-400">در حال دریافت تنظیمات...</p>}
          {timeoutMessage && <p role="status" className="text-xs text-emerald-400">{timeoutMessage}</p>}
          {timeoutError && <p role="alert" className="text-xs text-red-400">{timeoutError}</p>}
        </section>
      )}

      <GitHubAppPanel
        isAdmin={isAdmin}
        status={ghAppStatus}
        repos={ghAppRepos}
        loadingRepos={loadingGhRepos}
        onStatusChanged={() => {
          void loadGitHubAppStatus();
        }}
        onQuickAddProject={() => setShowAddModal(true)}
      />

      {createdWebhookInfo && (
        <div
          className={`bg-[#111827] border rounded-xl p-5 space-y-3 ${
            createdWebhookInfo.usedGithubApp ? 'border-emerald-500/40' : 'border-sky-500/40'
          }`}
        >
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-100">
              {createdWebhookInfo.usedGithubApp
                ? `پروژه «${createdWebhookInfo.projectName}» از طریق GitHub App متصل شد`
                : `تنظیمات GitHub Webhook برای «${createdWebhookInfo.projectName}»`}
            </h3>
            <button
              type="button"
              onClick={() => setCreatedWebhookInfo(null)}
              className="text-slate-400 hover:text-slate-100 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed">
            {createdWebhookInfo.usedGithubApp
              ? 'وب‌هوک خودکار GitHub App (برای Push و اتمام GitHub Actions) از قبل برای این مخزن فعال است و نیازی به تنظیم دستی در گیتهاب ندارید. مقادیر زیر فقط در صورت نیاز به تریگر سفارشی در Workflow ذخیره شده‌اند:'
              : 'برای دیپلوی آنی پس از هر Push، مقادیر زیر را در بخش Settings ← Webhooks مخزن گیتهاب وارد کنید (Content type: application/json):'}
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div className="bg-[#0B0F17] border border-[#1F2937] rounded-lg p-3 flex items-center justify-between gap-2">
              <div className="truncate font-mono text-sky-400">
                {webhookOrigin}/api/webhooks/github/{createdWebhookInfo.projectId}
              </div>
              <button
                type="button"
                onClick={() =>
                  copyText(
                    'wh-url',
                    `${webhookOrigin}/api/webhooks/github/${createdWebhookInfo.projectId}`,
                  )
                }
                className="text-slate-400 hover:text-slate-100 shrink-0 cursor-pointer"
              >
                {copiedKey === 'wh-url' ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
              </button>
            </div>
            <div className="bg-[#0B0F17] border border-[#1F2937] rounded-lg p-3 flex items-center justify-between gap-2">
              <div className="truncate font-mono text-emerald-400">
                Secret: {createdWebhookInfo.secret}
              </div>
              <button
                type="button"
                onClick={() => copyText('wh-sec', createdWebhookInfo.secret)}
                className="text-slate-400 hover:text-slate-100 shrink-0 cursor-pointer"
              >
                {copiedKey === 'wh-sec' ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      )}

      {actionError && (
        <div className="bg-red-500/10 border border-red-500/20 rounded-xl px-4 py-3 text-xs text-red-400">
          {actionError}
        </div>
      )}

      {/* Filter & Toolbar */}
      <div className="bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden">
        <div className="p-4 border-b border-[#1F2937] flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-3 flex-1 flex-wrap">
            <div className="relative flex-1 min-w-[200px] max-w-xs">
              <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="جستجو نام، دامنه یا مخزن..."
                className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg pr-9 pl-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div className="flex items-center gap-1 p-1 bg-[#0B0F17] border border-[#1F2937] rounded-lg">
              {(
                [
                  { id: 'all', label: 'همه' },
                  { id: 'running', label: 'فعال' },
                  { id: 'building', label: 'در حال ساخت' },
                  { id: 'error', label: 'خطا' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    statusFilter === tab.id
                      ? 'bg-[#1F2937] text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="px-4 py-2 text-xs font-semibold bg-sky-500 hover:bg-sky-400 text-slate-950 rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap self-start"
          >
            <Plus className="w-4 h-4" />
            اتصال مخزن جدید
          </button>
        </div>

        {filtered.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm text-slate-400">
              {projects.length === 0
                ? 'هنوز هیچ مخزن گیتهابی متصل نشده است.'
                : 'پروژه‌ای مطابق فیلتر جستجو پیدا نشد.'}
            </p>
            {projects.length === 0 && (
              <button
                type="button"
                onClick={() => setShowAddModal(true)}
                className="px-4 py-2 text-xs font-semibold bg-sky-500 hover:bg-sky-400 text-slate-950 rounded-lg cursor-pointer"
              >
                افزودن اولین پروژه گیتهاب
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-[#1F2937]">
            {filtered.map((p) => {
              const latestDep = deployments.find((d) => d.project_id === p.id);
              const isProjectBuilding = p.status === 'building' || latestDep?.status === 'building';
              const activeDepElapsedSec = latestDep
                ? getElapsedSeconds(
                    latestDep.started_at,
                    isProjectBuilding ? null : latestDep.finished_at,
                    liveNowMs,
                  )
                : 0;
              const activePercent = Math.max(5, Math.min(99, latestDep?.progress_percent ?? 10));
              const activeLastLine = latestDep
                ? extractLastLogLine(latestDep.logs, latestDep.last_log_line)
                : '';
              const statusText =
                isProjectBuilding
                  ? 'در حال بیلد'
                  : p.status === 'running'
                    ? 'در حال اجرا'
                    : p.status === 'error'
                      ? 'خطای دیپلوی'
                      : 'آماده اولین دیپلوی';
              const statusClass =
                isProjectBuilding
                  ? 'text-amber-400'
                  : p.status === 'running'
                    ? 'text-emerald-400'
                    : p.status === 'error'
                      ? 'text-red-400'
                      : 'text-slate-400';

              return (
                <div
                  key={p.id}
                  className="p-5 hover:bg-slate-800/20 transition-colors space-y-3"
                >
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center gap-3 flex-wrap">
                      <h3 className="text-sm font-semibold text-slate-100">{p.name}</h3>
                      <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${statusClass}`}>
                        {isProjectBuilding && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        {statusText}
                      </span>
                      {isProjectBuilding && latestDep && (
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-amber-500/10 text-amber-300 border border-amber-500/30">
                          <Clock className="w-3 h-3" />
                          <span>{formatElapsedClock(activeDepElapsedSec)}</span>
                          <span className="font-sans">({formatElapsedPersian(activeDepElapsedSec)})</span>
                        </span>
                      )}
                      <span
                        className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                          p.deployStrategy === 'github_actions'
                            ? 'bg-violet-500/10 text-violet-300 border-violet-500/30'
                            : 'bg-sky-500/10 text-sky-300 border-sky-500/25'
                        }`}
                      >
                        {p.deployStrategy === 'github_actions' ? 'GitHub Actions · GHCR' : 'VPS BuildKit'}
                      </span>
                    </div>

                    <div className="text-xs text-slate-400 flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-slate-300">{p.repoUrl.replace('https://github.com/', '')}</span>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1 font-mono">
                        <GitBranch className="w-3 h-3" />
                        {p.branch}
                      </span>
                      <span>·</span>
                      <span className="font-mono">{p.buildMode === 'compose' ? p.buildFilePath : p.buildMode === 'nodejs' ? `Node.js:${p.containerPort}` : `Dockerfile:${p.containerPort}`}</span>
                      {p.domain && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-1 font-mono text-sky-400">
                            <Globe className="w-3 h-3" />
                            {p.domain}
                          </span>
                        </>
                      )}
                    </div>

                    <div className="text-[11px] text-slate-500 flex items-center gap-2 flex-wrap">
                      <span>
                        اتوماسیون:{' '}
                        {[
                          p.autoDeployWebhook ? 'Webhook' : null,
                          p.pollingIntervalSec > 0 ? `Polling هر ${p.pollingIntervalSec}s` : null,
                        ]
                          .filter(Boolean)
                          .join(' + ') || 'فقط دستی'}
                      </span>
                      {p.lastCommitSha && (
                        <>
                          <span>·</span>
                          <span className="font-mono tabular-nums">
                            آخرین کامیت: {p.lastCommitSha.slice(0, 7)}
                          </span>
                        </>
                      )}
                      {p.envKeys.length > 0 && (
                        <>
                          <span>·</span>
                          <button
                            type="button"
                            onClick={() => void openProjectEnvModal(p)}
                            title="مشاهده، ویرایش یا جایگزینی فایل .env"
                            className="tabular-nums text-sky-300 hover:text-sky-200 underline-offset-4 hover:underline cursor-pointer"
                          >
                            {p.envKeys.length} متغیر Env
                          </button>
                        </>
                      )}
                      {p.networks && p.networks.length > 0 && (
                        <>
                          <span>·</span>
                          <span className="text-sky-400">
                            شبکه خصوصی: {p.networks.map((n) => n.name).join('، ')}
                          </span>
                        </>
                      )}
                      {!isProjectBuilding && latestDep?.finished_at && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-1 tabular-nums text-slate-400">
                            <Clock className="w-3 h-3" />
                            مدت آخرین دیپلوی: {formatElapsedPersian(activeDepElapsedSec)}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    <button
                      type="button"
                      disabled={deployingId === p.id || p.status === 'building'}
                      onClick={() => handleDeploy(p.id)}
                      className="px-3.5 py-2 text-xs font-semibold bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-slate-950 rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    >
                      <Play className="w-3.5 h-3.5" />
                      {deployingId === p.id ? 'در حال شروع...' : 'دیپلوی دستی'}
                    </button>

                    <button
                      type="button"
                      onClick={() => void openProjectEnvModal(p)}
                      title="مشاهده، ویرایش، خروجی گرفتن و آپلود فایل .env"
                      className="px-3 py-2 text-xs font-medium text-emerald-300 bg-[#0B0F17] border border-[#1F2937] hover:border-emerald-500/50 rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    >
                      <FileText className="w-3.5 h-3.5" />
                      .env ({p.envKeys.length})
                    </button>

                    {latestDep && (
                      <button
                        type="button"
                        onClick={() => onInspectDeployment(latestDep.id)}
                        className="px-3 py-2 text-xs font-medium text-slate-200 bg-[#0B0F17] border border-[#1F2937] hover:border-slate-600 rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                      >
                        <Terminal className="w-3.5 h-3.5" />
                        لاگ بیلد
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => openEditModal(p)}
                      className="px-3 py-2 text-xs font-medium text-slate-200 bg-[#0B0F17] border border-[#1F2937] hover:border-slate-600 rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    >
                      <Settings className="w-3.5 h-3.5" />
                      تنظیمات و Webhook
                    </button>

                    <button
                      type="button"
                      onClick={() => openDeleteModal(p)}
                      title="حذف پروژه"
                      className="p-2 text-red-400 bg-[#0B0F17] border border-[#1F2937] hover:border-red-500/40 rounded-lg cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                {isProjectBuilding && latestDep && (
                  <div className="bg-[#0B0F17] border border-amber-500/25 rounded-lg p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-3 flex-wrap text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0" />
                        <span className="text-slate-200 font-medium truncate">
                          {latestDep.current_step_label || 'در حال اجرای پایپ‌لاین دیپلوی...'}
                        </span>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span className="text-[11px] font-mono tabular-nums text-amber-300">
                          {activePercent}% · {formatElapsedPersian(activeDepElapsedSec)} گذشته
                        </span>
                        <button
                          type="button"
                          onClick={() => onInspectDeployment(latestDep.id)}
                          className="text-[11px] text-sky-400 hover:text-sky-300 font-medium cursor-pointer"
                        >
                          مشاهده زنده
                        </button>
                      </div>
                    </div>
                    <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-l from-sky-400 to-amber-400 rounded-full transition-all duration-500"
                        style={{ width: `${activePercent}%` }}
                      />
                    </div>
                    {activeLastLine && (
                      <div className="text-[11px] font-mono text-slate-400 truncate" dir="ltr">
                        {activeLastLine}
                      </div>
                    )}
                  </div>
                )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Add Project Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 border-b border-[#1F2937] flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-100">اتصال مخزن گیتهاب به CI/CD</h2>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateProject} className="p-6 overflow-y-auto space-y-5 text-xs">
              {/* Step 1: Repo Inspection */}
              <div className="space-y-3">
                {ghAppStatus?.connected && ghAppStatus.installed && (
                  <GitHubRepoPicker
                    repos={ghAppRepos}
                    loading={loadingGhRepos}
                    selectedFullName={selectedRepoFullName}
                    onSelect={handleSelectAppRepo}
                    onRefresh={() => {
                      void loadGitHubAppRepos();
                    }}
                  />
                )}

                <label className="block font-medium text-slate-200">
                  ۱. آدرس مخزن گیتهاب و بررسی خودکار Dockerfile / Compose
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    required
                    value={repoUrl}
                    onChange={(e) => {
                      const nextUrl = e.target.value;
                      setRepoUrl(nextUrl);
                      setSelectedRepoFullName('');
                      const derived = extractRepoNameFromUrl(nextUrl);
                      if (derived) {
                        if (!nameTouched) setName(derived);
                        if (!slugTouched) setSlug(toContainerSlug(derived));
                      }
                    }}
                    placeholder="https://github.com/username/my-app"
                    className="flex-1 bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3.5 py-2.5 text-slate-100 font-mono focus:outline-none focus:border-sky-500"
                  />
                  <button
                    type="button"
                    disabled={inspecting || !repoUrl.trim()}
                    onClick={handleInspectRepo}
                    className="px-4 py-2.5 bg-[#1F2937] hover:bg-slate-700 disabled:opacity-50 text-slate-100 font-medium rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${inspecting ? 'animate-spin' : ''}`} />
                    {inspecting ? 'در حال بررسی...' : 'بررسی مخزن'}
                  </button>
                </div>

                {selectedInstallationId > 0 && !githubToken.trim() ? (
                  <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-3 py-2 text-emerald-300">
                    احراز هویت خصوصی، دسترسی GHCR و وب‌هوک خودکار توسط GitHub App مدیریت می‌شود (نیازی به PAT نیست).
                  </div>
                ) : (
                  <input
                    type="password"
                    value={githubToken}
                    onChange={(e) => setGithubToken(e.target.value)}
                    placeholder={
                      ghAppStatus?.installed
                        ? 'اختیاری: PAT دستی (در حالت عادی توسط GitHub App خودکار انجام می‌شود)'
                        : 'اختیاری: GitHub Personal Access Token (برای مخازن Private)'
                    }
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3.5 py-2 text-slate-100 font-mono focus:outline-none focus:border-sky-500"
                  />
                )}

                {inspectError && (
                  <div className="text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
                    {inspectError}
                  </div>
                )}

                {inspectResult && (
                  <div className="bg-[#0B0F17] border border-emerald-500/30 rounded-lg p-3.5 space-y-1.5">
                    <div className="font-semibold text-emerald-400">
                      مخزن شناسایی شد: {inspectResult.owner}/{inspectResult.repo}
                    </div>
                    <div className="text-slate-300 flex flex-wrap gap-3 font-mono">
                      <span>نوع ساخت: {inspectResult.detectedBuildMode}</span>
                      <span>·</span>
                      <span>فایل: {inspectResult.detectedBuildFile}</span>
                      <span>·</span>
                      <span>پورت: {inspectResult.detectedPorts.join(', ')}</span>
                    </div>
                    {inspectResult.latestCommit && (
                      <div className="text-slate-400 truncate">
                        آخرین کامیت ({inspectResult.latestCommit.shortSha}):{' '}
                        {inspectResult.latestCommit.message}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Step 2: Project & Build Config */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-[#1F2937]">
                <div>
                  <label className="block text-slate-300 mb-1">نام نمایشی پروژه</label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      setNameTouched(e.target.value.trim().length > 0);
                    }}
                    placeholder="test-sokkan1"
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">شناسه کانتینر (انگلیسی)</label>
                  <input
                    type="text"
                    required
                    value={slug}
                    onChange={(e) => {
                      setSlug(e.target.value);
                      setSlugTouched(e.target.value.trim().length > 0);
                    }}
                    placeholder="test-sokkan1"
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">شاخه گیت (Branch)</label>
                  <input
                    type="text"
                    required
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">روش بیلد داکر</label>
                  <select
                    value={buildMode}
                    onChange={(e) => {
                      const mode = e.target.value as 'dockerfile' | 'compose' | 'nodejs';
                      setBuildMode(mode);
                      if (mode === 'nodejs') setDeployStrategy('local');
                      setBuildFilePath(mode === 'compose' ? 'docker-compose.yml' : 'Dockerfile');
                    }}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-500"
                  >
                    <option value="dockerfile">Dockerfile تکی</option>
                    <option value="compose">Docker Compose</option>
                    {isAdmin && <option value="nodejs">Node.js — Build Command</option>}
                  </select>
                </div>
                {buildMode === 'nodejs' && (
                  <div>
                    <label className="block text-slate-300 mb-1">Build Command</label>
                    <input dir="ltr" required value={nodeBuildCommand} onChange={(e) => setNodeBuildCommand(e.target.value)} className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono" />
                    <p className="text-slate-400 mt-1">Node.js 22، فقط بیلد روی سرور؛ اجرا در کانتینر بیلد. دستور پیش‌فرض اجرا npm start است. رمز یا توکن را داخل دستور ننویسید. فایل‌های .env وارد بیلد نمی‌شوند.</p>
                  </div>
                )}
                {buildMode !== 'nodejs' && <div>
                  <label className="block text-slate-300 mb-1">مسیر فایل بیلد</label>
                  <input
                    type="text"
                    value={buildFilePath}
                    onChange={(e) => setBuildFilePath(e.target.value)}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-sky-500"
                  />
                </div>}
                {isAdmin && buildMode === 'compose' && (
                  <div>
                    <label className="block text-slate-300 mb-1">نام سرویس وب در Compose</label>
                    <input dir="ltr" required value={composeWebService} onChange={(e) => setComposeWebService(e.target.value)} placeholder="web یا api" className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono" />
                    <p className="text-slate-400 mt-1">برای مسیردهی دامنه، نام سرویس وب را در Compose وارد کنید؛ فقط همان سرویس به شبکه Caddy وصل می‌شود. برای پروژه چندسرویسی این فیلد الزامی است.</p>
                    {inspectResult?.composeServices && inspectResult.composeServices.length > 0 && (
                      <p className="text-[11px] text-sky-300/80 mt-1">
                        سرویس‌های شناسایی‌شده در Compose:{' '}
                        {inspectResult.composeServices
                          .map((svc) => {
                            const portText = svc.ports?.length ? ` پورت ${svc.ports.join('، ')}` : '';
                            return `${svc.name}${portText}${svc.hasBuild ? ' [build]' : ''}`;
                          })
                          .join(' | ')}
                        {!composeWebService && inspectResult.composeServices.length > 1
                          ? ' — چند سرویس شناسایی شد؛ نام سرویس وب را دستی مشخص کنید.'
                          : ''}
                      </p>
                    )}
                  </div>
                )}
                <div>
                  <label className="block text-slate-300 mb-1">پورت داخلی سرویس (درون کانتینر)</label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={containerPort}
                    onChange={(e) => setContainerPort(Number(e.target.value))}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono tabular-nums focus:outline-none focus:border-sky-500"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    هر کانتینر روی شبکه داخلی ایزوله است؛ مشترک بودن پورت 80 یا 3000 بین پروژه‌ها تداخلی ندارد.
                  </p>
                </div>
              </div>

              {/* Deploy Strategy Selector: Local VPS (BuildKit) vs GitHub Actions (GHCR) */}
              <div className="pt-2 border-t border-[#1F2937] space-y-3">
                <label className="block text-slate-300 font-medium">محل بیلد ایمیج (استراتژی دیپلوی)</label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setDeployStrategy('local')}
                    className={`text-right p-3 rounded-lg border transition-colors cursor-pointer ${
                      deployStrategy === 'local'
                        ? 'bg-sky-500/10 border-sky-500 text-slate-100'
                        : 'bg-[#0B0F17] border-[#1F2937] text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <div className="font-semibold text-xs">بیلد روی سرور (VPS + BuildKit)</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      ساخت مستقیم ایمیج روی همین سرور با buildx و کش لایه‌ها
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={buildMode === 'nodejs'}
                    onClick={() => {
                      setDeployStrategy('github_actions');
                      setPollingIntervalSec(0);
                    }}
                    className={`text-right p-3 rounded-lg border transition-colors cursor-pointer ${
                      deployStrategy === 'github_actions'
                        ? 'bg-violet-500/10 border-violet-500 text-slate-100'
                        : 'bg-[#0B0F17] border-[#1F2937] text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <div className="font-semibold text-xs">بیلد با GitHub Actions (سریع)</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      بیلد روی گیتهاب و دریافت مستقیم ایمیج آماده از GHCR بدون فشار به VPS
                    </div>
                  </button>
                </div>

                {deployStrategy === 'github_actions' && (
                  <div className="bg-[#0B0F17] border border-violet-500/25 rounded-lg p-3.5 space-y-2.5">
                    {buildMode === 'compose' ? (
                      <div>
                        <label className="block text-slate-300 mb-1">
                          فایل Docker Compose مخصوص ایمیج‌های آماده (GHCR)
                        </label>
                        <input
                          type="text"
                          value={actionsComposeFile}
                          onChange={(e) => setActionsComposeFile(e.target.value)}
                          placeholder="docker-compose.ghcr.yml"
                          className="w-full bg-[#111827] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-violet-500"
                        />
                        <p className="mt-1 text-[11px] text-slate-500">
                          سکان به‌جای بیلد، دستور <span className="font-mono">docker compose pull && up -d --no-build</span> را روی این فایل اجرا می‌کند.
                        </p>
                      </div>
                    ) : (
                      <div>
                        <label className="block text-slate-300 mb-1">آدرس ایمیج در GHCR (اختیاری)</label>
                        <input
                          type="text"
                          value={ghcrImage}
                          onChange={(e) => setGhcrImage(e.target.value)}
                          placeholder="ghcr.io/username/repo:latest"
                          className="w-full bg-[#111827] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-violet-500"
                        />
                        <p className="mt-1 text-[11px] text-slate-500">
                          اگر خالی بماند به‌صورت خودکار <span className="font-mono">ghcr.io/owner/repo:latest</span> در نظر گرفته می‌شود.
                        </p>
                      </div>
                    )}
                    <label className="flex items-start gap-2.5 pt-1 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={useGhcrMirror}
                        onChange={(e) => setUseGhcrMirror(e.target.checked)}
                        className="accent-violet-500 mt-0.5"
                      />
                      <span className="leading-relaxed">
                        دریافت مستقیم از میرور شکن (<span className="font-mono text-violet-300">mirror-ghcr.pkg.shecan.ir</span>)
                        <span className="block text-[11px] text-slate-400">
                          مناسب سرورهای ایران برای ایمیج‌های عمومی GHCR بدون نیاز به فیلترشکن. اگر غیرفعال باشد، سکان ابتدا از ghcr.io می‌گیرد و در صورت خطا خودکار به میرور شکن سوئیچ می‌کند.
                        </span>
                      </span>
                    </label>
                    <p className="text-[11px] text-slate-400">
                      نکته: برای ایمیج‌های خصوصی در GHCR، توکن گیتهاب پروژه باید مجوز <span className="font-mono text-slate-200">read:packages</span> داشته باشد (میرور شکن فقط ایمیج‌های عمومی را پشتیبانی می‌کند). بعد از ساخت پروژه، فایل آماده Workflow در بخش تنظیمات پروژه قابل کپی است.
                    </p>
                  </div>
                )}
              </div>

              {/* Step 3: Caddy & Automation */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-[#1F2937]">
                <div>
                  <label className="block text-slate-300 mb-1">دامنه در Caddy (اختیاری)</label>
                  <input
                    type="text"
                    value={domain}
                    onChange={(e) => setDomain(e.target.value)}
                    placeholder="api.example.com"
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">بازه بررسی دوره‌ای (Polling)</label>
                  <select
                    value={pollingIntervalSec}
                    onChange={(e) => setPollingIntervalSec(Number(e.target.value))}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-500"
                  >
                    <option value={60}>هر ۱ دقیقه</option>
                    <option value={300}>هر ۵ دقیقه (پیشنهادی)</option>
                    <option value={900}>هر ۱۵ دقیقه</option>
                    <option value={0}>غیرفعال (فقط Webhook یا دستی)</option>
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-slate-300 mb-1">شبکه خصوصی اجرایی (اختیاری)</label>
                  <select
                    value={privateNetworkId}
                    onChange={(e) => setPrivateNetworkId(e.target.value)}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-500"
                  >
                    <option value="">شبکه پیش‌فرض سرور (web)</option>
                    {networks.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name} ({n.dockerName})
                      </option>
                    ))}
                  </select>
                </div>
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={caddyEnabled}
                    onChange={(e) => setCaddyEnabled(e.target.checked)}
                    className="accent-sky-500"
                  />
                  ساخت خودکار مسیر Reverse Proxy در Caddyfile
                </label>
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoDeployWebhook}
                    onChange={(e) => setAutoDeployWebhook(e.target.checked)}
                    className="accent-sky-500"
                  />
                  فعال‌سازی GitHub Webhook آنی
                </label>
              </div>

              {/* Step 4: Env Vars */}
              <div className="pt-3 border-t border-[#1F2937]">
                <EnvEditorPanel
                  title="متغیرهای محیطی پروژه (.env)"
                  fileSlug={slug || 'project'}
                  rows={addEnvRows}
                  rawText={addEnvRawText}
                  mode={addEnvMode}
                  showAll={addEnvShowAll}
                  notice={addEnvNotice}
                  onRowsChange={setAddEnvRows}
                  onRawTextChange={setAddEnvRawText}
                  onModeChange={handleSwitchAddEnvMode}
                  onShowAllChange={setAddEnvShowAll}
                  onImportEntries={handleImportAddEnvEntries}
                  onClearAll={() => {
                    setAddEnvRows([]);
                    setAddEnvRawText('');
                    setAddEnvNotice('تمام متغیرهای فرم پاک شدند.');
                  }}
                />
              </div>

              <div className="pt-4 border-t border-[#1F2937] flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 text-slate-300 hover:text-slate-100 cursor-pointer"
                >
                  انصراف
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-5 py-2 bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-slate-950 font-semibold rounded-lg cursor-pointer"
                >
                  {creating ? 'در حال ثبت...' : 'ذخیره پروژه و ساخت Webhook'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Project Modal */}
      {editingProject && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-xl bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 border-b border-[#1F2937] flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-100">
                تنظیمات پروژه: {editingProject.name}
              </h2>
              <button
                type="button"
                onClick={() => setEditingProject(null)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="p-6 overflow-y-auto space-y-4 text-xs">
              {editError && (
                <div className="bg-red-500/10 border border-red-500/20 rounded-lg px-3.5 py-2.5 text-red-400">
                  {editError}
                </div>
              )}
              <div className="bg-[#0B0F17] border border-[#1F2937] rounded-lg p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-200">آدرس Webhook گیتهاب</span>
                  <button
                    type="button"
                    onClick={handleRotateSecret}
                    className="text-sky-400 hover:text-sky-300 cursor-pointer"
                  >
                    تولید Secret جدید
                  </button>
                </div>
                <div className="font-mono text-[11px] text-slate-300 break-all">
                  {webhookOrigin}/api/webhooks/github/{editingProject.id}
                </div>
                {editRotatedSecret && (
                  <div className="text-emerald-400 font-mono text-[11px] break-all">
                    Secret جدید: {editRotatedSecret}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 mb-1">شاخه هدف</label>
                  <input
                    type="text"
                    value={editBranch}
                    onChange={(e) => setEditBranch(e.target.value)}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">بازه Polling</label>
                  <select
                    value={editPolling}
                    onChange={(e) => setEditPolling(Number(e.target.value))}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100"
                  >
                    <option value={60}>هر ۱ دقیقه</option>
                    <option value={300}>هر ۵ دقیقه</option>
                    <option value={900}>هر ۱۵ دقیقه</option>
                    <option value={0}>غیرفعال</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">دامنه Caddy</label>
                  <input
                    type="text"
                    value={editDomain}
                    onChange={(e) => setEditDomain(e.target.value)}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">پورت کانتینر</label>
                  <input
                    type="number"
                    value={editPort}
                    onChange={(e) => setEditPort(Number(e.target.value))}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono tabular-nums"
                  />
                </div>
              </div>

              {isAdmin && editingProject.buildMode === 'compose' && (
                <div>
                  <label className="block text-slate-300 mb-1">نام سرویس وب در Compose</label>
                  <input dir="ltr" required value={editComposeWebService} onChange={(e) => setEditComposeWebService(e.target.value)} placeholder="web یا api" className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono" />
                  <p className="text-slate-400 mt-1">برای دامنه، سرویس وب Compose را وارد کنید (برای پروژه چندسرویسی الزامی است)؛ تغییر پس از استقرار مجدد اعمال می‌شود.</p>
                </div>
              )}

              {isAdmin && editingProject.buildMode === 'nodejs' && (
                <div><label className="block text-slate-300 mb-1">Build Command</label>
                  <input dir="ltr" required value={editNodeBuildCommand} onChange={(e) => setEditNodeBuildCommand(e.target.value)} className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono" />
                  <p className="text-slate-400 mt-1">بعد از استقرار مجدد اعمال می‌شود. دستور در کانتینر بیلد اجرا می‌شود؛ رمز و توکن را در آن ننویسید.</p>
                </div>
              )}

              {editingProject.buildMode !== 'compose' && (
                <div>
                  <label className="block text-slate-300 mb-1">فرمان داخل کانتینر (آرایه JSON)</label>
                  <input dir="ltr" value={editContainerCommand} onChange={(e) => setEditContainerCommand(e.target.value)}
                    placeholder={'["npm", "start"]'} className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono" />
                  <p className="text-slate-400 mt-1">خالی: []؛ این گزینه CMD پس از ایمیج را تغییر می‌دهد، نه پرچم‌های docker run یا ENTRYPOINT.</p>
                </div>
              )}

              {isAdmin && editingProject.buildMode !== 'compose' && (
                <div>
                  <label className="block text-slate-300 mb-1">گزینه‌های docker run (فقط مدیر؛ آرایه JSON)</label>
                  <input dir="ltr" value={editDockerRunArgs} onChange={(e) => setEditDockerRunArgs(e.target.value)}
                    placeholder={'["--entrypoint", "/bin/sh"]'} className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono" />
                  <p className="text-slate-400 mt-1">این گزینه‌ها پیش از ایمیج افزوده می‌شوند و می‌توانند امنیت میزبان را تغییر دهند. بعد از استقرار مجدد اعمال می‌شوند.</p>
                </div>
              )}

              {/* Deploy Strategy Toggle */}
              <div className="space-y-2.5 pt-2 border-t border-[#1F2937]">
                <label className="block text-slate-300 font-medium">محل بیلد ایمیج (استراتژی دیپلوی)</label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setEditDeployStrategy('local')}
                    className={`text-right p-2.5 rounded-lg border transition-colors cursor-pointer ${
                      editDeployStrategy === 'local'
                        ? 'bg-sky-500/10 border-sky-500 text-slate-100'
                        : 'bg-[#0B0F17] border-[#1F2937] text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <div className="font-semibold text-xs">بیلد روی VPS (BuildKit)</div>
                    <div className="text-[10px] text-slate-400 mt-0.5">ساخت محلی روی سرور با buildx</div>
                  </button>
                  <button
                    type="button"
                    disabled={editingProject.buildMode === 'nodejs'}
                    onClick={() => setEditDeployStrategy('github_actions')}
                    className={`text-right p-2.5 rounded-lg border transition-colors cursor-pointer ${
                      editDeployStrategy === 'github_actions'
                        ? 'bg-violet-500/10 border-violet-500 text-slate-100'
                        : 'bg-[#0B0F17] border-[#1F2937] text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <div className="font-semibold text-xs">بیلد با GitHub Actions (GHCR)</div>
                    <div className="text-[10px] text-slate-400 mt-0.5">دریافت ایمیج آماده بدون فشار به VPS</div>
                  </button>
                </div>

                {editDeployStrategy === 'github_actions' && (
                  <div className="bg-[#0B0F17] border border-violet-500/25 rounded-lg p-3 space-y-3">
                    {editingProject.buildMode === 'compose' ? (
                      <div>
                        <label className="block text-slate-300 mb-1">
                          فایل Compose مخصوص ایمیج‌های آماده (GHCR)
                        </label>
                        <input
                          type="text"
                          value={editActionsComposeFile}
                          onChange={(e) => setEditActionsComposeFile(e.target.value)}
                          placeholder="docker-compose.ghcr.yml"
                          className="w-full bg-[#111827] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono"
                        />
                      </div>
                    ) : (
                      <div>
                        <label className="block text-slate-300 mb-1">آدرس ایمیج در GHCR</label>
                        <input
                          type="text"
                          value={editGhcrImage}
                          onChange={(e) => setEditGhcrImage(e.target.value)}
                          placeholder="ghcr.io/username/repo:latest"
                          className="w-full bg-[#111827] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono"
                        />
                      </div>
                    )}
                    <label className="flex items-start gap-2.5 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editUseGhcrMirror}
                        onChange={(e) => setEditUseGhcrMirror(e.target.checked)}
                        className="accent-violet-500 mt-0.5"
                      />
                      <span className="leading-relaxed">
                        استفاده مستقیم از میرور شکن (<span className="font-mono text-violet-300">mirror-ghcr.pkg.shecan.ir</span>)
                        <span className="block text-[11px] text-slate-400">
                          فقط برای ایمیج‌های عمومی GHCR (بدون نیاز به docker login). در حالت غیرفعال، در صورت اختلال ghcr.io سکان به‌صورت خودکار روی میرور شکن fallback می‌زند.
                        </span>
                      </span>
                    </label>
                    <div>
                      <label className="block text-slate-300 mb-1">
                        به‌روزرسانی توکن گیتهاب (اختیاری — برای Pull خصوصی از GHCR دسترسی read:packages لازم است)
                      </label>
                      <input
                        type="password"
                        value={editGithubToken}
                        onChange={(e) => {
                          setEditGithubToken(e.target.value);
                          if (e.target.value.trim()) setEditClearGithubToken(false);
                        }}
                        disabled={editClearGithubToken}
                        placeholder={editingProject.hasGithubToken ? 'توکن فعلی ذخیره شده (برای تغییر وارد کنید)' : 'ghp_... یا github_pat_...'}
                        className="w-full bg-[#111827] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono disabled:opacity-50"
                      />
                      {editingProject.hasGithubToken && (
                        <label className="mt-1.5 inline-flex items-center gap-2 text-[11px] text-rose-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={editClearGithubToken}
                            onChange={(e) => {
                              setEditClearGithubToken(e.target.checked);
                              if (e.target.checked) setEditGithubToken('');
                            }}
                            className="accent-rose-500"
                          />
                          <span>حذف توکن گیتهاب ذخیره‌شده</span>
                        </label>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-medium text-violet-300">
                          نمونه فایل <span className="font-mono">.github/workflows/sokkan-deploy.yml</span>
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            copyText(
                              'gha-workflow',
                              buildSampleActionsWorkflow({
                                branch: editBranch,
                                buildMode: editingProject.buildMode,
                                buildFilePath: editingProject.buildFilePath,
                                ghcrImage: editGhcrImage,
                                repoUrl: editingProject.repoUrl,
                              }),
                            )
                          }
                          className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 cursor-pointer"
                        >
                          {copiedKey === 'gha-workflow' ? (
                            <>
                              <Check className="w-3 h-3" /> کپی شد
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3" /> کپی YAML
                            </>
                          )}
                        </button>
                      </div>
                      <pre
                        dir="ltr"
                        className="bg-[#050810] border border-[#1F2937] rounded p-2.5 text-[10px] font-mono text-slate-300 overflow-x-auto max-h-40"
                      >
                        {buildSampleActionsWorkflow({
                          branch: editBranch,
                          buildMode: editingProject.buildMode,
                          buildFilePath: editingProject.buildFilePath,
                          ghcrImage: editGhcrImage,
                          repoUrl: editingProject.repoUrl,
                        })}
                      </pre>
                      <p className="text-[10px] text-slate-400">
                        در مخزن گیتهاب (Settings → Secrets → Actions) دو سکرت <span className="font-mono text-slate-200">SOKKAN_WEBHOOK_URL</span> و <span className="font-mono text-slate-200">SOKKAN_WEBHOOK_SECRET</span> را ست کنید تا پایان هر بیلد خودکار روی سکان دیپلوی شود.
                      </p>
                    </div>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-slate-300 mb-1">شبکه خصوصی اصلی پروژه</label>
                <select
                  value={editPrivateNetworkId}
                  onChange={(e) => setEditPrivateNetworkId(e.target.value)}
                  className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-500"
                >
                  <option value="">شبکه پیش‌فرض سرور (web)</option>
                  {networks.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.dockerName})
                    </option>
                  ))}
                </select>
              </div>

              {isAdmin && (
                <div>
                  <label className="block text-slate-300 mb-1">
                    دستورالعمل‌های اضافه داخل بلوک Caddy این پروژه (مخصوص مدیر کل)
                  </label>
                  <textarea
                    rows={3}
                    value={editExtraDirectives}
                    onChange={(e) => setEditExtraDirectives(e.target.value)}
                    placeholder="header Strict-Transport-Security max-age=31536000;"
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg p-3 text-slate-100 font-mono"
                  />
                </div>
              )}

              <div className="flex items-center gap-6">
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editCaddyEnabled}
                    onChange={(e) => setEditCaddyEnabled(e.target.checked)}
                    className="accent-sky-500"
                  />
                  مسیر Caddy فعال
                </label>
                <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editWebhook}
                    onChange={(e) => setEditWebhook(e.target.checked)}
                    className="accent-sky-500"
                  />
                  دریافت Webhook فعال
                </label>
              </div>

              <div className="pt-3 border-t border-[#1F2937]">
                <EnvEditorPanel
                  title="مدیریت متغیرهای محیطی (.env)"
                  fileSlug={editingProject.slug}
                  rows={editEnvRows}
                  rawText={editEnvRawText}
                  mode={editEnvMode}
                  showAll={editEnvShowAll}
                  loading={envPreviewLoading}
                  importingSource={editEnvImporting}
                  error={envPreviewError}
                  notice={editEnvNotice}
                  workspaceEnvExists={editEnvWorkspaceExists}
                  onRowsChange={(next) => {
                    setEditEnvRows(next);
                    setEnvPreviewLoaded(true);
                  }}
                  onRawTextChange={(next) => {
                    setEditEnvRawText(next);
                    setEnvPreviewLoaded(true);
                  }}
                  onModeChange={handleSwitchEditEnvMode}
                  onShowAllChange={setEditEnvShowAll}
                  onImportEntries={applyImportedEditEnvEntries}
                  onImportFromWorkspace={(mode) => void handleImportEditEnvFromSource('workspace', mode)}
                  onImportFromRepo={(mode) => void handleImportEditEnvFromSource('repo', mode)}
                  onClearAll={() => {
                    setEditEnvRows([]);
                    setEditEnvRawText('');
                    setEnvPreviewLoaded(true);
                    setEditEnvNotice('تمام متغیرها پاک شدند. برای اعمال نهایی «ذخیره» را بزنید.');
                  }}
                  helperText="برای اعمال تغییرات روی کانتینر، پس از ذخیره دیپلوی بزنید."
                />
              </div>

              <div className="pt-3 border-t border-[#1F2937] flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setEditingProject(null)}
                  className="px-4 py-2 text-slate-300 cursor-pointer"
                >
                  بستن
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-5 py-2 bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold rounded-lg cursor-pointer"
                >
                  {savingEdit ? 'در حال ذخیره...' : 'ذخیره و همگام‌سازی Caddy'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Dedicated Project .env Quick Manager Modal */}
      {envModalProject && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 border-b border-[#1F2937] flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-100">
                  فایل .env و متغیرهای پروژه: {envModalProject.name}
                </h2>
                <p className="text-xs font-mono text-slate-400 mt-0.5">
                  {envModalProject.slug} · {envModalProject.branch}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEnvModalProject(null)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-4 text-xs">
              <EnvEditorPanel
                title="متغیرهای محیطی پروژه (.env)"
                fileSlug={envModalProject.slug}
                rows={envModalRows}
                rawText={envModalRawText}
                mode={envModalMode}
                showAll={envModalShowAll}
                loading={envModalLoading}
                importingSource={envModalImporting}
                error={envModalError}
                notice={envModalNotice}
                workspaceEnvExists={envModalWorkspaceExists}
                onRowsChange={setEnvModalRows}
                onRawTextChange={setEnvModalRawText}
                onModeChange={handleSwitchEnvModalMode}
                onShowAllChange={setEnvModalShowAll}
                onImportEntries={handleImportEnvModalEntries}
                onImportFromWorkspace={(mode) => void handleImportEnvModalFromSource('workspace', mode)}
                onImportFromRepo={(mode) => void handleImportEnvModalFromSource('repo', mode)}
                onClearAll={() => {
                  setEnvModalRows([]);
                  setEnvModalRawText('');
                  setEnvModalNotice('تمام متغیرها پاک شدند. برای ثبت نهایی ذخیره را بزنید.');
                }}
                helperText="می‌توانید خروجی بگیرید، روی سیستم ادیت کنید و دوباره همینجا رها کنید."
              />

              <div className="pt-4 border-t border-[#1F2937] flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEnvModalProject(null)}
                  className="px-3.5 py-2 text-slate-300 hover:text-slate-100 cursor-pointer"
                >
                  بستن
                </button>
                <button
                  type="button"
                  disabled={envModalSaving || envModalLoading}
                  onClick={() => void handleSaveProjectEnvModal(false)}
                  className="px-4 py-2 bg-[#1F2937] hover:bg-slate-700 disabled:opacity-50 text-slate-100 font-medium rounded-lg cursor-pointer"
                >
                  {envModalSaving ? 'در حال ذخیره...' : 'فقط ذخیره'}
                </button>
                <button
                  type="button"
                  disabled={envModalSaving || envModalLoading}
                  onClick={() => void handleSaveProjectEnvModal(true)}
                  className="px-4 py-2 bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-slate-950 font-semibold rounded-lg cursor-pointer"
                >
                  {envModalSaving ? 'در حال اعمال...' : 'ذخیره و دیپلوی مجدد'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* Delete Project Confirmation Modal */}
      {deleteTargetProject && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-[#111827] border border-red-500/30 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1F2937] flex items-center justify-between">
              <div className="flex items-center gap-2 text-red-400">
                <Trash2 className="w-4 h-4" />
                <h2 className="text-sm font-semibold text-slate-100">حذف پروژه</h2>
              </div>
              <button
                type="button"
                disabled={deletingProject}
                onClick={() => setDeleteTargetProject(null)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <p className="text-slate-300 leading-relaxed">
                آیا از حذف پروژه <span className="font-semibold text-slate-100">«{deleteTargetProject.name}»</span>{' '}
                (<span className="font-mono text-sky-300">{deleteTargetProject.slug}</span>) مطمئن هستید؟
              </p>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                کانتینرهای پروژه، شبکه داخلی و مسیر Caddy حذف می‌شوند. فضای کاری و فایل‌های داخل آن به‌طور پیش‌فرض حفظ می‌شوند و ممکن است حاوی داده یا اطلاعات محرمانه باشند.
              </p>

              <label className="flex items-start gap-2.5 p-3 rounded-lg bg-[#0B0F17] border border-[#1F2937] hover:border-red-500/40 cursor-pointer">
                <input
                  type="checkbox"
                  checked={deleteRemoveVolumes}
                  disabled={deletingProject}
                  onChange={(e) => setDeleteRemoveVolumes(e.target.checked)}
                  className="accent-red-500 mt-0.5"
                />
                <span className="space-y-1">
                  <span className="block font-medium text-slate-200">
                    حذف کامل والیوم‌ها و دیتابیس پروژه (<span className="font-mono text-red-300">-v</span>)
                  </span>
                  <span className="block text-[11px] text-slate-400 leading-relaxed">
                    در صورت فعال بودن، تمام والیوم‌های داکر متعلق به این پروژه (مانند دیتای Postgres و فایل‌های آپلود) برای همیشه پاک می‌شوند و در نصب مجدد، دیتای قبلی برنمی‌گردد.
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 p-3 rounded-lg bg-[#0B0F17] border border-[#1F2937] cursor-pointer">
                <input type="checkbox" checked={deleteRemoveWorkspace} disabled={deletingProject}
                  onChange={(e) => setDeleteRemoveWorkspace(e.target.checked)} className="accent-red-500 mt-0.5" />
                <span className="space-y-1"><span className="block font-medium text-red-300">حذف دائمی فضای کاری و تمام فایل‌های آن</span>
                  <span className="block text-[11px] text-slate-400">فایل دیتابیس bind-mounted و اطلاعات دیگر داخل این پوشه هم پاک می‌شود؛ قبل از انتخاب بکاپ بگیرید.</span></span>
              </label>

              {deleteRemoveVolumes && (
                <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 text-[11px] text-red-300">
                  هشدار: این عملیات غیرقابل بازگشت است و تمام داده‌های ذخیره‌شده در والیوم‌های این پروژه حذف می‌شوند.
                </div>
              )}

              <div className="pt-2 border-t border-[#1F2937] flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={deletingProject}
                  onClick={() => setDeleteTargetProject(null)}
                  className="px-3.5 py-2 text-slate-300 hover:text-slate-100 cursor-pointer disabled:opacity-50"
                >
                  انصراف
                </button>
                <button
                  type="button"
                  disabled={deletingProject}
                  onClick={() => void handleDeleteProject()}
                  className="px-4 py-2 bg-red-500 hover:bg-red-400 disabled:opacity-50 text-white font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer"
                >
                  {deletingProject && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {deletingProject
                    ? 'در حال حذف کامل...'
                    : deleteRemoveVolumes
                      ? 'حذف پروژه و والیوم‌ها'
                      : 'تایید حذف پروژه'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
