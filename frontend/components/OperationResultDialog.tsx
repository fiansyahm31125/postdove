import { useEffect, useRef } from 'react';
import { AlertTriangle, RefreshCw, User } from 'lucide-react';

export interface ConflictMeta {
  userEmail: string;
  userAction: string;
  targetName?: string;
  updatedAt?: number;
}

export interface OperationResult {
  action: string;
  ok: boolean;
  detail?: string;
  retry?: () => void;
  conflict?: ConflictMeta;
  secondaryAction?: { label: string; run: () => void };
  confirmation?: { title?: string; label: string; run: () => void };
}

export function isWriteMethod(method: string) {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase());
}

export function OperationResultDialog({ result, onClose }: {
  result: OperationResult;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    dismiss.current?.focus();
    return () => element?.close();
  }, []);

  const heading = result.confirmation
    ? result.confirmation.title ?? 'Confirm online save'
    : result.ok
      ? 'Success'
      : 'Failed';

  const timestampLabel = result.conflict?.updatedAt
    ? new Date(result.conflict.updatedAt).toLocaleString()
    : null;

  return (
    <dialog
      ref={dialog}
      aria-labelledby="operation-result-title"
      onCancel={event => { event.preventDefault(); onClose(); }}
      className="m-auto max-h-[85vh] w-[min(92vw,480px)] overflow-auto rounded-lg border border-ui-border bg-ui-surface p-4 text-ui-ink shadow-xl backdrop:bg-black/65"
    >
      <div className="grid gap-3">
        <div className="flex items-center gap-2">
          {result.conflict && (
            <AlertTriangle size={18} className="shrink-0 text-ui-amber" aria-hidden="true" />
          )}
          <h1
            id="operation-result-title"
            className={`text-[15px] font-semibold ${
              result.conflict
                ? 'text-ui-amber'
                : result.confirmation
                  ? 'text-ui-ink'
                  : result.ok
                    ? 'text-ui-string'
                    : 'text-ui-error-text'
            }`}
          >
            {heading}
          </h1>
        </div>

        <p className="font-medium text-[13px]">{result.action}</p>

        {result.conflict && (
          <div className="space-y-1.5 rounded-md border border-ui-amber/35 bg-ui-elevated/80 p-3 text-[12px]">
            <div className="flex items-start gap-2">
              <User size={14} className="mt-0.5 shrink-0 text-ui-amber" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <span className="text-ui-secondary">Changed by: </span>
                <span className="font-mono font-medium break-all text-ui-ink">
                  {result.conflict.userEmail}
                </span>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <RefreshCw size={14} className="mt-0.5 shrink-0 text-ui-sky" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <span className="text-ui-secondary">Action: </span>
                <span className="font-medium break-words text-ui-ink">
                  {result.conflict.userAction}
                </span>
              </div>
            </div>
            {(result.conflict.targetName || timestampLabel) && (
              <p className="text-[11px] text-ui-muted">
                {[result.conflict.targetName, timestampLabel].filter(Boolean).join(' · ')}
              </p>
            )}
          </div>
        )}

        {result.detail && (
          <p className="whitespace-pre-wrap break-words text-[12.5px] text-ui-secondary">
            {result.detail}
          </p>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          {result.secondaryAction && (
            <button
              type="button"
              onClick={() => {
                const fn = result.secondaryAction?.run;
                onClose();
                fn?.();
              }}
              className="cursor-pointer rounded border border-ui-border bg-ui-elevated px-3 py-1.5 text-[12px] text-ui-ink hover:bg-ui-hover"
            >
              {result.secondaryAction.label}
            </button>
          )}
          {result.confirmation && (
            <button
              type="button"
              onClick={() => {
                const fn = result.confirmation?.run;
                onClose();
                fn?.();
              }}
              className={`cursor-pointer rounded px-3 py-1.5 text-[12px] font-semibold ${
                result.conflict
                  ? 'bg-ui-amber text-black hover:opacity-90'
                  : 'bg-ui-accent text-ui-on-accent hover:bg-ui-accent-hover'
              }`}
            >
              {result.confirmation.label}
            </button>
          )}
          {result.retry && (
            <button
              type="button"
              onClick={() => {
                const fn = result.retry;
                onClose();
                fn?.();
              }}
              className="cursor-pointer rounded border border-ui-border px-3 py-1.5 text-[12px] hover:bg-ui-hover"
            >
              Retry save
            </button>
          )}
          <button
            ref={dismiss}
            type="button"
            autoFocus={Boolean(result.conflict)}
            onClick={onClose}
            className={`cursor-pointer rounded px-3 py-1.5 text-[12px] font-semibold ${
              result.confirmation
                ? 'border border-ui-border bg-ui-canvas text-ui-ink hover:bg-ui-hover'
                : 'bg-ui-accent text-ui-on-accent'
            }`}
          >
            {result.confirmation ? 'Cancel' : 'OK'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
