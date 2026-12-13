/** Public search only; membership and permission are checked by GitHub during setup. */
export async function searchGitHubOrganizations(query: string, signal?: AbortSignal): Promise<string[]> {
  const text = query.trim();
  if (!/^[A-Za-z0-9-]{2,39}$/.test(text)) return [];
  const params = new URLSearchParams({ q: `${text} type:org`, per_page: '8' });
  const response = await fetch(`https://api.github.com/search/users?${params}`, {
    headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit', signal,
  });
  if (!response.ok) throw new Error('جستجو در دسترس نیست؛ نام سازمان را دستی وارد کنید.');
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !('items' in data) || !Array.isArray(data.items)) return [];
  return data.items.filter((item: unknown): item is {login: string; type: string} =>
    !!item && typeof item === 'object' && 'login' in item && 'type' in item &&
    typeof item.login === 'string' && item.type === 'Organization' &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(item.login))
    .map(item => item.login).slice(0, 8);
}
