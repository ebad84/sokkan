import {
  Check,
  Copy,
  Download,
  Eraser,
  Eye,
  EyeOff,
  FileUp,
  FolderGit2,
  Loader2,
  Plus,
  Search,
  Server,
  Trash2,
  Upload,
} from 'lucide-react';
import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { parseEnvText, serializeEnvRows, type EnvEntryRow } from '../lib/envFile';

export interface EditableEnvRow extends EnvEntryRow {
  id: string;
}

export type EnvImportMode = 'replace' | 'merge';

export function makeEnvRowId(): string {
  return `env_${Date.now()}_${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID().slice(0, 8) : Date.now().toString(36)}`;
}

export function toEditableEnvRows(entries: EnvEntryRow[]): EditableEnvRow[] {
  return entries.map((item) => ({
    id: makeEnvRowId(),
    key: item.key,
    value: item.value,
  }));
}

export function mergeEditableEnvRows(
  existing: EditableEnvRow[],
  incoming: EnvEntryRow[],
): EditableEnvRow[] {
  const result = existing.map((r) => ({ ...r }));
  const indexByKey = new Map<string, number>();
  result.forEach((row, idx) => {
    const k = row.key.trim();
    if (k) indexByKey.set(k, idx);
  });
  for (const item of incoming) {
    const k = item.key.trim();
    if (!k) continue;
    const foundIdx = indexByKey.get(k);
    if (foundIdx !== undefined) {
      result[foundIdx] = { ...result[foundIdx], value: item.value };
    } else {
      indexByKey.set(k, result.length);
      result.push({ id: makeEnvRowId(), key: k, value: item.value });
    }
  }
  return result;
}

interface EnvEditorPanelProps {
  title?: string;
  fileSlug: string;
  rows: EditableEnvRow[];
  rawText: string;
  mode: 'list' | 'raw';
  showAll: boolean;
  loading?: boolean;
  importingSource?: string | null;
  error?: string;
  notice?: string;
  workspaceEnvExists?: boolean;
  onRowsChange: (nextRows: EditableEnvRow[]) => void;
  onRawTextChange: (nextRaw: string) => void;
  onModeChange: (nextMode: 'list' | 'raw') => void;
  onShowAllChange: (nextShowAll: boolean) => void;
  onImportEntries: (entries: EnvEntryRow[], mode: EnvImportMode, sourceLabel: string) => void;
  onImportFromWorkspace?: (mode: EnvImportMode) => void;
  onImportFromRepo?: (mode: EnvImportMode) => void;
  onClearAll?: () => void;
  helperText?: string;
}

export function EnvEditorPanel({
  title = 'مدیریت متغیرهای محیطی (.env)',
  fileSlug,
  rows,
  rawText,
  mode,
  showAll,
  loading = false,
  importingSource = null,
  error = '',
  notice = '',
  workspaceEnvExists = false,
  onRowsChange,
  onRawTextChange,
  onModeChange,
  onShowAllChange,
  onImportEntries,
  onImportFromWorkspace,
  onImportFromRepo,
  onClearAll,
  helperText,
}: EnvEditorPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importMode, setImportMode] = useState<EnvImportMode>('replace');
  const [isDragging, setIsDragging] = useState(false);
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [envCopied, setEnvCopied] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [localError, setLocalError] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  const activeCount =
    mode === 'raw' ? parseEnvText(rawText).length : rows.filter((r) => r.key.trim()).length;

  const getCurrentEnvText = () => (mode === 'raw' ? rawText : serializeEnvRows(rows));

  const copyValue = async (keyId: string, val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedKey(keyId);
      setTimeout(() => setCopiedKey((prev) => (prev === keyId ? null : prev)), 1500);
    } catch {
      setLocalError('کپی در کلیپ‌بورد توسط مرورگر مسدود شد.');
    }
  };

  const handleCopyFullEnv = async () => {
    setLocalError('');
    try {
      await navigator.clipboard.writeText(getCurrentEnvText());
      setEnvCopied(true);
      setTimeout(() => setEnvCopied(false), 1800);
    } catch {
      setLocalError('کپی در کلیپ‌بورد توسط مرورگر مسدود شد.');
    }
  };

  const handleDownloadEnv = () => {
    const content = getCurrentEnvText();
    const blob = new Blob([content ? `${content}\n` : ''], {
      type: 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(fileSlug || 'app').replace(/[^a-zA-Z0-9._-]/g, '') || 'app'}.env`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const processEnvFile = async (file: File) => {
    setLocalError('');
    if (file.size > 1024 * 1024) {
      setLocalError('حجم فایل .env بیش از ۱ مگابایت است.');
      return;
    }
    try {
      const text = await file.text();
      const parsed = parseEnvText(text);
      onImportEntries(parsed, importMode, `فایل ${file.name}`);
    } catch {
      setLocalError('خطا در خواندن فایل .env انتخاب‌شده.');
    }
  };

  const handleFileInput = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await processEnvFile(file);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    await processEnvFile(file);
  };

  const handleClear = () => {
    if (!confirmClear && activeCount > 0) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 4000);
      return;
    }
    setConfirmClear(false);
    if (onClearAll) {
      onClearAll();
    } else {
      onRowsChange([]);
      onRawTextChange('');
    }
  };

  const filteredRows = filterQuery.trim()
    ? rows.filter((r) => {
        const q = filterQuery.trim().toLowerCase();
        return r.key.toLowerCase().includes(q) || r.value.toLowerCase().includes(q);
      })
    : rows;

  const combinedError = error || localError;

  return (
    <div className="space-y-3">
      {/* Header & View Mode Switch */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-slate-200 font-medium text-xs">{title}</span>
          <span className="text-[11px] font-mono text-slate-400 tabular-nums">
            ({activeCount} متغیر)
          </span>
        </div>

        <div className="flex items-center gap-1 p-0.5 bg-[#0B0F17] border border-[#1F2937] rounded-lg">
          <button
            type="button"
            onClick={() => onModeChange('list')}
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
              mode === 'list'
                ? 'bg-[#1F2937] text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            جدول متغیرها
          </button>
          <button
            type="button"
            onClick={() => onModeChange('raw')}
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
              mode === 'raw'
                ? 'bg-[#1F2937] text-slate-100'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            متن .env
          </button>
        </div>
      </div>

      {/* Drag & Drop / Upload .env Box with Replace vs Merge Mode */}
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={(e) => void handleDrop(e)}
        className={`rounded-xl border border-dashed p-3 transition-colors space-y-2.5 ${
          isDragging
            ? 'border-sky-400 bg-sky-500/10'
            : 'border-[#2B374B] bg-[#0B0F17]/90 hover:border-slate-600'
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".env,.env.*,text/plain,*"
          onChange={(e) => void handleFileInput(e)}
          className="hidden"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={importingSource !== null}
            className="flex items-center gap-2 text-right cursor-pointer disabled:opacity-50"
          >
            <span className="p-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-emerald-300">
              {importingSource === 'file' ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <FileUp className="w-4 h-4" />
              )}
            </span>
            <div>
              <div className="text-[11px] font-medium text-slate-200">
                فایل <span className="font-mono text-emerald-300">.env</span> را اینجا بکشید و رها کنید یا کلیک کنید
              </div>
              <div className="text-[10px] text-slate-400">
                برای آپلود یک .env کاملاً جدید یا بازگردانی فایل خروجی‌گرفته‌شده پس از ویرایش
              </div>
            </div>
          </button>

          {/* Replace vs Merge Switch */}
          <div className="flex items-center gap-1 p-0.5 bg-[#111827] border border-[#1F2937] rounded-lg">
            <button
              type="button"
              onClick={() => setImportMode('replace')}
              title="تمام متغیرهای فعلی پاک شده و فایل جدید جایگزین می‌شود"
              className={`px-2 py-1 text-[10px] font-medium rounded-md transition-colors cursor-pointer ${
                importMode === 'replace'
                  ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              جایگزینی کامل
            </button>
            <button
              type="button"
              onClick={() => setImportMode('merge')}
              title="متغیرهای جدید اضافه و کلیدهای مشابه به‌روزرسانی می‌شوند"
              className={`px-2 py-1 text-[10px] font-medium rounded-md transition-colors cursor-pointer ${
                importMode === 'merge'
                  ? 'bg-sky-500/20 text-sky-200 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              ادغام (Merge)
            </button>
          </div>
        </div>

        {/* Action Toolbar */}
        <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[#1F2937]/80">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={importingSource !== null}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
          >
            <Upload className="w-3.5 h-3.5" />
            انتخاب فایل .env
          </button>

          {workspaceEnvExists && onImportFromWorkspace && (
            <button
              type="button"
              onClick={() => onImportFromWorkspace(importMode)}
              disabled={importingSource !== null}
              title="خواندن فایل .env موجود در پوشه پروژه روی سرور"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
            >
              {importingSource === 'workspace' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Server className="w-3.5 h-3.5" />
              )}
              خواندن از سرور
            </button>
          )}

          {onImportFromRepo && (
            <button
              type="button"
              onClick={() => onImportFromRepo(importMode)}
              disabled={importingSource !== null}
              title="خواندن .env یا .env.example از مخزن گیتهاب"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-sky-300 bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/30 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
            >
              {importingSource === 'repo' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FolderGit2 className="w-3.5 h-3.5" />
              )}
              خواندن از مخزن
            </button>
          )}

          <button
            type="button"
            onClick={handleDownloadEnv}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 bg-[#111827] hover:bg-[#1F2937] border border-[#1F2937] rounded-lg cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-sky-400" />
            خروجی (.env)
          </button>

          <button
            type="button"
            onClick={() => void handleCopyFullEnv()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] text-slate-300 bg-[#111827] hover:bg-[#1F2937] border border-[#1F2937] rounded-lg cursor-pointer"
          >
            {envCopied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            {envCopied ? 'کپی شد' : 'کپی .env'}
          </button>

          {mode === 'list' && (
            <button
              type="button"
              onClick={() => onShowAllChange(!showAll)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] text-slate-300 bg-[#111827] hover:bg-[#1F2937] border border-[#1F2937] rounded-lg cursor-pointer"
            >
              {showAll ? (
                <>
                  <EyeOff className="w-3.5 h-3.5" /> مخفی کردن
                </>
              ) : (
                <>
                  <Eye className="w-3.5 h-3.5" /> نمایش همه
                </>
              )}
            </button>
          )}

          {activeCount > 0 && (
            <button
              type="button"
              onClick={handleClear}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] rounded-lg border cursor-pointer transition-colors ${
                confirmClear
                  ? 'text-white bg-red-500 border-red-400 font-medium'
                  : 'text-red-300 bg-red-500/10 hover:bg-red-500/20 border-red-500/25'
              }`}
            >
              <Eraser className="w-3.5 h-3.5" />
              {confirmClear ? 'تایید پاک‌سازی همه' : 'پاک کردن همه'}
            </button>
          )}
        </div>
      </div>

      {combinedError && (
        <div className="text-[11px] text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
          {combinedError}
        </div>
      )}
      {notice && (
        <div className="text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 rounded-lg px-3 py-2">
          {notice}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-8 justify-center text-slate-400 text-xs bg-[#0B0F17] border border-[#1F2937] rounded-lg">
          <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
          در حال بارگذاری متغیرهای محیطی...
        </div>
      ) : mode === 'raw' ? (
        <div className="space-y-1.5">
          <textarea
            dir="ltr"
            rows={Math.min(16, Math.max(8, rawText.split('\n').length + 1))}
            value={rawText}
            onChange={(e) => onRawTextChange(e.target.value)}
            placeholder={'DATABASE_URL=postgresql://...\nAPI_SECRET=...'}
            className="w-full bg-[#070B12] border border-[#1F2937] rounded-lg p-3 text-emerald-200 font-mono text-[11px] leading-relaxed focus:outline-none focus:border-sky-500"
          />
          <p className="text-[11px] text-slate-500">
            می‌توانید کل متن فایل <span className="font-mono">.env</span> را مستقیم اینجا ویرایش یا پیست کنید. خطوط کامنت (<span className="font-mono">#</span>) و <span className="font-mono">export</span> پشتیبانی می‌شوند.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {rows.length > 5 && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute right-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="جستجو در نام یا مقدار متغیرها..."
                className="w-full bg-[#0B0F17] border border-[#1F2937] rounded-lg pr-8 pl-3 py-1.5 text-[11px] text-slate-200 focus:outline-none focus:border-sky-500"
              />
            </div>
          )}

          {filteredRows.length === 0 ? (
            <div className="text-[11px] text-slate-500 bg-[#0B0F17] border border-[#1F2937] rounded-lg px-3 py-5 text-center">
              {rows.length === 0 ? (
                <>
                  هنوز متغیر محیطی ثبت نشده است. می‌توانید متغیر جدید اضافه کنید یا یک فایل{' '}
                  <span className="font-mono text-slate-300">.env</span> را بکشید و رها کنید.
                </>
              ) : (
                'متغیری مطابق با جستجوی شما پیدا نشد.'
              )}
            </div>
          ) : (
            <div className="space-y-2 max-h-72 overflow-y-auto pl-1">
              {filteredRows.map((row) => {
                const isVisible = showAll || Boolean(revealedIds[row.id]);
                return (
                  <div key={row.id} className="flex items-center gap-1.5">
                    <input
                      type="text"
                      dir="ltr"
                      value={row.key}
                      onChange={(e) =>
                        onRowsChange(
                          rows.map((item) =>
                            item.id === row.id ? { ...item, key: e.target.value } : item,
                          ),
                        )
                      }
                      placeholder="VARIABLE_NAME"
                      className="w-[38%] bg-[#0B0F17] border border-[#1F2937] rounded-lg px-2.5 py-1.5 text-sky-200 font-mono text-[11px] focus:outline-none focus:border-sky-500"
                    />
                    <input
                      type={isVisible ? 'text' : 'password'}
                      dir="ltr"
                      value={row.value}
                      onChange={(e) =>
                        onRowsChange(
                          rows.map((item) =>
                            item.id === row.id ? { ...item, value: e.target.value } : item,
                          ),
                        )
                      }
                      placeholder="مقدار متغیر"
                      className="flex-1 bg-[#0B0F17] border border-[#1F2937] rounded-lg px-2.5 py-1.5 text-slate-100 font-mono text-[11px] focus:outline-none focus:border-sky-500"
                    />
                    <button
                      type="button"
                      title={isVisible ? 'مخفی کردن مقدار' : 'نمایش مقدار'}
                      onClick={() =>
                        setRevealedIds((prev) => ({
                          ...prev,
                          [row.id]: !isVisible,
                        }))
                      }
                      className="p-1.5 text-slate-400 hover:text-slate-100 bg-[#0B0F17] border border-[#1F2937] rounded-lg cursor-pointer"
                    >
                      {isVisible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button"
                      title="کپی مقدار"
                      onClick={() => void copyValue(row.id, row.value)}
                      className="p-1.5 text-slate-400 hover:text-sky-400 bg-[#0B0F17] border border-[#1F2937] rounded-lg cursor-pointer"
                    >
                      {copiedKey === row.id ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      title="حذف متغیر"
                      onClick={() => onRowsChange(rows.filter((item) => item.id !== row.id))}
                      className="p-1.5 text-slate-400 hover:text-red-400 bg-[#0B0F17] border border-[#1F2937] rounded-lg cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                const newId = makeEnvRowId();
                onRowsChange([...rows, { id: newId, key: '', value: '' }]);
                setRevealedIds((prev) => ({ ...prev, [newId]: true }));
              }}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-400 hover:text-sky-300 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              افزودن متغیر جدید
            </button>
            {helperText && <span className="text-[11px] text-slate-500">{helperText}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
