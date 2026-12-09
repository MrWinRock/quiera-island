use crate::settings::PerformanceMetric;
use serde::Serialize;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    pub cpu: Option<f64>,
    pub memory_used: Option<u64>,
    pub memory_total: Option<u64>,
    pub gpu: Option<f64>,
    pub adapter: Option<String>,
    pub received: Option<f64>,
    pub sent: Option<f64>,
    pub processes: Vec<ProcessReading>,
    pub cpu_system: Option<f64>,
    pub cpu_user: Option<f64>,
    pub cpu_idle: Option<f64>,
    pub cpu_cores: Vec<f64>,
    pub cpu_core_types: Vec<u8>,
    pub cpu_ghz: Option<f64>,
    pub cpu_max_ghz: Option<f64>,
    pub cpu_temp: Option<f64>,
    pub cpu_name: Option<String>,
    pub process_count: Option<u32>,
    pub thread_count: Option<u32>,
    pub handle_count: Option<u32>,
    pub uptime_secs: Option<u64>,
    pub memory_available: Option<u64>,
    pub memory_committed: Option<u64>,
    pub memory_commit_limit: Option<u64>,
    pub memory_cached: Option<u64>,
    pub memory_paged: Option<u64>,
    pub memory_non_paged: Option<u64>,
    pub gpu_vram_used: Option<u64>,
    pub gpu_vram_total: Option<u64>,
    pub gpu_engines: Vec<NamedValue>,
    pub disk_read: Option<f64>,
    pub disk_write: Option<f64>,
    pub disk_active: Option<f64>,
    pub drives: Vec<DriveReading>,
    pub network_name: Option<String>,
    pub network_link_bps: Option<u64>,
    pub network_total_received: Option<u64>,
    pub network_total_sent: Option<u64>,
    pub battery: Option<BatteryReading>,
}

#[derive(Serialize)]
pub(crate) struct ProcessReading {
    pub pid: u32,
    pub name: String,
    pub value: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NamedValue {
    pub name: String,
    pub value: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DriveReading {
    pub name: String,
    pub used: u64,
    pub total: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatteryReading {
    pub percent: u8,
    pub charging: bool,
    pub plugged_in: bool,
    pub remaining_secs: Option<u32>,
}

#[tauri::command]
pub(crate) async fn performance_snapshot(
    session: String,
    metric: PerformanceMetric,
    panel: bool,
    background: Option<bool>,
) -> Result<Snapshot, String> {
    let background = background.unwrap_or(false);
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            crate::platform::sample_performance(session, metric, panel, background)
        })
        .await
        .map_err(|error| error.to_string())
    }

    #[cfg(not(windows))]
    {
        let _ = (session, metric, panel, background);
        Ok(Snapshot::default())
    }
}

#[tauri::command]
pub(crate) fn open_task_manager() -> Result<(), String> {
    #[cfg(windows)]
    {
        crate::platform::launch_task_manager()
    }

    #[cfg(not(windows))]
    Err("Task Manager requires Windows".into())
}
