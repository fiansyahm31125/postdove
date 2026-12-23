import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

export function WindowTitleControls({ heightClass = 'h-[42px]' }: { heightClass?: string }) {
  const desktop = isTauri();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    const win = getCurrentWindow();

    void win.isMaximized().then((val) => {
      if (active) setMaximized(val);
    }).catch(() => {});

    const unlistenPromise = win.onResized(() => {
      void win.isMaximized().then((val) => {
        if (active) setMaximized(val);
      }).catch(() => {});
    });

    return () => {
      active = false;
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [desktop]);

  if (!desktop) return null;

  return (
    <div
      className={`flex items-stretch shrink-0 border-l border-ui-border/70 ml-1 ${heightClass}`}
      aria-label="Window controls"
    >
      <button
        type="button"
        aria-label="Minimize window"
        title="Minimize"
        onClick={() => void getCurrentWindow().minimize().catch(() => {})}
        className="inline-flex w-[40px] items-center justify-center text-ui-secondary hover:bg-ui-hover hover:text-ui-ink transition-colors cursor-pointer"
      >
        <svg viewBox="0 0 10 10" className="w-[10px] h-[10px]" stroke="currentColor" strokeWidth="1.15" fill="none" aria-hidden="true">
          <line x1="0.5" y1="5" x2="9.5" y2="5" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={maximized ? 'Restore window' : 'Maximize window'}
        title={maximized ? 'Restore' : 'Maximize'}
        onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}
        className="inline-flex w-[40px] items-center justify-center text-ui-secondary hover:bg-ui-hover hover:text-ui-ink transition-colors cursor-pointer"
      >
        {maximized ? (
          <svg viewBox="0 0 10 10" className="w-[10px] h-[10px]" stroke="currentColor" strokeWidth="1.05" fill="none" aria-hidden="true">
            <rect x="0.8" y="2.6" width="6.6" height="6.6" />
            <polyline points="2.6,2.6 2.6,0.8 9.2,0.8 9.2,7.4 7.4,7.4" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" className="w-[10px] h-[10px]" stroke="currentColor" strokeWidth="1.05" fill="none" aria-hidden="true">
            <rect x="0.8" y="0.8" width="8.4" height="8.4" />
          </svg>
        )}
      </button>
      <button
        type="button"
        aria-label="Close window to background"
        title="Minimize to tray (keeps PostDove running in background)"
        onClick={() => void getCurrentWindow().close().catch(() => {})}
        className="inline-flex w-[42px] items-center justify-center text-ui-secondary hover:bg-[#e81123] hover:text-white transition-colors cursor-pointer"
      >
        <svg viewBox="0 0 10 10" className="w-[10px] h-[10px]" stroke="currentColor" strokeWidth="1.15" fill="none" aria-hidden="true">
          <line x1="1" y1="1" x2="9" y2="9" />
          <line x1="9" y1="1" x2="1" y2="9" />
        </svg>
      </button>
    </div>
  );
}
