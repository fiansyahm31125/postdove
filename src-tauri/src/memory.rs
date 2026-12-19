//! Keeps PostDove's memory footprint small.
//!
//! Most of what Task Manager shows for a WebView2 app is not live data: it is cached
//! pages of shared libraries, GPU buffers and helper processes that Windows would happily
//! take back. Two things hand that memory back:
//!
//! * WebView2's own "low memory" target (what Edge uses for background tabs).
//! * Trimming the working set of this process and its WebView2 helpers. The pages are
//!   simply reloaded on demand, so nothing is lost.
//!
//! Both run only when the window is in the background (or once shortly after start-up),
//! never while you are working in the app.

use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use std::time::Duration;
use tauri::{WebviewWindow, WindowEvent};

/// How long the window must stay in the background before memory is trimmed.
const BACKGROUND_DELAY: Duration = Duration::from_secs(8);
/// One trim after start-up, once the first screen has settled.
const STARTUP_DELAY: Duration = Duration::from_secs(25);

pub fn install(window: &WebviewWindow) {
    let generation = Arc::new(AtomicU64::new(0));
    let win = window.clone();
    let tracker = Arc::clone(&generation);
    window.on_window_event(move |event| {
        let WindowEvent::Focused(focused) = event else {
            return;
        };
        // Every focus change invalidates a pending background trim.
        let current = tracker.fetch_add(1, Ordering::SeqCst) + 1;
        if *focused {
            platform::set_low_memory(&win, false);
            return;
        }
        let win = win.clone();
        let tracker = Arc::clone(&tracker);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(BACKGROUND_DELAY).await;
            if tracker.load(Ordering::SeqCst) == current {
                platform::set_low_memory(&win, true);
                platform::trim_working_sets();
            }
        });
    });

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_DELAY).await;
        platform::trim_working_sets();
    });
}

#[cfg(windows)]
mod platform {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::EmptyWorkingSet;
    use windows::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_SET_QUOTA,
    };
    use windows::core::Interface;

    pub fn set_low_memory(window: &WebviewWindow, low: bool) {
        let level = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        // Older WebView2 runtimes lack this interface; then nothing changes.
        let _ = window.with_webview(move |webview| unsafe {
            if let Ok(core) = webview.controller().CoreWebView2()
                && let Ok(core19) = core.cast::<ICoreWebView2_19>()
            {
                let _ = core19.SetMemoryUsageTargetLevel(level);
            }
        });
    }

    /// Process ids of `root` and everything it started (the WebView2 helpers).
    pub(super) fn process_tree(root: u32) -> Vec<u32> {
        let mut pairs = Vec::new();
        unsafe {
            let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
                return vec![root];
            };
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            if Process32FirstW(snapshot, &mut entry).is_ok() {
                loop {
                    pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                    if Process32NextW(snapshot, &mut entry).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snapshot);
        }
        let mut tree = vec![root];
        let mut index = 0;
        while index < tree.len() {
            let parent = tree[index];
            for (pid, ppid) in &pairs {
                if *ppid == parent && !tree.contains(pid) {
                    tree.push(*pid);
                }
            }
            index += 1;
        }
        tree
    }

    pub(super) fn trim_working_sets() {
        unsafe {
            let own = GetCurrentProcessId();
            for pid in process_tree(own) {
                if pid == own {
                    let _ = EmptyWorkingSet(GetCurrentProcess());
                } else if let Ok(handle) = OpenProcess(PROCESS_SET_QUOTA | PROCESS_QUERY_INFORMATION, false, pid) {
                    let _ = EmptyWorkingSet(handle);
                    let _ = CloseHandle(handle);
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub fn set_low_memory(_window: &WebviewWindow, _low: bool) {}
    pub(super) fn trim_working_sets() {}
}

#[cfg(all(test, windows))]
mod tests {
    use super::platform::{process_tree, trim_working_sets};
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::Threading::{GetCurrentProcess, GetCurrentProcessId};

    fn working_set_bytes() -> usize {
        let mut counters = PROCESS_MEMORY_COUNTERS::default();
        unsafe {
            GetProcessMemoryInfo(
                GetCurrentProcess(),
                &mut counters,
                std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            )
            .unwrap();
        }
        counters.WorkingSetSize
    }

    #[test]
    fn trimming_returns_resident_pages_and_finds_child_processes() {
        let own = unsafe { GetCurrentProcessId() };
        assert_eq!(process_tree(own)[0], own);

        let mut child = std::process::Command::new("cmd").args(["/C", "ping -n 4 127.0.0.1 >NUL"]).spawn().unwrap();
        assert!(process_tree(own).contains(&child.id()), "helper processes must be found");

        // Touch 200 MB so it is resident, then trim.
        let mut block = vec![0u8; 200 * 1024 * 1024];
        for index in (0..block.len()).step_by(4096) {
            block[index] = 1;
        }
        let before = working_set_bytes();
        trim_working_sets();
        let after = working_set_bytes();
        assert!(block[4096] == 1);
        let _ = child.kill();
        assert!(
            after + 100 * 1024 * 1024 < before,
            "working set should shrink by 100+ MB: {before} -> {after}"
        );
    }
}
