use serde::Serialize;
use std::{
    sync::Mutex,
    time::Instant,
};
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMetricsSnapshot {
    pub pid: u32,
    pub uptime_seconds: u64,
    pub memory_mb: f64,
    pub cpu_percent: f64,
    pub platform: String,
}

struct CpuSample {
    prev_wall: Instant,
    prev_proc_100ns: u64,
}

pub struct AppMetrics {
    started_at: Instant,
    cpu_sample: Mutex<CpuSample>,
}

impl Default for AppMetrics {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            started_at: now,
            cpu_sample: Mutex::new(CpuSample {
                prev_wall: now,
                prev_proc_100ns: process_cpu_time_100ns(),
            }),
        }
    }
}

impl AppMetrics {
    pub fn snapshot(&self) -> SystemMetricsSnapshot {
        let now = Instant::now();
        let uptime_seconds = now.duration_since(self.started_at).as_secs();
        let memory_mb = process_memory_mb();
        let cpu_percent = self.sample_cpu_percent(now);
        SystemMetricsSnapshot {
            pid: std::process::id(),
            uptime_seconds,
            memory_mb,
            cpu_percent,
            platform: format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH),
        }
    }

    fn sample_cpu_percent(&self, now: Instant) -> f64 {
        let cur_proc = process_cpu_time_100ns();
        let Ok(mut sample) = self.cpu_sample.lock() else {
            return 0.0;
        };
        let elapsed_secs = now.duration_since(sample.prev_wall).as_secs_f64();
        let delta_proc = cur_proc.saturating_sub(sample.prev_proc_100ns);
        sample.prev_wall = now;
        sample.prev_proc_100ns = cur_proc;
        if elapsed_secs <= 0.05 {
            return 0.0;
        }
        let cores = std::thread::available_parallelism()
            .map(|n| n.get().max(1))
            .unwrap_or(1) as f64;
        let proc_secs = delta_proc as f64 / 10_000_000.0;
        let pct = (proc_secs / elapsed_secs / cores) * 100.0;
        (pct.clamp(0.0, 100.0) * 10.0).round() / 10.0
    }
}

#[cfg(target_os = "windows")]
mod os {
    #[repr(C)]
    #[derive(Default)]
    pub struct FileTime {
        pub low_date_time: u32,
        pub high_date_time: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct ProcessMemoryCounters {
        pub cb: u32,
        pub page_fault_count: u32,
        pub peak_working_set_size: usize,
        pub working_set_size: usize,
        pub quota_peak_paged_pool_usage: usize,
        pub quota_paged_pool_usage: usize,
        pub quota_peak_non_paged_pool_usage: usize,
        pub quota_non_paged_pool_usage: usize,
        pub pagefile_usage: usize,
        pub peak_pagefile_usage: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn GetCurrentProcess() -> isize;
        pub fn GetProcessTimes(
            h_process: isize,
            lp_creation_time: *mut FileTime,
            lp_exit_time: *mut FileTime,
            lp_kernel_time: *mut FileTime,
            lp_user_time: *mut FileTime,
        ) -> i32;
        pub fn K32GetProcessMemoryInfo(
            process: isize,
            ppsmem_counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
    }

    pub fn memory_mb() -> f64 {
        let mut counters = ProcessMemoryCounters {
            cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
            ..ProcessMemoryCounters::default()
        };
        let ok = unsafe {
            let handle = GetCurrentProcess();
            K32GetProcessMemoryInfo(handle, &mut counters, counters.cb)
        };
        if ok != 0 {
            let mb = counters.working_set_size as f64 / (1024.0 * 1024.0);
            (mb * 100.0).round() / 100.0
        } else {
            0.0
        }
    }

    pub fn cpu_time_100ns() -> u64 {
        let mut creation = FileTime::default();
        let mut exit = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        let ok = unsafe {
            let handle = GetCurrentProcess();
            GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
        };
        if ok != 0 {
            let k = ((kernel.high_date_time as u64) << 32) | (kernel.low_date_time as u64);
            let u = ((user.high_date_time as u64) << 32) | (user.low_date_time as u64);
            k.saturating_add(u)
        } else {
            0
        }
    }
}

#[cfg(target_os = "linux")]
mod os {
    pub fn memory_mb() -> f64 {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm")
            && let Some(rss_pages) = statm.split_whitespace().nth(1).and_then(|s| s.parse::<u64>().ok())
        {
            let mb = (rss_pages * 4096) as f64 / (1024.0 * 1024.0);
            return (mb * 100.0).round() / 100.0;
        }
        0.0
    }

    pub fn cpu_time_100ns() -> u64 {
        if let Ok(stat) = std::fs::read_to_string("/proc/self/stat")
            && let Some(after_comm) = stat.rsplit_once(')')
        {
            let fields: Vec<&str> = after_comm.1.split_whitespace().collect();
            let utime = fields.get(11).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
            let stime = fields.get(12).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
            // Linux clock ticks are typically 100 Hz -> 1 tick = 100_000 * 100ns
            return (utime + stime).saturating_mul(100_000);
        }
        0
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
mod os {
    pub fn memory_mb() -> f64 {
        let pid = std::process::id().to_string();
        if let Ok(out) = std::process::Command::new("ps")
            .args(["-o", "rss=", "-p", &pid])
            .output()
            && let Ok(kb) = String::from_utf8_lossy(&out.stdout).trim().parse::<u64>()
        {
            return ((kb as f64 / 1024.0) * 100.0).round() / 100.0;
        }
        0.0
    }

    pub fn cpu_time_100ns() -> u64 {
        0
    }
}

fn process_memory_mb() -> f64 {
    os::memory_mb()
}

fn process_cpu_time_100ns() -> u64 {
    os::cpu_time_100ns()
}

#[tauri::command]
pub fn system_metrics(metrics: State<'_, AppMetrics>) -> SystemMetricsSnapshot {
    metrics.snapshot()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_metrics_reports_valid_pid_and_memory() {
        let metrics = AppMetrics::default();
        let snap = metrics.snapshot();
        assert_eq!(snap.pid, std::process::id());
        assert!(snap.memory_mb > 0.0);
        assert!(snap.cpu_percent >= 0.0);
    }
}
