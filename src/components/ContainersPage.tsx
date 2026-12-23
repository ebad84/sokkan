import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Clock,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { apiFetch, ApiError, getAuthToken, notifyUnauthorized } from '../api';
import type { DockerContainer, DockerDiskCategory, HostDiskSnapshot, NavTab } from '../types';

type PruneStepId = 'containers' | 'images' | 'buildCache' | 'workspaces' | 'volumes' | 'refresh';

interface PruneBreakdown {
  containers: string;
  containersBytes: number;
  containersDeleted: number;
  images: string;
  imagesBytes: number;
  imagesDeleted: number;
  buildCache: string;
  buildCacheBytes: number;
  buildCacheDeleted: number;
  workspaces: string;
  workspacesBytes: number;
  workspacesDeleted: number;
  volumes: string;
  volumesBytes: number;
  volumesDeleted: number;
  totalReclaimed: string;
  totalReclaimedBytes: number;
  hostDiskBefore: HostDiskSnapshot | null;
  hostDiskAfter: HostDiskSnapshot | null;
  hostDiskFreed: string;
  hostDiskFreedBytes: number;
}

interface PruneResultPayload {
  ok: boolean;
  mode: 'standard' | 'volumes';
  reclaimedSummary: string;
  breakdown: PruneBreakdown;
  warnings?: string[];
  categories: DockerDiskCategory[];
  hostDisk?: HostDiskSnapshot | null;
  orphanWorkspacesCount?: number;
}

const STANDARD_PRUNE_STEPS: Array<{ id: PruneStepId; label: string }> = [
  { id: 'containers', label: 'کانتینرهای متوقف' },
  { id: 'images', label: 'ایمیج‌های بلااستفاده' },
  { id: 'buildCache', label: 'کش بیلد' },
  { id: 'refresh', label: 'آزادسازی و آمار' },
];

const VOLUME_PRUNE_STEPS: Array<{ id: PruneStepId; label: string }> = [
  { id: 'volumes', label: 'والیوم‌های بدون کانتینر' },
  { id: 'refresh', label: 'آزادسازی و آمار' },
];

function formatDockerCategoryLabel(type: string): string {
  const key = type.trim().toLowerCase();
  if (key === 'images') return 'ایمیج‌ها';
  if (key === 'containers') return 'کانتینرها';
  if (key === 'local volumes') return 'والیوم‌ها';
  if (key === 'build cache') return 'کش بیلد';
  return type;
}

function hasReclaimableSpace(cat: DockerDiskCategory): boolean {
  if (typeof cat.reclaimableBytes === 'number') {
    return cat.reclaimableBytes > 0;
  }
  const clean = (cat.reclaimable || '').trim();
  return Boolean(clean) && !/^0(\.0+)?\s*b\b/i.test(clean);
}

function formatTimerClock(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

interface ContainersPageProps {
  isAdmin: boolean;
  onNavigate: (tab: NavTab) => void;
}

export function ContainersPage({ isAdmin, onNavigate }: ContainersPageProps) {
  const [dockerAvailable, setDockerAvailable] = useState(true);
  const [containers, setContainers] = useState<DockerContainer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'running' | 'stopped'>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const [selectedLogs, setSelectedLogs] = useState<{
    name: string;
    id: string;
    logs: string;
    loading: boolean;
  } | null>(null);

  const [statsMap, setStatsMap] = useState<
    Record<string, { cpuPercent: number; memUsedMb: number; memLimitMb: number; memPercent: number }>
  >({});
  const [diskCategories, setDiskCategories] = useState<DockerDiskCategory[]>([]);
  const [hostDisk, setHostDisk] = useState<HostDiskSnapshot | null>(null);
  const [orphanWorkspacesCount, setOrphanWorkspacesCount] = useState(0);
  const [diskLoading, setDiskLoading] = useState(false);
  const [pruningMode, setPruningMode] = useState<'standard' | 'volumes' | null>(null);
  const [pruneStep, setPruneStep] = useState<PruneStepId | null>(null);
  const [pruneStepLabel, setPruneStepLabel] = useState('');
  const [pruneElapsedSec, setPruneElapsedSec] = useState(0);
  const [confirmPrune, setConfirmPrune] = useState(false);
  const [confirmVolumePrune, setConfirmVolumePrune] = useState(false);
  const [pruneResult, setPruneResult] = useState<PruneResultPayload | null>(null);

  const loadDiskUsage = useCallback(async () => {
    if (!isAdmin) return;
    setDiskLoading(true);
    try {
      const df = await apiFetch<{
        dockerAvailable: boolean;
        categories: DockerDiskCategory[];
        hostDisk?: HostDiskSnapshot | null;
        orphanWorkspacesCount?: number;
      }>('/api/docker/disk-usage');
      setDiskCategories(df.categories ?? []);
      setHostDisk(df.hostDisk && df.hostDisk.totalGb > 0 ? df.hostDisk : null);
      setOrphanWorkspacesCount(df.orphanWorkspacesCount ?? 0);
    } catch {
      // Keep last known stats if docker system df times out
    } finally {
      setDiskLoading(false);
    }
  }, [isAdmin]);

  const loadContainers = useCallback(
    async (withDiskRefresh = true) => {
      setLoading(true);
      setError('');
      try {
        const res = await apiFetch<{ dockerAvailable: boolean; containers: DockerContainer[] }>(
          '/api/containers',
        );
        setDockerAvailable(res.dockerAvailable);
        setContainers(res.containers);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'خطا در خواندن کانتینرهای داکر');
      } finally {
        setLoading(false);
      }
      if (withDiskRefresh && isAdmin) {
        void loadDiskUsage();
      }
    },
    [isAdmin, loadDiskUsage],
  );

  useEffect(() => {
    void loadContainers(true);
  }, [loadContainers]);

  useEffect(() => {
    if (!pruningMode) return;
    setPruneElapsedSec(0);
    const interval = setInterval(() => {
      setPruneElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, [pruningMode]);

  const handlePruneDocker = async (mode: 'standard' | 'volumes') => {
    setPruningMode(mode);
    setPruneStep(mode === 'volumes' ? 'volumes' : 'containers');
    setPruneStepLabel(
      mode === 'volumes' ? 'شروع پاک‌سازی والیوم‌های بدون کانتینر...' : 'شروع پاک‌سازی کانتینرهای متوقف‌شده...',
    );
    setError('');
    setPruneResult(null);
    setConfirmPrune(false);
    setConfirmVolumePrune(false);

    try {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      const token = getAuthToken();
      if (token) {
        headers.set('X-Panel-Token', token);
      }

      const res = await fetch('/api/docker/prune?stream=1', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ mode }),
      });

      if (res.status === 401) {
        notifyUnauthorized();
        throw new ApiError('نشست شما منقضی شده است؛ لطفاً دوباره وارد شوید.', 401);
      }
      if (!res.ok) {
        const text = await res.text();
        let msg = `خطای سرور (${res.status})`;
        try {
          const parsed = JSON.parse(text) as { error?: string };
          if (parsed.error) msg = parsed.error;
        } catch {
          if (text.trim()) msg = text.trim();
        }
        throw new Error(msg);
      }

      let finalPayload: PruneResultPayload | null = null;

      const processStreamLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let evt: {
          type?: 'step' | 'done' | 'error' | 'ping';
          step?: PruneStepId;
          label?: string;
          result?: PruneResultPayload;
          error?: string;
        };
        try {
          evt = JSON.parse(line);
        } catch {
          return;
        }
        if (evt.type === 'ping') {
          return;
        }
        if (evt.type === 'step' && evt.step) {
          setPruneStep(evt.step);
          if (evt.label) setPruneStepLabel(evt.label);
        } else if (evt.type === 'done' && evt.result) {
          finalPayload = evt.result;
        } else if (evt.type === 'error') {
          throw new Error(evt.error || 'پاک‌سازی فضای داکر با خطا مواجه شد.');
        }
      };

      if (res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            processStreamLine(rawLine);
          }
        }
        if (buffer.trim()) {
          processStreamLine(buffer);
        }
      } else {
        const rawText = await res.text();
        for (const rawLine of rawText.split('\n')) {
          processStreamLine(rawLine);
        }
      }

      if (!finalPayload) {
        throw new Error(
          'اتصال پاک‌سازی پیش از دریافت نتیجه نهایی قطع شد. لطفاً آمار دیسک را بروزرسانی و بررسی کنید.',
        );
      }

      const doneResult: PruneResultPayload = finalPayload;
      setDiskCategories(doneResult.categories ?? []);
      if (doneResult.hostDisk && doneResult.hostDisk.totalGb > 0) {
        setHostDisk(doneResult.hostDisk);
      }
      if (typeof doneResult.orphanWorkspacesCount === 'number') {
        setOrphanWorkspacesCount(doneResult.orphanWorkspacesCount);
      }
      setPruneResult(doneResult);
      await loadContainers(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'پاک‌سازی کش داکر ناموفق بود');
      void loadDiskUsage();
    } finally {
      setPruningMode(null);
      setPruneStep(null);
      setPruneStepLabel('');
    }
  };

  const handleAction = async (id: string, action: 'start' | 'stop' | 'restart' | 'remove') => {
    setBusyId(id);
    setError('');
    try {
      await apiFetch(`/api/containers/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
      setConfirmRemoveId(null);
      await loadContainers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'اجرای عملیات روی کانتینر ناموفق بود');
    } finally {
      setBusyId(null);
    }
  };

  const handleFetchLogs = async (container: DockerContainer) => {
    setSelectedLogs({ name: container.name, id: container.id, logs: '', loading: true });
    try {
      const res = await apiFetch<{ logs: string }>(
        `/api/containers/${encodeURIComponent(container.id)}/logs?tail=250`,
      );
      setSelectedLogs({ name: container.name, id: container.id, logs: res.logs, loading: false });
    } catch (err) {
      setSelectedLogs({
        name: container.name,
        id: container.id,
        logs: err instanceof Error ? err.message : 'خطا در خواندن لاگ',
        loading: false,
      });
    }
  };

  const handleFetchStats = async (id: string) => {
    try {
      const s = await apiFetch<{
        cpuPercent: number;
        memUsedMb: number;
        memLimitMb: number;
        memPercent: number;
      }>(`/api/containers/${encodeURIComponent(id)}/stats`);
      setStatsMap((prev) => ({ ...prev, [id]: s }));
    } catch {
      // Ignore transient stats error
    }
  };

  const filtered = containers.filter((c) => {
    const matchesSearch =
      !search.trim() ||
      c.name.toLowerCase().includes(search.toLowerCase()) ||
      c.image.toLowerCase().includes(search.toLowerCase());
    const isRunning = c.state === 'running';
    const matchesState =
      filter === 'all' || (filter === 'running' && isRunning) || (filter === 'stopped' && !isRunning);
    return matchesSearch && matchesState;
  });

  return (
    <div className="space-y-6">
      {!dockerAvailable && !loading && (
        <div className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-amber-400">
            <Box className="w-4 h-4" />
            <span>سوکت Docker در این محیط متصل نیست</span>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed max-w-3xl">
            در محیط پیش‌نمایش ابری دسترسی به <code className="text-sky-400">/var/run/docker.sock</code> وجود ندارد.
            به محض اجرای همین پنل روی VPS با فایل Compose تولیدشده، تمام کانتینرهای سرور (سرویس‌های دیپلوی‌شده، Caddy و ...)
            در این بخش بدون نیاز به Portainer قابل کنترل، ری‌استارت و مشاهده لاگ خواهند بود.
          </p>
          {isAdmin && (
            <button
              type="button"
              onClick={() => onNavigate('provisioning')}
              className="px-4 py-2 text-xs font-semibold bg-sky-500 hover:bg-sky-400 text-slate-950 rounded-lg cursor-pointer"
            >
              مشاهده فایل‌های نصب روی VPS
            </button>
          )}
        </div>
      )}

      {dockerAvailable && isAdmin && (
        <div
          className={`bg-[#111827] border rounded-xl p-4 space-y-3.5 transition-colors ${
            pruningMode
              ? 'border-amber-500/40'
              : pruneResult
                ? 'border-emerald-500/35'
                : 'border-[#1F2937]'
          }`}
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-2 min-w-0 flex-1">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200 flex-wrap">
                {pruningMode ? (
                  <Loader2 className="w-4 h-4 text-amber-400 animate-spin" />
                ) : (
                  <HardDrive className="w-4 h-4 text-sky-400" />
                )}
                <span>مصرف فضای دیسک سرور و پاک‌سازی داکر</span>
                <button
                  type="button"
                  disabled={diskLoading || pruningMode !== null}
                  onClick={() => void loadDiskUsage()}
                  title="بروزرسانی آمار فضای دیسک"
                  className="p-1 text-slate-400 hover:text-slate-200 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${diskLoading ? 'animate-spin text-sky-400' : ''}`} />
                </button>
                {orphanWorkspacesCount > 0 && (
                  <span className="text-[11px] font-normal px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/25 text-amber-300">
                    {orphanWorkspacesCount} پوشه کاری بدون پروژه (برای حفاظت داده حفظ می‌شود)
                  </span>
                )}
              </div>

              {hostDisk && hostDisk.totalGb > 0 && (
                <div className="space-y-1 max-w-xl">
                  <div className="flex items-center justify-between text-[11px] text-slate-300 font-mono tabular-nums">
                    <span className="font-sans text-slate-400">
                      فضای آزاد سرور:{' '}
                      <strong dir="ltr" className="inline-block text-slate-100 font-mono">
                        {hostDisk.freeGb} GB
                      </strong>{' '}
                      از{' '}
                      <span dir="ltr" className="inline-block font-mono">
                        {hostDisk.totalGb} GB
                      </span>
                    </span>
                    <span
                      dir="ltr"
                      className={
                        hostDisk.percent >= 90
                          ? 'text-red-400 font-semibold'
                          : hostDisk.percent >= 75
                            ? 'text-amber-400 font-semibold'
                            : 'text-emerald-400'
                      }
                    >
                      {hostDisk.usedGb} GB ({hostDisk.percent}%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full bg-[#0B0F17] border border-[#1F2937] rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${
                        hostDisk.percent >= 90
                          ? 'bg-red-500'
                          : hostDisk.percent >= 75
                            ? 'bg-amber-400'
                            : 'bg-sky-400'
                      }`}
                      style={{ width: `${Math.min(100, Math.max(2, hostDisk.percent))}%` }}
                    />
                  </div>
                </div>
              )}

              {diskCategories.length > 0 ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400 font-mono tabular-nums">
                  {diskCategories.map((cat, idx) => (
                    <span key={cat.type} className="inline-flex items-center gap-1.5">
                      {idx > 0 && <span className="text-slate-600">·</span>}
                      <span className="text-slate-300 font-sans">{formatDockerCategoryLabel(cat.type)}:</span>
                      <span dir="ltr">{cat.size}</span>
                      {hasReclaimableSpace(cat) && (
                        <span className="text-amber-400">
                          (<span dir="ltr">{cat.reclaimable}</span> قابل آزادسازی)
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              ) : diskLoading ? (
                <p className="text-xs text-slate-400 flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400" />
                  در حال محاسبه مصرف فضای داکر...
                </p>
              ) : (
                <p className="text-xs text-slate-400">
                  پاک‌سازی کانتینرهای متوقف‌شده، ایمیج‌های بلااستفاده و کش بیلد؛ فضاهای کاری و والیوم‌ها حفظ می‌شوند.
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {confirmPrune ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={pruningMode !== null}
                    onClick={() => void handlePruneDocker('standard')}
                    className="px-3.5 py-2 text-xs font-semibold bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 rounded-lg cursor-pointer whitespace-nowrap flex items-center gap-1.5"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    تایید پاک‌سازی کامل کش و ایمیج
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmPrune(false)}
                    className="px-2.5 py-2 text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    انصراف
                  </button>
                </div>
              ) : confirmVolumePrune ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={pruningMode !== null}
                    onClick={() => void handlePruneDocker('volumes')}
                    className="px-3.5 py-2 text-xs font-semibold bg-red-500 hover:bg-red-400 disabled:opacity-50 text-white rounded-lg cursor-pointer whitespace-nowrap flex items-center gap-1.5"
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    تایید حذف والیوم‌های بدون کانتینر
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmVolumePrune(false)}
                    className="px-2.5 py-2 text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    انصراف
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={pruningMode !== null}
                    onClick={() => {
                      setConfirmVolumePrune(false);
                      setConfirmPrune(true);
                    }}
                    className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#0B0F17] border border-[#1F2937] hover:border-amber-500/40 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap flex items-center gap-1.5"
                  >
                    {pruningMode === 'standard' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    {pruningMode === 'standard' ? 'در حال پاک‌سازی...' : 'پاک‌سازی کش و ایمیج‌ها'}
                  </button>
                  <button
                    type="button"
                    disabled={pruningMode !== null}
                    onClick={() => {
                      setConfirmPrune(false);
                      setConfirmVolumePrune(true);
                    }}
                    title="حذف والیوم‌های بدون کانتینر"
                    className="px-3 py-2 text-xs font-medium text-red-300 bg-[#0B0F17] border border-[#1F2937] hover:border-red-500/40 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap flex items-center gap-1.5"
                  >
                    {pruningMode === 'volumes' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-red-400" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                    حذف والیوم‌های یتیم
                  </button>
                </>
              )}
            </div>
          </div>

          {confirmPrune && !pruningMode && (
            <div className="bg-amber-500/10 border border-amber-500/25 rounded-lg px-3.5 py-2.5 text-[11px] text-amber-200 leading-relaxed">
              کانتینرهای متوقف‌شده، تمام ایمیج‌های بلااستفاده، کل کش بیلد و پوشه‌های کاری باقی‌مانده از پروژه‌های حذف‌شده پاک می‌شوند. کانتینرهای در حال اجرا، شبکه‌های خصوصی و والیوم‌ها دست‌نخورده می‌مانند.
            </div>
          )}

          {confirmVolumePrune && !pruningMode && (
            <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-3.5 py-2.5 text-[11px] text-red-300 leading-relaxed flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
              <span>
                هشدار: تمام والیوم‌هایی که به هیچ کانتینری متصل نیستند (از جمله دیتابیس پروژه‌ها یا سرویس‌های حذف‌شده) برای همیشه پاک می‌شوند. والیوم کانتینرهای موجود حذف نمی‌شود.
              </span>
            </div>
          )}

          {/* Live Animated Prune Progress Panel */}
          {pruningMode && (() => {
            const steps = pruningMode === 'volumes' ? VOLUME_PRUNE_STEPS : STANDARD_PRUNE_STEPS;
            const activeIdx = Math.max(
              0,
              steps.findIndex((s) => s.id === pruneStep),
            );
            const progressPct = Math.round(((activeIdx + 0.5) / steps.length) * 100);
            return (
              <div className="bg-[#0B0F17] border border-amber-500/30 rounded-lg p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-3 flex-wrap text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <Loader2 className="w-4 h-4 text-amber-400 animate-spin shrink-0" />
                    <span className="text-slate-100 font-medium truncate">
                      {pruneStepLabel || 'در حال پاک‌سازی فضای داکر...'}
                    </span>
                  </div>
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-amber-500/10 text-amber-300 border border-amber-500/25">
                    <Clock className="w-3 h-3" />
                    {formatTimerClock(pruneElapsedSec)}
                  </span>
                </div>

                {/* Animated progress bar */}
                <div className="h-1.5 w-full bg-[#1F2937] rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-l from-amber-400 via-sky-400 to-emerald-400 rounded-full transition-all duration-500 animate-pulse"
                    style={{ width: `${Math.max(15, Math.min(95, progressPct))}%` }}
                  />
                </div>

                {/* Step chips */}
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  {steps.map((step, idx) => {
                    const isDone = idx < activeIdx;
                    const isCurrent = idx === activeIdx;
                    return (
                      <div key={step.id} className="flex items-center gap-1.5">
                        {idx > 0 && <span className="text-slate-600">←</span>}
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border transition-colors ${
                            isDone
                              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                              : isCurrent
                                ? 'bg-amber-500/15 border-amber-500/40 text-amber-200 font-medium'
                                : 'bg-[#111827] border-[#1F2937] text-slate-500'
                          }`}
                        >
                          {isDone ? (
                            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                          ) : isCurrent ? (
                            <Loader2 className="w-3 h-3 animate-spin text-amber-400" />
                          ) : (
                            <span className="w-1.5 h-1.5 rounded-full bg-slate-600" />
                          )}
                          {step.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}

          {/* Success Breakdown Summary */}
          {!pruningMode && pruneResult && (
            <div className="bg-emerald-500/10 border border-emerald-500/25 rounded-lg p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-medium text-emerald-300">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>{pruneResult.reclaimedSummary}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setPruneResult(null)}
                  className="text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px] font-mono tabular-nums">
                {pruneResult.mode === 'volumes' ? (
                  <div className="bg-[#0B0F17]/80 border border-emerald-500/20 rounded-md px-2.5 py-1.5 sm:col-span-2">
                    <div className="text-slate-400 font-sans text-[10px]">
                      والیوم‌های یتیم
                      {pruneResult.breakdown.volumesDeleted > 0
                        ? ` (${pruneResult.breakdown.volumesDeleted} مورد)`
                        : ''}
                    </div>
                    <div dir="ltr" className="text-emerald-300 font-semibold mt-0.5 text-right">
                      {pruneResult.breakdown.volumes}
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="bg-[#0B0F17]/80 border border-emerald-500/20 rounded-md px-2.5 py-1.5">
                      <div className="text-slate-400 font-sans text-[10px]">
                        کانتینرهای متوقف
                        {pruneResult.breakdown.containersDeleted > 0
                          ? ` (${pruneResult.breakdown.containersDeleted})`
                          : ''}
                      </div>
                      <div dir="ltr" className="text-slate-200 font-semibold mt-0.5 text-right">
                        {pruneResult.breakdown.containers}
                      </div>
                    </div>
                    <div className="bg-[#0B0F17]/80 border border-emerald-500/20 rounded-md px-2.5 py-1.5">
                      <div className="text-slate-400 font-sans text-[10px]">
                        ایمیج‌ها
                        {pruneResult.breakdown.imagesDeleted > 0
                          ? ` (${pruneResult.breakdown.imagesDeleted})`
                          : ''}
                      </div>
                      <div dir="ltr" className="text-slate-200 font-semibold mt-0.5 text-right">
                        {pruneResult.breakdown.images}
                      </div>
                    </div>
                    <div className="bg-[#0B0F17]/80 border border-emerald-500/20 rounded-md px-2.5 py-1.5">
                      <div className="text-slate-400 font-sans text-[10px]">
                        کش بیلد
                        {pruneResult.breakdown.buildCacheDeleted > 0
                          ? ` (${pruneResult.breakdown.buildCacheDeleted})`
                          : ''}
                      </div>
                      <div dir="ltr" className="text-slate-200 font-semibold mt-0.5 text-right">
                        {pruneResult.breakdown.buildCache}
                      </div>
                    </div>
                    <div className="bg-[#0B0F17]/80 border border-emerald-500/20 rounded-md px-2.5 py-1.5">
                      <div className="text-slate-400 font-sans text-[10px]">
                        فضاهای کاری یتیم
                        {pruneResult.breakdown.workspacesDeleted > 0
                          ? ` (${pruneResult.breakdown.workspacesDeleted})`
                          : ''}
                      </div>
                      <div dir="ltr" className="text-slate-200 font-semibold mt-0.5 text-right">
                        {pruneResult.breakdown.workspaces}
                      </div>
                    </div>
                  </>
                )}
                <div className="bg-emerald-500/15 border border-emerald-500/30 rounded-md px-2.5 py-1.5">
                  <div className="text-emerald-200/80 font-sans text-[10px]">مجموع آزادشده</div>
                  <div dir="ltr" className="text-emerald-300 font-bold mt-0.5 text-right">
                    {pruneResult.breakdown.totalReclaimed}
                  </div>
                </div>
              </div>
              {pruneResult.breakdown.hostDiskBefore && pruneResult.breakdown.hostDiskAfter && (
                <div className="text-[11px] text-slate-300 flex flex-wrap items-center gap-2 font-mono tabular-nums">
                  <span className="font-sans text-slate-400">فضای آزاد دیسک سرور:</span>
                  <span dir="ltr">{pruneResult.breakdown.hostDiskBefore.freeGb} GB</span>
                  <span className="text-slate-500">←</span>
                  <span dir="ltr" className="text-emerald-300 font-semibold">
                    {pruneResult.breakdown.hostDiskAfter.freeGb} GB
                  </span>
                  <span className="text-slate-500">
                    (از <span dir="ltr">{pruneResult.breakdown.hostDiskAfter.totalGb} GB</span>)
                  </span>
                </div>
              )}
              {pruneResult.warnings && pruneResult.warnings.length > 0 && (
                <div className="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-md px-2.5 py-1.5 space-y-0.5">
                  {pruneResult.warnings.map((w, i) => (
                    <div key={i}>• {w}</div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden">
        <div className="p-4 border-b border-[#1F2937] flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-3 flex-1">
            <div className="relative flex-1 max-w-xs">
              <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="جستجو نام کانتینر یا ایمیج..."
                className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg pr-9 pl-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div className="flex items-center gap-1 p-1 bg-[#0B0F17] border border-[#1F2937] rounded-lg">
              {(['all', 'running', 'stopped'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setFilter(tab)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    filter === tab
                      ? 'bg-[#1F2937] text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab === 'all' ? 'همه' : tab === 'running' ? 'در حال اجرا' : 'متوقف'}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadContainers(true)}
            className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#0B0F17] border border-[#1F2937] hover:border-slate-600 rounded-lg flex items-center gap-2 cursor-pointer whitespace-nowrap self-start"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            بروزرسانی لیست
          </button>
        </div>

        {error && (
          <div className="m-4 p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-400">
            {error}
          </div>
        )}

        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((n) => (
              <div key={n} className="h-12 bg-[#0B0F17] rounded-lg animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-400">
            {dockerAvailable
              ? 'کانتینری با فیلتر فعلی پیدا نشد.'
              : 'لیست کانتینرها پس از نصب روی سرور VPS در این جدول نمایش داده می‌شود.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-right">
              <thead className="bg-[#0B0F17] text-slate-400 border-b border-[#1F2937]">
                <tr>
                  <th className="py-3 px-4 font-medium">نام کانتینر</th>
                  <th className="py-3 px-4 font-medium">ایمیج</th>
                  <th className="py-3 px-4 font-medium">پورت‌ها و شبکه</th>
                  <th className="py-3 px-4 font-medium">وضعیت</th>
                  <th className="py-3 px-4 font-medium">منابع</th>
                  <th className="py-3 px-4 font-medium text-left">عملیات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2937]">
                {filtered.map((c) => {
                  const isRunning = c.state === 'running';
                  const st = statsMap[c.id];
                  return (
                    <tr key={c.id} className="hover:bg-slate-800/30 transition-colors">
                      <td className="py-3 px-4">
                        <div className="font-mono font-medium text-slate-100">{c.name}</div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          <span className="font-mono">{c.shortId}</span>
                          {c.managedByPanel && ' · مدیریت‌شده توسط سکان'}
                          {c.adopted && ' · ثبت‌شده از Docker'}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-300 max-w-[200px] truncate">
                        {c.image}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-400 tabular-nums">
                        {c.ports.length > 0 ? c.ports.slice(0, 2).join(' · ') : 'داخلی'}
                        {c.networks.length > 0 && (
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {c.networks.join(', ')}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`font-medium ${
                            isRunning ? 'text-emerald-400' : 'text-slate-400'
                          }`}
                        >
                          {isRunning ? 'فعال' : 'متوقف'}
                        </span>
                        <div className="text-[11px] text-slate-500 mt-0.5">{c.status}</div>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-300">
                        {st ? (
                          <div>
                            <div>CPU {st.cpuPercent}%</div>
                            <div className="text-[11px] text-slate-400">
                              {st.memUsedMb} MB ({st.memPercent}%)
                            </div>
                          </div>
                        ) : isRunning ? (
                          <button
                            type="button"
                            onClick={() => handleFetchStats(c.id)}
                            className="text-sky-400 hover:text-sky-300 cursor-pointer"
                          >
                            اندازه‌گیری
                          </button>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center justify-end gap-1.5">
                          {isAdmin && !c.managedByPanel && (
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              title={c.adopted ? 'حذف ثبت؛ خود کانتینر حذف نمی‌شود' : 'ثبت کانتینر موجود بدون ایجاد پروژه یا تغییر Docker'}
                              className="px-2 py-1 rounded-lg border border-sky-800 text-sky-300 hover:bg-sky-950 disabled:opacity-50"
                              onClick={async () => {
                                setBusyId(c.id);
                                try {
                                  await apiFetch(`/api/containers/${encodeURIComponent(c.id)}/adopt`, { method: c.adopted ? 'DELETE' : 'POST' });
                                  await loadContainers(false);
                                } catch (err) {
                                  setError(err instanceof Error ? err.message : 'ثبت کانتینر ناموفق بود');
                                } finally { setBusyId(null); }
                              }}
                            >{c.adopted ? 'لغو ثبت' : 'ثبت کانتینر'}</button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleFetchLogs(c)}
                            title="مشاهده لاگ"
                            className="p-2 rounded-lg bg-[#0B0F17] border border-[#1F2937] hover:border-sky-500/50 text-slate-300 cursor-pointer"
                          >
                            <Terminal className="w-3.5 h-3.5" />
                          </button>
                          {isRunning ? (
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              onClick={() => handleAction(c.id, 'stop')}
                              title="توقف"
                              className="p-2 rounded-lg bg-[#0B0F17] border border-[#1F2937] hover:border-amber-500/50 text-amber-400 cursor-pointer"
                            >
                              <Square className="w-3.5 h-3.5" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              onClick={() => handleAction(c.id, 'start')}
                              title="شروع"
                              className="p-2 rounded-lg bg-[#0B0F17] border border-[#1F2937] hover:border-emerald-500/50 text-emerald-400 cursor-pointer"
                            >
                              <Play className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busyId === c.id}
                            onClick={() => handleAction(c.id, 'restart')}
                            title="ری‌استارت"
                            className="p-2 rounded-lg bg-[#0B0F17] border border-[#1F2937] hover:border-sky-500/50 text-sky-400 cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>

                          {confirmRemoveId === c.id ? (
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              onClick={() => handleAction(c.id, 'remove')}
                              className="px-2.5 py-1.5 rounded-lg bg-red-500 text-white text-[11px] font-medium cursor-pointer whitespace-nowrap"
                            >
                              تایید حذف
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmRemoveId(c.id)}
                              title="حذف کانتینر"
                              className="p-2 rounded-lg bg-[#0B0F17] border border-[#1F2937] hover:border-red-500/50 text-red-400 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Container Logs Modal */}
      {selectedLogs && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-4xl bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden flex flex-col max-h-[85vh]">
            <div className="px-5 py-3.5 border-b border-[#1F2937] flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Terminal className="w-4 h-4 text-sky-400" />
                <span>لاگ زنده کانتینر</span>
                <span className="font-mono text-xs text-slate-400">{selectedLogs.name}</span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedLogs(null)}
                className="p-1.5 text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="p-5 bg-[#0B0F17] text-xs font-mono text-slate-300 overflow-auto flex-1 whitespace-pre-wrap leading-relaxed">
              {selectedLogs.loading
                ? 'در حال دریافت لاگ از داکر...'
                : selectedLogs.logs || 'خروجی لاگی ثبت نشده است.'}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
