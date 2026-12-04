import { useEffect, useMemo, useRef, useState } from 'react';
import { Cookie, Copy, Check, Pencil, Plus, Search, Shield, Trash2, X } from 'lucide-react';
import type { StoredCookie } from '../types/api';
import {
  formatRawSetCookie,
  isCookieExpired,
  normalizeDomain,
  parseRawSetCookie,
} from '../utils/cookieJar';
import { uid } from '../utils/httpUtils';

interface CookieManagerModalProps {
  open: boolean;
  cookies: StoredCookie[];
  autoCookies: boolean;
  defaultDomain?: string;
  onChangeCookies: (next: StoredCookie[]) => void;
  onToggleAutoCookies: (enabled: boolean) => void;
  onClose: () => void;
}

interface CookieFormState {
  id?: string;
  domain: string;
  path: string;
  key: string;
  value: string;
  expiresLocal: string;
  secure: boolean;
  httpOnly: boolean;
}

function isoToDatetimeLocal(iso: string): string {
  if (!iso?.trim()) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function datetimeLocalToIso(localStr: string): string {
  if (!localStr.trim()) return '';
  const ts = Date.parse(localStr);
  return Number.isNaN(ts) ? localStr : new Date(ts).toISOString();
}

function formatExpirationLabel(expires: string): string {
  if (!expires?.trim()) return 'Session';
  const ts = Date.parse(expires);
  if (Number.isNaN(ts)) return expires;
  return new Date(ts).toLocaleString([], {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function CookieManagerModal({
  open,
  cookies,
  autoCookies,
  defaultDomain = '',
  onChangeCookies,
  onToggleAutoCookies,
  onClose,
}: CookieManagerModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const editorRef = useRef<HTMLDialogElement>(null);
  const [search, setSearch] = useState('');
  const [selectedDomain, setSelectedDomain] = useState<string>('ALL');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editRaw, setEditRaw] = useState(false);
  const [rawText, setRawText] = useState('');
  const [formError, setFormError] = useState('');
  const [form, setForm] = useState<CookieFormState>({
    domain: '',
    path: '/',
    key: '',
    value: '',
    expiresLocal: '',
    secure: false,
    httpOnly: false,
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = editorRef.current;
    if (!dialog) return;
    if (editorOpen && !dialog.open) dialog.showModal();
    else if (!editorOpen && dialog.open) dialog.close();
  }, [editorOpen]);

  const domains = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of cookies) {
      const dom = normalizeDomain(c.domain) || '(unknown)';
      counts.set(dom, (counts.get(dom) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [cookies]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return cookies.filter((c) => {
      const dom = normalizeDomain(c.domain) || '(unknown)';
      if (selectedDomain !== 'ALL' && dom !== selectedDomain) return false;
      if (!q) return true;
      return (
        dom.includes(q) ||
        c.key.toLowerCase().includes(q) ||
        c.value.toLowerCase().includes(q)
      );
    });
  }, [cookies, selectedDomain, search]);

  const openAddModal = () => {
    const fallbackDomain =
      selectedDomain !== 'ALL' ? selectedDomain : normalizeDomain(defaultDomain);
    setForm({
      domain: fallbackDomain,
      path: '/',
      key: '',
      value: '',
      expiresLocal: '',
      secure: false,
      httpOnly: false,
    });
    setRawText(
      fallbackDomain ? `cookie_name=cookie_value; Domain=${fallbackDomain}; Path=/` : ''
    );
    setEditRaw(false);
    setFormError('');
    setEditorOpen(true);
  };

  const openEditModal = (cookie: StoredCookie) => {
    setForm({
      id: cookie.id,
      domain: cookie.domain,
      path: cookie.path || '/',
      key: cookie.key,
      value: cookie.value,
      expiresLocal: isoToDatetimeLocal(cookie.expires),
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
    });
    setRawText(formatRawSetCookie(cookie));
    setEditRaw(false);
    setFormError('');
    setEditorOpen(true);
  };

  const handleToggleEditRaw = (nextRaw: boolean) => {
    setFormError('');
    if (nextRaw) {
      setRawText(
        formatRawSetCookie({
          domain: form.domain,
          path: form.path,
          key: form.key,
          value: form.value,
          expires: datetimeLocalToIso(form.expiresLocal),
          secure: form.secure,
          httpOnly: form.httpOnly,
        })
      );
    } else {
      const parsed = parseRawSetCookie(rawText, form.domain);
      if (parsed) {
        setForm((prev) => ({
          ...prev,
          domain: parsed.cookie.domain || prev.domain,
          path: parsed.cookie.path || '/',
          key: parsed.cookie.key,
          value: parsed.cookie.value,
          expiresLocal: isoToDatetimeLocal(parsed.cookie.expires),
          secure: parsed.cookie.secure,
          httpOnly: parsed.cookie.httpOnly,
        }));
      }
    }
    setEditRaw(nextRaw);
  };

  const handleSaveCookie = (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');

    let nextData: Omit<StoredCookie, 'id' | 'updatedAt'>;
    if (editRaw) {
      const parsed = parseRawSetCookie(rawText, form.domain || defaultDomain);
      if (!parsed) {
        setFormError('Format Set-Cookie tidak valid. Gunakan format: key=value; Domain=...; Path=/');
        return;
      }
      if (!parsed.cookie.domain) {
        setFormError('Sertakan Domain= pada raw cookie.');
        return;
      }
      nextData = parsed.cookie;
    } else {
      const domain = normalizeDomain(form.domain);
      const key = form.key.trim();
      if (!domain) {
        setFormError('Domain wajib diisi.');
        return;
      }
      if (!key) {
        setFormError('Key (nama cookie) wajib diisi.');
        return;
      }
      if (!form.value && form.value !== '') {
        setFormError('Value wajib diisi.');
        return;
      }
      nextData = {
        domain,
        path: form.path.trim() || '/',
        key,
        value: form.value,
        expires: datetimeLocalToIso(form.expiresLocal),
        secure: form.secure,
        httpOnly: form.httpOnly,
      };
    }

    const nowIso = new Date().toISOString();
    const updated = [...cookies];
    if (form.id) {
      const idx = updated.findIndex((c) => c.id === form.id);
      if (idx >= 0) {
        updated[idx] = { ...updated[idx], ...nextData, updatedAt: nowIso };
      } else {
        updated.push({ id: form.id, ...nextData, updatedAt: nowIso });
      }
    } else {
      const dupIdx = updated.findIndex(
        (c) =>
          normalizeDomain(c.domain) === nextData.domain &&
          (c.path || '/') === nextData.path &&
          c.key === nextData.key
      );
      if (dupIdx >= 0) {
        updated[dupIdx] = { ...updated[dupIdx], ...nextData, updatedAt: nowIso };
      } else {
        updated.push({ id: uid('ck'), ...nextData, updatedAt: nowIso });
      }
    }
    onChangeCookies(updated);
    setEditorOpen(false);
  };

  return (
    <>
      <dialog
        ref={dialogRef}
        aria-labelledby="cookie-manager-title"
        onCancel={(e) => {
          e.preventDefault();
          onClose();
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current) onClose();
        }}
        className="m-auto max-h-[85vh] w-[min(94vw,860px)] rounded-[10px] border border-ui-border bg-ui-surface p-0 text-ui-ink shadow-2xl backdrop:bg-black/65"
      >
        <div className="flex flex-col max-h-[85vh]">
          {/* Header */}
          <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-ui-border shrink-0">
            <div className="flex items-center gap-2">
              <Cookie className="w-4 h-4 text-ui-accent" />
              <h2 id="cookie-manager-title" className="text-[14px] font-semibold text-ui-ink">
                Cookies
              </h2>
              <span className="font-mono text-[11px] text-ui-muted">({cookies.length})</span>
            </div>

            <div className="flex items-center gap-3">
              <label className="flex items-center gap-1.5 text-[11.5px] text-ui-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoCookies}
                  onChange={(e) => onToggleAutoCookies(e.target.checked)}
                  className="accent-ui-accent cursor-pointer"
                />
                <span>Auto-save &amp; send cookies</span>
              </label>

              <button
                type="button"
                onClick={openAddModal}
                className="h-[28px] px-2.5 inline-flex items-center gap-1.5 rounded-[5px] bg-ui-accent hover:bg-ui-accent-hover text-white text-[12px] font-semibold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Cookie
              </button>

              <button
                type="button"
                aria-label="Close cookies modal"
                onClick={onClose}
                className="p-1 rounded-[4px] text-ui-secondary hover:text-ui-ink hover:bg-ui-hover cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Search & Domain Filter */}
          <div className="px-4 py-2.5 border-b border-ui-border bg-ui-canvas/50 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 flex-1 min-w-[200px]">
              <div className="relative flex-1 max-w-[280px]">
                <Search className="w-3.5 h-3.5 text-ui-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Cari domain, key, atau value..."
                  className="w-full h-[30px] pl-8 pr-2.5 rounded-[5px] border border-ui-border bg-ui-canvas text-[12px] text-ui-ink placeholder-ui-muted focus:outline-none focus:border-ui-accent"
                />
              </div>

              <select
                aria-label="Filter by domain"
                value={selectedDomain}
                onChange={(e) => setSelectedDomain(e.target.value)}
                className="h-[30px] px-2 rounded-[5px] border border-ui-border bg-ui-canvas text-[12px] text-ui-ink focus:outline-none focus:border-ui-accent"
              >
                <option value="ALL">All Domains ({cookies.length})</option>
                {domains.map(([dom, count]) => (
                  <option key={dom} value={dom}>
                    {dom} ({count})
                  </option>
                ))}
              </select>
            </div>

            {cookies.length > 0 && (
              <button
                type="button"
                onClick={() => onChangeCookies([])}
                className="h-[28px] px-2.5 inline-flex items-center gap-1 rounded-[4px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[11px] text-ui-secondary hover:text-ui-danger cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                Clear All
              </button>
            )}
          </div>

          {/* Cookie Table */}
          <div className="flex-1 min-h-[220px] overflow-auto">
            {filtered.length === 0 ? (
              <div className="py-12 px-6 text-center space-y-2">
                <Cookie className="w-7 h-7 text-ui-muted mx-auto opacity-70" />
                <p className="text-[13px] font-medium text-ui-ink">
                  {cookies.length === 0 ? 'Belum ada cookie tersimpan' : 'Tidak ada cookie yang cocok'}
                </p>
                <p className="text-[11.5px] text-ui-muted max-w-[420px] mx-auto">
                  Klik <strong>Add Cookie</strong> untuk menambah cookie manual, atau aktifkan <em>Auto-save &amp; send cookies</em> untuk menangkap header <code>Set-Cookie</code> secara otomatis dari response.
                </p>
              </div>
            ) : (
              <table className="w-full text-left border-collapse text-[12px]">
                <thead className="bg-ui-elevated/60 text-[11px] font-semibold uppercase tracking-wider text-ui-muted sticky top-0">
                  <tr className="border-b border-ui-border">
                    <th className="py-2 px-3">Domain</th>
                    <th className="py-2 px-3">Key</th>
                    <th className="py-2 px-3">Value</th>
                    <th className="py-2 px-3">Path</th>
                    <th className="py-2 px-3">Expires</th>
                    <th className="py-2 px-3">Flags</th>
                    <th className="py-2 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ui-border/70">
                  {filtered.map((cookie) => {
                    const expired = isCookieExpired(cookie);
                    return (
                      <tr key={cookie.id} className="hover:bg-ui-elevated/40">
                        <td className="py-2 px-3 font-mono text-ui-ink whitespace-nowrap">
                          {cookie.domain}
                        </td>
                        <td className="py-2 px-3 font-mono font-semibold text-ui-key whitespace-nowrap">
                          {cookie.key}
                        </td>
                        <td className="py-2 px-3 font-mono text-ui-string max-w-[200px] truncate" title={cookie.value}>
                          {cookie.value || <span className="italic text-ui-muted">(empty)</span>}
                        </td>
                        <td className="py-2 px-3 font-mono text-ui-secondary whitespace-nowrap">
                          {cookie.path || '/'}
                        </td>
                        <td className="py-2 px-3 text-[11px] whitespace-nowrap">
                          <span className={expired ? 'text-ui-danger' : 'text-ui-secondary'}>
                            {formatExpirationLabel(cookie.expires)}
                            {expired ? ' (Expired)' : ''}
                          </span>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <div className="flex items-center gap-1">
                            {cookie.secure && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-ui-green/12 text-ui-green font-mono text-[10px]">
                                <Shield className="w-2.5 h-2.5" /> Secure
                              </span>
                            )}
                            {cookie.httpOnly && (
                              <span className="px-1.5 py-0.2 rounded bg-ui-sky/12 text-ui-sky font-mono text-[10px]">
                                HttpOnly
                              </span>
                            )}
                            {!cookie.secure && !cookie.httpOnly && (
                              <span className="text-ui-muted">—</span>
                            )}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              title="Copy value"
                              onClick={() => {
                                navigator.clipboard?.writeText(`${cookie.key}=${cookie.value}`).catch(() => {});
                                setCopiedId(cookie.id);
                                window.setTimeout(() => setCopiedId((c) => (c === cookie.id ? null : c)), 1400);
                              }}
                              className="p-1 rounded hover:bg-ui-elevated text-ui-secondary hover:text-ui-ink cursor-pointer"
                            >
                              {copiedId === cookie.id ? (
                                <Check className="w-3.5 h-3.5 text-ui-green" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              title="Edit cookie"
                              onClick={() => openEditModal(cookie)}
                              className="p-1 rounded hover:bg-ui-elevated text-ui-secondary hover:text-ui-ink cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Delete cookie"
                              onClick={() =>
                                onChangeCookies(cookies.filter((item) => item.id !== cookie.id))
                              }
                              className="p-1 rounded hover:bg-ui-elevated text-ui-secondary hover:text-ui-danger cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </dialog>

      {/* Nested Add / Edit Cookie Dialog */}
      <dialog
        ref={editorRef}
        aria-labelledby="cookie-editor-title"
        onCancel={(e) => {
          e.preventDefault();
          setEditorOpen(false);
        }}
        onClick={(e) => {
          if (e.target === editorRef.current) setEditorOpen(false);
        }}
        className="m-auto w-[min(92vw,540px)] rounded-[10px] border border-ui-border bg-ui-surface p-0 text-ui-ink shadow-2xl backdrop:bg-black/65"
      >
        <form onSubmit={handleSaveCookie} className="p-4 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 id="cookie-editor-title" className="text-[14px] font-semibold text-ui-ink">
              {form.id ? 'Edit Cookie' : 'Add Cookie'}
            </h3>
            <div className="flex items-center gap-3">
              <label className="inline-flex items-center gap-2 text-[12px] text-ui-secondary cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={editRaw}
                  onChange={(e) => handleToggleEditRaw(e.target.checked)}
                  className="accent-ui-accent cursor-pointer"
                />
                <span>Edit Raw</span>
              </label>
              <button
                type="button"
                aria-label="Close add cookie dialog"
                onClick={() => setEditorOpen(false)}
                className="p-1 rounded-[4px] text-ui-secondary hover:text-ui-ink hover:bg-ui-hover cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {editRaw ? (
            <div className="space-y-1.5">
              <label className="block text-[11.5px] font-medium text-ui-secondary">
                Raw Cookie String (<code>Set-Cookie</code>)
              </label>
              <textarea
                rows={4}
                autoFocus
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder="token=abc123; Domain=api.icha.ai; Path=/; Secure; HttpOnly"
                className="w-full rounded-[6px] border border-ui-border bg-ui-canvas p-2.5 font-mono text-[12px] text-ui-ink focus:outline-none focus:border-ui-accent"
              />
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-[11.5px] font-medium text-ui-secondary">
                    Domain<span className="text-ui-danger">*</span>
                  </span>
                  <input
                    type="text"
                    autoFocus
                    value={form.domain}
                    onChange={(e) => setForm((f) => ({ ...f, domain: e.target.value }))}
                    placeholder="api.icha.ai"
                    className="w-full h-[34px] px-2.5 rounded-[6px] border border-ui-border bg-ui-canvas font-mono text-[12px] text-ui-ink focus:outline-none focus:border-ui-accent"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11.5px] font-medium text-ui-secondary">Path</span>
                  <input
                    type="text"
                    value={form.path}
                    onChange={(e) => setForm((f) => ({ ...f, path: e.target.value }))}
                    placeholder="/"
                    className="w-full h-[34px] px-2.5 rounded-[6px] border border-ui-border bg-ui-canvas font-mono text-[12px] text-ui-ink focus:outline-none focus:border-ui-accent"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-[11.5px] font-medium text-ui-secondary">
                    Key<span className="text-ui-danger">*</span>
                  </span>
                  <input
                    type="text"
                    value={form.key}
                    onChange={(e) => setForm((f) => ({ ...f, key: e.target.value }))}
                    placeholder="session_id"
                    className="w-full h-[34px] px-2.5 rounded-[6px] border border-ui-border bg-ui-canvas font-mono text-[12px] text-ui-ink focus:outline-none focus:border-ui-accent"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11.5px] font-medium text-ui-secondary">
                    Value<span className="text-ui-danger">*</span>
                  </span>
                  <input
                    type="text"
                    value={form.value}
                    onChange={(e) => setForm((f) => ({ ...f, value: e.target.value }))}
                    placeholder="adaxaa"
                    className="w-full h-[34px] px-2.5 rounded-[6px] border border-ui-border bg-ui-canvas font-mono text-[12px] text-ui-ink focus:outline-none focus:border-ui-accent"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3 items-end">
                <label className="block space-y-1">
                  <span className="text-[11.5px] font-medium text-ui-secondary">
                    Expiration (Session jika kosong)
                  </span>
                  <input
                    type="datetime-local"
                    value={form.expiresLocal}
                    onChange={(e) => setForm((f) => ({ ...f, expiresLocal: e.target.value }))}
                    className="w-full h-[34px] px-2.5 rounded-[6px] border border-ui-border bg-ui-canvas font-mono text-[12px] text-ui-ink focus:outline-none focus:border-ui-accent"
                  />
                </label>
                <div className="flex items-center gap-4 h-[34px]">
                  <label className="inline-flex items-center gap-1.5 text-[12px] text-ui-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.secure}
                      onChange={(e) => setForm((f) => ({ ...f, secure: e.target.checked }))}
                      className="accent-ui-accent cursor-pointer"
                    />
                    <span>Secure</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-[12px] text-ui-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.httpOnly}
                      onChange={(e) => setForm((f) => ({ ...f, httpOnly: e.target.checked }))}
                      className="accent-ui-accent cursor-pointer"
                    />
                    <span>HTTP Only</span>
                  </label>
                </div>
              </div>
            </div>
          )}

          {formError && (
            <p className="text-[11.5px] text-ui-danger">{formError}</p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-ui-border">
            <button
              type="button"
              onClick={() => setEditorOpen(false)}
              className="h-[32px] px-3.5 rounded-[5px] border border-ui-border bg-ui-elevated hover:bg-ui-hover text-[12px] font-medium text-ui-secondary hover:text-ui-ink cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="h-[32px] px-4 rounded-[5px] bg-ui-accent hover:bg-ui-accent-hover text-white text-[12px] font-semibold cursor-pointer"
            >
              Save
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
