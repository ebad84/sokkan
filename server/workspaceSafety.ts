import fs from 'node:fs';
import path from 'node:path';

export const RESERVED_SLUGS = new Set([
  'panel',
  'sokkan-panel',
  'sokkan',
  'caddy',
  'beszel',
  'beszel-agent',
  'kuma',
]);

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug.trim().toLowerCase());
}

/** Never erase existing files to make a fresh git clone possible. */
export function prepareFreshCloneWorkspace(workspaceDir: string): void {
  if (fs.existsSync(workspaceDir)) {
    const stat = fs.lstatSync(workspaceDir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.readdirSync(workspaceDir).length !== 0) {
      throw new Error('فضای کاری موجود بدون مخزن Git خالی نیست؛ برای جلوگیری از حذف داده‌ها کلون متوقف شد. پیش از اقدام از داده‌ها بکاپ بگیرید.');
    }
    return;
  }
  fs.mkdirSync(workspaceDir, { recursive: true });
}

/**
 * Confine a path strictly inside baseDir, resolving symlinks when present.
 * Allows candidate === baseDir only when allowRoot is true.
 */
export function assertRealPathInside(
  baseDir: string,
  candidatePath: string,
  options?: { allowRoot?: boolean; mustExist?: boolean },
): string {
  const realBase = fs.realpathSync(baseDir);
  const resolved = path.resolve(realBase, candidatePath);
  const allowRoot = Boolean(options?.allowRoot);
  if (resolved !== realBase && !resolved.startsWith(realBase + path.sep)) {
    throw new Error('مسیر انتخاب‌شده خارج از دایرکتوری مجاز پروژه است.');
  }
  if (resolved === realBase && !allowRoot) {
    throw new Error('مسیر انتخاب‌شده نمی‌تواند ریشه دایرکتوری باشد.');
  }

  if (fs.existsSync(resolved)) {
    const realTarget = fs.realpathSync(resolved);
    if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
      throw new Error('پیوند نمادین (Symlink) به خارج از فضای کاری مجاز اشاره می‌کند.');
    }
    if (realTarget === realBase && !allowRoot) {
      throw new Error('مسیر انتخاب‌شده نمی‌تواند ریشه دایرکتوری باشد.');
    }
    return realTarget;
  }

  if (options?.mustExist) {
    throw new Error('مسیر انتخاب‌شده پیدا نشد.');
  }

  // Also check nearest existing parent directory for symlink escapes
  let cursor = path.dirname(resolved);
  while (cursor.startsWith(realBase) && cursor !== realBase) {
    if (fs.existsSync(cursor)) {
      const realParent = fs.realpathSync(cursor);
      if (realParent !== realBase && !realParent.startsWith(realBase + path.sep)) {
        throw new Error('مسیر والد (Symlink) به خارج از فضای کاری مجاز اشاره می‌کند.');
      }
      break;
    }
    const next = path.dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }
  return resolved;
}
