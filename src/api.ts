let inMemoryToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
}

export function notifyUnauthorized(): void {
  inMemoryToken = null;
  unauthorizedHandler?.();
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'Sokkan-UI');
  if (inMemoryToken) {
    headers.set('X-Panel-Token', inMemoryToken);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...init, credentials: 'same-origin', headers });
  if (res.status === 401) {
    if (inMemoryToken) inMemoryToken = null;
    if (!url.startsWith('/api/auth/login') && !url.startsWith('/api/auth/change-password') && !url.startsWith('/api/auth/status')) {
      unauthorizedHandler?.();
    }
  }

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }

  if (!res.ok) {
    const errMsg =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `خطای سرور (${res.status})`;
    throw new ApiError(errMsg, res.status);
  }

  return data as T;
}

export interface DeployStreamProgress {
  current_step: string;
  current_step_label: string;
  progress_percent: number;
  last_log_line?: string;
}

export interface DeployStreamDone {
  status: string;
  finished_at?: string | null;
  current_step?: string;
  current_step_label?: string;
  progress_percent?: number;
}

export function streamDeploymentLogs(
  deploymentId: string,
  callbacks: {
    onInit: (logs: string, status: string, meta?: DeployStreamProgress & { started_at?: string; finished_at?: string | null }) => void;
    onChunk: (chunk: string) => void;
    onProgress?: (progress: DeployStreamProgress) => void;
    onDone: (status: string, meta?: DeployStreamDone) => void;
    onError: (err: string) => void;
  },
): () => void {
  const controller = new AbortController();

  const run = async () => {
    try {
      const headers = new Headers();
      if (inMemoryToken) {
        headers.set('X-Panel-Token', inMemoryToken);
      }
      const res = await fetch(`/api/deployments/${encodeURIComponent(deploymentId)}/stream`, {
        credentials: 'same-origin',
        headers,
        signal: controller.signal,
      });
      if (res.status === 401) {
        notifyUnauthorized();
        callbacks.onError('نشست شما منقضی شده است؛ لطفاً دوباره وارد شوید.');
        return;
      }
      if (!res.ok || !res.body) {
        callbacks.onError('اتصال به جریان لاگ‌ها برقرار نشد.');
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sawDone = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          let eventName = 'message';
          let dataLine = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith(':')) continue;
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLine += line.slice(5).trim();
            }
          }
          if (!dataLine) continue;
          try {
            const parsed = JSON.parse(dataLine) as Record<string, unknown>;
            if (eventName === 'init') {
              callbacks.onInit(String(parsed.logs ?? ''), String(parsed.status ?? 'building'), {
                current_step: String(parsed.current_step ?? ''),
                current_step_label: String(parsed.current_step_label ?? ''),
                progress_percent: Number(parsed.progress_percent ?? 0),
                last_log_line: String(parsed.last_log_line ?? ''),
                started_at: parsed.started_at ? String(parsed.started_at) : undefined,
                finished_at: parsed.finished_at ? String(parsed.finished_at) : null,
              });
            } else if (eventName === 'log') {
              callbacks.onChunk(String(parsed.chunk ?? ''));
            } else if (eventName === 'progress') {
              callbacks.onProgress?.({
                current_step: String(parsed.current_step ?? ''),
                current_step_label: String(parsed.current_step_label ?? ''),
                progress_percent: Number(parsed.progress_percent ?? 0),
                last_log_line: parsed.last_log_line ? String(parsed.last_log_line) : undefined,
              });
            } else if (eventName === 'done') {
              sawDone = true;
              const st = String(parsed.status ?? 'success');
              callbacks.onDone(st, {
                status: st,
                finished_at: parsed.finished_at ? String(parsed.finished_at) : null,
                current_step: parsed.current_step ? String(parsed.current_step) : undefined,
                current_step_label: parsed.current_step_label ? String(parsed.current_step_label) : undefined,
                progress_percent: parsed.progress_percent !== undefined ? Number(parsed.progress_percent) : undefined,
              });
            }
          } catch {
            // Ignore malformed SSE frame
          }
        }
      }
      if (!sawDone && !controller.signal.aborted) {
        callbacks.onError('اتصال به جریان لاگ قبل از پایان بیلد قطع شد.');
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        callbacks.onError(err instanceof Error ? err.message : 'قطع ارتباط جریان لاگ');
      }
    }
  };

  void run();
  return () => controller.abort();
}
