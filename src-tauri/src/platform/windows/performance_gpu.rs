use crate::performance::NamedValue;
use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::LUID;
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, DXGI_QUERY_VIDEO_MEMORY_INFO,
    IDXGIAdapter1, IDXGIAdapter3, IDXGIFactory4,
};
use windows::Win32::System::Performance::{
    PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE,
    PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA, PdhAddEnglishCounterW, PdhCloseQuery,
    PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW,
};
use windows::core::{Interface, w};

pub(super) struct GpuSample {
    pub utilization: f64,
    pub adapter: String,
    pub vram_used: Option<u64>,
    pub vram_total: Option<u64>,
    pub engines: Vec<NamedValue>,
    pub processes: Vec<(u32, f64)>,
}

#[derive(Default)]
pub(super) struct GpuSampler {
    query: Option<Query>,
    retry_after: Option<Instant>,
    names: HashMap<u64, String>,
}

impl GpuSampler {
    pub(super) fn sample(&mut self, details: bool) -> Option<GpuSample> {
        if self.query.is_none() {
            if self.retry_after.is_some_and(|time| Instant::now() < time) {
                return None;
            }
            self.query = Query::open();
            self.retry_after = Some(Instant::now() + Duration::from_secs(30));
            // Utilization is a rate. Opening the query collects its first observation.
            return None;
        }
        let query = self.query.as_ref()?;
        if unsafe { PdhCollectQueryData(query.handle) } != 0 {
            self.query = None;
            return None;
        }
        let breakdown = query.collect_breakdown(details)?;
        let luid = breakdown.luid;
        let name = self
            .names
            .entry(luid)
            .or_insert_with(|| adapter_name(luid).unwrap_or_else(|| format!("GPU {luid:016X}")))
            .clone();
        let (vram_used, vram_total) = if details {
            adapter_vram(luid).unzip()
        } else {
            (None, None)
        };
        Some(GpuSample {
            utilization: breakdown.utilization,
            adapter: name,
            vram_used,
            vram_total,
            engines: breakdown.engines,
            processes: breakdown.processes,
        })
    }
}

struct Query {
    handle: PDH_HQUERY,
    counter: PDH_HCOUNTER,
}

// PDH query handles are process-wide. The sampler owns both handles and
// serializes collection through its exclusive sample() receiver.
unsafe impl Send for Query {}

impl Drop for Query {
    fn drop(&mut self) {
        // Closing a query also releases its counters.
        unsafe { PdhCloseQuery(self.handle) };
    }
}

struct EngineBreakdown {
    luid: u64,
    utilization: f64,
    engines: Vec<NamedValue>,
    processes: Vec<(u32, f64)>,
}

impl Query {
    fn open() -> Option<Self> {
        unsafe {
            let mut handle = PDH_HQUERY::default();
            if PdhOpenQueryW(None, 0, &mut handle) != 0 {
                return None;
            }
            let mut query = Self {
                handle,
                counter: PDH_HCOUNTER::default(),
            };
            if PdhAddEnglishCounterW(
                handle,
                w!(r"\GPU Engine(*)\Utilization Percentage"),
                0,
                &mut query.counter,
            ) != 0
                || PdhCollectQueryData(handle) != 0
            {
                return None;
            }
            Some(query)
        }
    }

    fn collect_breakdown(&self, details: bool) -> Option<EngineBreakdown> {
        unsafe {
            let mut bytes = 0;
            let mut count = 0;
            let mut status = PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                None,
            );
            let mut buffer = Vec::new();
            for _ in 0..3 {
                if status != PDH_MORE_DATA || bytes == 0 {
                    return None;
                }
                // PDH writes an aligned array followed by its UTF-16 instance names.
                let capacity = (bytes as usize).div_ceil(size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>());
                buffer.resize(capacity, PDH_FMT_COUNTERVALUE_ITEM_W::default());
                status = PdhGetFormattedCounterArrayW(
                    self.counter,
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
                return None;
            }
            let items = buffer.get(..count as usize)?;
            let mut engines: BTreeMap<(u64, u32, u32), f64> = BTreeMap::new();
            let mut by_luid_kind: HashMap<(u64, String), f64> = HashMap::new();
            let mut by_luid_pid: HashMap<(u64, u32), f64> = HashMap::new();
            for item in items {
                if !matches!(
                    item.FmtValue.CStatus,
                    PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                ) || item.szName.is_null()
                {
                    continue;
                }
                let value = item.FmtValue.Anonymous.doubleValue;
                if !value.is_finite() || value < 0.0 {
                    continue;
                }
                let Ok(name) = item.szName.to_string() else {
                    continue;
                };
                let Some(p) = parse_instance(&name) else {
                    continue;
                };
                *engines.entry((p.luid, p.physical, p.engine)).or_insert(0.0) += value;
                if details {
                    *by_luid_kind
                        .entry((p.luid, engine_label(p.kind)))
                        .or_insert(0.0) += value;
                    if p.pid > 0 && value > 0.0 {
                        let entry = by_luid_pid.entry((p.luid, p.pid)).or_insert(0.0);
                        *entry = (*entry + value).min(100.0);
                    }
                }
            }
            finalize_gpu(engines, by_luid_kind, by_luid_pid, details)
        }
    }
}

struct ParsedEngine<'a> {
    pid: u32,
    luid: u64,
    physical: u32,
    engine: u32,
    kind: &'a str,
}

fn parse_instance(instance: &str) -> Option<ParsedEngine<'_>> {
    // pid_123_luid_0x00000000_0x0000ABCD_phys_0_eng_1_engtype_Copy
    let rest = instance.strip_prefix("pid_")?;
    let (pid_str, suffix) = rest.split_once("_luid_")?;
    let (high, suffix) = suffix.split_once('_')?;
    let (low, suffix) = suffix.split_once("_phys_")?;
    let (physical, suffix) = suffix.split_once("_eng_")?;
    let (engine, kind) = suffix.split_once("_engtype_")?;
    let hex = |value: &str| u32::from_str_radix(value.strip_prefix("0x")?, 16).ok();
    let luid = (u64::from(hex(high)?) << 32) | u64::from(hex(low)?);
    Some(ParsedEngine {
        pid: pid_str.parse().ok()?,
        luid,
        physical: physical.parse().ok()?,
        engine: engine.parse().ok()?,
        kind,
    })
}

fn engine_label(kind: &str) -> String {
    match kind {
        "3D" => "3D".into(),
        "Copy" => "Copy".into(),
        "VideoDecode" => "Video Decode".into(),
        "VideoEncode" => "Video Encode".into(),
        "VideoProcessing" => "Video Proc".into(),
        "Compute" | "Compute_0" | "Compute_1" => "Compute".into(),
        other => other.replace('_', " "),
    }
}

fn finalize_gpu(
    engines: BTreeMap<(u64, u32, u32), f64>,
    by_luid_kind: HashMap<(u64, String), f64>,
    by_luid_pid: HashMap<(u64, u32), f64>,
    details: bool,
) -> Option<EngineBreakdown> {
    let ((luid, _, _), max_val) = engines
        .into_iter()
        .max_by(|a, b| a.1.total_cmp(&b.1))?;
    let utilization = max_val.min(100.0);
    if !details {
        return Some(EngineBreakdown {
            luid,
            utilization,
            engines: Vec::new(),
            processes: Vec::new(),
        });
    }

    let mut kind_list: Vec<NamedValue> = by_luid_kind
        .into_iter()
        .filter(|((id, _), _)| *id == luid)
        .map(|((_, name), val)| NamedValue {
            name,
            value: val.min(100.0),
        })
        .collect();
    kind_list.sort_by(|a, b| b.value.total_cmp(&a.value).then(a.name.cmp(&b.name)));
    kind_list.truncate(4);

    let mut processes: Vec<(u32, f64)> = by_luid_pid
        .into_iter()
        .filter(|((id, _), _)| *id == luid)
        .map(|((_, pid), val)| (pid, val))
        .collect();
    processes.sort_unstable_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));

    Some(EngineBreakdown {
        luid,
        utilization,
        engines: kind_list,
        processes,
    })
}

#[cfg(test)]
fn aggregate_gpu<'a>(
    readings: impl IntoIterator<Item = (&'a str, f64)>,
) -> Option<EngineBreakdown> {
    let mut engines: BTreeMap<(u64, u32, u32), f64> = BTreeMap::new();
    let mut by_luid_kind: HashMap<(u64, String), f64> = HashMap::new();
    let mut by_luid_pid: HashMap<(u64, u32), f64> = HashMap::new();

    for (name, value) in readings {
        if !value.is_finite() || value < 0.0 {
            continue;
        }
        let Some(p) = parse_instance(name) else {
            continue;
        };
        *engines.entry((p.luid, p.physical, p.engine)).or_insert(0.0) += value;
        *by_luid_kind
            .entry((p.luid, engine_label(p.kind)))
            .or_insert(0.0) += value;
        if p.pid > 0 && value > 0.0 {
            let entry = by_luid_pid.entry((p.luid, p.pid)).or_insert(0.0);
            *entry = (*entry + value).min(100.0);
        }
    }

    finalize_gpu(engines, by_luid_kind, by_luid_pid, true)
}

#[cfg(test)]
fn busiest_engine<S: AsRef<str>>(
    readings: impl IntoIterator<Item = (S, f64)>,
) -> Option<(u64, f64)> {
    let owned: Vec<(String, f64)> = readings
        .into_iter()
        .map(|(s, v)| (s.as_ref().to_string(), v))
        .collect();
    aggregate_gpu(owned.iter().map(|(s, v)| (s.as_str(), *v))).map(|b| (b.luid, b.utilization))
}

fn adapter_by_luid(id: u64) -> Option<IDXGIAdapter1> {
    let luid = LUID {
        HighPart: (id >> 32) as i32,
        LowPart: id as u32,
    };
    unsafe {
        let factory: IDXGIFactory4 = CreateDXGIFactory1().ok()?;
        factory.EnumAdapterByLuid(luid).ok()
    }
}

fn adapter_name(id: u64) -> Option<String> {
    let adapter = adapter_by_luid(id)?;
    let desc = unsafe { adapter.GetDesc1().ok()? };
    let end = desc
        .Description
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(desc.Description.len());
    Some(String::from_utf16_lossy(&desc.Description[..end])).filter(|name| !name.is_empty())
}

fn adapter_vram(id: u64) -> Option<(u64, u64)> {
    let adapter = adapter_by_luid(id)?;
    let desc = unsafe { adapter.GetDesc1().ok()? };
    let adapter3: IDXGIAdapter3 = adapter.cast().ok()?;
    let mut mem = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
    unsafe { adapter3.QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &mut mem) }.ok()?;
    let dedicated = desc.DedicatedVideoMemory as u64;
    let total = if dedicated > 0 {
        dedicated
    } else {
        mem.Budget.max(desc.SharedSystemMemory as u64)
    };
    (total > 0).then_some((mem.CurrentUsage.min(total), total))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sums_processes_only_on_the_same_physical_engine() {
        assert_eq!(
            busiest_engine([
                ("pid_1_luid_0x0_0x1_phys_0_eng_0_engtype_3D", 35.0),
                ("pid_2_luid_0x0_0x1_phys_0_eng_0_engtype_3D", 40.0),
                ("pid_3_luid_0xA_0x1_phys_0_eng_0_engtype_3D", 71.0),
                ("pid_4_luid_0xA_0x1_phys_0_eng_1_engtype_Copy", 10.0),
                ("pid_5_luid_0xA_0x1_phys_1_eng_0_engtype_3D", 10.0),
            ]),
            Some((1, 75.0))
        );
    }

    #[test]
    fn skips_invalid_readings_and_bounds_utilization() {
        let name = "pid_1_luid_0x1_0x42_phys_0_eng_0_engtype_Copy";
        assert_eq!(
            busiest_engine([("unknown", 82.0), (name, f64::NAN), (name, -1.0)]),
            None
        );
        assert_eq!(busiest_engine([(name, 105.0)]), Some((0x1_00000042, 100.0)));
        assert_eq!(busiest_engine([(name, 0.0)]), Some((0x1_00000042, 0.0)));
    }
}
