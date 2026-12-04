import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { extractTemplateVariables } from '../utils/httpUtils';
import type { EnvironmentVariable } from '../types/api';

export interface VariableResolutionInfo {
  variable?: EnvironmentVariable;
  scope: 'Collection' | 'Environment' | 'Undefined';
  scopeLabel?: string;
}

export interface VariableActions {
  lookup: (name: string) => EnvironmentVariable | undefined;
  inspect?: (name: string) => VariableResolutionInfo;
  edit: (name: string) => void;
}

const inputClass = 'w-full bg-transparent px-2.5 py-1.5 font-mono text-[12px] text-ui-ink placeholder-ui-muted focus:outline-none focus:bg-ui-surface focus:ring-1 focus:ring-inset focus:ring-ui-accent';

function resolveInfo(name: string, actions: VariableActions): VariableResolutionInfo {
  if (actions.inspect) return actions.inspect(name);
  const variable = actions.lookup(name);
  return {
    variable,
    scope: variable ? 'Environment' : 'Undefined',
    scopeLabel: variable ? 'Environment' : 'Undefined',
  };
}

function VariableHoverCard({
  id,
  name,
  info,
  anchorEl,
  onMouseEnter,
  onMouseLeave,
  onClose,
  onEdit,
}: {
  id: string;
  name: string;
  info: VariableResolutionInfo;
  anchorEl: HTMLElement;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onClose: () => void;
  onEdit: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: -9999, left: -9999 });

  useEffect(() => {
    setRevealed(false);
    setCopied(false);
  }, [name, anchorEl]);

  useEffect(() => {
    const el = cardRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!el) return;
    try {
      if (typeof el.showPopover === 'function' && !el.matches(':popover-open')) {
        el.showPopover();
      }
    } catch {
      // Top-layer popover fallback uses fixed z-[9999]
    }
    return () => {
      try {
        if (typeof el.hidePopover === 'function' && el.matches(':popover-open')) {
          el.hidePopover();
        }
      } catch {
        // Ignore cleanup failure
      }
    };
  }, [anchorEl, name]);

  useLayoutEffect(() => {
    const updatePosition = () => {
      const card = cardRef.current;
      if (!card || !anchorEl.isConnected) {
        onClose();
        return;
      }
      const rect = anchorEl.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const gap = 6;
      const width = cardRect.width || 320;
      const height = cardRect.height || 92;

      let top = rect.bottom + gap;
      if (top + height > vh - 8 && rect.top - height - gap >= 8) {
        top = rect.top - height - gap;
      } else {
        top = Math.min(Math.max(8, top), Math.max(8, vh - height - 8));
      }

      let left = rect.left;
      if (left + width > vw - 8) {
        left = vw - width - 8;
      }
      left = Math.max(8, left);
      setCoords({ top: Math.round(top), left: Math.round(left) });
    };

    updatePosition();
    const onScroll = (event: Event) => {
      if (cardRef.current && event.target instanceof Node && cardRef.current.contains(event.target)) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', onScroll, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [anchorEl, onClose, revealed]);

  const variable = info.variable;
  const rawValue = variable ? (variable.currentValue ?? variable.initialValue ?? '') : '';
  const isSecret = Boolean(variable?.isSecret);

  const badgeClass =
    info.scope === 'Collection'
      ? 'bg-ui-amber/15 text-ui-amber border-ui-amber/30'
      : info.scope === 'Environment'
        ? 'bg-ui-sky/15 text-ui-sky border-ui-sky/30'
        : 'bg-ui-danger/12 text-ui-danger border-ui-danger/25';

  const handleCopy = (event: React.MouseEvent) => {
    event.stopPropagation();
    navigator.clipboard?.writeText(rawValue).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return createPortal(
    <div
      ref={cardRef}
      id={id}
      popover="manual"
      role="dialog"
      aria-label={`Variable ${name}`}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onFocus={onMouseEnter}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        onMouseLeave();
      }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      style={{
        position: 'fixed',
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        right: 'auto',
        bottom: 'auto',
        margin: 0,
      }}
      className="z-[9999] w-[320px] max-w-[calc(100vw-16px)] rounded-[10px] border border-ui-border bg-ui-surface p-3 text-ui-ink shadow-xl"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[12px] font-semibold text-ui-ink truncate">{name}</span>
        <span
          className={`inline-flex items-center rounded-[5px] border px-2 py-0.5 text-[11px] font-medium shrink-0 max-w-[150px] truncate ${badgeClass}`}
        >
          {info.scopeLabel || info.scope}
        </span>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5 rounded-[6px] border border-ui-border bg-ui-canvas px-2.5 py-1.5">
        <div className="min-w-0 flex-1 max-h-[92px] overflow-y-auto font-mono text-[12px] leading-5">
          {!variable ? (
            <span className="italic text-ui-muted">Undefined variable</span>
          ) : isSecret && !revealed ? (
            <span className="select-none tracking-[0.14em] text-ui-secondary">••••••••••••</span>
          ) : rawValue === '' ? (
            <span className="italic text-ui-muted">(empty value)</span>
          ) : (
            <span className="break-all text-ui-ink select-all">{rawValue}</span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {!variable && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onEdit();
              }}
              className="px-2 py-0.5 rounded-[4px] bg-ui-elevated hover:bg-ui-hover border border-ui-border text-[11px] font-medium text-ui-ink cursor-pointer"
            >
              Set
            </button>
          )}
          {variable && isSecret && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setRevealed((v) => !v);
              }}
              aria-label={revealed ? 'Hide secret value' : 'Reveal secret value'}
              title={revealed ? 'Hide value' : 'Reveal value'}
              className="inline-flex h-[24px] w-[24px] items-center justify-center rounded-[4px] text-ui-secondary hover:bg-ui-elevated hover:text-ui-ink cursor-pointer transition-colors"
            >
              {revealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          )}
          {variable && (
            <button
              type="button"
              onClick={handleCopy}
              aria-label={`Copy value of ${name}`}
              title={copied ? 'Copied!' : 'Copy value'}
              className="inline-flex h-[24px] w-[24px] items-center justify-center rounded-[4px] text-ui-secondary hover:bg-ui-elevated hover:text-ui-ink cursor-pointer transition-colors"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-ui-green" /> : <Copy className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

export function VariableText({ value, actions, onEditText, masked = false }: {
  value: string;
  actions: VariableActions;
  onEditText?: () => void;
  masked?: boolean;
}) {
  const hoverId = useId();
  const [hovered, setHovered] = useState<{ index: number; name: string; anchorEl: HTMLElement } | null>(null);
  const closeTimer = useRef<number | null>(null);

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };

  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      setHovered(null);
      closeTimer.current = null;
    }, 150);
  };

  useEffect(() => () => cancelClose(), []);

  let cursor = 0;
  const text = (content: string) => content && <span onClick={onEditText} className={onEditText ? "cursor-text" : undefined}>
    {masked ? '•'.repeat(content.length) : content}
  </span>;
  const segments = [...value.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)].map(match => {
    const before = value.slice(cursor, match.index);
    const matchIndex = match.index ?? 0;
    cursor = matchIndex + match[0].length;
    const name = match[1];
    return <span key={matchIndex}>
      {text(before)}
      <button
        type="button"
        aria-describedby={hovered?.index === matchIndex ? hoverId : undefined}
        aria-label={`Edit variable ${name}`}
        className="inline rounded-sm bg-ui-accent/10 text-ui-number hover:bg-ui-accent/25 focus-visible:outline focus-visible:outline-ui-accent cursor-pointer"
        onMouseEnter={(e) => {
          cancelClose();
          setHovered({ index: matchIndex, name, anchorEl: e.currentTarget });
        }}
        onMouseLeave={scheduleClose}
        onFocus={(e) => {
          cancelClose();
          setHovered({ index: matchIndex, name, anchorEl: e.currentTarget });
        }}
        onBlur={scheduleClose}
        onClick={(e) => {
          e.stopPropagation();
          cancelClose();
          setHovered(null);
          actions.edit(name);
        }}
      >
        {match[0]}
      </button>
    </span>;
  });

  const activeInfo = hovered ? resolveInfo(hovered.name, actions) : null;

  return (
    <>
      {segments}
      {text(value.slice(cursor))}
      {hovered && activeInfo && (
        <VariableHoverCard
          id={hoverId}
          name={hovered.name}
          info={activeInfo}
          anchorEl={hovered.anchorEl}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
          onClose={() => {
            cancelClose();
            setHovered(null);
          }}
          onEdit={() => {
            cancelClose();
            const targetName = hovered.name;
            setHovered(null);
            actions.edit(targetName);
          }}
        />
      )}
    </>
  );
}

export function VariableValue({ value, placeholder, onChange, actions, className = inputClass,
  label = 'Field value', inputType = 'text', onEnter }: {
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  actions?: VariableActions;
  className?: string;
  label?: string;
  inputType?: 'text' | 'password';
  onEnter?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const matches = actions && extractTemplateVariables(value).length > 0;
  if (editing || !matches || !actions) {
    return <input type={inputType} aria-label={label} className={className} value={value} placeholder={placeholder}
      autoFocus={editing} spellCheck={false} autoComplete="off" onChange={event => onChange(event.target.value)}
      onFocus={() => setEditing(true)} onBlur={() => setEditing(false)} onKeyDown={event => {
        if (event.key === 'Enter' && onEnter && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          onEnter();
        }
        if (event.key === 'Escape' || event.key === 'Enter') event.currentTarget.blur();
      }} />;
  }
  return <div className={`${className} flex min-w-0 items-center gap-1`}>
    <div className="min-w-0 flex-1 overflow-x-auto whitespace-pre leading-5">
      <VariableText value={value} actions={actions} masked={inputType === 'password'} onEditText={() => setEditing(true)} />
    </div>
    <button type="button" aria-label={label === 'Field value' ? 'Edit field value' : `Edit ${label}`}
      title={`Edit ${label}`} onClick={() => setEditing(true)} className="shrink-0 text-ui-secondary hover:text-ui-ink">✎</button>
  </div>;
}

export function VariableEditor({ name, source, value, isSecret, onSave, onClose }: {
  name: string;
  source: string;
  value: string;
  isSecret: boolean;
  onSave: (value: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [next, setNext] = useState(value);
  const [show, setShow] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    field.current?.focus();
    return () => element?.close();
  }, []);

  return <dialog ref={dialog} aria-labelledby="variable-title" onCancel={event => {
    event.preventDefault();
    onClose();
  }} className="m-auto w-[min(92vw,440px)] rounded-lg border border-ui-border bg-ui-surface p-4 text-ui-ink shadow-xl backdrop:bg-black/65">
    <form className="grid gap-3" onSubmit={event => { event.preventDefault(); onSave(next); }}>
      <h2 id="variable-title" className="text-[15px] font-semibold">Edit variable <code>{`{{${name}}}`}</code></h2>
      <p className="text-ui-secondary">{source}</p>
      <label className="grid gap-1 text-ui-secondary">Variable value
        <input ref={field} type={isSecret && !show ? 'password' : 'text'} value={next}
          onChange={event => setNext(event.target.value)} autoComplete="off" spellCheck={false}
          className="rounded border border-ui-border bg-ui-canvas p-2 font-mono text-ui-ink" />
      </label>
      {isSecret && <button type="button" className="justify-self-start text-ui-number"
        onClick={() => setShow(value => !value)}>{show ? 'Hide value' : 'Show value'}</button>}
      <div className="flex justify-end gap-2">
        <button type="button" className="rounded border border-ui-border px-3 py-1.5" onClick={onClose}>Cancel</button>
        <button type="submit" className="rounded bg-ui-accent px-3 py-1.5 font-semibold text-ui-on-accent">Save variable</button>
      </div>
    </form>
  </dialog>;
}
