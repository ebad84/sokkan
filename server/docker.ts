import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DockerTarget {
  socketPath?: string;
  host?: string;
  port?: number;
}

export function resolveDockerTarget(): DockerTarget | null {
  const envHost = process.env.DOCKER_HOST?.trim();
  if (envHost) {
    if (envHost.startsWith('unix://')) {
      const p = envHost.slice('unix://'.length);
      return fs.existsSync(p) ? { socketPath: p } : null;
    }
    if (envHost.startsWith('tcp://') || envHost.startsWith('http://')) {
      const normalized = envHost.replace(/^tcp:\/\//, 'http://');
      try {
        const u = new URL(normalized);
        return { host: u.hostname, port: Number(u.port || 2375) };
      } catch {
        return null;
      }
    }
  }
  const defaultSock = '/var/run/docker.sock';
  if (fs.existsSync(defaultSock)) {
    return { socketPath: defaultSock };
  }
  return null;
}

const MAX_DOCKER_RESPONSE_BYTES = 16 * 1024 * 1024;

function dockerRequest<T>(
  method: string,
  reqPath: string,
  body?: unknown,
  timeoutMs = 5000,
): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const target = resolveDockerTarget();
    if (!target) {
      reject(new Error('DOCKER_UNAVAILABLE'));
      return;
    }

    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const options: http.RequestOptions = {
      method,
      path: reqPath,
      timeout: timeoutMs,
      headers: payload
        ? {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          }
        : undefined,
      ...(target.socketPath
        ? { socketPath: target.socketPath }
        : { host: target.host, port: target.port }),
    };

    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let overflowed = false;
      res.on('data', (c: Buffer) => {
        if (overflowed) return;
        totalBytes += c.length;
        if (totalBytes > MAX_DOCKER_RESPONSE_BYTES) {
          overflowed = true;
          req.destroy(new Error('DOCKER_RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (overflowed) return;
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = raw;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = raw;
        }
        resolve({ status: res.statusCode ?? 500, data: parsed as T });
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('DOCKER_TIMEOUT'));
    });
    req.on('error', (err) => reject(err));

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

function dockerRawRequest(reqPath: string, timeoutMs = 5000): Promise<{ status: number; buffer: Buffer }> {
  return new Promise((resolve, reject) => {
    const target = resolveDockerTarget();
    if (!target) {
      reject(new Error('DOCKER_UNAVAILABLE'));
      return;
    }
    const options: http.RequestOptions = {
      method: 'GET',
      path: reqPath,
      timeout: timeoutMs,
      ...(target.socketPath
        ? { socketPath: target.socketPath }
        : { host: target.host, port: target.port }),
    };
    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let overflowed = false;
      res.on('data', (c: Buffer) => {
        if (overflowed) return;
        totalBytes += c.length;
        if (totalBytes > MAX_DOCKER_RESPONSE_BYTES) {
          overflowed = true;
          req.destroy(new Error('DOCKER_RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (overflowed) return;
        resolve({ status: res.statusCode ?? 500, buffer: Buffer.concat(chunks) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('DOCKER_TIMEOUT')));
    req.on('error', (err) => reject(err));
    req.end();
  });
}

export async function isDockerAvailable(): Promise<boolean> {
  try {
    const res = await dockerRequest<string>('GET', '/_ping', undefined, 2000);
    return res.status === 200;
  } catch {
    return false;
  }
}

export async function isGitAvailable(): Promise<boolean> {
  try {
    await execFileAsync('git', ['--version'], { timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

export interface DockerContainerSummary {
  id: string;
  shortId: string;
  name: string;
  image: string;
  state: string;
  status: string;
  createdAt: string;
  ports: string[];
  networks: string[];
  managedByPanel: boolean;
  ownerUserId?: string;
  projectSlug?: string;
  serviceSlug?: string;
}

interface RawDockerContainer {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Status?: string;
  Created?: number;
  Labels?: Record<string, string>;
  Ports?: Array<{ PrivatePort?: number; PublicPort?: number; Type?: string }>;
  NetworkSettings?: { Networks?: Record<string, unknown> };
}

export async function listDockerContainers(): Promise<DockerContainerSummary[]> {
  const res = await dockerRequest<RawDockerContainer[]>('GET', '/containers/json?all=1');
  if (res.status !== 200 || !Array.isArray(res.data)) {
    throw new Error('خطا در دریافت لیست کانتینرها از داکر');
  }

  return res.data.map((c) => {
    const rawName = c.Names?.[0] ?? c.Id.slice(0, 12);
    const name = rawName.startsWith('/') ? rawName.slice(1) : rawName;
    const ports = (c.Ports ?? []).map((p) =>
      p.PublicPort
        ? `${p.PublicPort}->${p.PrivatePort}/${p.Type ?? 'tcp'}`
        : `${p.PrivatePort}/${p.Type ?? 'tcp'}`,
    );
    const networks = Object.keys(c.NetworkSettings?.Networks ?? {});
    return {
      id: c.Id,
      shortId: c.Id.slice(0, 12),
      name,
      image: c.Image ?? '',
      state: c.State ?? 'unknown',
      status: c.Status ?? '',
      createdAt: c.Created ? new Date(c.Created * 1000).toISOString() : '',
      ports: Array.from(new Set(ports)),
      networks,
      managedByPanel:
        c.Labels?.['sokkan.managed'] === 'true' || c.Labels?.['sokanyar.managed'] === 'true',
      ownerUserId: c.Labels?.['sokkan.owner'],
      projectSlug: c.Labels?.['sokkan.project'],
      serviceSlug: c.Labels?.['sokkan.service'],
    };
  });
}

/** Lists container names belonging to a Docker Compose project (label-filtered, safe for slug prefixes). */
export async function listComposeContainersForProject(projectName: string): Promise<string[]> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(projectName)) return [];
  try {
    const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${projectName}`] }));
    const res = await dockerRequest<Array<{ Names?: string[] }>>('GET', `/containers/json?all=1&filters=${filters}`);
    if (res.status !== 200 || !Array.isArray(res.data)) return [];
    return res.data
      .map((c) => String(c.Names?.[0] ?? '').replace(/^\//, ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function performContainerAction(
  containerId: string,
  action: 'start' | 'stop' | 'restart' | 'remove',
): Promise<void> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(containerId)) {
    throw new Error('شناسه کانتینر نامعتبر است');
  }
  if (action === 'remove') {
    const res = await dockerRequest<unknown>('DELETE', `/containers/${containerId}?force=1`, undefined, 10000);
    if (res.status >= 400) {
      throw new Error(`حذف کانتینر ناموفق بود (${res.status})`);
    }
    return;
  }
  const res = await dockerRequest<unknown>(
    'POST',
    `/containers/${containerId}/${action}`,
    undefined,
    15000,
  );
  if (res.status >= 400 && res.status !== 304) {
    throw new Error(`اجرای عملیات ${action} ناموفق بود (${res.status})`);
  }
}

function stripDockerMultiplexHeader(buf: Buffer): string {
  const lines: string[] = [];
  let offset = 0;
  let looksMultiplexed = true;
  while (offset + 8 <= buf.length) {
    const streamType = buf[offset];
    if (
      (streamType !== 1 && streamType !== 2 && streamType !== 0) ||
      buf[offset + 1] !== 0 ||
      buf[offset + 2] !== 0 ||
      buf[offset + 3] !== 0
    ) {
      looksMultiplexed = false;
      break;
    }
    const frameLen = buf.readUInt32BE(offset + 4);
    offset += 8;
    if (offset + frameLen > buf.length) {
      looksMultiplexed = false;
      break;
    }
    lines.push(buf.subarray(offset, offset + frameLen).toString('utf8'));
    offset += frameLen;
  }
  if (looksMultiplexed && lines.length > 0) {
    return lines.join('');
  }
  return buf.toString('utf8');
}

export async function getContainerLogs(containerId: string, tail = 200): Promise<string> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(containerId)) {
    throw new Error('شناسه کانتینر نامعتبر است');
  }
  const safeTail = Math.min(Math.max(10, tail), 1000);
  const res = await dockerRawRequest(
    `/containers/${containerId}/logs?stdout=1&stderr=1&timestamps=1&tail=${safeTail}`,
    8000,
  );
  if (res.status >= 400) {
    throw new Error(`خواندن لاگ کانتینر ناموفق بود (${res.status})`);
  }
  return stripDockerMultiplexHeader(res.buffer);
}

export interface ContainerStatSnapshot {
  cpuPercent: number;
  memUsedMb: number;
  memLimitMb: number;
  memPercent: number;
}

interface RawDockerStats {
  cpu_stats?: {
    cpu_usage?: { total_usage?: number };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  precpu_stats?: {
    cpu_usage?: { total_usage?: number };
    system_cpu_usage?: number;
  };
  memory_stats?: {
    usage?: number;
    limit?: number;
    stats?: { cache?: number; inactive_file?: number };
  };
}

export async function getContainerStats(containerId: string): Promise<ContainerStatSnapshot> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(containerId)) {
    throw new Error('شناسه کانتینر نامعتبر است');
  }
  const res = await dockerRequest<RawDockerStats>(
    'GET',
    `/containers/${containerId}/stats?stream=false`,
    undefined,
    5000,
  );
  if (res.status !== 200 || !res.data) {
    throw new Error('خواندن آمار مصرف منابع ممکن نشد');
  }
  const cpuDelta =
    (res.data.cpu_stats?.cpu_usage?.total_usage ?? 0) -
    (res.data.precpu_stats?.cpu_usage?.total_usage ?? 0);
  const sysDelta =
    (res.data.cpu_stats?.system_cpu_usage ?? 0) -
    (res.data.precpu_stats?.system_cpu_usage ?? 0);
  const cpus = res.data.cpu_stats?.online_cpus || 1;
  const cpuPercent =
    sysDelta > 0 && cpuDelta > 0 ? Number(((cpuDelta / sysDelta) * cpus * 100).toFixed(2)) : 0;

  const cache =
    res.data.memory_stats?.stats?.inactive_file ??
    res.data.memory_stats?.stats?.cache ??
    0;
  const memBytes = Math.max(0, (res.data.memory_stats?.usage ?? 0) - cache);
  const limitBytes = res.data.memory_stats?.limit ?? 1;
  const memUsedMb = Math.round(memBytes / (1024 * 1024));
  const memLimitMb = Math.round(limitBytes / (1024 * 1024));
  const memPercent = Number(((memBytes / limitBytes) * 100).toFixed(1));

  return { cpuPercent, memUsedMb, memLimitMb, memPercent };
}

export interface DockerNetworkContainerMember {
  id: string;
  name: string;
  ipv4Address: string;
}

export interface DockerNetworkInspect {
  id: string;
  name: string;
  driver: string;
  internal: boolean;
  subnet: string;
  containers: DockerNetworkContainerMember[];
}

interface RawDockerNetwork {
  Id?: string;
  Name?: string;
  Driver?: string;
  Internal?: boolean;
  IPAM?: { Config?: Array<{ Subnet?: string }> };
  Containers?: Record<
    string,
    {
      Name?: string;
      IPv4Address?: string;
    }
  >;
}

export async function inspectDockerNetwork(networkName: string): Promise<DockerNetworkInspect | null> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(networkName)) {
    return null;
  }
  try {
    const res = await dockerRequest<RawDockerNetwork>(
      'GET',
      `/networks/${encodeURIComponent(networkName)}`,
    );
    if (res.status !== 200 || !res.data || !res.data.Name) {
      return null;
    }
    const containers = Object.entries(res.data.Containers ?? {}).map(([id, info]) => ({
      id,
      name: info.Name ?? id.slice(0, 12),
      ipv4Address: (info.IPv4Address ?? '').split('/')[0],
    }));
    const subnet = res.data.IPAM?.Config?.[0]?.Subnet ?? '';
    return {
      id: res.data.Id ?? '',
      name: res.data.Name,
      driver: res.data.Driver ?? 'bridge',
      internal: Boolean(res.data.Internal),
      subnet,
      containers,
    };
  } catch {
    return null;
  }
}

export async function createDockerNetwork(
  networkName: string,
  options?: { internal?: boolean; subnet?: string; ownerUserId?: string },
): Promise<void> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(networkName)) {
    throw new Error('نام شبکه داکر نامعتبر است.');
  }
  const existing = await inspectDockerNetwork(networkName);
  if (existing) {
    return;
  }

  const body: Record<string, unknown> = {
    Name: networkName,
    Driver: 'bridge',
    CheckDuplicate: true,
    Internal: Boolean(options?.internal),
    Labels: {
      'sokkan.managed': 'true',
      ...(options?.ownerUserId ? { 'sokkan.owner': options.ownerUserId } : {}),
    },
  };

  if (options?.subnet?.trim()) {
    body.IPAM = {
      Driver: 'default',
      Config: [{ Subnet: options.subnet.trim() }],
    };
  }

  const res = await dockerRequest<{ message?: string }>('POST', '/networks/create', body, 8000);
  if (res.status >= 400) {
    const msg =
      res.data && typeof res.data === 'object' && 'message' in res.data && res.data.message
        ? String(res.data.message)
        : `ایجاد شبکه داکر ناموفق بود (${res.status})`;
    throw new Error(msg);
  }
}

export async function ensureDockerNetwork(
  networkName: string,
  options?: { internal?: boolean; subnet?: string; ownerUserId?: string },
): Promise<void> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(networkName)) {
    return;
  }
  const existing = await inspectDockerNetwork(networkName);
  if (existing) {
    return;
  }
  await createDockerNetwork(networkName, options).catch(() => {});
}

export async function connectContainerToNetwork(
  containerNameOrId: string,
  networkName: string,
  aliases?: string[],
): Promise<boolean> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(containerNameOrId) || !/^[a-zA-Z0-9_.-]+$/.test(networkName)) {
    return false;
  }
  try {
    const inspect = await inspectDockerNetwork(networkName);
    if (
      inspect &&
      inspect.containers.some(
        (c) => c.name === containerNameOrId || c.id === containerNameOrId,
      )
    ) {
      return true;
    }

    const endpointConfig: Record<string, unknown> = {};
    const cleanAliases = (aliases ?? []).filter((a) => /^[a-zA-Z0-9_.-]+$/.test(a));
    if (cleanAliases.length > 0) {
      endpointConfig.Aliases = cleanAliases;
    }

    const res = await dockerRequest<unknown>(
      'POST',
      `/networks/${encodeURIComponent(networkName)}/connect`,
      {
        Container: containerNameOrId,
        EndpointConfig: endpointConfig,
      },
      6000,
    );
    if (res.status >= 200 && res.status < 300) {
      return true;
    }
    if (res.status === 403 || res.status === 409) {
      // Docker returns 403 when the endpoint already exists; verify actual membership instead of trusting it.
      const after = await inspectDockerNetwork(networkName);
      return Boolean(
        after &&
          after.containers.some((c) => c.name === containerNameOrId || c.id === containerNameOrId),
      );
    }
    return false;
  } catch {
    return false;
  }
}

export async function disconnectContainerFromNetwork(
  containerNameOrId: string,
  networkName: string,
): Promise<void> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(containerNameOrId) || !/^[a-zA-Z0-9_.-]+$/.test(networkName)) {
    return;
  }
  try {
    await dockerRequest<unknown>(
      'POST',
      `/networks/${encodeURIComponent(networkName)}/disconnect`,
      {
        Container: containerNameOrId,
        Force: true,
      },
      6000,
    );
  } catch {
    // Ignore if container or network is not currently attached
  }
}

export async function removeDockerNetwork(networkName: string): Promise<void> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(networkName)) return;
  if (['bridge', 'host', 'none', 'web'].includes(networkName)) return;
  const info = await inspectDockerNetwork(networkName);
  if (!info) return;
  for (const member of info.containers) {
    await disconnectContainerFromNetwork(member.id, networkName);
  }
  await dockerRequest('DELETE', `/networks/${encodeURIComponent(networkName)}`, undefined, 6000).catch(
    () => {},
  );
}

function tcpProbe(host: string, port: number, timeoutMs = 2500): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (res: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(res);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => done({ ok: true }));
    socket.on('timeout', () => done({ ok: false, error: 'TIMEOUT' }));
    socket.on('error', (err) => done({ ok: false, error: err.message }));
  });
}

export interface NetworkProbeResult {
  executionMode: 'vps' | 'sandbox';
  reachable: boolean;
  networkName: string;
  targetHost: string;
  targetPort: number;
  resolvedIp: string | null;
  method: 'GET' | 'POST' | 'TCP';
  path: string;
  statusCode: number | null;
  latencyMs: number;
  responsePreview: string;
  message: string;
}

export async function probeTargetInNetwork(params: {
  networkName: string;
  containerName: string;
  port: number;
  method: 'GET' | 'POST' | 'TCP';
  reqPath: string;
  containerStatusHint?: string;
}): Promise<NetworkProbeResult> {
  const start = Date.now();
  const dockerUp = await isDockerAvailable();

  if (!dockerUp) {
    return {
      executionMode: 'sandbox',
      reachable: true,
      networkName: params.networkName,
      targetHost: params.containerName,
      targetPort: params.port,
      resolvedIp: '172.28.0.x (پیش‌نمایش)',
      method: params.method,
      path: params.reqPath,
      statusCode: params.method === 'TCP' ? null : 200,
      latencyMs: Date.now() - start,
      responsePreview: `حالت پیش‌نمایش بدون داکر: مسیر داخلی ${params.containerName}:${params.port}${params.method === 'TCP' ? '' : params.reqPath} روی شبکه ${params.networkName} آماده استفاده بین کانتینرها است.`,
      message: `اتصال داخلی روی شبکه ${params.networkName} معتبر است (در VPS واقعی درخواست مستقیم به کانتینر ارسال می‌شود).`,
    };
  }

  const netInfo = await inspectDockerNetwork(params.networkName);
  const member = netInfo?.containers.find((c) => c.name === params.containerName);
  if (!netInfo) {
    return {
      executionMode: 'vps',
      reachable: false,
      networkName: params.networkName,
      targetHost: params.containerName,
      targetPort: params.port,
      resolvedIp: null,
      method: params.method,
      path: params.reqPath,
      statusCode: null,
      latencyMs: Date.now() - start,
      responsePreview: '',
      message: `شبکه داکر «${params.networkName}» هنوز روی میزبان ساخته نشده است.`,
    };
  }

  if (!member || !member.ipv4Address) {
    return {
      executionMode: 'vps',
      reachable: false,
      networkName: params.networkName,
      targetHost: params.containerName,
      targetPort: params.port,
      resolvedIp: null,
      method: params.method,
      path: params.reqPath,
      statusCode: null,
      latencyMs: Date.now() - start,
      responsePreview: '',
      message: `کانتینر «${params.containerName}» در حال حاضر به شبکه «${params.networkName}» متصل نیست یا در حال اجرا نمی‌باشد.`,
    };
  }

  // Inspect container running state so isolated networks (not directly routed to sokkan-panel) report accurately
  let containerRunning = false;
  try {
    const inspectRes = await dockerRequest<{ State?: { Running?: boolean } }>(
      'GET',
      `/containers/${encodeURIComponent(params.containerName)}/json`,
      undefined,
      3000,
    );
    containerRunning = Boolean(inspectRes.status === 200 && inspectRes.data?.State?.Running);
  } catch {
    containerRunning = false;
  }

  // Test TCP / HTTP directly to container IPv4 when reachable from host/sokkan-panel network
  const tcpRes = await tcpProbe(member.ipv4Address, params.port, 2500);
  if (params.method === 'TCP') {
    const latencyMs = Date.now() - start;
    const isolatedRunning = !tcpRes.ok && containerRunning;
    return {
      executionMode: 'vps',
      reachable: tcpRes.ok || isolatedRunning,
      networkName: params.networkName,
      targetHost: params.containerName,
      targetPort: params.port,
      resolvedIp: member.ipv4Address,
      method: 'TCP',
      path: '',
      statusCode: null,
      latencyMs,
      responsePreview: tcpRes.ok
        ? `TCP handshake OK -> ${params.containerName} (${member.ipv4Address}:${params.port})`
        : isolatedRunning
          ? `Container running inside isolated network ${params.networkName} (${member.ipv4Address}:${params.port}). Direct panel bridge blocked by network isolation.`
          : `TCP error: ${tcpRes.error || 'Connection refused'}`,
      message: tcpRes.ok
        ? `پورت ${params.port} روی کانتینر ${params.containerName} (${member.ipv4Address}) در شبکه ${params.networkName} پاسخ داد.`
        : isolatedRunning
          ? `کانتینر ${params.containerName} داخل شبکه ایزوله ${params.networkName} فعال و متصل است (${member.ipv4Address})؛ کانتینرهای هم‌شبکه از طریق ${params.containerName}:${params.port} مستقیماً به آن متصل می‌شوند.`
          : `اتصال TCP به ${member.ipv4Address}:${params.port} برقرار نشد (${tcpRes.error || 'کانتینر متوقف یا پورت بسته'}).`,
    };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const targetUrl = `http://${member.ipv4Address}:${params.port}${params.reqPath}`;
    const res = await fetch(targetUrl, {
      method: params.method,
      redirect: 'manual',
      signal: controller.signal,
    });
    clearTimeout(timer);
    const bodyText = (await res.text()).slice(0, 600);
    return {
      executionMode: 'vps',
      reachable: true,
      networkName: params.networkName,
      targetHost: params.containerName,
      targetPort: params.port,
      resolvedIp: member.ipv4Address,
      method: params.method,
      path: params.reqPath,
      statusCode: res.status,
      latencyMs: Date.now() - start,
      responsePreview: bodyText || `(پاسخ خالی با کد ${res.status})`,
      message: `درخواست ${params.method} به ${params.containerName}:${params.port}${params.reqPath} با کد ${res.status} پاسخ گرفت.`,
    };
  } catch (err) {
    const isolatedRunning = !tcpRes.ok && containerRunning;
    return {
      executionMode: 'vps',
      reachable: tcpRes.ok || isolatedRunning,
      networkName: params.networkName,
      targetHost: params.containerName,
      targetPort: params.port,
      resolvedIp: member.ipv4Address,
      method: params.method,
      path: params.reqPath,
      statusCode: null,
      latencyMs: Date.now() - start,
      responsePreview: isolatedRunning
        ? `Container running inside isolated network ${params.networkName} (${member.ipv4Address}:${params.port})`
        : err instanceof Error
          ? err.message
          : 'Request failed',
      message: tcpRes.ok
        ? `پورت TCP باز است اما درخواست HTTP کامل نشد (احتمالاً پروتکل سرویس غیرHTTP است).`
        : isolatedRunning
          ? `کانتینر ${params.containerName} داخل شبکه ایزوله ${params.networkName} فعال است؛ به دلیل ایزولاسیون، پنل مسیر مستقیم ندارد اما سرویس‌های هم‌شبکه از طریق ${params.containerName}:${params.port} به آن دسترسی دارند.`
          : `ارتباط مستقیم از پنل به IP داخلی ${member.ipv4Address} برقرار نشد؛ سرویس‌ها داخل شبکه ${params.networkName} از طریق نام میزبان ${params.containerName}:${params.port} به هم متصل می‌شوند.`,
    };
  }
}

export interface HostMetrics {
  hostname: string;
  platform: string;
  arch: string;
  uptimeSeconds: number;
  cpuCores: number;
  cpuLoadPercent: number;
  cpuIowaitPercent: number;
  loadAvg1m: number;
  memTotalMb: number;
  memUsedMb: number;
  memPercent: number;
  diskTotalGb: number;
  diskUsedGb: number;
  diskPercent: number;
  sampledAt: string;
}

interface CpuTickSnapshot {
  active: number;
  iowait: number;
  idleAll: number;
  total: number;
  capturedAt: number;
}

let prevCpuSnapshot: CpuTickSnapshot | null = null;
let cachedCpuUsage: { cpuPercent: number; iowaitPercent: number; measuredAt: number } | null = null;

function readCpuTicks(): CpuTickSnapshot {
  const now = Date.now();
  try {
    const stat = fs.readFileSync('/proc/stat', 'utf8');
    const firstLine = stat.split('\n')[0] ?? '';
    if (firstLine.startsWith('cpu ')) {
      const parts = firstLine
        .trim()
        .split(/\s+/)
        .slice(1)
        .map((n) => Number.parseInt(n, 10) || 0);
      const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] =
        parts;
      // Match btop/htop: active CPU excludes idle and iowait; guest/guest_nice are already included in user/nice
      const active = user + nice + system + irq + softirq + steal;
      const idleAll = idle + iowait;
      const total = active + idleAll;
      if (total > 0) {
        return { active, iowait, idleAll, total, capturedAt: now };
      }
    }
  } catch {
    // Non-Linux or restricted /proc — fall back to Node os.cpus()
  }

  const cpus = os.cpus();
  let active = 0;
  let idle = 0;
  for (const cpu of cpus) {
    active += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq;
    idle += cpu.times.idle;
  }
  return { active, iowait: 0, idleAll: idle, total: active + idle, capturedAt: now };
}

function computeCpuDelta(
  prev: CpuTickSnapshot,
  curr: CpuTickSnapshot,
): { cpuPercent: number; iowaitPercent: number } | null {
  const dTotal = curr.total - prev.total;
  if (dTotal <= 0) return null;
  const dActive = Math.max(0, curr.active - prev.active);
  const dIowait = Math.max(0, curr.iowait - prev.iowait);
  return {
    cpuPercent: Number(Math.min(100, Math.max(0, (dActive / dTotal) * 100)).toFixed(1)),
    iowaitPercent: Number(Math.min(100, Math.max(0, (dIowait / dTotal) * 100)).toFixed(1)),
  };
}

async function sampleRealCpuUsage(): Promise<{ cpuPercent: number; iowaitPercent: number }> {
  const now = Date.now();
  // Avoid noisy zero-delta readings if multiple requests arrive within 1 second
  if (cachedCpuUsage && now - cachedCpuUsage.measuredAt < 1000) {
    return {
      cpuPercent: cachedCpuUsage.cpuPercent,
      iowaitPercent: cachedCpuUsage.iowaitPercent,
    };
  }

  const snap1 = readCpuTicks();
  if (prevCpuSnapshot && now - prevCpuSnapshot.capturedAt <= 120_000) {
    const delta = computeCpuDelta(prevCpuSnapshot, snap1);
    if (delta) {
      prevCpuSnapshot = snap1;
      cachedCpuUsage = { ...delta, measuredAt: now };
      return delta;
    }
  }

  // First call after startup (or stale snapshot > 2m): take a short 300ms live delta just like top/btop
  await new Promise((resolve) => setTimeout(resolve, 300));
  const snap2 = readCpuTicks();
  prevCpuSnapshot = snap2;
  const delta = computeCpuDelta(snap1, snap2) ?? { cpuPercent: 0, iowaitPercent: 0 };
  cachedCpuUsage = { ...delta, measuredAt: Date.now() };
  return delta;
}

function readRealMemoryUsage(): { totalBytes: number; usedBytes: number } {
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const totalMatch = meminfo.match(/^MemTotal:\s+(\d+)\s+kB/m);
    const availMatch = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (totalMatch && availMatch) {
      const totalBytes = Number(totalMatch[1]) * 1024;
      const availBytes = Number(availMatch[1]) * 1024;
      if (totalBytes > 0) {
        return { totalBytes, usedBytes: Math.max(0, totalBytes - availBytes) };
      }
    }
  } catch {
    // Non-Linux fallback
  }
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  return { totalBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
}

export interface HostDiskSnapshot {
  totalGb: number;
  usedGb: number;
  freeGb: number;
  percent: number;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
}

export async function getHostDiskSnapshot(targetPath = '/'): Promise<HostDiskSnapshot> {
  try {
    const { stdout } = await execFileAsync('df', ['-kP', targetPath], { timeout: 5000 });
    const lines = stdout.trim().split('\n');
    if (lines.length >= 2) {
      const cols = lines[1].trim().split(/\s+/);
      const totalKb = Number(cols[1] ?? 0);
      const usedKb = Number(cols[2] ?? 0);
      const availKb = Number(cols[3] ?? Math.max(0, totalKb - usedKb));
      if (totalKb > 0) {
        const totalBytes = totalKb * 1024;
        const usedBytes = usedKb * 1024;
        const freeBytes = Math.max(0, availKb * 1024);
        return {
          totalGb: Number((totalKb / (1024 * 1024)).toFixed(1)),
          usedGb: Number((usedKb / (1024 * 1024)).toFixed(1)),
          freeGb: Number((availKb / (1024 * 1024)).toFixed(1)),
          percent: Number(((usedKb / totalKb) * 100).toFixed(1)),
          totalBytes,
          usedBytes,
          freeBytes,
        };
      }
    }
  } catch {
    // df fallback stays 0 if restricted
  }
  return {
    totalGb: 0,
    usedGb: 0,
    freeGb: 0,
    percent: 0,
    totalBytes: 0,
    usedBytes: 0,
    freeBytes: 0,
  };
}

export async function getSystemHostMetrics(): Promise<HostMetrics> {
  const cpus = os.cpus();
  const cpuCores = Math.max(1, cpus.length);
  const load1 = os.loadavg()[0] ?? 0;

  const [cpuSample, disk] = await Promise.all([
    sampleRealCpuUsage(),
    getHostDiskSnapshot('/'),
  ]);

  const { totalBytes: totalMemBytes, usedBytes: usedMemBytes } = readRealMemoryUsage();
  const memTotalMb = Math.round(totalMemBytes / (1024 * 1024));
  const memUsedMb = Math.round(usedMemBytes / (1024 * 1024));
  const memPercent = Number(((usedMemBytes / Math.max(1, totalMemBytes)) * 100).toFixed(1));

  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    uptimeSeconds: Math.floor(os.uptime()),
    cpuCores,
    cpuLoadPercent: cpuSample.cpuPercent,
    cpuIowaitPercent: cpuSample.iowaitPercent,
    loadAvg1m: Number(load1.toFixed(2)),
    memTotalMb,
    memUsedMb,
    memPercent,
    diskTotalGb: disk.totalGb,
    diskUsedGb: disk.usedGb,
    diskPercent: disk.percent,
    sampledAt: new Date().toISOString(),
  };
}

export interface DockerDiskCategory {
  type: string;
  totalCount: string;
  active: string;
  size: string;
  reclaimable: string;
  reclaimableBytes: number;
}

function parseDockerSizeToBytes(raw: string): number {
  const cleaned = raw.trim().replace(/\s*\([^)]*\)\s*$/, '').trim();
  const match = cleaned.match(/^([\d.]+)\s*([a-zA-Z]+)$/);
  if (!match) return 0;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    b: 1,
    kb: 1_000,
    kib: 1024,
    mb: 1_000_000,
    mib: 1024 ** 2,
    gb: 1_000_000_000,
    gib: 1024 ** 3,
    tb: 1_000_000_000_000,
    tib: 1024 ** 4,
  };
  return Math.round(value * (multipliers[unit] ?? 1));
}

function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

let dockerDiskUsageCache: { value: DockerDiskCategory[]; expiresAt: number } | null = null;
const DOCKER_DISK_CACHE_TTL_MS = 30_000;

export async function getDockerDiskUsage(options?: { bypassCache?: boolean }): Promise<DockerDiskCategory[]> {
  const now = Date.now();
  if (!options?.bypassCache && dockerDiskUsageCache && dockerDiskUsageCache.expiresAt > now) {
    return dockerDiskUsageCache.value;
  }
  try {
    let stdout = '';
    try {
      // Workaround for Docker Engine 29 / API v1.52 bug (moby/moby#51775) where active in-use images are falsely reported as 100% reclaimable
      const res = await execFileAsync('docker', ['system', 'df', '--format', '{{json .}}'], {
        timeout: 45_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, DOCKER_API_VERSION: '1.51' },
      });
      stdout = res.stdout;
    } catch {
      const res = await execFileAsync('docker', ['system', 'df', '--format', '{{json .}}'], {
        timeout: 45_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      stdout = res.stdout;
    }
    const rows: DockerDiskCategory[] = [];
    for (const line of stdout.trim().split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as {
          Type?: string;
          TotalCount?: string;
          Active?: string;
          Size?: string;
          Reclaimable?: string;
        };
        const reclaimableRaw = parsed.Reclaimable ?? '0B';
        rows.push({
          type: parsed.Type ?? '',
          totalCount: parsed.TotalCount ?? '0',
          active: parsed.Active ?? '0',
          size: parsed.Size ?? '0B',
          reclaimable: reclaimableRaw,
          reclaimableBytes: parseDockerSizeToBytes(reclaimableRaw),
        });
      } catch {
        // Ignore malformed line
      }
    }
    dockerDiskUsageCache = { value: rows, expiresAt: Date.now() + DOCKER_DISK_CACHE_TTL_MS };
    return rows;
  } catch (err) {
    console.warn('[docker] getDockerDiskUsage failed:', err instanceof Error ? err.message : err);
    return [];
  }
}

export async function listDockerVolumes(): Promise<string[]> {
  try {
    const res = await dockerRequest<{ Volumes?: Array<{ Name?: string }> | null }>(
      'GET',
      '/volumes',
      undefined,
      8000,
    );
    if (res.status >= 200 && res.status < 300 && res.data && Array.isArray(res.data.Volumes)) {
      return res.data.Volumes.map((v) => String(v.Name || '')).filter(Boolean);
    }
  } catch (err) {
    console.warn('[docker] listDockerVolumes failed:', err instanceof Error ? err.message : err);
  }
  return [];
}

export async function removeDockerVolume(volumeName: string): Promise<void> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(volumeName)) return;
  const res = await dockerRequest<unknown>('DELETE', `/volumes/${encodeURIComponent(volumeName)}`, undefined, 10000);
  if (res.status >= 400 && res.status !== 404) {
    throw new Error(`حذف والیوم ${volumeName} ناموفق بود (${res.status})`);
  }
}

function extractReclaimedSpace(stdout: string): { text: string; bytes: number } {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    const match = line.match(/(?:total\s+reclaimed\s+space|total):\s*([\d.]+\s*[a-zA-Z]+)/i);
    if (match) {
      const sizeText = match[1].trim();
      const bytes = parseDockerSizeToBytes(sizeText);
      return { text: bytes > 0 ? formatBytesHuman(bytes) : sizeText, bytes };
    }
  }
  return { text: '0 B', bytes: 0 };
}

function calcDirSizeBytes(dirPath: string): number {
  let total = 0;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        // Skip unreadable entry
      }
    }
  }
  return total;
}

export function listOrphanWorkspaceDirs(workspacesDir: string, activeSlugs: string[]): string[] {
  try {
    const base = path.resolve(workspacesDir);
    if (!fs.existsSync(base)) return [];
    const activeSet = new Set(activeSlugs.map((s) => s.trim().toLowerCase()).filter(Boolean));
    const entries = fs.readdirSync(base, { withFileTypes: true });
    const orphans: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const name = entry.name.trim();
      if (!name || name.startsWith('.')) continue;
      if (!activeSet.has(name.toLowerCase())) {
        const abs = path.resolve(base, name);
        if (abs.startsWith(base + path.sep)) {
          orphans.push(abs);
        }
      }
    }
    return orphans;
  } catch {
    return [];
  }
}

export function cleanupOrphanWorkspaces(
  workspacesDir: string,
  activeSlugs: string[],
): { deletedCount: number; bytes: number; text: string } {
  const orphans = listOrphanWorkspaceDirs(workspacesDir, activeSlugs);
  let deletedCount = 0;
  let totalBytes = 0;
  for (const dir of orphans) {
    try {
      totalBytes += calcDirSizeBytes(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      deletedCount += 1;
    } catch {
      // Ignore individual removal errors
    }
  }
  return {
    deletedCount,
    bytes: totalBytes,
    text: formatBytesHuman(totalBytes),
  };
}

export interface ProjectTeardownResult {
  composeDownRan: boolean;
  removedContainers: number;
  removedNetworks: number;
  removedVolumes: number;
  warnings: string[];
}

export async function teardownProjectDockerStack(options: {
  slug: string;
  workspaceDir?: string | null;
  composeFileCandidates?: string[];
  removeVolumes?: boolean;
}): Promise<ProjectTeardownResult> {
  const slug = options.slug.trim().toLowerCase();
  if (!/^[a-z0-9-]+$/.test(slug)) {
    throw new Error('اسلاگ پروژه نامعتبر است.');
  }

  const projectName = `sokkan-${slug}`;
  const removeVolumes = options.removeVolumes === true;
  const warnings: string[] = [];
  let composeDownRan = false;
  let removedContainers = 0;
  let removedNetworks = 0;
  let removedVolumes = 0;

  // 1. Run `docker compose -p sokkan-<slug> down --remove-orphans [-v]` on existing compose files
  const wsDir = options.workspaceDir ? path.resolve(options.workspaceDir) : null;
  const resolvedFiles: string[] = [];
  if (wsDir && fs.existsSync(wsDir)) {
    const realWsDir = fs.realpathSync(wsDir);
    const seen = new Set<string>();
    for (const candidate of options.composeFileCandidates ?? []) {
      const clean = (candidate || '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      const abs = path.resolve(wsDir, clean);
      if (!abs.startsWith(wsDir + path.sep) || !fs.existsSync(abs)) continue;
      try {
        const stat = fs.lstatSync(abs);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const realAbs = fs.realpathSync(abs);
        if (realAbs.startsWith(realWsDir + path.sep)) {
          resolvedFiles.push(realAbs);
        }
      } catch {
        // Ignore unreadable or disappearing compose candidates.
      }
    }
  }

  if (resolvedFiles.length > 0 && wsDir) {
    for (const composeAbsPath of resolvedFiles) {
      const args = ['compose', '-p', projectName, '-f', composeAbsPath, 'down', '--remove-orphans'];
      if (removeVolumes) args.push('-v');
      try {
        await execFileAsync('docker', args, { cwd: wsDir, timeout: 90_000 });
        composeDownRan = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`compose down (${path.basename(composeAbsPath)}): ${msg.slice(0, 140)}`);
      }
    }
  } else {
    // Attempt compose down by project name even if workspace/file is gone
    const args = ['compose', '-p', projectName, 'down', '--remove-orphans'];
    if (removeVolumes) args.push('-v');
    try {
      await execFileAsync('docker', args, { timeout: 60_000 });
      composeDownRan = true;
    } catch {
      // Expected if no compose stack or older compose plugin requires -f; fallback below handles it
    }
  }

  // 2. Guaranteed label-based fallback: remove ANY remaining containers for this compose project
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['ps', '-aq', '--filter', `label=com.docker.compose.project=${projectName}`],
      { timeout: 15_000 },
    );
    const ids = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((id) => /^[a-f0-9]{12,64}$/i.test(id));
    if (ids.length > 0) {
      await execFileAsync('docker', ['rm', '-f', ...ids], { timeout: 60_000 });
      removedContainers += ids.length;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`حذف کانتینرهای باقی‌مانده: ${msg.slice(0, 140)}`);
  }

  // Also ensure single-container Dockerfile deployment (`sokkan-<slug>`) is removed
  try {
    await performContainerAction(projectName, 'remove');
    removedContainers += 1;
  } catch {
    // Ignore if already removed or does not exist
  }

  // 3. Remove orphan compose-owned networks for this project (never touch web/bridge/host/none or Sokkan private networks)
  try {
    const { stdout } = await execFileAsync(
      'docker',
      [
        'network',
        'ls',
        '--format',
        '{{.Name}}',
        '--filter',
        `label=com.docker.compose.project=${projectName}`,
      ],
      { timeout: 15_000 },
    );
    const netNames = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(
        (name) =>
          /^[a-zA-Z0-9_.-]+$/.test(name) &&
          !['bridge', 'host', 'none', 'web'].includes(name) &&
          !name.startsWith('sokkan-net-'),
      );
    for (const netName of netNames) {
      await removeDockerNetwork(netName);
      removedNetworks += 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`حذف شبکه پروژه: ${msg.slice(0, 140)}`);
  }

  // 4. Optional full volume wipe (`-v` + label-based fallback for volumes belonging to this compose project)
  if (removeVolumes) {
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${projectName}`],
        { timeout: 15_000 },
      );
      const volumeNames = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((v) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v));
      if (volumeNames.length > 0) {
        await execFileAsync('docker', ['volume', 'rm', '-f', ...volumeNames], { timeout: 60_000 });
        removedVolumes += volumeNames.length;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`حذف والیوم‌های پروژه: ${msg.slice(0, 140)}`);
    }
  }

  return {
    composeDownRan,
    removedContainers,
    removedNetworks,
    removedVolumes,
    warnings,
  };
}

export type PruneStepId = 'containers' | 'images' | 'buildCache' | 'workspaces' | 'volumes' | 'refresh';

export interface PruneBreakdown {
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

export interface PruneDockerResult {
  reclaimedSummary: string;
  breakdown: PruneBreakdown;
  warnings: string[];
}

const PRUNE_CMD_TIMEOUT_MS = 300_000;
const PRUNE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

function extractDockerErrorMessage(data: unknown, fallback: string): string {
  if (data && typeof data === 'object' && 'message' in data && (data as { message?: unknown }).message) {
    return String((data as { message: unknown }).message);
  }
  if (typeof data === 'string' && data.trim()) {
    return data.trim().slice(0, 220);
  }
  return fallback;
}

async function pruneContainersApiOrCli(): Promise<{ bytes: number; text: string; deleted: number }> {
  try {
    const res = await dockerRequest<{ ContainersDeleted?: string[] | null; SpaceReclaimed?: number }>(
      'POST',
      '/containers/prune',
      undefined,
      PRUNE_CMD_TIMEOUT_MS,
    );
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      const bytes = Math.max(0, Number(res.data.SpaceReclaimed ?? 0));
      const deleted = Array.isArray(res.data.ContainersDeleted) ? res.data.ContainersDeleted.length : 0;
      return { bytes, text: formatBytesHuman(bytes), deleted };
    }
    throw new Error(extractDockerErrorMessage(res.data, `HTTP ${res.status}`));
  } catch {
    const out = await execFileAsync('docker', ['container', 'prune', '-f'], {
      timeout: PRUNE_CMD_TIMEOUT_MS,
      maxBuffer: PRUNE_MAX_BUFFER_BYTES,
    });
    const parsed = extractReclaimedSpace(out.stdout);
    const deleted = out.stdout
      .split(/\r?\n/)
      .filter((l) => /^[a-f0-9]{12,64}$/i.test(l.trim())).length;
    return { bytes: parsed.bytes, text: parsed.text, deleted };
  }
}

async function pruneImagesApiOrCli(): Promise<{ bytes: number; text: string; deleted: number }> {
  // Docker Engine API: filters={"dangling":["false"]} prunes ALL unused images (equivalent to `docker image prune -a`)
  let bytes = 0;
  let deleted = 0;
  let apiOk = false;

  try {
    const filters = encodeURIComponent(JSON.stringify({ dangling: ['false'] }));
    const res = await dockerRequest<{
      ImagesDeleted?: Array<{ Untagged?: string; Deleted?: string }> | null;
      SpaceReclaimed?: number;
    }>('POST', `/images/prune?filters=${filters}`, undefined, PRUNE_CMD_TIMEOUT_MS);
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      bytes = Math.max(0, Number(res.data.SpaceReclaimed ?? 0));
      deleted = Array.isArray(res.data.ImagesDeleted)
        ? res.data.ImagesDeleted.filter((x) => Boolean(x.Deleted || x.Untagged)).length
        : 0;
      apiOk = true;
    }
  } catch {
    apiOk = false;
  }

  // Fallback or verification pass via CLI if API failed or returned 0 bytes
  if (!apiOk || bytes === 0) {
    try {
      const out = await execFileAsync('docker', ['image', 'prune', '-a', '-f'], {
        timeout: PRUNE_CMD_TIMEOUT_MS,
        maxBuffer: PRUNE_MAX_BUFFER_BYTES,
      });
      const parsed = extractReclaimedSpace(out.stdout);
      const cliDeleted = out.stdout
        .split(/\r?\n/)
        .filter((l) => /^(deleted|untagged):/i.test(l.trim())).length;
      bytes += parsed.bytes;
      deleted += cliDeleted;
      apiOk = true;
    } catch (err) {
      if (!apiOk) throw err;
    }
  }

  return { bytes, text: formatBytesHuman(bytes), deleted };
}

async function pruneBuildCacheApiOrCli(): Promise<{ bytes: number; text: string; deleted: number }> {
  // Pass 1: Docker Engine API POST /build/prune?all=true (with reserved-space=0 on newer daemons)
  let bytes = 0;
  let deleted = 0;
  let apiOk = false;

  try {
    let res = await dockerRequest<{
      CachesDeleted?: string[] | null;
      SpaceReclaimed?: number;
    }>('POST', '/build/prune?all=true&reserved-space=0', undefined, PRUNE_CMD_TIMEOUT_MS);
    if (res.status === 400) {
      res = await dockerRequest<{
        CachesDeleted?: string[] | null;
        SpaceReclaimed?: number;
      }>('POST', '/build/prune?all=true', undefined, PRUNE_CMD_TIMEOUT_MS);
    }
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      bytes = Math.max(0, Number(res.data.SpaceReclaimed ?? 0));
      deleted = Array.isArray(res.data.CachesDeleted) ? res.data.CachesDeleted.length : 0;
      apiOk = true;
    }
  } catch {
    apiOk = false;
  }

  // Pass 2: Also invoke `docker buildx prune -a -f` (or `docker builder prune -a -f`) to catch BuildKit/buildx caches
  if (!apiOk || bytes === 0) {
    try {
      let out: { stdout: string; stderr: string };
      try {
        out = await execFileAsync('docker', ['buildx', 'prune', '-a', '-f'], {
          timeout: PRUNE_CMD_TIMEOUT_MS,
          maxBuffer: PRUNE_MAX_BUFFER_BYTES,
        });
      } catch {
        out = await execFileAsync('docker', ['builder', 'prune', '-a', '-f'], {
          timeout: PRUNE_CMD_TIMEOUT_MS,
          maxBuffer: PRUNE_MAX_BUFFER_BYTES,
        });
      }
      const parsed = extractReclaimedSpace(out.stdout);
      const cliDeleted = out.stdout
        .split(/\r?\n/)
        .filter((l) => /^[a-z0-9]{12,}$/i.test(l.trim())).length;
      bytes += parsed.bytes;
      deleted += cliDeleted;
      apiOk = true;
    } catch (err) {
      if (!apiOk) throw err;
    }
  }

  return { bytes, text: formatBytesHuman(bytes), deleted };
}

async function pruneVolumesApiOrCli(): Promise<{ bytes: number; text: string; deleted: number }> {
  // Docker Engine API >= 1.42 supports filters={"all":["true"]} to prune both anonymous & named unused volumes
  try {
    const allFilters = encodeURIComponent(JSON.stringify({ all: ['true'] }));
    let res = await dockerRequest<{
      VolumesDeleted?: string[] | null;
      SpaceReclaimed?: number;
    }>('POST', `/volumes/prune?filters=${allFilters}`, undefined, PRUNE_CMD_TIMEOUT_MS);

    if (res.status === 400) {
      // Older Docker daemon (< 23) does not accept the `all` filter — fall back to anonymous unused volumes
      res = await dockerRequest<{
        VolumesDeleted?: string[] | null;
        SpaceReclaimed?: number;
      }>('POST', '/volumes/prune', undefined, PRUNE_CMD_TIMEOUT_MS);
    }

    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      const bytes = Math.max(0, Number(res.data.SpaceReclaimed ?? 0));
      const deleted = Array.isArray(res.data.VolumesDeleted) ? res.data.VolumesDeleted.length : 0;
      return { bytes, text: formatBytesHuman(bytes), deleted };
    }
    throw new Error(extractDockerErrorMessage(res.data, `HTTP ${res.status}`));
  } catch {
    try {
      const volOut = await execFileAsync('docker', ['volume', 'prune', '-a', '-f'], {
        timeout: PRUNE_CMD_TIMEOUT_MS,
        maxBuffer: PRUNE_MAX_BUFFER_BYTES,
      });
      const parsed = extractReclaimedSpace(volOut.stdout);
      return { bytes: parsed.bytes, text: parsed.text, deleted: 0 };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown (shorthand )?flag|flag provided but not defined/i.test(msg)) {
        const volOut = await execFileAsync('docker', ['volume', 'prune', '-f'], {
          timeout: PRUNE_CMD_TIMEOUT_MS,
          maxBuffer: PRUNE_MAX_BUFFER_BYTES,
        });
        const parsed = extractReclaimedSpace(volOut.stdout);
        return { bytes: parsed.bytes, text: parsed.text, deleted: 0 };
      }
      throw err;
    }
  }
}

export async function pruneDockerUnused(options?: {
  mode?: 'standard' | 'volumes';
  workspacesDir?: string;
  activeProjectSlugs?: string[];
  onStep?: (step: PruneStepId, label: string) => void;
}): Promise<PruneDockerResult> {
  const mode = options?.mode === 'volumes' ? 'volumes' : 'standard';
  const onStep = options?.onStep;
  const warnings: string[] = [];

  const hostDiskBefore = await getHostDiskSnapshot('/');

  let containersRec = { text: '0 B', bytes: 0, deleted: 0 };
  let imagesRec = { text: '0 B', bytes: 0, deleted: 0 };
  let buildCacheRec = { text: '0 B', bytes: 0, deleted: 0 };
  let workspacesRec = { text: '0 B', bytes: 0, deleted: 0 };
  let volumesRec = { text: '0 B', bytes: 0, deleted: 0 };

  if (mode === 'volumes') {
    onStep?.('volumes', 'پاک‌سازی والیوم‌های بدون کانتینر...');
    try {
      volumesRec = await pruneVolumesApiOrCli();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`پاک‌سازی والیوم‌های بدون استفاده ناموفق بود: ${msg}`);
    }
  } else {
    const stepErrors: string[] = [];

    // Step 1: Remove stopped containers first so their referenced image layers can be freed
    onStep?.('containers', 'پاک‌سازی کانتینرهای متوقف‌شده...');
    try {
      containersRec = await pruneContainersApiOrCli();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stepErrors.push(`کانتینرها: ${msg}`);
      warnings.push(`خطا در پاک‌سازی کانتینرهای متوقف: ${msg}`);
    }

    // Step 2: Remove all unused images (including tagged old versions, not just dangling)
    onStep?.('images', 'پاک‌سازی ایمیج‌های بلااستفاده...');
    try {
      imagesRec = await pruneImagesApiOrCli();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stepErrors.push(`ایمیج‌ها: ${msg}`);
      warnings.push(`خطا در پاک‌سازی ایمیج‌های بلااستفاده: ${msg}`);
    }

    // Step 3: Remove full BuildKit / Docker build cache (exact byte reporting, no 1MB buffer limit)
    onStep?.('buildCache', 'پاک‌سازی کامل کش بیلد (BuildKit)...');
    try {
      buildCacheRec = await pruneBuildCacheApiOrCli();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stepErrors.push(`کش بیلد: ${msg}`);
      warnings.push(`خطا در پاک‌سازی کش بیلد: ${msg}`);
    }

    // Retain orphan workspaces: they may contain application data or credentials.
    // Their deletion requires an explicit, separate user action.

    if (stepErrors.length === 3) {
      throw new Error(`پاک‌سازی فضای داکر با خطا مواجه شد: ${stepErrors.join(' | ')}`);
    }
  }

  dockerDiskUsageCache = null;
  const hostDiskAfter = await getHostDiskSnapshot('/');
  const hostDiskFreedBytes =
    hostDiskBefore.totalBytes > 0 && hostDiskAfter.totalBytes > 0
      ? Math.max(0, hostDiskAfter.freeBytes - hostDiskBefore.freeBytes)
      : 0;
  const hostDiskFreed = formatBytesHuman(hostDiskFreedBytes);

  const totalReclaimedBytes =
    containersRec.bytes +
    imagesRec.bytes +
    buildCacheRec.bytes +
    workspacesRec.bytes +
    volumesRec.bytes;
  const effectiveFreedBytes = Math.max(totalReclaimedBytes, hostDiskFreedBytes);

  const summaryParts: string[] = [];
  if (mode === 'volumes') {
    summaryParts.push(`والیوم‌ها: ${volumesRec.text}`);
  } else {
    summaryParts.push(`کانتینرها: ${containersRec.text}`);
    summaryParts.push(`ایمیج‌ها: ${imagesRec.text}`);
    summaryParts.push(`کش بیلد: ${buildCacheRec.text}`);
    if (workspacesRec.deleted > 0 || workspacesRec.bytes > 0) {
      summaryParts.push(`فضاهای کاری یتیم: ${workspacesRec.text}`);
    }
  }

  return {
    reclaimedSummary:
      effectiveFreedBytes > 0
        ? `مجموع فضای آزادشده: ${formatBytesHuman(effectiveFreedBytes)} (${summaryParts.join(' · ')})`
        : `پاک‌سازی انجام شد — فضای قابل آزادسازی جدیدی وجود نداشت (${summaryParts.join(' · ')})`,
    breakdown: {
      containers: containersRec.text,
      containersBytes: containersRec.bytes,
      containersDeleted: containersRec.deleted,
      images: imagesRec.text,
      imagesBytes: imagesRec.bytes,
      imagesDeleted: imagesRec.deleted,
      buildCache: buildCacheRec.text,
      buildCacheBytes: buildCacheRec.bytes,
      buildCacheDeleted: buildCacheRec.deleted,
      workspaces: workspacesRec.text,
      workspacesBytes: workspacesRec.bytes,
      workspacesDeleted: workspacesRec.deleted,
      volumes: volumesRec.text,
      volumesBytes: volumesRec.bytes,
      volumesDeleted: volumesRec.deleted,
      totalReclaimed: formatBytesHuman(effectiveFreedBytes),
      totalReclaimedBytes: effectiveFreedBytes,
      hostDiskBefore: hostDiskBefore.totalBytes > 0 ? hostDiskBefore : null,
      hostDiskAfter: hostDiskAfter.totalBytes > 0 ? hostDiskAfter : null,
      hostDiskFreed,
      hostDiskFreedBytes,
    },
    warnings,
  };
}

