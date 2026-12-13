import fs from 'node:fs';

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
