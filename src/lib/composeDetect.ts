export interface ComposeServiceCandidate {
  name: string;
  ports: number[];
  hasBuild: boolean;
  image?: string;
}

const PREFERRED_WEB_SERVICE_NAMES = ['web', 'frontend', 'app', 'api', 'server'];

/**
 * Pick the most likely web service from detected Compose services without guessing
 * when multiple candidates are equally plausible. Returns '' on ambiguity.
 */
export function pickComposeWebService(services: ComposeServiceCandidate[] | undefined): string {
  const list = (services ?? []).filter(
    (svc) => svc && typeof svc.name === 'string' && svc.name.trim().length > 0,
  );
  if (list.length === 0) return '';
  if (list.length === 1) return list[0].name;

  const hasPort = (svc: ComposeServiceCandidate): boolean =>
    Array.isArray(svc.ports) && svc.ports.length > 0;

  for (const preferred of PREFERRED_WEB_SERVICE_NAMES) {
    const matches = list.filter((svc) => svc.name.toLowerCase() === preferred);
    if (matches.length === 1 && (hasPort(matches[0]) || matches[0].hasBuild)) {
      return matches[0].name;
    }
  }

  const buildAndPort = list.filter((svc) => svc.hasBuild && hasPort(svc));
  if (buildAndPort.length === 1) return buildAndPort[0].name;

  const withPort = list.filter(hasPort);
  if (withPort.length === 1) return withPort[0].name;

  const withBuild = list.filter((svc) => svc.hasBuild);
  if (withBuild.length === 1) return withBuild[0].name;

  return '';
}
