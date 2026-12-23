import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createComposeIngressOverride, selectComposeWebService, type ComposeModel } from './composeIngress.ts';
import { buildSafeChildEnv } from './safeEnv.ts';

const execFileAsync = promisify(execFile);
export type Capture = (args: string[]) => Promise<string>;
export interface ComposeIngress { service: string; alias: string; network: string; extraNetworks: string[]; override: string; cleanup(): void }

export function dockerCapture(cwd: string, extraEnv?: Record<string, string>, timeoutMs = 60000): Capture {
  return async args => {
    try {
      const result = await execFileAsync('docker', args, { cwd, env: buildSafeChildEnv(extraEnv), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
      return result.stdout;
    } catch {
      // docker compose config can contain secrets: never expose stdout/stderr.
      throw new Error('خواندن پیکربندی Compose یا بررسی شبکه سرویس ناموفق بود؛ فایل Compose و وضعیت Docker را بررسی کنید.');
    }
  };
}

export async function prepareComposeIngress(capture: Capture, composeArgs: string[], requestedService: string, network: string, alias: string, groupAdd?: number, extraNetworks: string[] = []): Promise<ComposeIngress> {
  const raw = await capture([...composeArgs, 'config', '--format', 'json']);
  let model: ComposeModel;
  try { model = JSON.parse(raw) as ComposeModel; } catch { throw new Error('خروجی پیکربندی Compose معتبر نیست.'); }
  const service = selectComposeWebService(model, requestedService);
  const overrideText = createComposeIngressOverride(model, service, network, alias, groupAdd, extraNetworks);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokkan-compose-ingress-'));
  try {
    const override = path.join(dir, 'override.yml');
    fs.writeFileSync(override, overrideText, { mode: 0o600 });
    return { service, alias, network, extraNetworks, override, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}

export async function verifyComposeIngress(capture: Capture, composeArgs: string[], ingress: ComposeIngress): Promise<void> {
  const ids = (await capture([...composeArgs, 'ps', '-q', ingress.service])).trim().split(/\s+/).filter(Boolean);
  if (!ids.length || ids.some(id => !/^[a-f0-9]{12,64}$/i.test(id))) throw new Error('کانتینر در حال اجرای سرویس وب Compose پیدا نشد.');
  for (const id of ids) {
    const raw = await capture(['inspect', '--format', '{{json .NetworkSettings.Networks}}', id]);
    let networks: Record<string, { Aliases?: unknown }>;
    try { networks = JSON.parse(raw); } catch { throw new Error('وضعیت شبکه کانتینر Compose خوانده نشد.'); }
    const aliases = networks[ingress.network]?.Aliases;
    if (!Array.isArray(aliases) || !aliases.includes(ingress.alias)) throw new Error('اتصال شبکه یا نام مستعار سرویس وب Compose تأیید نشد.');
    for (const extraNet of ingress.extraNetworks ?? []) {
      if (!networks[extraNet]) throw new Error(`اتصال سرویس وب Compose به شبکه ${extraNet} تأیید نشد.`);
    }
  }
}
