import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlignLeft, AlertCircle, Check, CheckCircle2, ChevronDown, Copy, Minimize2 } from 'lucide-react';
import { extractTemplateVariables, findLineCommentIndex, resolveTemplateVariables, stripLineComments } from '../utils/httpUtils';
import { VariableText, type VariableActions } from './VariableEditor';
import { highlightCode } from './ScriptCodeEditor';

interface JsonCodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  mode: 'json' | 'raw';
  placeholder?: string;
  variableActions?: VariableActions;
}

export function JsonCodeEditor({
  value,
  onChange,
  mode,
  placeholder = '{\n  "key": "value"\n}',
  variableActions,
}: JsonCodeEditorProps) {
  const gutterRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const scroll = useRef({ left: 0, top: 0 });
  const copyMenuRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [copyMenuOpen, setCopyMenuOpen] = useState(false);
  const [copiedMode, setCopiedMode] = useState<'raw' | 'resolved' | null>(null);
  const hasVariables = Boolean(variableActions) && extractTemplateVariables(value).length > 0;
  const showPreview = hasVariables && !editing;

  useEffect(() => {
    if (!copyMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (copyMenuRef.current && !copyMenuRef.current.contains(e.target as Node)) {
        setCopyMenuOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCopyMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKey);
    };
  }, [copyMenuOpen]);

  useEffect(() => {
    if (!copiedMode) return;
    const timer = window.setTimeout(() => setCopiedMode(null), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedMode]);

  useLayoutEffect(() => {
    const field = showPreview ? previewRef.current : textareaRef.current;
    if (!field) return;
    field.scrollLeft = scroll.current.left;
    field.scrollTop = scroll.current.top;
    if (!showPreview && highlightRef.current) {
      highlightRef.current.scrollLeft = scroll.current.left;
      highlightRef.current.scrollTop = scroll.current.top;
    }
  }, [showPreview]);

  const lines = useMemo(() => {
    const count = Math.max(1, value.split('\n').length);
    return Array.from({ length: count }, (_, idx) => idx + 1);
  }, [value]);

  const jsonValidation = useMemo(() => {
    if (mode !== 'json' || !value.trim()) {
      return { valid: true, message: '' };
    }
    try {
      // Strip // comments & dangling commas, then replace {{variables}} with 0 so JSON validates cleanly
      const uncommented = stripLineComments(value, true);
      const sanitized = uncommented.replace(/\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g, '0');
      JSON.parse(sanitized);
      return { valid: true, message: 'Valid JSON' };
    } catch (err) {
      return {
        valid: false,
        message: err instanceof Error ? err.message : 'Invalid JSON syntax',
      };
    }
  }, [value, mode]);

  const handleScroll = (field: HTMLElement) => {
    scroll.current = { left: field.scrollLeft, top: field.scrollTop };
    if (gutterRef.current) {
      gutterRef.current.scrollTop = field.scrollTop;
    }
    if (highlightRef.current) {
      highlightRef.current.scrollTop = field.scrollTop;
      highlightRef.current.scrollLeft = field.scrollLeft;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const nextValue = value.slice(0, start) + '  ' + value.slice(end);
      onChange(nextValue);
      requestAnimationFrame(() => {
        target.selectionStart = target.selectionEnd = start + 2;
      });
    } else if ((e.metaKey || e.ctrlKey) && (e.key === '/' || e.code === 'Slash' || e.code === 'NumpadDivide')) {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const lineStart = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
      const lineEndIdx = value.indexOf('\n', end);
      const lineEnd = lineEndIdx === -1 ? value.length : lineEndIdx;
      const block = value.slice(lineStart, lineEnd);
      const blockLines = block.split('\n');
      const allCommented = blockLines.every(l => !l.trim() || /^\s*\/\//.test(l));
      const toggled = blockLines.map(l => {
        if (!l.trim()) return l;
        return allCommented ? l.replace(/^(\s*)\/\/\s?/, '$1') : l.replace(/^(\s*)/, '$1//');
      }).join('\n');
      const nextValue = value.slice(0, lineStart) + toggled + value.slice(lineEnd);
      onChange(nextValue);
      requestAnimationFrame(() => {
        target.selectionStart = lineStart;
        target.selectionEnd = lineStart + toggled.length;
      });
    }
  };

  const handleFormat = () => {
    if (!value.trim()) return;
    try {
      const parsed = JSON.parse(stripLineComments(value, true));
      onChange(JSON.stringify(parsed, null, 2));
    } catch {
      // Keep current value if invalid JSON
    }
  };

  const handleMinify = () => {
    if (!value.trim()) return;
    try {
      const parsed = JSON.parse(stripLineComments(value, true));
      onChange(JSON.stringify(parsed));
    } catch {
      // Keep current value if invalid JSON
    }
  };

  const handleCopy = async (copyMode: 'raw' | 'resolved') => {
    if (!value) return;
    const textToCopy =
      copyMode === 'resolved' && variableActions
        ? resolveTemplateVariables(value, (name) =>
            variableActions.inspect ? variableActions.inspect(name)?.variable : variableActions.lookup(name),
          )
        : value;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(textToCopy);
      } else {
        const helper = document.createElement('textarea');
        helper.value = textToCopy;
        helper.setAttribute('readonly', '');
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(helper);
        if (!ok) return;
      }
      setCopiedMode(copyMode);
      setCopyMenuOpen(false);
    } catch {
      // Clipboard write failed; do not show copied state
    }
  };

  return (
    <div className="flex flex-col h-full min-h-[200px] border border-ui-border rounded-[4px] bg-ui-canvas overflow-hidden focus-within:border-ui-accent transition-colors">
      {/* Editor Toolbar */}
      <div className="flex items-center justify-between px-2.5 py-1.5 bg-ui-surface border-b border-ui-border shrink-0">
        <div className="flex items-center gap-2 text-[11px]">
          <span className="font-mono text-ui-secondary uppercase">{mode}</span>
          {mode === 'json' && value.trim() && (
            <>
              <span className="text-ui-border">|</span>
              {jsonValidation.valid ? (
                <span className="inline-flex items-center gap-1 text-ui-green">
                  <CheckCircle2 className="w-3 h-3" />
                  Valid JSON
                </span>
              ) : (
                <span
                  className="inline-flex items-center gap-1 text-ui-danger truncate max-w-[320px]"
                  title={jsonValidation.message}
                >
                  <AlertCircle className="w-3 h-3 shrink-0" />
                  <span className="truncate">{jsonValidation.message}</span>
                </span>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {showPreview && (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="rounded border border-ui-border px-2 py-0.5 text-[11px] text-ui-secondary hover:text-ui-ink cursor-pointer whitespace-nowrap"
            >
              Edit body
            </button>
          )}
          <div ref={copyMenuRef} className="relative">
            <button
              type="button"
              onClick={() => setCopyMenuOpen((open) => !open)}
              disabled={!value}
              aria-haspopup="menu"
              aria-expanded={copyMenuOpen}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-ui-secondary hover:text-ui-ink bg-ui-elevated hover:bg-ui-hover disabled:opacity-40 disabled:cursor-not-allowed border border-ui-border rounded-[4px] transition-colors cursor-pointer whitespace-nowrap"
              title="Copy body"
            >
              {copiedMode ? (
                <>
                  <Check className="w-3 h-3 text-ui-green" />
                  <span className="text-ui-green">
                    {copiedMode === 'resolved' ? 'Copied resolved' : 'Copied'}
                  </span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" />
                  <span>Copy</span>
                </>
              )}
              <ChevronDown className="w-3 h-3 opacity-70" />
            </button>
            {copyMenuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full mt-1 z-30 min-w-[220px] rounded-[6px] border border-ui-border bg-ui-surface shadow-lg py-1"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void handleCopy('raw')}
                  className="w-full text-left px-3 py-1.5 text-[11px] hover:bg-ui-hover transition-colors cursor-pointer flex flex-col gap-0.5"
                >
                  <span className="font-medium text-ui-ink">Copy raw</span>
                  <span className="text-[10px] text-ui-secondary">
                    Keep {'{{variables}}'} as shown
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!variableActions}
                  onClick={() => void handleCopy('resolved')}
                  className="w-full text-left px-3 py-1.5 text-[11px] hover:bg-ui-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer flex flex-col gap-0.5"
                >
                  <span className="font-medium text-ui-ink">Copy with resolved variables</span>
                  <span className="text-[10px] text-ui-secondary">
                    Replace {'{{variables}}'} with values
                  </span>
                </button>
              </div>
            )}
          </div>
          {mode === 'json' && (
            <>
              <button
                type="button"
                onClick={handleFormat}
                disabled={!jsonValidation.valid || !value.trim()}
                className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-ui-ink bg-ui-elevated hover:bg-ui-hover disabled:opacity-40 disabled:cursor-not-allowed border border-ui-border rounded-[4px] transition-colors cursor-pointer whitespace-nowrap"
              >
                <AlignLeft className="w-3 h-3" />
                Format
              </button>
              <button
                type="button"
                onClick={handleMinify}
                disabled={!jsonValidation.valid || !value.trim()}
                className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-ui-secondary hover:text-ui-ink bg-ui-elevated hover:bg-ui-hover disabled:opacity-40 disabled:cursor-not-allowed border border-ui-border rounded-[4px] transition-colors cursor-pointer whitespace-nowrap"
              >
                <Minimize2 className="w-3 h-3" />
                Minify
              </button>
            </>
          )}
        </div>
      </div>

      {/* Gutter + Textarea */}
      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="w-[44px] py-2.5 pr-2.5 pl-1 bg-ui-canvas border-r border-ui-border/70 text-right font-mono text-[12px] leading-[20px] text-ui-muted select-none overflow-hidden tabular-nums shrink-0"
        >
          {lines.map((n) => (
            <div key={n}>{n}</div>
          ))}
        </div>
        {showPreview && variableActions ? (
          <div ref={previewRef} onScroll={event => handleScroll(event.currentTarget)}
            className="min-w-0 flex-1 overflow-auto whitespace-pre bg-ui-canvas px-3 py-2.5 font-mono text-[13px] leading-[20px] text-ui-ink">
            {value.split('\n').map((line, lineIdx, arr) => {
              const commentIdx = findLineCommentIndex(line);
              const nl = lineIdx < arr.length - 1 ? '\n' : '';
              if (commentIdx === -1) {
                return (
                  <span key={lineIdx}>
                    <VariableText value={line} actions={variableActions} onEditText={() => setEditing(true)} />
                    {nl}
                  </span>
                );
              }
              const before = line.slice(0, commentIdx);
              const comment = line.slice(commentIdx);
              return (
                <span key={lineIdx}>
                  {before && (
                    <VariableText value={before} actions={variableActions} onEditText={() => setEditing(true)} />
                  )}
                  <span
                    className="text-ui-muted opacity-55 italic"
                    onClick={() => setEditing(true)}
                  >
                    {comment}
                  </span>
                  {nl}
                </span>
              );
            })}
            {'\u200b'}
          </div>
        ) : (
          <div className="relative flex-1 min-w-0 h-full overflow-hidden">
            <pre
              ref={highlightRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 m-0 px-3 py-2.5 font-mono text-[13px] leading-[20px] text-ui-ink whitespace-pre overflow-hidden"
            >
              {highlightCode(value, mode)}
              {'\n'}
            </pre>
            <textarea
              ref={textareaRef}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onScroll={event => handleScroll(event.currentTarget)}
              onFocus={() => setEditing(true)}
              onBlur={() => setEditing(false)}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              autoFocus={editing}
              style={{ WebkitTextFillColor: 'transparent' }}
              className="relative z-10 w-full h-full resize-none px-3 py-2.5 font-mono text-[13px] leading-[20px] placeholder-ui-muted focus:outline-none overflow-auto whitespace-pre bg-transparent text-transparent caret-ui-ink selection:bg-ui-accent/30"
            />
          </div>
        )}
      </div>
    </div>
  );
}
