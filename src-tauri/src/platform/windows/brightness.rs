//! Hardware brightness of the display that currently hosts the island.

use std::sync::Mutex;
use std::time::Duration;
use tauri::WebviewWindow;
use windows::Win32::Devices::Display::{
    DestroyPhysicalMonitors, GetMonitorBrightness, GetNumberOfPhysicalMonitorsFromHMONITOR,
    GetPhysicalMonitorsFromHMONITOR, PHYSICAL_MONITOR, SetMonitorBrightness,
};
use windows::Win32::Graphics::Gdi::{
    DISPLAY_DEVICEW, EnumDisplayDevicesW, GetMonitorInfoW, HMONITOR, MONITOR_DEFAULTTONEAREST,
    MONITORINFOEXW, MonitorFromWindow,
};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
    CoSetProxyBlanket, CoUninitialize, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL,
    RPC_C_IMP_LEVEL_IMPERSONATE,
};
use windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::System::Wmi::{
    IWbemClassObject, IWbemLocator, IWbemServices, WBEM_FLAG_FORWARD_ONLY,
    WBEM_FLAG_RETURN_IMMEDIATELY, WbemLocator,
};
use windows::Win32::UI::WindowsAndMessaging::EDD_GET_DEVICE_INTERFACE_NAME;
use windows::core::{BSTR, PCWSTR, w};

use crate::controls::Brightness;

struct PhysicalMonitors(Vec<PHYSICAL_MONITOR>);

impl Drop for PhysicalMonitors {
    fn drop(&mut self) {
        // SAFETY: these handles were returned by GetPhysicalMonitorsFromHMONITOR.
        let _ = unsafe { DestroyPhysicalMonitors(&self.0) };
    }
}

pub(crate) fn display_brightness(
    window: &WebviewWindow,
    write: Option<(&str, u8)>,
) -> Result<Brightness, String> {
    static DISPLAY_IO: Mutex<()> = Mutex::new(());
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    let _guard = DISPLAY_IO.lock().unwrap_or_else(|error| error.into_inner());
    // SAFETY: querying the display for our own, live HWND.
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let info = monitor_info(monitor).ok_or("the island's display is unavailable")?;
    let display = String::from_utf16_lossy(&info.szDevice)
        .trim_end_matches('\0')
        .to_owned();
    if write.is_some_and(|(expected, _)| expected != display) {
        return Err("the island moved to another display".into());
    }
    let level = write.map(|(_, level)| level);
    let level = ddc_brightness(monitor, level).or_else(|_| wmi_brightness(&info, level))?;
    Ok(Brightness { display, level })
}

fn ddc_brightness(monitor: HMONITOR, write: Option<u8>) -> Result<u8, String> {
    // SAFETY: native calls with the island's monitor and owned physical handles.
    unsafe {
        let mut count = 0;
        GetNumberOfPhysicalMonitorsFromHMONITOR(monitor, &mut count).map_err(|e| e.to_string())?;
        if count == 0 {
            return Err("no physical display".into());
        }
        let mut handles = vec![PHYSICAL_MONITOR::default(); count as usize];
        GetPhysicalMonitorsFromHMONITOR(monitor, &mut handles).map_err(|e| e.to_string())?;
        let handles = PhysicalMonitors(handles);
        for entry in &handles.0 {
            let read = || {
                let (mut min, mut value, mut max) = (0, 0, 0);
                (GetMonitorBrightness(entry.hPhysicalMonitor, &mut min, &mut value, &mut max) != 0
                    && max > min)
                    .then_some((min, value, max))
            };
            // A DDC/CI monitor can briefly stop answering after a successful write.
            let Some((min, value, max)) = read().or_else(|| {
                std::thread::sleep(Duration::from_millis(180));
                read()
            }) else {
                continue;
            };
            let span = u64::from(max - min);
            if let Some(level) = write {
                let next = min + ((u64::from(level) * span + 50) / 100) as u32;
                if SetMonitorBrightness(entry.hPhysicalMonitor, next) == 0 {
                    return Err("the display rejected the requested brightness".into());
                }
                return Ok(level);
            }
            return Ok(((u64::from(value.clamp(min, max) - min) * 100 + span / 2) / span) as u8);
        }
    }
    Err("this display has no DDC/CI brightness control".into())
}

struct ComApartment;

impl Drop for ComApartment {
    fn drop(&mut self) {
        // SAFETY: balances a successful CoInitializeEx on this same worker.
        unsafe { CoUninitialize() };
    }
}

fn monitor_info(monitor: HMONITOR) -> Option<MONITORINFOEXW> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    // SAFETY: GetMonitorInfoW reads cbSize before filling the extended struct.
    unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }
        .as_bool()
        .then_some(info)
}

/// GDI exposes a device interface path. WMI reports the same PnP identity
/// with backslashes and an optional instance suffix such as "_0".
fn display_instances(info: &MONITORINFOEXW) -> Vec<String> {
    // SAFETY: the caller supplied a logical monitor; all out buffers are sized Win32 structs.
    unsafe {
        (0..)
            .map_while(|index| {
                let mut device = DISPLAY_DEVICEW {
                    cb: size_of::<DISPLAY_DEVICEW>() as u32,
                    ..Default::default()
                };
                EnumDisplayDevicesW(
                    PCWSTR(info.szDevice.as_ptr()),
                    index,
                    &mut device,
                    EDD_GET_DEVICE_INTERFACE_NAME,
                )
                .as_bool()
                .then_some(device)
            })
            .filter_map(|device| {
                let name = String::from_utf16_lossy(&device.DeviceID);
                let path = name.trim_end_matches('\0').strip_prefix(r"\\?\")?;
                let (ident, _) = path.rsplit_once("#{")?;
                Some(ident.replace('#', "\\").to_ascii_lowercase())
            })
            .collect()
    }
}

fn property(object: &IWbemClassObject, name: PCWSTR) -> windows::core::Result<VARIANT> {
    let mut value = VARIANT::default();
    // SAFETY: writes the named property into the initialized VARIANT.
    unsafe { object.Get(name, 0, &mut value, None, None)? };
    Ok(value)
}

fn active_display(
    wmi: &IWbemServices,
    query: &str,
    identities: &[String],
) -> Option<IWbemClassObject> {
    // SAFETY: the local WMI connection owns its enumerator and returns COM references.
    unsafe {
        let rows = wmi
            .ExecQuery(
                &BSTR::from("WQL"),
                &BSTR::from(query),
                WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
                None,
            )
            .ok()?;
        let mut returned = 0;
        loop {
            let mut row = [None];
            rows.Next(800, &mut row, &mut returned).ok().ok()?;
            let item = row[0].take()?;
            let Ok(name) =
                property(&item, w!("InstanceName")).and_then(|value| BSTR::try_from(&value))
            else {
                continue;
            };
            let name = name.to_string().to_ascii_lowercase();
            let base = name
                .rsplit_once('_')
                .filter(|(_, suffix)| {
                    !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
                })
                .map_or(name.as_str(), |(base, _)| base);
            if identities
                .iter()
                .any(|identity| identity == &name || identity == base)
            {
                return Some(item);
            }
        }
    }
}

fn wmi_brightness(info: &MONITORINFOEXW, write: Option<u8>) -> Result<u8, String> {
    let identities = display_instances(info);
    if identities.is_empty() {
        return Err("the monitor has no WMI display identity".into());
    }
    // SAFETY: initializes COM and issues only local queries for the selected monitor.
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED)
            .ok()
            .map_err(|e| e.to_string())?;
        let _apartment = ComApartment;
        let locator: IWbemLocator = CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| e.to_string())?;
        let empty = BSTR::default();
        let wmi = locator
            .ConnectServer(
                &BSTR::from(r"ROOT\WMI"),
                &empty,
                &empty,
                &empty,
                128,
                &empty,
                None,
            )
            .map_err(|e| e.to_string())?;
        CoSetProxyBlanket(
            &wmi,
            RPC_C_AUTHN_WINNT,
            RPC_C_AUTHZ_NONE,
            PCWSTR::null(),
            RPC_C_AUTHN_LEVEL_CALL,
            RPC_C_IMP_LEVEL_IMPERSONATE,
            None,
            EOAC_NONE,
        )
        .map_err(|e| e.to_string())?;

        if let Some(level) = write {
            let device = active_display(
                &wmi,
                "SELECT * FROM WmiMonitorBrightnessMethods WHERE Active = TRUE",
                &identities,
            )
            .ok_or("the selected display has no WMI brightness control")?;
            let path = property(&device, w!("__PATH"))
                .and_then(|value| BSTR::try_from(&value))
                .map_err(|e| e.to_string())?;
            let mut class = None;
            wmi.GetObject(
                &BSTR::from("WmiMonitorBrightnessMethods"),
                Default::default(),
                None,
                Some(&mut class),
                None,
            )
            .map_err(|e| e.to_string())?;
            let mut parameters = None;
            let mut output_signature = None;
            class
                .ok_or("missing WMI brightness class")?
                .GetMethod(
                    w!("WmiSetBrightness"),
                    0,
                    &mut parameters,
                    &mut output_signature,
                )
                .map_err(|e| e.to_string())?;
            let inputs = parameters
                .ok_or("missing WMI brightness parameters")?
                .SpawnInstance(0)
                .map_err(|e| e.to_string())?;
            inputs
                .Put(w!("Brightness"), 0, &VARIANT::from(level), 0)
                .map_err(|e| e.to_string())?;
            inputs
                .Put(w!("Timeout"), 0, &VARIANT::from(0u32), 0)
                .map_err(|e| e.to_string())?;
            let mut output = None;
            wmi.ExecMethod(
                &path,
                &BSTR::from("WmiSetBrightness"),
                Default::default(),
                None,
                &inputs,
                Some(&mut output),
                None,
            )
            .map_err(|e| e.to_string())?;
            let result = property(
                &output.ok_or("WMI returned no brightness status")?,
                w!("ReturnValue"),
            )
            .and_then(|status| u32::try_from(&status))
            .map_err(|e| e.to_string())?;
            if result != 0 {
                return Err(format!("WMI rejected the requested brightness ({result})"));
            }
            return Ok(level);
        }

        let device = active_display(
            &wmi,
            "SELECT * FROM WmiMonitorBrightness WHERE Active = TRUE",
            &identities,
        )
        .ok_or("the selected display does not report WMI brightness")?;
        let value = property(&device, w!("CurrentBrightness"))
            .and_then(|value| u32::try_from(&value))
            .map_err(|e| e.to_string())?;
        Ok(value.min(100) as u8)
    }
}
