/** Detect overlapping Caddy host patterns including wildcards. */
export function domainsOverlap(a: string, b: string): boolean {
  const normalize = (value: string): string =>
    value
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '')
      .replace(/:\d+$/, '');
  const first = normalize(a);
  const second = normalize(b);
  if (!first || !second) return false;
  if (first === second) return true;
  const isWildcard = (value: string) => value.startsWith('*.');
  const matchesWildcard = (wildcard: string, exact: string): boolean => {
    if (!isWildcard(wildcard)) return false;
    const base = wildcard.slice(2);
    return exact.endsWith(`.${base}`) && exact !== base;
  };
  if (isWildcard(first) && isWildcard(second)) {
    const firstBase = first.slice(2);
    const secondBase = second.slice(2);
    return (
      firstBase === secondBase ||
      firstBase.endsWith(`.${secondBase}`) ||
      secondBase.endsWith(`.${firstBase}`)
    );
  }
  if (isWildcard(first)) return matchesWildcard(first, second);
  if (isWildcard(second)) return matchesWildcard(second, first);
  return false;
}
