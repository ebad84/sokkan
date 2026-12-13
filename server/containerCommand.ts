/** Validate argv for the command passed after the image, without a shell. */
export function validateContainerCommand(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64 || value.some(x => typeof x !== 'string' || x.length > 4096 || x.includes('\0'))) {
    throw new Error('فرمان باید آرایه‌ای از حداکثر ۶۴ رشته معتبر باشد.');
  }
  return value as string[];
}
