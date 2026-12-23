const SAFE_CHILD_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'DOCKER_API_VERSION',
  'DOCKER_BUILDKIT',
  'COMPOSE_DOCKER_CLI_BUILD',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
] as const;

export function buildSafeChildEnv(extraEnv?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      out[key] = val;
    }
  }
  out.GIT_TERMINAL_PROMPT = '0';
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) {
        out[k] = v;
      }
    }
  }
  return out;
}

export function resolveTrustProxySetting(
  raw: string | undefined = process.env.TRUST_PROXY,
): boolean | number | string | string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return ['loopback', 'uniquelocal'];
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  const asNum = Number(trimmed);
  if (Number.isInteger(asNum) && asNum >= 0) return asNum;
  if (trimmed.includes(',')) {
    const parts = trimmed
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) return ['loopback', 'uniquelocal'];
    return parts.length === 1 ? parts[0] : parts;
  }
  return trimmed;
}
