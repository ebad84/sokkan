import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderGit2,
  GitBranch,
  Globe,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Terminal,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { apiFetch, streamDeploymentLogs } from '../api';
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
  buildMode: 'dockerfile' | 'compose';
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

interface EditableEnvRow extends EnvEntryRow {
  id: string;
}

function makeEnvRowId(): string {
  return `env_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function mergeEnvRows(existing: EditableEnvRow[], incoming: EnvEntryRow[]): EditableEnvRow[] {
  const result = existing.map((r) => ({ ...r }));
  const indexByKey = new Map<string, number>();
  result.forEach((row, idx) => {
    const k = row.key.trim();
    if (k) indexByKey.set(k, idx);
  });
  for (const item of incoming) {
    const k = item.key.trim();
    if (!k) continue;
    const foundIdx = indexByKey.get(k);
    if (foundIdx !== undefined) {
      result[foundIdx] = { ...result[foundIdx], value: item.value };
    } else {
      indexByKey.set(k, result.length);
      result.push({ id: makeEnvRowId(), key: k, value: item.value });
    }
  }
  return result;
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

  const isBuilding = status === 'building';
  const nowMs = useLiveNow(Boolean(deploymentId) && isBuilding);

  useEffect(() => {
    if (!deploymentId) return;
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
        setDeployment(dep);
        setLogs(dep.logs);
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
              setLogs(initLogs);
              setStatus(initStatus);
              if (meta?.started_at) setStartedAt(meta.started_at);
              if (meta?.finished_at !== undefined) setFinishedAt(meta.finished_at);
              if (meta?.current_step) setCurrentStep(meta.current_step);
              if (meta?.current_step_label) setCurrentStepLabel(meta.current_step_label);
              if (meta?.progress_percent !== undefined) setProgressPercent(meta.progress_percent);
            },
            onChunk: (chunk) => {
              setLogs((prev) => prev + chunk);
            },
            onProgress: (prog) => {
              if (prog.current_step) setCurrentStep(prog.current_step);
              if (prog.current_step_label) setCurrentStepLabel(prog.current_step_label);
              if (prog.progress_percent !== undefined) setProgressPercent(prog.progress_percent);
            },
            onDone: (finalStatus, meta) => {
              setStatus(finalStatus);
              setFinishedAt(meta?.finished_at ?? new Date().toISOString());
              if (meta?.current_step) setCurrentStep(meta.current_step);
              if (meta?.current_step_label) setCurrentStepLabel(meta.current_step_label);
              if (finalStatus === 'success') {
                setProgressPercent(100);
              } else if (meta?.progress_percent !== undefined) {
                setProgressPercent(meta.progress_percent);
              }
              onDeploymentFinished();
            },
            onError: (msg) => setError(msg),
          });
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'خطا در دریافت اطلاعات دیپلوی');
      }
    };

    void init();
    return () => {
      if (stopStream) stopStream();
    };
  }, [deploymentId, onDeploymentFinished]);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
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
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'running' | 'building' | 'error'>('all');
  const hasBuildingProject =
    projects.some((p) => p.status === 'building') ||
    deployments.some((d) => d.status === 'building');
  const liveNowMs = useLiveNow(hasBuildingProject);
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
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
  const [buildMode, setBuildMode] = useState<'dockerfile' | 'compose'>('dockerfile');
  const [deployStrategy, setDeployStrategy] = useState<'local' | 'github_actions'>('local');
  const [ghcrImage, setGhcrImage] = useState('');
  const [actionsComposeFile, setActionsComposeFile] = useState('docker-compose.ghcr.yml');
  const [useGhcrMirror, setUseGhcrMirror] = useState(false);
  const [buildFilePath, setBuildFilePath] = useState('Dockerfile');
  const [containerPort, setContainerPort] = useState(3000);
  const [domain, setDomain] = useState('');
  const [privateNetworkId, setPrivateNetworkId] = useState('');
  const [caddyEnabled, setCaddyEnabled] = useState(true);
  const [autoDeployWebhook, setAutoDeployWebhook] = useState(true);
  const [pollingIntervalSec, setPollingIntervalSec] = useState(300);
  const [envRows, setEnvRows] = useState<Array<{ key: string; value: string }>>([]);
  const [addEnvNotice, setAddEnvNotice] = useState('');
  const [creating, setCreating] = useState(false);
  const addEnvFileInputRef = useRef<HTMLInputElement | null>(null);
  const editEnvFileInputRef = useRef<HTMLInputElement | null>(null);
  const editEnvSectionRef = useRef<HTMLDivElement | null>(null);

  // Created webhook secret banner
  const [createdWebhookInfo, setCreatedWebhookInfo] = useState<{
    projectId: string;
    projectName: string;
    secret: string;
    usedGithubApp?: boolean;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Edit project modal state
  const [editDomain, setEditDomain] = useState('');
  const [editPort, setEditPort] = useState(3000);
  const [editBranch, setEditBranch] = useState('main');
  const [editDeployStrategy, setEditDeployStrategy] = useState<'local' | 'github_actions'>('local');
  const [editGhcrImage, setEditGhcrImage] = useState('');
  const [editActionsComposeFile, setEditActionsComposeFile] = useState('');
  const [editUseGhcrMirror, setEditUseGhcrMirror] = useState(false);
  const [editGithubToken, setEditGithubToken] = useState('');
  const [editPrivateNetworkId, setEditPrivateNetworkId] = useState('');
  const [editPolling, setEditPolling] = useState(300);
  const [editWebhook, setEditWebhook] = useState(true);
  const [editCaddyEnabled, setEditCaddyEnabled] = useState(true);
  const [editExtraDirectives, setEditExtraDirectives] = useState('');
  const [editEnvRows, setEditEnvRows] = useState<EditableEnvRow[]>([]);
  const [editEnvMode, setEditEnvMode] = useState<'list' | 'raw'>('list');
  const [editEnvRawText, setEditEnvRawText] = useState('');
  const [editEnvShowAll, setEditEnvShowAll] = useState(false);
  const [editEnvRevealedIds, setEditEnvRevealedIds] = useState<Record<string, boolean>>({});
  const [editEnvWorkspaceExists, setEditEnvWorkspaceExists] = useState(false);
  const [editEnvImporting, setEditEnvImporting] = useState<'file' | 'workspace' | 'repo' | null>(null);
  const [editEnvNotice, setEditEnvNotice] = useState('');
  const [showBulkEnvAdd, setShowBulkEnvAdd] = useState(false);
  const [bulkEnvAddText, setBulkEnvAddText] = useState('');
  const [editRotatedSecret, setEditRotatedSecret] = useState('');
  const [editError, setEditError] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [envPreviewLoading, setEnvPreviewLoading] = useState(false);
  const [envPreviewLoaded, setEnvPreviewLoaded] = useState(false);
  const [envPreviewError, setEnvPreviewError] = useState('');
  const [envCopied, setEnvCopied] = useState(false);
  const [envDownloading, setEnvDownloading] = useState(false);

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
      setBuildMode(res.detectedBuildMode === 'compose' ? 'compose' : 'dockerfile');
      setBuildFilePath(res.detectedBuildFile || 'Dockerfile');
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
        setEnvRows(res.envEntries.map((item) => ({ key: item.key, value: item.value })));
        setAddEnvNotice(
          `${res.envEntries.length} متغیر از فایل ${res.envFileName || '.env'} مخزن خوانده شد.`,
        );
      } else if (res.envExampleKeys.length > 0) {
        setEnvRows(res.envExampleKeys.map((k) => ({ key: k, value: '' })));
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
    setEnvRows([]);
    setAddEnvNotice('');
  };

  const handleAddEnvFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseEnvText(text);
      if (parsed.length === 0) {
        setAddEnvNotice(`هیچ متغیر معتبری در فایل ${file.name} پیدا نشد.`);
        return;
      }
      setEnvRows((prev) => {
        const map = new Map(prev.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]));
        for (const item of parsed) map.set(item.key, item.value);
        return Array.from(map.entries()).map(([key, value]) => ({ key, value }));
      });
      setAddEnvNotice(`${parsed.length} متغیر از فایل ${file.name} خوانده شد.`);
    } catch {
      setAddEnvNotice('خطا در خواندن فایل .env انتخاب‌شده.');
    }
  };

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setInspectError('');
    try {
      const envVars = rowsToEnvRecord(envRows);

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
            deployStrategy,
            ghcrImage,
            actionsComposeFile,
            useGhcrMirror,
            buildFilePath,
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

  const handleDeleteProject = async (projectId: string) => {
    setActionError('');
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
      setConfirmDeleteId(null);
      onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'حذف پروژه ناموفق بود');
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

  const loadEditEnvVars = async (projectId: string) => {
    setEnvPreviewLoading(true);
    setEnvPreviewError('');
    try {
      const res = await fetchProjectEnv(projectId, 'saved');
      const loadedRows: EditableEnvRow[] = (res.entries ?? []).map((item) => ({
        id: makeEnvRowId(),
        key: item.key,
        value: item.value,
      }));
      setEditEnvRows(loadedRows);
      setEditEnvRawText(res.rawEnvText ?? serializeEnvRows(loadedRows));
      setEditEnvWorkspaceExists(Boolean(res.workspaceEnvExists));
      setEnvPreviewLoaded(true);
    } catch (err) {
      setEnvPreviewError(err instanceof Error ? err.message : 'خطا در دریافت متغیرهای محیطی');
    } finally {
      setEnvPreviewLoading(false);
    }
  };

  const openEditModal = (p: Project, opts?: { openEnvPreview?: boolean }) => {
    setEditingProject(p);
    setEditDomain(p.domain);
    setEditPort(p.containerPort);
    setEditBranch(p.branch);
    setEditDeployStrategy(p.deployStrategy === 'github_actions' ? 'github_actions' : 'local');
    setEditGhcrImage(p.ghcrImage || '');
    setEditActionsComposeFile(p.actionsComposeFile || '');
    setEditUseGhcrMirror(Boolean(p.useGhcrMirror));
    setEditGithubToken('');
    setEditPrivateNetworkId(p.privateNetworkId ?? '');
    setEditPolling(p.pollingIntervalSec);
    setEditWebhook(p.autoDeployWebhook);
    setEditCaddyEnabled(p.caddyEnabled);
    setEditExtraDirectives(p.caddyExtraDirectives);
    setEditEnvRows([]);
    setEditEnvRawText('');
    setEditEnvMode('list');
    setEditEnvShowAll(Boolean(opts?.openEnvPreview));
    setEditEnvRevealedIds({});
    setEditEnvWorkspaceExists(false);
    setEditEnvImporting(null);
    setEditEnvNotice('');
    setEditRotatedSecret('');
    setEditError('');
    setEnvPreviewLoaded(false);
    setEnvPreviewError('');
    setEnvCopied(false);
    void loadEditEnvVars(p.id);
    if (opts?.openEnvPreview) {
      setTimeout(() => {
        editEnvSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 120);
    }
  };

  const handleSwitchEditEnvMode = (nextMode: 'list' | 'raw') => {
    if (nextMode === editEnvMode) return;
    if (nextMode === 'raw') {
      setEditEnvRawText(serializeEnvRows(editEnvRows));
    } else {
      const parsed = parseEnvText(editEnvRawText);
      setEditEnvRows(parsed.map((item) => ({ id: makeEnvRowId(), key: item.key, value: item.value })));
    }
    setEditEnvMode(nextMode);
  };

  const applyImportedEnvEntries = (incoming: EnvEntryRow[], sourceLabel: string) => {
    if (incoming.length === 0) {
      setEditEnvNotice(`هیچ متغیر معتبری در ${sourceLabel} پیدا نشد.`);
      return;
    }
    const baseRows =
      editEnvMode === 'raw'
        ? parseEnvText(editEnvRawText).map((r) => ({ id: makeEnvRowId(), key: r.key, value: r.value }))
        : editEnvRows;
    const merged = mergeEnvRows(baseRows, incoming);
    setEditEnvRows(merged);
    setEditEnvRawText(serializeEnvRows(merged));
    setEnvPreviewLoaded(true);
    setEditEnvNotice(`${incoming.length} متغیر از ${sourceLabel} خوانده و در لیست اعمال شد (برای ثبت نهایی «ذخیره» را بزنید).`);
  };

  const handleEditEnvFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setEditEnvImporting('file');
    setEnvPreviewError('');
    try {
      const text = await file.text();
      const parsed = parseEnvText(text);
      applyImportedEnvEntries(parsed, `فایل ${file.name}`);
    } catch {
      setEnvPreviewError('خطا در خواندن فایل .env انتخاب‌شده.');
    } finally {
      setEditEnvImporting(null);
    }
  };

  const handleImportEditEnvFromSource = async (source: 'workspace' | 'repo') => {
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
      applyImportedEnvEntries(res.entries ?? [], label);
    } catch (err) {
      setEnvPreviewError(err instanceof Error ? err.message : 'خواندن فایل .env ناموفق بود');
    } finally {
      setEditEnvImporting(null);
    }
  };

  const getCurrentEditEnvText = () =>
    editEnvMode === 'raw' ? editEnvRawText : serializeEnvRows(editEnvRows);

  const handleDownloadProjectEnv = async (project: Project) => {
    setEnvDownloading(true);
    setEnvPreviewError('');
    try {
      const raw =
        editingProject?.id === project.id && envPreviewLoaded
          ? getCurrentEditEnvText()
          : (await fetchProjectEnv(project.id, 'saved')).rawEnvText;
      const content = raw ? `${raw}\n` : '';
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${project.slug || 'project'}.env`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setEnvPreviewError(err instanceof Error ? err.message : 'دانلود فایل .env ناموفق بود');
    } finally {
      setEnvDownloading(false);
    }
  };

  const handleCopyEnvText = async () => {
    try {
      await navigator.clipboard.writeText(getCurrentEditEnvText());
      setEnvCopied(true);
      setTimeout(() => setEnvCopied(false), 1800);
    } catch {
      setEnvPreviewError('کپی در کلیپ‌بورد توسط مرورگر مسدود شد.');
    }
  };

  const handleSaveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingProject) return;
    setSavingEdit(true);
    setEditError('');
    setActionError('');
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
            branch: editBranch,
            deployStrategy: editDeployStrategy,
            ghcrImage: editGhcrImage,
            actionsComposeFile: editActionsComposeFile,
            useGhcrMirror: editUseGhcrMirror,
            ...(editGithubToken.trim() ? { githubToken: editGithubToken.trim() } : {}),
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
                      <span className="font-mono">{p.buildMode === 'compose' ? p.buildFilePath : `Dockerfile:${p.containerPort}`}</span>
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
                            onClick={() => openEditModal(p, { openEnvPreview: true })}
                            title="مشاهده یا خروجی گرفتن فایل .env"
                            className="tabular-nums text-slate-300 hover:text-sky-300 underline-offset-4 hover:underline cursor-pointer"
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

                    {confirmDeleteId === p.id ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleDeleteProject(p.id)}
                          className="px-3 py-2 text-xs font-medium bg-red-500 text-white rounded-lg cursor-pointer whitespace-nowrap"
                        >
                          تایید حذف
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2.5 py-2 text-xs font-medium text-slate-300 bg-[#0B0F17] border border-[#1F2937] rounded-lg cursor-pointer whitespace-nowrap"
                        >
                          انصراف
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(p.id)}
                        title="حذف پروژه"
                        className="p-2 text-red-400 bg-[#0B0F17] border border-[#1F2937] hover:border-red-500/40 rounded-lg cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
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
                      const mode = e.target.value as 'dockerfile' | 'compose';
                      setBuildMode(mode);
                      setBuildFilePath(mode === 'compose' ? 'docker-compose.yml' : 'Dockerfile');
                    }}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-sky-500"
                  >
                    <option value="dockerfile">Dockerfile تکی</option>
                    <option value="compose">Docker Compose</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">مسیر فایل بیلد</label>
                  <input
                    type="text"
                    value={buildFilePath}
                    onChange={(e) => setBuildFilePath(e.target.value)}
                    className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-sky-500"
                  />
                </div>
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
              <div className="pt-2 border-t border-[#1F2937] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-slate-300 font-medium">متغیرهای محیطی (.env)</span>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <input
                      ref={addEnvFileInputRef}
                      type="file"
                      accept=".env,.env.*,text/plain,*"
                      onChange={handleAddEnvFileUpload}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => addEnvFileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 rounded-lg cursor-pointer"
                    >
                      <Upload className="w-3 h-3" />
                      خواندن فایل .env
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowBulkEnvAdd((v) => !v)}
                      className="text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      {showBulkEnvAdd ? 'بستن ورود یکجا' : 'چسباندن یکجای .env'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEnvRows((prev) => [...prev, { key: '', value: '' }])}
                      className="text-sky-400 hover:text-sky-300 cursor-pointer"
                    >
                      + افزودن متغیر
                    </button>
                  </div>
                </div>
                {addEnvNotice && (
                  <div className="text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 rounded-lg px-3 py-1.5">
                    {addEnvNotice}
                  </div>
                )}
                {showBulkEnvAdd && (
                  <div className="space-y-2">
                    <textarea
                      rows={4}
                      value={bulkEnvAddText}
                      onChange={(e) => setBulkEnvAddText(e.target.value)}
                      placeholder={'DATABASE_URL=postgresql://...\nREDIS_URL=redis://...'}
                      dir="ltr"
                      className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg p-3 text-slate-100 font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const parsed = parseEnvText(bulkEnvAddText);
                        if (parsed.length > 0) {
                          setEnvRows((prev) => {
                            const map = new Map(prev.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]));
                            for (const p of parsed) map.set(p.key, p.value);
                            return Array.from(map.entries()).map(([key, value]) => ({ key, value }));
                          });
                          setAddEnvNotice(`${parsed.length} متغیر از متن واردشده اضافه شد.`);
                          setBulkEnvAddText('');
                          setShowBulkEnvAdd(false);
                        }
                      }}
                      className="px-3 py-1.5 bg-[#1F2937] hover:bg-slate-700 text-slate-100 rounded-lg cursor-pointer"
                    >
                      تبدیل به ردیف‌های .env
                    </button>
                  </div>
                )}
                {envRows.map((row, idx) => (
                  <div key={idx} className="flex gap-2">
                    <input
                      type="text"
                      dir="ltr"
                      value={row.key}
                      onChange={(e) =>
                        setEnvRows((prev) =>
                          prev.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)),
                        )
                      }
                      placeholder="KEY"
                      className="w-1/3 bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-1.5 text-slate-100 font-mono"
                    />
                    <input
                      type="text"
                      dir="ltr"
                      value={row.value}
                      onChange={(e) =>
                        setEnvRows((prev) =>
                          prev.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                        )
                      }
                      placeholder="value"
                      className="flex-1 bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-1.5 text-slate-100 font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setEnvRows((prev) => prev.filter((_, i) => i !== idx))}
                      className="px-2 text-slate-400 hover:text-red-400 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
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
                        onChange={(e) => setEditGithubToken(e.target.value)}
                        placeholder={editingProject.hasGithubToken ? 'توکن فعلی ذخیره شده (برای تغییر وارد کنید)' : 'ghp_... یا github_pat_...'}
                        className="w-full bg-[#111827] border border-[#1F2937] rounded-lg px-3 py-2 text-slate-100 font-mono"
                      />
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

              <div ref={editEnvSectionRef} className="pt-3 border-t border-[#1F2937] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-slate-200 font-medium">مدیریت متغیرهای محیطی (.env)</span>
                    {envPreviewLoaded && (
                      <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                        ({editEnvMode === 'raw' ? parseEnvText(editEnvRawText).length : editEnvRows.filter((r) => r.key.trim()).length} متغیر)
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 p-0.5 bg-[#0B0F17] border border-[#1F2937] rounded-lg">
                    <button
                      type="button"
                      onClick={() => handleSwitchEditEnvMode('list')}
                      className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                        editEnvMode === 'list'
                          ? 'bg-[#1F2937] text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      جدول متغیرها
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSwitchEditEnvMode('raw')}
                      className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                        editEnvMode === 'raw'
                          ? 'bg-[#1F2937] text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      متن .env
                    </button>
                  </div>
                </div>

                {/* Env Actions Bar */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    ref={editEnvFileInputRef}
                    type="file"
                    accept=".env,.env.*,text/plain,*"
                    onChange={handleEditEnvFileUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => editEnvFileInputRef.current?.click()}
                    disabled={editEnvImporting !== null}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {editEnvImporting === 'file' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Upload className="w-3.5 h-3.5" />
                    )}
                    خواندن فایل .env
                  </button>
                  {editEnvWorkspaceExists && (
                    <button
                      type="button"
                      onClick={() => void handleImportEditEnvFromSource('workspace')}
                      disabled={editEnvImporting !== null}
                      title="خواندن فایل .env موجود در پوشه پروژه روی سرور"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {editEnvImporting === 'workspace' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Server className="w-3.5 h-3.5" />
                      )}
                      خواندن .env از سرور
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleImportEditEnvFromSource('repo')}
                    disabled={editEnvImporting !== null}
                    title="خواندن .env یا .env.example از مخزن گیتهاب"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-sky-300 bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/30 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {editEnvImporting === 'repo' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <FolderGit2 className="w-3.5 h-3.5" />
                    )}
                    خواندن از مخزن
                  </button>
                  {editEnvMode === 'list' && (
                    <button
                      type="button"
                      onClick={() => setEditEnvShowAll((v) => !v)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] text-slate-300 bg-[#0B0F17] hover:bg-[#1F2937] border border-[#1F2937] rounded-lg cursor-pointer"
                    >
                      {editEnvShowAll ? (
                        <>
                          <EyeOff className="w-3.5 h-3.5" /> مخفی کردن مقادیر
                        </>
                      ) : (
                        <>
                          <Eye className="w-3.5 h-3.5" /> نمایش همه مقادیر
                        </>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleCopyEnvText()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] text-slate-300 bg-[#0B0F17] hover:bg-[#1F2937] border border-[#1F2937] rounded-lg cursor-pointer"
                  >
                    {envCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    {envCopied ? 'کپی شد' : 'کپی .env'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadProjectEnv(editingProject)}
                    disabled={envDownloading}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] text-slate-300 bg-[#0B0F17] hover:bg-[#1F2937] border border-[#1F2937] rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {envDownloading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                    دانلود
                  </button>
                </div>

                {envPreviewError && (
                  <div className="text-[11px] text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
                    {envPreviewError}
                  </div>
                )}
                {editEnvNotice && (
                  <div className="text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 rounded-lg px-3 py-2">
                    {editEnvNotice}
                  </div>
                )}

                {envPreviewLoading ? (
                  <div className="flex items-center gap-2 py-6 justify-center text-slate-400 text-xs bg-[#0B0F17] border border-[#1F2937] rounded-lg">
                    <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                    در حال بارگذاری متغیرهای محیطی پروژه...
                  </div>
                ) : editEnvMode === 'raw' ? (
                  <div className="space-y-1.5">
                    <textarea
                      dir="ltr"
                      rows={Math.min(14, Math.max(6, editEnvRawText.split('\n').length + 1))}
                      value={editEnvRawText}
                      onChange={(e) => setEditEnvRawText(e.target.value)}
                      placeholder={'DATABASE_URL=postgresql://...\nAPI_SECRET=...'}
                      className="w-full bg-[#070B12] border border-[#1F2937] rounded-lg p-3 text-emerald-200 font-mono text-[11px] leading-relaxed focus:outline-none focus:border-sky-500"
                    />
                    <p className="text-[11px] text-slate-500">
                      هر خط به فرمت <span className="font-mono">KEY=VALUE</span> باشد. خطوط کامنت (<span className="font-mono">#</span>) و پیشوند <span className="font-mono">export</span> به‌صورت خودکار پردازش می‌شوند.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {editEnvRows.length === 0 ? (
                      <div className="text-[11px] text-slate-500 bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-4 text-center">
                        هنوز متغیر محیطی برای این پروژه ثبت نشده است. می‌توانید متغیر جدید اضافه کنید یا فایل <span className="font-mono">.env</span> بخوانید.
                      </div>
                    ) : (
                      <div className="space-y-2 max-h-72 overflow-y-auto pl-1">
                        {editEnvRows.map((row) => {
                          const isVisible = editEnvShowAll || Boolean(editEnvRevealedIds[row.id]);
                          return (
                            <div key={row.id} className="flex items-center gap-1.5">
                              <input
                                type="text"
                                dir="ltr"
                                value={row.key}
                                onChange={(e) =>
                                  setEditEnvRows((prev) =>
                                    prev.map((item) =>
                                      item.id === row.id ? { ...item, key: e.target.value } : item,
                                    ),
                                  )
                                }
                                placeholder="VARIABLE_NAME"
                                className="w-[38%] bg-[#0B0F17] border border-[#1F2937] rounded-lg px-2.5 py-1.5 text-sky-200 font-mono text-[11px] focus:outline-none focus:border-sky-500"
                              />
                              <input
                                type={isVisible ? 'text' : 'password'}
                                dir="ltr"
                                value={row.value}
                                onChange={(e) =>
                                  setEditEnvRows((prev) =>
                                    prev.map((item) =>
                                      item.id === row.id ? { ...item, value: e.target.value } : item,
                                    ),
                                  )
                                }
                                placeholder="مقدار متغیر"
                                className="flex-1 bg-[#0B0F17] border border-[#1F2937] rounded-lg px-2.5 py-1.5 text-slate-100 font-mono text-[11px] focus:outline-none focus:border-sky-500"
                              />
                              <button
                                type="button"
                                title={isVisible ? 'مخفی کردن مقدار' : 'نمایش مقدار'}
                                onClick={() =>
                                  setEditEnvRevealedIds((prev) => ({
                                    ...prev,
                                    [row.id]: !isVisible,
                                  }))
                                }
                                className="p-1.5 text-slate-400 hover:text-slate-100 bg-[#0B0F17] border border-[#1F2937] rounded-lg cursor-pointer"
                              >
                                {isVisible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                              </button>
                              <button
                                type="button"
                                title="کپی مقدار"
                                onClick={() => copyText(`edit-env-${row.id}`, row.value)}
                                className="p-1.5 text-slate-400 hover:text-sky-400 bg-[#0B0F17] border border-[#1F2937] rounded-lg cursor-pointer"
                              >
                                {copiedKey === `edit-env-${row.id}` ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                              </button>
                              <button
                                type="button"
                                title="حذف متغیر"
                                onClick={() =>
                                  setEditEnvRows((prev) => prev.filter((item) => item.id !== row.id))
                                }
                                className="p-1.5 text-slate-400 hover:text-red-400 bg-[#0B0F17] border border-[#1F2937] rounded-lg cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          const newId = makeEnvRowId();
                          setEditEnvRows((prev) => [...prev, { id: newId, key: '', value: '' }]);
                          setEditEnvRevealedIds((prev) => ({ ...prev, [newId]: true }));
                          setEnvPreviewLoaded(true);
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-400 hover:text-sky-300 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        افزودن متغیر جدید
                      </button>
                      <span className="text-[11px] text-slate-500">
                        برای اعمال تغییرات روی کانتینر در حال اجرا، پس از ذخیره یک بار دیپلوی بزنید.
                      </span>
                    </div>
                  </div>
                )}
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
    </div>
  );
}
