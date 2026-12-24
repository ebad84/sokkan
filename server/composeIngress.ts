import { stringify } from 'yaml';

type ComposeNetwork = { name?: string };
type ComposeService = { networks?: Record<string, unknown> | string[]; network_mode?: string };
export type ComposeModel = { services?: Record<string, ComposeService>; networks?: Record<string, ComposeNetwork> };

/** Select explicitly for multi-service projects; never guess which service is public. */
export function selectComposeWebService(model: ComposeModel, requested: string): string {
  const services = Object.keys(model.services ?? {});
  const name = requested.trim();
  if (name) {
      if (!services.includes(name)) throw new Error(`سرویس وب Compose با نام «${name}» در فایل Compose پیدا نشد؛ نام را در تنظیمات پروژه اصلاح کنید (فقط ادمین).`);
    return name;
  }
  if (services.length === 1) return services[0];
    throw new Error('برای پروژه Compose چندسرویسی باید «نام سرویس وب در Compose» در تنظیمات پروژه (فقط ادمین) مشخص شود؛ مثلاً web یا api.');
}

/** Generate an additional Compose file; do not edit the user's Compose file. */
export function createComposeIngressOverride(
  model: ComposeModel,
  service: string,
  networkName: string,
  alias: string,
  groupAdd?: number,
  extraNetworks: string[] = [],
): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(networkName) || !/^[A-Za-z0-9_.-]+$/.test(alias)) {
    throw new Error('نام شبکه یا نام مستعار نامعتبر است.');
  }
  const target = model.services?.[service];
  if (!target) throw new Error('سرویس انتخابی Compose پیدا نشد.');
  if (target.network_mode) throw new Error('اتصال خودکار شبکه برای سرویس دارای network_mode پشتیبانی نمی‌شود.');
  const networks = model.networks ?? {};
  const newNetworks: Record<string, unknown> = {};
  let key = Object.keys(networks).find(k => networks[k]?.name === networkName);
  if (!key) {
    key = 'sokkan_ingress';
    for (let i = 2; Object.hasOwn(networks, key) || Object.hasOwn(newNetworks, key); i++) key = `sokkan_ingress_${i}`;
    newNetworks[key] = { external: true, name: networkName };
  }
  const targetNetworks = target.networks;
  const hadDefault = Array.isArray(targetNetworks)
    ? targetNetworks.includes('default')
    : targetNetworks ? Object.hasOwn(targetNetworks, 'default') : true;
  const additions: Record<string, unknown> = {};
  if (hadDefault && key !== 'default') additions.default = {};
  additions[key] = { aliases: [alias] };
  for (const rawExtra of extraNetworks) {
    const extra = String(rawExtra || '').trim();
    if (!extra || extra === networkName || !/^[A-Za-z0-9_.-]+$/.test(extra)) continue;
    let extraKey = Object.keys(networks).find(k => networks[k]?.name === extra);
    if (!extraKey) {
      extraKey = 'sokkan_ingress';
      for (let i = 2; Object.hasOwn(networks, extraKey) || Object.hasOwn(newNetworks, extraKey) || Object.hasOwn(additions, extraKey); i++) {
        extraKey = `sokkan_ingress_${i}`;
      }
      newNetworks[extraKey] = { external: true, name: extra };
    }
    if (extraKey !== key && extraKey !== 'default') {
      additions[extraKey] = { aliases: [alias] };
    }
  }
  const serviceOverride: Record<string, unknown> = { networks: additions };
  if (typeof groupAdd === 'number' && Number.isInteger(groupAdd) && groupAdd >= 1000 && groupAdd <= 65535) {
    serviceOverride.group_add = [groupAdd];
  }
  return stringify({
    services: { [service]: serviceOverride },
    ...(Object.keys(newNetworks).length ? { networks: newNetworks } : {}),
  });
}
