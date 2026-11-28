import { useEffect, useState } from 'react';

export interface PipelineStepDef {
  id: string;
  label: string;
}

export const PIPELINE_STEPS: PipelineStepDef[] = [
  { id: 'git', label: 'دریافت کد' },
  { id: 'env', label: 'محیط و شبکه' },
  { id: 'build', label: 'بیلد / ایمیج' },
  { id: 'deploy', label: 'اجرا و سلامت' },
  { id: 'caddy', label: 'دامنه و پروکسی' },
];

export function getPipelineStepIndex(step?: string): number {
  if (!step) return 0;
  if (step === 'done') return PIPELINE_STEPS.length;
  const idx = PIPELINE_STEPS.findIndex((s) => s.id === step);
  return idx >= 0 ? idx : 0;
}

export function getElapsedSeconds(
  startedAt?: string | null,
  finishedAt?: string | null,
  nowMs?: number,
): number {
  if (!startedAt) return 0;
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return 0;
  const endMs = finishedAt ? Date.parse(finishedAt) : (nowMs ?? Date.now());
  if (Number.isNaN(endMs)) return 0;
  return Math.max(0, Math.floor((endMs - startMs) / 1000));
}

export function formatElapsedClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatElapsedPersian(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return mins > 0 ? `${hrs} ساعت و ${mins} دقیقه` : `${hrs} ساعت`;
  }
  if (mins > 0) {
    return secs > 0 ? `${mins} دقیقه و ${secs} ثانیه` : `${mins} دقیقه`;
  }
  return `${secs} ثانیه`;
}

export function extractLastLogLine(logs?: string, explicitLastLine?: string): string {
  if (explicitLastLine && explicitLastLine.trim()) {
    return explicitLastLine.trim();
  }
  if (!logs) return '';
  const lines = logs.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = lines[i].replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, '').trim();
    if (cleaned) return cleaned;
  }
  return '';
}

export function useLiveNow(active: boolean): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return nowMs;
}
