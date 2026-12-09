//! On-demand system counters. A new session discards all previous rate baselines.
#[path = "performance_gpu.rs"]
mod gpu;

use crate::performance::{BatteryReading, DriveReading, ProcessReading, Snapshot};
use crate::settings::PerformanceMetric as Metric;
use std::collections::HashMap;
use std::ffi::c_void;
use std::os::windows::ffi::OsStringExt;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, FILETIME, HANDLE};
use windows::Win32::NetworkManagement::{
    IpHelper::{FreeMibTable, GetIfTable2, MIB_IF_TYPE_LOOPBACK},
    Ndis::IfOperStatusUp,
};
use windows::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDriveStringsW,
};
use windows::Win32::System::{
    Diagnostics::ToolHelp::*,
    Performance::{
        PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT_COUNTERVALUE,
        PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhGetFormattedCounterValue, PdhOpenQueryW,
    },
    Power::{CallNtPowerInformation, GetSystemPowerStatus, ProcessorInformation, SYSTEM_POWER_STATUS},
    ProcessStatus::{
        K32GetPerformanceInfo, K32GetProcessMemoryInfo, PERFORMANCE_INFORMATION,
        PROCESS_MEMORY_COUNTERS,
    },
    Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW},
    SystemInformation::{
        GROUP_AFFINITY, GetLogicalProcessorInformationEx, GetSystemDirectoryW, GetSystemInfo,
        GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX, RelationProcessorCore, SYSTEM_INFO,
        SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX,
    },
    Threading::{
        GetActiveProcessorGroupCount, GetCurrentThread, GetProcessTimes, GetSystemTimes,
        OpenProcess, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW, SetThreadGroupAffinity,
    },
};
use windows::core::{PCWSTR, PWSTR, w};

const TOP_PROCESS_COUNT: usize = 7;

type Counters = HashMap<u64, (u64, u64)>;
type ProcessTimes = HashMap<(u32, u64), u64>;

#[derive(Clone, Copy)]
struct CpuTimes {
    total: u64,
    idle: u64,
    system: u64,
    user: u64,
}

#[derive(Clone, Copy)]
struct CpuBreakdown {
    capacity: u64,
    used: f64,
    system: f64,
    user: f64,
    idle: f64,
}

#[derive(Default)]
struct NetworkInfo {
    counters: Counters,
    primary_name: Option<String>,
    primary_link_bps: Option<u64>,
    total_received: u64,
    total_sent: u64,
}

#[derive(Default)]
struct SystemPdh {
    query: Option<PdhQuery>,
    retry_after: Option<Instant>,
}

struct PdhQuery {
    handle: PDH_HQUERY,
    cores: Option<PDH_HCOUNTER>,
    cpu_perf: Option<PDH_HCOUNTER>,
    disk_read: Option<PDH_HCOUNTER>,
    disk_write: Option<PDH_HCOUNTER>,
    disk_active: Option<PDH_HCOUNTER>,
    thermal: Option<PDH_HCOUNTER>,
}

unsafe impl Send for PdhQuery {}

impl Drop for PdhQuery {
    fn drop(&mut self) {
        unsafe { PdhCloseQuery(self.handle) };
    }
}

#[derive(Default)]
struct PdhSample {
    cores: Vec<f64>,
    cpu_perf_pct: Option<f64>,
    disk_read: Option<f64>,
    disk_write: Option<f64>,
    disk_active: Option<f64>,
    cpu_temp: Option<f64>,
}

impl SystemPdh {
    fn sample(&mut self, full: bool) -> PdhSample {
        if self.query.is_none() {
            if self.retry_after.is_some_and(|t| Instant::now() < t) {
                return PdhSample::default();
            }
            self.query = PdhQuery::open();
            self.retry_after = Some(Instant::now() + Duration::from_secs(30));
            return PdhSample::default();
        }
        let Some(query) = self.query.as_ref() else {
            return PdhSample::default();
        };
        if unsafe { PdhCollectQueryData(query.handle) } != 0 {
            self.query = None;
            return PdhSample::default();
        }
        if !full {
            // Background mode only needs scalar disk throughput (zero array allocations).
            return PdhSample {
                disk_read: query.disk_read.and_then(read_scalar).map(|v| v.max(0.0)),
                disk_write: query.disk_write.and_then(read_scalar).map(|v| v.max(0.0)),
                ..PdhSample::default()
            };
        }
        PdhSample {
            cores: query.cores.map(read_core_array).unwrap_or_default(),
            cpu_perf_pct: query.cpu_perf.and_then(read_scalar),
            disk_read: query.disk_read.and_then(read_scalar).map(|v| v.max(0.0)),
            disk_write: query.disk_write.and_then(read_scalar).map(|v| v.max(0.0)),
            disk_active: query
                .disk_active
                .and_then(read_scalar)
                .map(|v| v.clamp(0.0, 100.0)),
            cpu_temp: query.thermal.and_then(read_thermal_celsius),
        }
    }
}

impl PdhQuery {
    fn open() -> Option<Self> {
        unsafe {
            let mut handle = PDH_HQUERY::default();
            if PdhOpenQueryW(None, 0, &mut handle) != 0 {
                return None;
            }
            let add = |path: PCWSTR| -> Option<PDH_HCOUNTER> {
                let mut counter = PDH_HCOUNTER::default();
                (PdhAddEnglishCounterW(handle, path, 0, &mut counter) == 0).then_some(counter)
            };
            let query = Self {
                handle,
                cores: add(w!(r"\Processor(*)\% Processor Time")),
                cpu_perf: add(w!(r"\Processor Information(_Total)\% Processor Performance")),
                disk_read: add(w!(r"\PhysicalDisk(_Total)\Disk Read Bytes/sec")),
                disk_write: add(w!(r"\PhysicalDisk(_Total)\Disk Write Bytes/sec")),
                disk_active: add(w!(r"\PhysicalDisk(_Total)\% Disk Time")),
                thermal: add(w!(r"\Thermal Zone Information(*)\Temperature")),
            };
            if PdhCollectQueryData(handle) != 0 {
                return None;
            }
            Some(query)
        }
    }
}

fn read_scalar(counter: PDH_HCOUNTER) -> Option<f64> {
    let mut value = PDH_FMT_COUNTERVALUE::default();
    let status = unsafe { PdhGetFormattedCounterValue(counter, PDH_FMT_DOUBLE, None, &mut value) };
    if status != 0
        || !matches!(value.CStatus, PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA)
    {
        return None;
    }
    let num = unsafe { value.Anonymous.doubleValue };
    num.is_finite().then_some(num)
}

fn read_array(counter: PDH_HCOUNTER) -> Vec<(String, f64)> {
    unsafe {
        let mut bytes = 0;
        let mut count = 0;
        let mut status =
            PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut bytes, &mut count, None);
        let mut buffer = Vec::new();
        for _ in 0..3 {
            if status != PDH_MORE_DATA || bytes == 0 {
                return Vec::new();
            }
            let capacity = (bytes as usize).div_ceil(size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>());
            buffer.resize(capacity, PDH_FMT_COUNTERVALUE_ITEM_W::default());
            status = PdhGetFormattedCounterArrayW(
                counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                Some(buffer.as_mut_ptr()),
            );
            if status == 0 {
                break;
            }
        }
        if status != 0 {
            return Vec::new();
        }
        buffer
            .get(..count as usize)
            .unwrap_or(&[])
            .iter()
            .filter_map(|item| {
                if !matches!(
                    item.FmtValue.CStatus,
                    PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                ) || item.szName.is_null()
                {
                    return None;
                }
                let val = item.FmtValue.Anonymous.doubleValue;
                if !val.is_finite() {
                    return None;
                }
                Some((item.szName.to_string().ok()?, val))
            })
            .collect()
    }
}

fn read_core_array(counter: PDH_HCOUNTER) -> Vec<f64> {
    let mut indexed: Vec<(u32, f64)> = read_array(counter)
        .into_iter()
        .filter_map(|(name, value)| {
            let idx: u32 = name.parse().ok()?;
            Some((idx, value.clamp(0.0, 100.0)))
        })
        .collect();
    indexed.sort_unstable_by_key(|&(idx, _)| idx);
    indexed.into_iter().map(|(_, v)| v).collect()
}

fn read_thermal_celsius(counter: PDH_HCOUNTER) -> Option<f64> {
    read_array(counter)
        .into_iter()
        .filter_map(|(_, kelvin)| {
            let c = kelvin - 273.15;
            (5.0..=115.0).contains(&c).then_some(c)
        })
        .reduce(f64::max)
}

#[derive(Default)]
struct Sampler {
    session: String,
    last: Option<Instant>,
    cpu: Option<CpuTimes>,
    network: Option<(Instant, Counters)>,
    processes: ProcessTimes,
    gpu: gpu::GpuSampler,
    pdh: SystemPdh,
    drives_cache: Option<(Instant, Vec<DriveReading>)>,
    icon_cache: HashMap<String, Option<String>>,
}

pub(crate) fn sample_performance(
    session: String,
    metric: Metric,
    panel: bool,
    background: bool,
) -> Snapshot {
    static SAMPLER: LazyLock<Mutex<Sampler>> = LazyLock::new(|| Mutex::new(Sampler::default()));
    let mut sampler = SAMPLER.lock().unwrap_or_else(|error| error.into_inner());
    let sampler = &mut *sampler;
    let now = Instant::now();
    if sampler.session != session
        || sampler
            .last
            .is_some_and(|last| now.saturating_duration_since(last) > Duration::from_secs(8))
    {
        *sampler = Sampler {
            session,
            ..Default::default()
        };
    }
    sampler.last = Some(now);
    let collect_all = panel || background;
    let mut snapshot = Snapshot::default();
    let mut capacity = None;

    if collect_all || metric == Metric::Cpu {
        let times = system_times();
        if let (Some(current), Some(previous)) = (times, sampler.cpu)
            && let Some(b) = cpu_breakdown(previous, current)
        {
            capacity = Some(b.capacity);
            snapshot.cpu = Some(b.used);
            if panel {
                snapshot.cpu_system = Some(b.system);
                snapshot.cpu_user = Some(b.user);
                snapshot.cpu_idle = Some(b.idle);
            }
        }
        sampler.cpu = times;
    }

    if (collect_all || metric == Metric::Memory)
        && let Some((used, total, avail)) = memory()
    {
        snapshot.memory_used = Some(used);
        snapshot.memory_total = Some(total);
        if panel {
            snapshot.memory_available = Some(avail);
        }
    }

    if collect_all || metric == Metric::Network {
        let current = network_info();
        if let (Some(current), Some((previous_time, previous))) = (&current, &sampler.network) {
            (snapshot.received, snapshot.sent) = rates(
                previous,
                &current.counters,
                now.saturating_duration_since(*previous_time),
            )
            .unzip();
        }
        if panel && let Some(info) = &current {
            snapshot.network_name = info.primary_name.clone();
            snapshot.network_link_bps = info.primary_link_bps;
            snapshot.network_total_received = Some(info.total_received);
            snapshot.network_total_sent = Some(info.total_sent);
        }
        sampler.network = current.map(|info| (now, info.counters));
    }

    let mut gpu_pids = Vec::new();
    if (collect_all || metric == Metric::Gpu)
        && let Some(sample) = sampler.gpu.sample(panel)
    {
        snapshot.gpu = Some(sample.utilization);
        snapshot.adapter = panel.then_some(sample.adapter);
        if panel {
            snapshot.gpu_vram_used = sample.vram_used;
            snapshot.gpu_vram_total = sample.vram_total;
            snapshot.gpu_engines = sample.engines;
            gpu_pids = sample.processes;
        }
    }

    if panel {
        let pdh = sampler.pdh.sample(true);
        snapshot.cpu_cores = pdh.cores;
        snapshot.cpu_core_types = cached_core_types().to_vec();
        snapshot.cpu_name = cached_cpu_name().cloned();
        snapshot.cpu_temp = pdh.cpu_temp;
        let (cur_ghz, max_ghz) = cpu_frequency_ghz(pdh.cpu_perf_pct);
        snapshot.cpu_ghz = cur_ghz;
        snapshot.cpu_max_ghz = max_ghz;
        snapshot.disk_read = pdh.disk_read;
        snapshot.disk_write = pdh.disk_write;
        snapshot.disk_active = pdh.disk_active;
        snapshot.uptime_secs = Some(unsafe { GetTickCount64() } / 1000);
        snapshot.battery = battery_reading();

        if let Some(perf) = performance_info() {
            let page = perf.PageSize as u64;
            snapshot.memory_committed = Some((perf.CommitTotal as u64).saturating_mul(page));
            snapshot.memory_commit_limit = Some((perf.CommitLimit as u64).saturating_mul(page));
            snapshot.memory_cached = Some((perf.SystemCache as u64).saturating_mul(page));
            snapshot.memory_paged = Some((perf.KernelPaged as u64).saturating_mul(page));
            snapshot.memory_non_paged = Some((perf.KernelNonpaged as u64).saturating_mul(page));
            snapshot.process_count = Some(perf.ProcessCount);
            snapshot.thread_count = Some(perf.ThreadCount);
            snapshot.handle_count = Some(perf.HandleCount);
        }

        let stale = sampler
            .drives_cache
            .as_ref()
            .is_none_or(|(at, _)| now.saturating_duration_since(*at) >= Duration::from_secs(10));
        if stale {
            sampler.drives_cache = Some((now, fixed_drive_readings()));
        }
        if let Some((_, drives)) = &sampler.drives_cache {
            snapshot.drives = drives.clone();
        }
    } else if background {
        let pdh = sampler.pdh.sample(false);
        snapshot.disk_read = pdh.disk_read;
        snapshot.disk_write = pdh.disk_write;
        snapshot.battery = battery_reading();
    }

    if panel && matches!(metric, Metric::Cpu | Metric::Memory) {
        snapshot.processes = process_readings(
            metric,
            capacity,
            &mut sampler.processes,
            &mut sampler.icon_cache,
        );
    } else if panel && metric == Metric::Gpu {
        sampler.processes.clear();
        sampler.processes.shrink_to_fit();
        snapshot.processes = gpu_process_readings(&gpu_pids, &mut sampler.icon_cache);
    } else {
        if !sampler.processes.is_empty() {
            sampler.processes.clear();
            sampler.processes.shrink_to_fit();
        }
        if sampler.drives_cache.is_some() {
            sampler.drives_cache = None;
        }
        if !sampler.icon_cache.is_empty() {
            sampler.icon_cache.clear();
            sampler.icon_cache.shrink_to_fit();
        }
    }
    snapshot
}

fn percent(used: u64, total: u64) -> Option<f64> {
    (total > 0).then(|| (100.0 * used as f64 / total as f64).min(100.0))
}

fn cpu_breakdown(previous: CpuTimes, current: CpuTimes) -> Option<CpuBreakdown> {
    let capacity = current
        .total
        .checked_sub(previous.total)
        .filter(|delta| *delta > 0)?;
    let idle_delta = current.idle.checked_sub(previous.idle)?;
    let busy = capacity.checked_sub(idle_delta)?;
    let used = percent(busy, capacity)?;
    let sys_delta = current.system.saturating_sub(previous.system).min(busy);
    let user_delta = busy.saturating_sub(sys_delta);
    let system = percent(sys_delta, capacity)?;
    let user = percent(user_delta, capacity)?;
    let idle = (100.0 - used).max(0.0);
    Some(CpuBreakdown {
        capacity,
        used,
        system,
        user,
        idle,
    })
}

#[cfg(test)]
fn cpu_delta(previous: (u64, u64), current: (u64, u64)) -> Option<(u64, f64)> {
    let to_times = |(total, idle): (u64, u64)| CpuTimes {
        total,
        idle,
        system: 0,
        user: total.saturating_sub(idle),
    };
    cpu_breakdown(to_times(previous), to_times(current)).map(|b| (b.capacity, b.used))
}

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

fn group_times() -> Option<CpuTimes> {
    let (mut idle, mut kernel, mut user) = Default::default();
    unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.ok()?;
    let idle_t = ticks(idle);
    let kernel_t = ticks(kernel);
    let user_t = ticks(user);
    Some(CpuTimes {
        total: kernel_t + user_t,
        idle: idle_t,
        system: kernel_t.saturating_sub(idle_t),
        user: user_t,
    })
}

fn system_times() -> Option<CpuTimes> {
    let groups = unsafe { GetActiveProcessorGroupCount() };
    if groups <= 1 {
        return group_times();
    }
    // GetSystemTimes covers the calling thread's primary processor group. Use a
    // short-lived thread so no runtime worker inherits a restricted affinity.
    std::thread::Builder::new()
        .spawn(move || {
            let mut sum = CpuTimes {
                total: 0,
                idle: 0,
                system: 0,
                user: 0,
            };
            for group in 0..groups {
                let affinity = GROUP_AFFINITY {
                    Mask: 1,
                    Group: group,
                    ..Default::default()
                };
                unsafe { SetThreadGroupAffinity(GetCurrentThread(), &affinity, None) }
                    .ok()
                    .ok()?;
                let g = group_times()?;
                sum.total += g.total;
                sum.idle += g.idle;
                sum.system += g.system;
                sum.user += g.user;
            }
            Some(sum)
        })
        .ok()?
        .join()
        .ok()?
}

fn memory() -> Option<(u64, u64, u64)> {
    let mut state = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe { GlobalMemoryStatusEx(&mut state) }.ok()?;
    Some((
        state.ullTotalPhys.checked_sub(state.ullAvailPhys)?,
        state.ullTotalPhys,
        state.ullAvailPhys,
    ))
}

fn performance_info() -> Option<PERFORMANCE_INFORMATION> {
    let mut info = PERFORMANCE_INFORMATION {
        cb: size_of::<PERFORMANCE_INFORMATION>() as u32,
        ..Default::default()
    };
    unsafe { K32GetPerformanceInfo(&mut info, info.cb) }.ok().ok()?;
    Some(info)
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct ProcessorPowerInfo {
    number: u32,
    max_mhz: u32,
    current_mhz: u32,
    mhz_limit: u32,
    max_idle_state: u32,
    current_idle_state: u32,
}

fn cpu_frequency_ghz(perf_pct: Option<f64>) -> (Option<f64>, Option<f64>) {
    let mut sys_info = SYSTEM_INFO::default();
    unsafe { GetSystemInfo(&mut sys_info) };
    let count = sys_info.dwNumberOfProcessors.clamp(1, 256) as usize;
    let mut buf = vec![ProcessorPowerInfo::default(); count];
    let status = unsafe {
        CallNtPowerInformation(
            ProcessorInformation,
            None,
            0,
            Some(buf.as_mut_ptr().cast::<c_void>()),
            (buf.len() * size_of::<ProcessorPowerInfo>()) as u32,
        )
    };
    if status.is_err() {
        return (None, None);
    }
    let max_mhz = buf.iter().map(|p| p.max_mhz).max().unwrap_or(0);
    if max_mhz == 0 {
        return (None, None);
    }
    let max_ghz = max_mhz as f64 / 1000.0;
    let current_ghz = if let Some(pct) = perf_pct.filter(|&v| v > 1.0 && v < 400.0) {
        Some(max_ghz * (pct / 100.0))
    } else {
        let sum: u64 = buf.iter().map(|p| u64::from(p.current_mhz)).sum();
        let avg = sum as f64 / buf.len() as f64;
        (avg > 0.0).then_some(avg / 1000.0)
    };
    (current_ghz, Some(max_ghz))
}

fn cached_cpu_name() -> Option<&'static String> {
    static NAME: OnceLock<Option<String>> = OnceLock::new();
    NAME.get_or_init(|| {
        let mut buf = [0u16; 256];
        let mut bytes = (buf.len() * size_of::<u16>()) as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                w!(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0"),
                w!("ProcessorNameString"),
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr().cast::<c_void>()),
                Some(&mut bytes),
            )
        };
        if status.is_err() || bytes < 2 {
            return None;
        }
        let len = (bytes as usize / 2).min(buf.len());
        let end = buf[..len].iter().position(|&c| c == 0).unwrap_or(len);
        let name = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        (!name.is_empty()).then_some(name)
    })
    .as_ref()
}

fn cached_core_types() -> &'static [u8] {
    static TYPES: OnceLock<Vec<u8>> = OnceLock::new();
    TYPES.get_or_init(|| {
        let mut len = 0u32;
        let first = unsafe { GetLogicalProcessorInformationEx(RelationProcessorCore, None, &mut len) };
        if first.is_ok() || len == 0 {
            return Vec::new();
        }
        if windows::core::Error::from_thread().code() != ERROR_INSUFFICIENT_BUFFER.to_hresult() {
            return Vec::new();
        }
        let mut raw = vec![0u8; len as usize];
        if unsafe {
            GetLogicalProcessorInformationEx(
                RelationProcessorCore,
                Some(raw.as_mut_ptr().cast::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX>()),
                &mut len,
            )
        }
        .is_err()
        {
            return Vec::new();
        }
        let mut by_core: Vec<(usize, u8)> = Vec::new();
        let mut offset = 0usize;
        while offset + size_of::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX>() <= len as usize {
            let entry = unsafe {
                &*(raw
                    .as_ptr()
                    .add(offset)
                    .cast::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX>())
            };
            if entry.Size == 0 {
                break;
            }
            if entry.Relationship == RelationProcessorCore {
                let proc = unsafe { &entry.Anonymous.Processor };
                let eff = proc.EfficiencyClass;
                let mask = proc.GroupMask[0].Mask;
                let group = usize::from(proc.GroupMask[0].Group);
                for bit in 0..usize::BITS as usize {
                    if (mask & (1usize << bit)) != 0 {
                        by_core.push((group * 64 + bit, eff));
                    }
                }
            }
            offset += entry.Size as usize;
        }
        if by_core.is_empty() {
            return Vec::new();
        }
        let min_eff = by_core.iter().map(|&(_, e)| e).min().unwrap_or(0);
        let max_eff = by_core.iter().map(|&(_, e)| e).max().unwrap_or(0);
        if min_eff == max_eff {
            return Vec::new();
        }
        by_core.sort_unstable_by_key(|&(idx, _)| idx);
        // 0 = performance core, 1 = efficiency core
        by_core
            .into_iter()
            .map(|(_, eff)| u8::from(eff == min_eff))
            .collect()
    })
}

fn fixed_drive_readings() -> Vec<DriveReading> {
    let mut buf = [0u16; 512];
    let len = unsafe { GetLogicalDriveStringsW(Some(&mut buf)) } as usize;
    if len == 0 || len > buf.len() {
        return Vec::new();
    }
    let mut drives = Vec::new();
    for slice in buf[..len].split(|&c| c == 0) {
        if slice.is_empty() {
            continue;
        }
        let mut wide = slice.to_vec();
        wide.push(0);
        // DRIVE_FIXED = 3
        if unsafe { GetDriveTypeW(PCWSTR(wide.as_ptr())) } != 3 {
            continue;
        }
        let (mut free_avail, mut total, mut free_total) = (0u64, 0u64, 0u64);
        if unsafe {
            GetDiskFreeSpaceExW(
                PCWSTR(wide.as_ptr()),
                Some(&mut free_avail),
                Some(&mut total),
                Some(&mut free_total),
            )
        }
        .is_ok()
            && total > 0
        {
            let name = String::from_utf16_lossy(slice)
                .trim_end_matches('\\')
                .to_string();
            drives.push(DriveReading {
                name,
                used: total.saturating_sub(free_total),
                total,
            });
        }
    }
    drives
}

fn battery_reading() -> Option<BatteryReading> {
    let mut status = SYSTEM_POWER_STATUS::default();
    unsafe { GetSystemPowerStatus(&mut status) }.ok()?;
    // 128 = no system battery; 255 = unknown
    if (status.BatteryFlag & 128) != 0 || status.BatteryLifePercent > 100 {
        return None;
    }
    Some(BatteryReading {
        percent: status.BatteryLifePercent,
        charging: (status.BatteryFlag & 8) != 0,
        plugged_in: status.ACLineStatus == 1,
        remaining_secs: (status.BatteryLifeTime != u32::MAX && status.BatteryLifeTime > 0)
            .then_some(status.BatteryLifeTime),
    })
}

fn utf16_z(slice: &[u16]) -> String {
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    String::from_utf16_lossy(&slice[..end]).trim().to_string()
}

fn network_info() -> Option<NetworkInfo> {
    let mut table = std::ptr::null_mut();
    // GetIfTable2 supplies a variable-length array, valid until FreeMibTable.
    unsafe {
        GetIfTable2(&mut table).ok().ok()?;
        let rows =
            std::slice::from_raw_parts((*table).Table.as_ptr(), (*table).NumEntries as usize);
        let mut info = NetworkInfo::default();
        let mut best_traffic = 0u64;
        for row in rows {
            // HardwareInterface (bit 0) set and FilterInterface (bit 1) clear
            // excludes loopback, tunnel, and NDIS filter duplicates.
            if row.OperStatus == IfOperStatusUp
                && row.Type != MIB_IF_TYPE_LOOPBACK
                && row.InterfaceAndOperStatusFlags._bitfield & 0b11 == 1
            {
                info.counters
                    .insert(row.InterfaceLuid.Value, (row.InOctets, row.OutOctets));
                info.total_received = info.total_received.saturating_add(row.InOctets);
                info.total_sent = info.total_sent.saturating_add(row.OutOctets);
                let traffic = row.InOctets.saturating_add(row.OutOctets);
                if info.primary_name.is_none() || traffic >= best_traffic {
                    best_traffic = traffic;
                    let alias = utf16_z(&row.Alias);
                    let desc = utf16_z(&row.Description);
                    info.primary_name = if !alias.is_empty() {
                        Some(alias)
                    } else if !desc.is_empty() {
                        Some(desc)
                    } else {
                        None
                    };
                    let speed = row.ReceiveLinkSpeed.max(row.TransmitLinkSpeed);
                    info.primary_link_bps =
                        (speed > 0 && speed != u64::MAX).then_some(speed);
                }
            }
        }
        FreeMibTable(table.cast());
        Some(info)
    }
}

fn rates(previous: &Counters, current: &Counters, elapsed: Duration) -> Option<(f64, f64)> {
    if elapsed.is_zero() || current.len() != previous.len() {
        return None;
    }
    let (mut received, mut sent) = (0.0, 0.0);
    for (id, &(rx, tx)) in current {
        let &(last_rx, last_tx) = previous.get(id)?;
        received += rx.checked_sub(last_rx)? as f64;
        sent += tx.checked_sub(last_tx)? as f64;
    }
    Some((
        received / elapsed.as_secs_f64(),
        sent / elapsed.as_secs_f64(),
    ))
}

fn process_exe_path(pid: u32) -> Option<PathBuf> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || len == 0 {
            return None;
        }
        let path = PathBuf::from(std::ffi::OsString::from_wide(&buf[..len as usize]));
        path.is_file().then_some(path)
    }
}

fn attach_process_icons(
    readings: &mut [ProcessReading],
    pids_by_name: &HashMap<String, Vec<u32>>,
    icon_cache: &mut HashMap<String, Option<String>>,
) {
    if icon_cache.len() > 128 {
        icon_cache.clear();
    }
    for item in readings.iter_mut() {
        let key = item.name.to_lowercase();
        if let Some(cached) = icon_cache.get(&key) {
            item.icon = cached.clone();
            continue;
        }
        let candidates = pids_by_name.get(&key).map(Vec::as_slice).unwrap_or(&[]);
        let icon = std::iter::once(item.pid)
            .chain(candidates.iter().copied())
            .take(4)
            .find_map(|pid| process_exe_path(pid))
            .map(|path| crate::controls::register_app_icon(&path));
        icon_cache.insert(key, icon.clone());
        item.icon = icon;
    }
}

fn process_readings(
    metric: Metric,
    capacity: Option<u64>,
    previous: &mut ProcessTimes,
    icon_cache: &mut HashMap<String, Option<String>>,
) -> Vec<ProcessReading> {
    let mut readings = Vec::new();
    let mut pids_by_name: HashMap<String, Vec<u32>> = HashMap::new();
    let mut current = ProcessTimes::new();
    // Every snapshot and every accessible process handle is closed in this call.
    unsafe {
        if let Ok(table) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut entry = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut next = Process32FirstW(table, &mut entry);
            while next.is_ok() {
                let pid = entry.th32ProcessID;
                if let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                    let value = if metric == Metric::Cpu {
                        process_times(handle).and_then(|(created, time)| {
                            current.insert((pid, created), time);
                            process_percent(previous, pid, created, time, capacity)
                        })
                    } else {
                        working_set(handle).map(|bytes| bytes as f64)
                    };
                    let _ = CloseHandle(handle);
                    if let Some(value) = value {
                        let end = entry
                            .szExeFile
                            .iter()
                            .position(|c| *c == 0)
                            .unwrap_or(entry.szExeFile.len());
                        let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                        let entry_pids = pids_by_name.entry(name.to_lowercase()).or_default();
                        if entry_pids.len() < 4 {
                            entry_pids.push(pid);
                        }
                        readings.push(ProcessReading {
                            pid,
                            name,
                            value,
                            icon: None,
                        });
                    }
                }
                next = Process32NextW(table, &mut entry);
            }
            let _ = CloseHandle(table);
        }
    }
    *previous = current;
    let mut top = top_n(group_by_name(readings), TOP_PROCESS_COUNT);
    attach_process_icons(&mut top, &pids_by_name, icon_cache);
    top
}

fn gpu_process_readings(
    gpu_pids: &[(u32, f64)],
    icon_cache: &mut HashMap<String, Option<String>>,
) -> Vec<ProcessReading> {
    if gpu_pids.is_empty() {
        return Vec::new();
    }
    let mut names = HashMap::new();
    unsafe {
        if let Ok(table) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut entry = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut next = Process32FirstW(table, &mut entry);
            while next.is_ok() {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|c| *c == 0)
                    .unwrap_or(entry.szExeFile.len());
                names.insert(
                    entry.th32ProcessID,
                    String::from_utf16_lossy(&entry.szExeFile[..end]),
                );
                next = Process32NextW(table, &mut entry);
            }
            let _ = CloseHandle(table);
        }
    }
    let mut pids_by_name: HashMap<String, Vec<u32>> = HashMap::new();
    let readings: Vec<ProcessReading> = gpu_pids
        .iter()
        .filter_map(|&(pid, value)| {
            let name = names.get(&pid)?.clone();
            let entry_pids = pids_by_name.entry(name.to_lowercase()).or_default();
            if entry_pids.len() < 4 {
                entry_pids.push(pid);
            }
            Some(ProcessReading {
                pid,
                name,
                value,
                icon: None,
            })
        })
        .collect();
    let mut top = top_n(group_by_name(readings), TOP_PROCESS_COUNT);
    attach_process_icons(&mut top, &pids_by_name, icon_cache);
    top
}

fn group_by_name(readings: Vec<ProcessReading>) -> Vec<ProcessReading> {
    let mut by_name: HashMap<String, ProcessReading> = HashMap::new();
    for item in readings {
        let key = item.name.to_lowercase();
        by_name
            .entry(key)
            .and_modify(|existing| {
                existing.value += item.value;
                existing.pid = existing.pid.min(item.pid);
            })
            .or_insert(item);
    }
    by_name.into_values().collect()
}

fn top_n(mut readings: Vec<ProcessReading>, limit: usize) -> Vec<ProcessReading> {
    readings.sort_unstable_by(|left, right| {
        right
            .value
            .total_cmp(&left.value)
            .then(left.pid.cmp(&right.pid))
    });
    readings.truncate(limit);
    readings
}

#[cfg(test)]
fn top_three(readings: Vec<ProcessReading>) -> Vec<ProcessReading> {
    top_n(readings, 3)
}

fn process_percent(
    previous: &ProcessTimes,
    pid: u32,
    created: u64,
    time: u64,
    capacity: Option<u64>,
) -> Option<f64> {
    percent(
        time.checked_sub(*previous.get(&(pid, created))?)?,
        capacity?,
    )
}

fn process_times(handle: HANDLE) -> Option<(u64, u64)> {
    let (mut created, mut exited, mut kernel, mut user) = Default::default();
    unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
    Some((ticks(created), ticks(kernel) + ticks(user)))
}

fn working_set(handle: HANDLE) -> Option<usize> {
    let mut info = PROCESS_MEMORY_COUNTERS::default();
    unsafe {
        K32GetProcessMemoryInfo(
            handle,
            &mut info,
            size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        )
    }
    .ok()
    .ok()?;
    Some(info.WorkingSetSize)
}

pub(crate) fn launch_task_manager() -> Result<(), String> {
    let mut dir = [0; 32768];
    let len = unsafe { GetSystemDirectoryW(Some(&mut dir)) } as usize;
    if len == 0 || len >= dir.len() {
        return Err("Windows system directory is unavailable".into());
    }
    let path =
        std::path::PathBuf::from(std::ffi::OsString::from_wide(&dir[..len])).join("Taskmgr.exe");
    std::process::Command::new(path)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rates_require_matching_interfaces_and_monotonic_counters() {
        let first = Counters::from([(1, (100, 200)), (2, (50, 80))]);
        let second = Counters::from([(1, (200, 250)), (2, (80, 90))]);
        let elapsed = Duration::from_secs(2);
        assert_eq!(rates(&first, &second, elapsed), Some((65.0, 30.0)));
        assert_eq!(rates(&second, &first, elapsed), None);
        assert_eq!(rates(&Counters::new(), &first, elapsed), None);
        let swapped = Counters::from([(1, (200, 250)), (3, (80, 90))]);
        assert_eq!(rates(&first, &swapped, elapsed), None);
    }

    #[test]
    fn cpu_ranking_requires_same_process_lifetime_and_machine_capacity() {
        let prior = ProcessTimes::from([((42, 100), 90)]);
        assert_eq!(process_percent(&prior, 42, 100, 100, Some(100)), Some(10.0));
        assert_eq!(process_percent(&prior, 42, 200, 100, Some(100)), None);
        assert_eq!(process_percent(&prior, 43, 100, 100, Some(100)), None);
        assert_eq!(process_percent(&prior, 42, 100, 10, Some(100)), None);
        assert_eq!(process_percent(&prior, 42, 100, 100, None), None);
    }

    #[test]
    fn cpu_breakdown_splits_system_user_and_idle() {
        let prev = CpuTimes {
            total: 100,
            idle: 80,
            system: 10,
            user: 10,
        };
        let curr = CpuTimes {
            total: 200,
            idle: 140,
            system: 25,
            user: 35,
        };
        let b = cpu_breakdown(prev, curr).unwrap();
        assert_eq!(b.capacity, 100);
        assert!((b.used - 40.0).abs() < 1e-6);
        assert!((b.system - 15.0).abs() < 1e-6);
        assert!((b.user - 25.0).abs() < 1e-6);
        assert!((b.idle - 60.0).abs() < 1e-6);
    }

    #[test]
    fn cpu_delta_handles_load_idle_and_counter_resets() {
        assert_eq!(cpu_delta((100, 80), (200, 155)), Some((100, 25.0)));
        assert_eq!(cpu_delta((100, 80), (200, 180)), Some((100, 0.0)));
        assert_eq!(cpu_delta((100, 80), (200, 80)), Some((100, 100.0)));
        assert_eq!(cpu_delta((100, 80), (100, 80)), None);
        assert_eq!(cpu_delta((200, 80), (100, 80)), None);
        assert_eq!(cpu_delta((100, 90), (200, 80)), None);
        assert_eq!(cpu_delta((100, 80), (200, 200)), None);
    }

    #[test]
    fn groups_multi_process_apps_by_name() {
        let grouped = top_n(
            group_by_name(vec![
                ProcessReading { pid: 20, name: "msedge.exe".into(), value: 3.5, icon: None },
                ProcessReading { pid: 10, name: "MsEdge.exe".into(), value: 5.5, icon: None },
                ProcessReading { pid: 30, name: "Spotify.exe".into(), value: 4.0, icon: None },
            ]),
            7,
        );
        assert_eq!(grouped.len(), 2);
        assert_eq!(grouped[0].pid, 10);
        assert!((grouped[0].value - 9.0).abs() < 1e-6);
        assert_eq!(grouped[1].name, "Spotify.exe");
    }

    #[test]
    fn ties_in_top_three_have_stable_pid_order() {
        let readings =
            [(4, 1.0), (2, 2.0), (1, 2.0), (3, 3.0)].map(|(pid, value)| ProcessReading {
                pid,
                value,
                name: String::new(),
                icon: None,
            });
        let pids: Vec<_> = top_three(readings.into()).iter().map(|p| p.pid).collect();
        assert_eq!(pids, [3, 1, 2]);
    }

    #[test]
    fn resolves_current_process_exe_icon() {
        let path = process_exe_path(std::process::id()).expect("current process exe path");
        assert!(path.is_file());
        let url = crate::controls::register_app_icon(&path);
        assert!(url.contains("quiera-app"));
    }

    #[test]
    #[ignore = "reads live Windows performance counters"]
    fn live_windows_snapshot_reports_coherent_readings() {
        let session = "live-check".to_string();
        let first = sample_performance(session.clone(), Metric::Cpu, true, false);
        assert!(first.cpu.is_none());
        assert!(first.memory_total.unwrap_or(0) > 0);
        assert!(first.memory_used.unwrap_or(0) <= first.memory_total.unwrap_or(0));

        std::thread::sleep(Duration::from_secs(1));
        let second = sample_performance(session.clone(), Metric::Cpu, true, false);
        let third = sample_performance(session, Metric::Memory, true, false);

        println!(
            "CPU={:?}% RAM={:?}/{:?} GPU={:?}% ({:?}) NET rx={:?} tx={:?}",
            second.cpu,
            second.memory_used,
            second.memory_total,
            second.gpu,
            second.adapter,
            second.received,
            second.sent,
        );
        println!(
            "Top CPU: {:?}",
            second
                .processes
                .iter()
                .map(|p| (&p.name, p.pid, p.value))
                .collect::<Vec<_>>()
        );
        println!(
            "Top MEM: {:?}",
            third
                .processes
                .iter()
                .map(|p| (&p.name, p.pid, p.value))
                .collect::<Vec<_>>()
        );

        assert!(second.cpu.is_some_and(|v| (0.0..=100.0).contains(&v)));
        assert!(second.received.is_some_and(|v| v >= 0.0));
        assert!(second.sent.is_some_and(|v| v >= 0.0));
        assert!(!third.processes.is_empty());
    }
}
