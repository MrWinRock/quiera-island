//! Connected device battery readers on Windows:
//!
//! 1. **Bluetooth & BLE**: scans present PnP device nodes via SetupDi, groups
//!    them by `ContainerId`, and reads `DEVPKEY_Bluetooth_Battery` across both
//!    Classic BT (HFP earbuds/headphones) and BLE GATT (`0x180F` keyboards,
//!    mice, Xbox controllers).
//! 2. **Logitech HID++ 2.0**: queries `VID 0x046D` (`UsagePage 0xFF00`)
//!    Lightspeed, Bolt, Unifying receivers and wired USB devices via
//!    overlapped HID I/O (`0x1004` Unified Battery, `0x1000` Battery Status,
//!    `0x1001` Battery Voltage, and `0x0005` Device Name / Type).
//! 3. **Xbox Controllers (XInput)**: reads connected controller slots `0..4`
//!    via `XInputGetState` + `XInputGetBatteryInformation`.
//! 4. **Keychron HID (`VID 0x3434`)**: safely checks read-only HID feature
//!    reports (`0x52`/`0x51`) and optional QMK Raw HID (`0xFF60:0x0061` `0xA4`)
//!    battery telemetry (Bluetooth Keychron keyboards are already covered by #1).
//! 5. **Generic HID Battery Strength**: reads standard HID Feature reports for
//!    Usage Page `0x0006` / Usage `0x0020` (Battery Strength) or `0x0085` /
//!    `0x0066` (Remaining Capacity).
//! 6. **System Battery**: includes the PC's internal battery when present.

use std::collections::HashMap;
use std::ffi::c_void;
use std::mem::size_of;
use std::time::{Duration, Instant};

use windows::Devices::Enumeration::{DeviceInformation, DeviceInformationKind};
use windows::Foundation::IReference;
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    DIGCF_ALLCLASSES, DIGCF_DEVICEINTERFACE, DIGCF_PRESENT, HDEVINFO, SP_DEVICE_INTERFACE_DATA,
    SP_DEVICE_INTERFACE_DETAIL_DATA_W, SP_DEVINFO_DATA, SetupDiDestroyDeviceInfoList,
    SetupDiEnumDeviceInfo, SetupDiEnumDeviceInterfaces, SetupDiGetClassDevsW,
    SetupDiGetDeviceInterfaceDetailW, SetupDiGetDevicePropertyW,
};
use windows::Win32::Devices::HumanInterfaceDevice::{
    HIDD_ATTRIBUTES, HIDP_CAPS, HIDP_VALUE_CAPS, HidD_FreePreparsedData, HidD_GetAttributes,
    HidD_GetFeature, HidD_GetHidGuid, HidD_GetPreparsedData, HidD_GetProductString, HidP_Feature,
    HidP_GetCaps, HidP_GetUsageValue, HidP_GetValueCaps, PHIDP_PREPARSED_DATA,
};
use windows::Win32::Devices::Properties::{
    DEVPROP_TYPE_BOOLEAN, DEVPROP_TYPE_BYTE, DEVPROP_TYPE_GUID, DEVPROP_TYPE_STRING, DEVPROPTYPE,
    DEVPKEY_Device_ClassGuid, DEVPKEY_Device_ContainerId, DEVPKEY_Device_DeviceDesc,
    DEVPKEY_Device_EnumeratorName, DEVPKEY_Device_FriendlyName,
};
use windows::Win32::Foundation::{
    CloseHandle, DEVPROPKEY, ERROR_IO_PENDING, GENERIC_READ, GENERIC_WRITE, GetLastError, HANDLE,
    INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, ReadFile,
    WriteFile,
};
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};
use windows::Win32::System::IO::{CancelIo, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::UI::Input::XboxController::{
    BATTERY_DEVTYPE_GAMEPAD, BATTERY_LEVEL_EMPTY, BATTERY_LEVEL_FULL, BATTERY_LEVEL_LOW,
    BATTERY_LEVEL_MEDIUM, BATTERY_TYPE_ALKALINE, BATTERY_TYPE_NIMH, BATTERY_TYPE_WIRED,
    XINPUT_BATTERY_INFORMATION, XINPUT_STATE, XInputGetBatteryInformation, XInputGetState,
};
use windows::core::{GUID, HSTRING, Interface, PCWSTR};
use windows_collections::IIterable;

use crate::devices::{DeviceBattery, DeviceKind, DeviceTransport};

// ---- Windows PnP property keys & device class GUIDs ----------------------

const DEVPKEY_BLUETOOTH_BATTERY: DEVPROPKEY = DEVPROPKEY {
    fmtid: GUID::from_u128(0x104E_A319_6EE2_4701_BD47_8DDB_F425_BBE5),
    pid: 2,
};

const DEVPKEY_DEVICE_IS_CONNECTED: DEVPROPKEY = DEVPROPKEY {
    fmtid: GUID::from_u128(0x83DA_6326_97A6_4088_9453_A192_3F57_3B29),
    pid: 15,
};

const KEYBOARD_CLASS: &str = "4d36e96b-e325-11ce-bfc1-08002be10318";
const MOUSE_CLASS: &str = "4d36e96f-e325-11ce-bfc1-08002be10318";
const MEDIA_CLASS: &str = "4d36e96c-e325-11ce-bfc1-08002be10318";
const AUDIO_ENDPOINT_CLASS: &str = "c166523c-fe0c-4a94-a586-f1a80cfbbf3e";
const XBOX_CLASS: &str = "d61ca365-5af4-4486-998b-9db4734c6ca3";
const BLUETOOTH_CLASS: &str = "e0cbf06c-cd8b-4647-bb8a-263b43f0f974";

const LOGITECH_VID: u16 = 0x046D;
const KEYCHRON_VID: u16 = 0x3434;

/// Collects battery readings from every supported Windows source.
pub fn read_device_batteries() -> Vec<DeviceBattery> {
    // SAFETY: COM for WinRT fallback queries on worker threads.
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let mut devices = Vec::new();
    if let Some(sys) = read_system_battery() {
        devices.push(sys);
    }
    devices.extend(read_bluetooth_batteries());
    devices.extend(read_hid_batteries());
    devices.extend(read_xinput_batteries());
    devices
}

/// Fast SetupDi map of connected Bluetooth container GUIDs to battery percentages
/// (used by audio device peeks and the Controls output list).
pub(crate) fn bluetooth_batteries_by_container() -> HashMap<GUID, u8> {
    scan_pnp_containers()
        .into_iter()
        .filter_map(|(guid, info)| (info.connected).then_some(info.battery).flatten().map(|b| (guid, b)))
        .collect()
}

pub(crate) fn bluetooth_battery_for_container(target: GUID) -> Option<u8> {
    bluetooth_batteries_by_container().remove(&target)
}

// ---- System battery (laptop) ---------------------------------------------

fn read_system_battery() -> Option<DeviceBattery> {
    let mut status = SYSTEM_POWER_STATUS::default();
    // SAFETY: fills the caller-owned struct.
    unsafe { GetSystemPowerStatus(&mut status) }.ok()?;
    if status.BatteryFlag == 128 || status.BatteryFlag == 255 || status.BatteryLifePercent > 100 {
        return None;
    }
    let charging = (status.BatteryFlag & 8) != 0;
    let plugged_in = status.ACLineStatus == 1;
    let status_text = if charging {
        Some("Charging".into())
    } else if plugged_in {
        Some("Plugged in".into())
    } else {
        None
    };
    Some(DeviceBattery {
        id: "system:battery".into(),
        name: "This PC".into(),
        kind: DeviceKind::Laptop,
        transport: DeviceTransport::System,
        percent: Some(status.BatteryLifePercent),
        approximate: false,
        charging,
        wired: plugged_in,
        status: status_text,
    })
}

// ---- Bluetooth & BLE PnP container scan ----------------------------------

struct DevInfoSet(HDEVINFO);

impl Drop for DevInfoSet {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            // SAFETY: owns the handle returned by `SetupDiGetClassDevsW`.
            let _ = unsafe { SetupDiDestroyDeviceInfoList(self.0) };
        }
    }
}

struct ContainerAccum {
    battery: Option<u8>,
    connected: bool,
    classes: Vec<String>,
    /// Candidate names scored by specificity (higher score wins).
    names: Vec<(u8, String)>,
    has_bluetooth: bool,
}

fn read_devprop_bytes(
    set: HDEVINFO,
    dev: &SP_DEVINFO_DATA,
    key: &DEVPROPKEY,
) -> Option<(DEVPROPTYPE, Vec<u8>)> {
    let mut prop_type = DEVPROPTYPE::default();
    let mut needed = 0u32;
    // SAFETY: queries required size first, then fills an exact buffer.
    unsafe {
        let _ = SetupDiGetDevicePropertyW(set, dev, key, &mut prop_type, None, Some(&mut needed), 0);
        if needed == 0 || needed > 4096 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        SetupDiGetDevicePropertyW(
            set,
            dev,
            key,
            &mut prop_type,
            Some(buf.as_mut_slice()),
            Some(&mut needed),
            0,
        )
        .ok()?;
        buf.truncate(needed as usize);
        Some((prop_type, buf))
    }
}

fn read_devprop_u8(set: HDEVINFO, dev: &SP_DEVINFO_DATA, key: &DEVPROPKEY) -> Option<u8> {
    let (ty, buf) = read_devprop_bytes(set, dev, key)?;
    if ty == DEVPROP_TYPE_BYTE && !buf.is_empty() {
        Some(buf[0])
    } else {
        None
    }
}

fn read_devprop_bool(set: HDEVINFO, dev: &SP_DEVINFO_DATA, key: &DEVPROPKEY) -> Option<bool> {
    let (ty, buf) = read_devprop_bytes(set, dev, key)?;
    if ty == DEVPROP_TYPE_BOOLEAN && !buf.is_empty() {
        Some(buf[0] != 0)
    } else {
        None
    }
}

fn read_devprop_guid(set: HDEVINFO, dev: &SP_DEVINFO_DATA, key: &DEVPROPKEY) -> Option<GUID> {
    let (ty, buf) = read_devprop_bytes(set, dev, key)?;
    if ty == DEVPROP_TYPE_GUID && buf.len() >= size_of::<GUID>() {
        // SAFETY: `GUID` is plain data and `buf` has at least `size_of::<GUID>()` bytes.
        Some(unsafe { std::ptr::read_unaligned(buf.as_ptr().cast::<GUID>()) })
    } else {
        None
    }
}

fn read_devprop_string(set: HDEVINFO, dev: &SP_DEVINFO_DATA, key: &DEVPROPKEY) -> Option<String> {
    let (ty, buf) = read_devprop_bytes(set, dev, key)?;
    if ty != DEVPROP_TYPE_STRING || buf.len() < 2 {
        return None;
    }
    let wide: Vec<u16> = buf
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
    let text = String::from_utf16_lossy(&wide[..end]).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

fn scan_pnp_containers() -> HashMap<GUID, ContainerAccum> {
    let mut containers: HashMap<GUID, ContainerAccum> = HashMap::new();
    // SAFETY: enumerates present PnP device nodes; handle freed on drop.
    let Ok(raw) = (unsafe { SetupDiGetClassDevsW(None, None, None, DIGCF_ALLCLASSES | DIGCF_PRESENT) })
    else {
        return containers;
    };
    let set = DevInfoSet(raw);
    let mut index = 0u32;
    loop {
        let mut dev = SP_DEVINFO_DATA {
            cbSize: size_of::<SP_DEVINFO_DATA>() as u32,
            ..Default::default()
        };
        // SAFETY: `cbSize` is initialized and `set.0` is valid.
        if unsafe { SetupDiEnumDeviceInfo(set.0, index, &mut dev) }.is_err() {
            break;
        }
        index += 1;

        let Some(container) = read_devprop_guid(set.0, &dev, &DEVPKEY_Device_ContainerId) else {
            continue;
        };
        // Skip the root computer container (all-zero GUID).
        if container == GUID::zeroed() {
            continue;
        }

        let enumerator = read_devprop_string(set.0, &dev, &DEVPKEY_Device_EnumeratorName)
            .unwrap_or_default()
            .to_ascii_uppercase();
        let class_guid = read_devprop_guid(set.0, &dev, &DEVPKEY_Device_ClassGuid)
            .map(|g| format!("{g:?}").to_ascii_lowercase());
        let battery = read_devprop_u8(set.0, &dev, &DEVPKEY_BLUETOOTH_BATTERY)
            .filter(|&b| b <= 100);
        let connected = read_devprop_bool(set.0, &dev, &DEVPKEY_DEVICE_IS_CONNECTED)
            .unwrap_or(false);
        let is_bt_node = enumerator.starts_with("BTH")
            || class_guid.as_deref() == Some(BLUETOOTH_CLASS)
            || battery.is_some();

        let entry = containers.entry(container).or_insert_with(|| ContainerAccum {
            battery: None,
            connected: false,
            classes: Vec::new(),
            names: Vec::new(),
            has_bluetooth: false,
        });

        entry.has_bluetooth |= is_bt_node;
        entry.connected |= connected;
        if let Some(level) = battery {
            entry.battery = Some(level);
        }
        if let Some(cls) = class_guid {
            entry.classes.push(cls);
        }

        if let Some(friendly) = read_devprop_string(set.0, &dev, &DEVPKEY_Device_FriendlyName) {
            let score = score_pnp_name(&friendly, &enumerator, true);
            if score > 0 {
                entry.names.push((score, clean_bluetooth_name(&friendly)));
            }
        } else if let Some(desc) = read_devprop_string(set.0, &dev, &DEVPKEY_Device_DeviceDesc) {
            let score = score_pnp_name(&desc, &enumerator, false);
            if score > 0 {
                entry.names.push((score, clean_bluetooth_name(&desc)));
            }
        }
    }
    containers
}

fn score_pnp_name(raw: &str, enumerator: &str, is_friendly: bool) -> u8 {
    let lower = raw.to_ascii_lowercase();
    if is_generic_pnp_name(&lower) {
        return 0;
    }
    let mut score: u8 = if is_friendly { 4 } else { 2 };
    if enumerator == "BTHENUM" || enumerator == "BTHLE" || enumerator == "BTH" {
        score += 4;
    } else if enumerator == "BTHLEDEVICE" {
        score += 1;
    }
    if lower.contains("hands-free") || lower.contains("avrcp") || lower.contains("stereo") {
        score = score.saturating_sub(2);
    }
    score
}

fn is_generic_pnp_name(lower: &str) -> bool {
    const GENERIC: &[&str] = &[
        "battery service",
        "bluetooth low energy gatt compliant hid device",
        "generic access profile",
        "generic attribute profile",
        "device information service",
        "hid-compliant",
        "hid keyboard device",
        "usb input device",
        "bluetooth hands-free ag",
        "bluetooth device",
        "service discovery",
        "microsoft bluetooth",
        "xinput compatible hid device",
        "compliant vendor-defined device",
        "system control",
        "consumer control",
    ];
    GENERIC.iter().any(|g| lower.contains(g))
}

fn clean_bluetooth_name(raw: &str) -> String {
    let mut s = raw.trim().to_owned();
    // Strip common Windows Bluetooth service suffixes such as " Hands-Free AG Audio" or " Stereo".
    for suffix in [
        " Hands-Free AG Audio",
        " Hands-Free Audio",
        " Hands-Free",
        " Avrcp Transport",
        " Stereo",
    ] {
        if let Some(stripped) = s.strip_suffix(suffix) {
            let trimmed = stripped.trim();
            if !trimmed.is_empty() {
                s = trimmed.to_owned();
            }
        }
    }
    // Audio endpoints often look like "Headphones (WH-1000XM4)" — extract the device inside parens.
    for prefix in ["Headphones (", "Headset (", "Speakers ("] {
        if let Some(rest) = s.strip_prefix(prefix)
            && let Some(inner) = rest.strip_suffix(')')
            && !inner.trim().is_empty()
        {
            s = inner.trim().to_owned();
        }
    }
    s
}

fn pick_best_name(names: &[(u8, String)]) -> String {
    names
        .iter()
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.len().cmp(&a.1.len())))
        .map(|(_, n)| n.clone())
        .unwrap_or_else(|| "Bluetooth Device".into())
}

pub(crate) fn classify_device_kind(name: &str, classes: &[String]) -> DeviceKind {
    let has = |class: &str| classes.iter().any(|c| c == class);
    let lower = name.to_ascii_lowercase();

    if has(XBOX_CLASS)
        || lower.contains("xbox")
        || lower.contains("controller")
        || lower.contains("gamepad")
        || lower.contains("dualsense")
        || lower.contains("dualshock")
        || lower.contains("pro controller")
    {
        return DeviceKind::Gamepad;
    }

    let is_audio = has(MEDIA_CLASS) || has(AUDIO_ENDPOINT_CLASS);
    if lower.contains("earbud")
        || lower.contains("buds")
        || lower.contains("airpods")
        || lower.contains("pods")
        || lower.contains("wf-")
        || lower.contains("ear (")
        || lower.contains("freebuds")
        || lower.contains("liberty")
        || lower.contains("tws")
    {
        return DeviceKind::Earbuds;
    }
    if lower.contains("speaker")
        || lower.contains("soundbar")
        || lower.contains("jbl flip")
        || lower.contains("jbl charge")
        || lower.contains("marshall")
        || lower.contains("homepod")
        || lower.contains("soundlink")
    {
        return DeviceKind::Speaker;
    }
    if is_audio
        || lower.contains("headphone")
        || lower.contains("headset")
        || lower.contains("wh-")
        || lower.contains("quietcomfort")
        || lower.contains("arctis")
        || lower.contains("barracuda")
        || lower.contains("blackshark")
        || lower.contains("cloud")
    {
        return DeviceKind::Headphones;
    }
    if has(KEYBOARD_CLASS)
        || lower.contains("keychron")
        || lower.contains("keyboard")
        || lower.contains("mx keys")
        || lower.contains("nuphy")
        || lower.contains("wooting")
        || lower.contains("lemokey")
    {
        return DeviceKind::Keyboard;
    }
    if has(MOUSE_CLASS)
        || lower.contains("mouse")
        || lower.contains("superlight")
        || lower.contains("mx master")
        || lower.contains("mx anywhere")
        || lower.contains("mx vertical")
        || lower.contains("deathadder")
        || lower.contains("viper")
        || lower.contains("basilisk")
        || lower.contains("g305")
        || lower.contains("g502")
        || lower.contains("g pro")
    {
        return DeviceKind::Mouse;
    }
    DeviceKind::Other
}

fn winrt_lookup<T: windows::core::RuntimeType + 'static>(
    device: &DeviceInformation,
    key: &str,
) -> Option<T>
where
    IReference<T>: Interface,
{
    let value = device.Properties().ok()?.Lookup(&HSTRING::from(key)).ok()?;
    value.cast::<IReference<T>>().ok()?.Value().ok()
}

fn read_winrt_bluetooth_fallback(containers: &mut HashMap<GUID, ContainerAccum>) {
    const BATTERY_KEY: &str = "{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2";
    const CONNECTED_KEY: &str = "{83DA6326-97A6-4088-9453-A1923F573B29} 15";
    const CONTAINER_KEY: &str = "System.Devices.ContainerId";

    let filter = HSTRING::from(format!("System.Devices.ClassGuid:=\"{{{BLUETOOTH_CLASS}}}\""));
    let props = IIterable::<HSTRING>::from(vec![
        HSTRING::from(BATTERY_KEY),
        HSTRING::from(CONNECTED_KEY),
        HSTRING::from(CONTAINER_KEY),
    ]);
    let Ok(op) = DeviceInformation::FindAllAsyncWithKindAqsFilterAndAdditionalProperties(
        &filter,
        &props,
        DeviceInformationKind::Device,
    ) else {
        return;
    };
    let Ok(list) = op.join() else {
        return;
    };
    for dev in list {
        let Some(container) = winrt_lookup::<GUID>(&dev, CONTAINER_KEY) else {
            continue;
        };
        if container == GUID::zeroed() {
            continue;
        }
        let battery = winrt_lookup::<u8>(&dev, BATTERY_KEY).filter(|&b| b <= 100);
        let connected = winrt_lookup::<bool>(&dev, CONNECTED_KEY).unwrap_or(false);
        if battery.is_none() && !connected {
            continue;
        }
        let entry = containers.entry(container).or_insert_with(|| ContainerAccum {
            battery: None,
            connected: false,
            classes: Vec::new(),
            names: Vec::new(),
            has_bluetooth: true,
        });
        entry.has_bluetooth = true;
        entry.connected |= connected;
        if let Some(level) = battery {
            entry.battery = entry.battery.or(Some(level));
        }
        if let Ok(name) = dev.Name() {
            let name = name.to_string();
            let score = score_pnp_name(&name, "BTHENUM", true);
            if score > 0 {
                entry.names.push((score, clean_bluetooth_name(&name)));
            }
        }
    }
}

fn read_bluetooth_batteries() -> Vec<DeviceBattery> {
    let mut containers = scan_pnp_containers();
    read_winrt_bluetooth_fallback(&mut containers);
    let mut out = Vec::new();
    for (guid, acc) in containers {
        if !acc.has_bluetooth || !acc.connected {
            continue;
        }
        let Some(percent) = acc.battery else {
            continue;
        };
        let name = pick_best_name(&acc.names);
        let kind = classify_device_kind(&name, &acc.classes);
        out.push(DeviceBattery {
            id: format!("bt:{guid:?}"),
            name,
            kind,
            transport: DeviceTransport::Bluetooth,
            percent: Some(percent),
            approximate: false,
            charging: false,
            wired: false,
            status: None,
        });
    }
    out
}

// ---- XInput Xbox controllers ---------------------------------------------

fn read_xinput_batteries() -> Vec<DeviceBattery> {
    let mut out = Vec::new();
    for slot in 0..4u32 {
        let mut state = XINPUT_STATE::default();
        // SAFETY: queries connected XInput controller slot.
        if unsafe { XInputGetState(slot, &mut state) } != 0 {
            continue;
        }
        let mut info = XINPUT_BATTERY_INFORMATION::default();
        // SAFETY: queries battery status of the connected gamepad.
        if unsafe { XInputGetBatteryInformation(slot, BATTERY_DEVTYPE_GAMEPAD, &mut info) } != 0 {
            continue;
        }
        if let Some(device) = map_xinput_battery(slot, info.BatteryType.0, info.BatteryLevel.0) {
            out.push(device);
        }
    }
    out
}

fn map_xinput_battery(slot: u32, battery_type: u8, battery_level: u8) -> Option<DeviceBattery> {
    let name = if slot == 0 {
        "Xbox Controller".to_owned()
    } else {
        format!("Xbox Controller {}", slot + 1)
    };
    if battery_type == BATTERY_TYPE_WIRED.0 {
        return Some(DeviceBattery {
            id: format!("xinput:{slot}"),
            name,
            kind: DeviceKind::Gamepad,
            transport: DeviceTransport::Usb,
            percent: None,
            approximate: false,
            charging: false,
            wired: true,
            status: Some("Wired".into()),
        });
    }
    if battery_type != BATTERY_TYPE_ALKALINE.0 && battery_type != BATTERY_TYPE_NIMH.0 {
        return None;
    }
    let (percent, status) = match battery_level {
        x if x == BATTERY_LEVEL_EMPTY.0 => (5, "Empty"),
        x if x == BATTERY_LEVEL_LOW.0 => (25, "Low"),
        x if x == BATTERY_LEVEL_MEDIUM.0 => (65, "Medium"),
        x if x == BATTERY_LEVEL_FULL.0 => (100, "Full"),
        _ => return None,
    };
    Some(DeviceBattery {
        id: format!("xinput:{slot}"),
        name,
        kind: DeviceKind::Gamepad,
        transport: DeviceTransport::Wireless,
        percent: Some(percent),
        approximate: true,
        charging: false,
        wired: false,
        status: Some(status.into()),
    })
}

// ---- HID enumeration + Logitech HID++ 2.0 + Keychron + Standard HID ------

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() && !self.0.0.is_null() {
            // SAFETY: owns the Win32 handle.
            let _ = unsafe { CloseHandle(self.0) };
        }
    }
}

struct HidInterfaceInfo {
    path: String,
    vid: u16,
    pid: u16,
    usage_page: u16,
    usage: u16,
    in_len: usize,
    out_len: usize,
    feat_len: usize,
    product: String,
}

fn enumerate_hid_interfaces() -> Vec<HidInterfaceInfo> {
    let mut out = Vec::new();
    // SAFETY: gets the standard HID interface GUID.
    let hid_guid = unsafe { HidD_GetHidGuid() };
    let Ok(raw) = (unsafe {
        SetupDiGetClassDevsW(
            Some(&hid_guid),
            None,
            None,
            DIGCF_PRESENT | DIGCF_DEVICEINTERFACE,
        )
    }) else {
        return out;
    };
    let set = DevInfoSet(raw);
    let mut index = 0u32;
    loop {
        let mut iface = SP_DEVICE_INTERFACE_DATA {
            cbSize: size_of::<SP_DEVICE_INTERFACE_DATA>() as u32,
            ..Default::default()
        };
        // SAFETY: `cbSize` is initialized and `set.0` is valid.
        if unsafe { SetupDiEnumDeviceInterfaces(set.0, None, &hid_guid, index, &mut iface) }.is_err()
        {
            break;
        }
        index += 1;

        let mut required = 0u32;
        let _ = unsafe {
            SetupDiGetDeviceInterfaceDetailW(set.0, &iface, None, 0, Some(&mut required), None)
        };
        if required < size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32 || required > 4096 {
            continue;
        }
        let mut buf = vec![0u8; required as usize];
        // SAFETY: `buf` is large enough for `SP_DEVICE_INTERFACE_DETAIL_DATA_W`.
        let detail = buf.as_mut_ptr().cast::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>();
        unsafe {
            (*detail).cbSize = size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
            if SetupDiGetDeviceInterfaceDetailW(
                set.0,
                &iface,
                Some(detail),
                required,
                None,
                None,
            )
            .is_err()
            {
                continue;
            }
        }
        let path_offset = std::mem::offset_of!(SP_DEVICE_INTERFACE_DETAIL_DATA_W, DevicePath);
        let wide: Vec<u16> = buf[path_offset..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
        let path = String::from_utf16_lossy(&wide[..end]);
        if path.is_empty() {
            continue;
        }

        // Open with 0 desired access to inspect attributes & caps without disturbing exclusive devices.
        let wide_path = HSTRING::from(&path);
        let Ok(raw_handle) = (unsafe {
            CreateFileW(
                PCWSTR(wide_path.as_ptr()),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                OPEN_EXISTING,
                Default::default(),
                None,
            )
        }) else {
            continue;
        };
        if raw_handle == INVALID_HANDLE_VALUE {
            continue;
        }
        let handle = OwnedHandle(raw_handle);

        let mut attrs = HIDD_ATTRIBUTES {
            Size: size_of::<HIDD_ATTRIBUTES>() as u32,
            ..Default::default()
        };
        if unsafe { !HidD_GetAttributes(handle.0, &mut attrs) } {
            continue;
        }
        let mut preparsed = PHIDP_PREPARSED_DATA::default();
        if unsafe { !HidD_GetPreparsedData(handle.0, &mut preparsed) } {
            continue;
        }
        let mut caps = HIDP_CAPS::default();
        let got_caps = unsafe { HidP_GetCaps(preparsed, &mut caps) }.is_ok();
        let _ = unsafe { HidD_FreePreparsedData(preparsed) };
        if !got_caps {
            continue;
        }

        let mut name_buf = [0u16; 128];
        let product = if unsafe {
            HidD_GetProductString(
                handle.0,
                name_buf.as_mut_ptr().cast::<c_void>(),
                (name_buf.len() * 2) as u32,
            )
        } {
            let len = name_buf
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(name_buf.len());
            String::from_utf16_lossy(&name_buf[..len]).trim().to_owned()
        } else {
            String::new()
        };

        out.push(HidInterfaceInfo {
            path,
            vid: attrs.VendorID,
            pid: attrs.ProductID,
            usage_page: caps.UsagePage,
            usage: caps.Usage,
            in_len: usize::from(caps.InputReportByteLength),
            out_len: usize::from(caps.OutputReportByteLength),
            feat_len: usize::from(caps.FeatureReportByteLength),
            product,
        });
    }
    out
}

fn open_hid_overlapped(path: &str) -> Option<OwnedHandle> {
    let wide = HSTRING::from(path);
    let raw = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            (GENERIC_READ | GENERIC_WRITE).0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            None,
        )
    }
    .ok()?;
    (raw != INVALID_HANDLE_VALUE).then_some(OwnedHandle(raw))
}

fn hid_write_timeout(handle: HANDLE, data: &[u8], timeout_ms: u32) -> bool {
    let Ok(event) = (unsafe { CreateEventW(None, true, false, None) }) else {
        return false;
    };
    let event = OwnedHandle(event);
    let mut overlapped = OVERLAPPED {
        hEvent: event.0,
        ..Default::default()
    };
    let mut written = 0u32;
    let res = unsafe { WriteFile(handle, Some(data), Some(&mut written), Some(&mut overlapped)) };
    if res.is_ok() {
        return true;
    }
    if unsafe { GetLastError() } != ERROR_IO_PENDING {
        return false;
    }
    let waited = unsafe { WaitForSingleObject(event.0, timeout_ms) };
    if waited == WAIT_OBJECT_0 {
        unsafe { GetOverlappedResult(handle, &overlapped, &mut written, false) }.is_ok()
    } else {
        let _ = unsafe { CancelIo(handle) };
        let _ = unsafe { WaitForSingleObject(event.0, 50) };
        false
    }
}

fn hid_read_timeout(handle: HANDLE, buf: &mut [u8], timeout_ms: u32) -> Option<usize> {
    let event = OwnedHandle(unsafe { CreateEventW(None, true, false, None) }.ok()?);
    let mut overlapped = OVERLAPPED {
        hEvent: event.0,
        ..Default::default()
    };
    let mut read = 0u32;
    let res = unsafe { ReadFile(handle, Some(buf), Some(&mut read), Some(&mut overlapped)) };
    if res.is_ok() {
        return Some(read as usize);
    }
    if unsafe { GetLastError() } != ERROR_IO_PENDING {
        return None;
    }
    let waited = unsafe { WaitForSingleObject(event.0, timeout_ms) };
    if waited == WAIT_OBJECT_0 {
        unsafe { GetOverlappedResult(handle, &overlapped, &mut read, false) }
            .ok()
            .map(|()| read as usize)
    } else {
        let _ = unsafe { CancelIo(handle) };
        let _ = unsafe { WaitForSingleObject(event.0, 50) };
        None
    }
}

fn read_hid_batteries() -> Vec<DeviceBattery> {
    let interfaces = enumerate_hid_interfaces();
    let mut out = Vec::new();
    out.extend(read_logitech_hidpp(&interfaces));
    out.extend(read_keychron_hid(&interfaces));
    out.extend(read_standard_hid_battery(&interfaces));
    out
}

// ---- Logitech HID++ 2.0 (`VID 0x046D`) -----------------------------------

const HIDPP_SHORT_ID: u8 = 0x10;
const HIDPP_LONG_ID: u8 = 0x11;
const HIDPP_SW_ID: u8 = 0x0D;
const HIDPP_ERR_V1: u8 = 0x8F;
const HIDPP_ERR_V2: u8 = 0xFF;

const FEAT_ROOT: u8 = 0x00;
const FEAT_DEVICE_NAME: u16 = 0x0005;
const FEAT_BATTERY_STATUS: u16 = 0x1000;
const FEAT_BATTERY_VOLTAGE: u16 = 0x1001;
const FEAT_UNIFIED_BATTERY: u16 = 0x1004;

#[derive(Clone, Copy)]
struct HidppChannel {
    handle: HANDLE,
    report_id: u8,
    report_len: usize,
}

enum HidppReply {
    Data([u8; 20]),
    Error,
    Timeout,
}

fn hidpp_exchange_timeout(
    ch: HidppChannel,
    dev_idx: u8,
    feat_idx: u8,
    func_id: u8,
    params: &[u8],
    timeout_ms: u64,
) -> HidppReply {
    let mut out = vec![0u8; ch.report_len];
    out[0] = ch.report_id;
    out[1] = dev_idx;
    out[2] = feat_idx;
    out[3] = ((func_id & 0x0F) << 4) | (HIDPP_SW_ID & 0x0F);
    let copy_len = params.len().min(ch.report_len.saturating_sub(4));
    out[4..4 + copy_len].copy_from_slice(&params[..copy_len]);

    if !hid_write_timeout(ch.handle, &out, timeout_ms.min(120) as u32) {
        return HidppReply::Timeout;
    }

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut buf = vec![0u8; ch.report_len.max(20)];
    while Instant::now() < deadline {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .clamp(10, timeout_ms as u128) as u32;
        let Some(n) = hid_read_timeout(ch.handle, &mut buf[..ch.report_len], remaining) else {
            return HidppReply::Timeout;
        };
        if n < 7 {
            continue;
        }
        if buf[0] != HIDPP_SHORT_ID && buf[0] != HIDPP_LONG_ID {
            continue;
        }
        // Match HID++ 1.0 receiver error (e.g. ResourceError 0x08 / UnknownDevice 0x09).
        if buf[1] == dev_idx && buf[2] == HIDPP_ERR_V1 && buf[3] == feat_idx {
            return HidppReply::Error;
        }
        // Match HID++ 2.0 error.
        if buf[1] == dev_idx
            && buf[2] == HIDPP_ERR_V2
            && buf[3] == feat_idx
            && (buf[4] & 0x0F) == HIDPP_SW_ID
        {
            return HidppReply::Error;
        }
        // Match our exact response.
        if buf[1] == dev_idx
            && buf[2] == feat_idx
            && (buf[3] >> 4) == (func_id & 0x0F)
            && (buf[3] & 0x0F) == HIDPP_SW_ID
        {
            let mut fixed = [0u8; 20];
            let take = n.min(20);
            fixed[..take].copy_from_slice(&buf[..take]);
            return HidppReply::Data(fixed);
        }
    }
    HidppReply::Timeout
}

fn hidpp_exchange(
    ch: HidppChannel,
    dev_idx: u8,
    feat_idx: u8,
    func_id: u8,
    params: &[u8],
) -> HidppReply {
    hidpp_exchange_timeout(ch, dev_idx, feat_idx, func_id, params, 150)
}

/// Fast HID++ 2.0 `IRoot::GetProtocolVersion` ping so empty/sleeping receiver slots bail out quickly.
fn hidpp_ping(ch: HidppChannel, dev_idx: u8) -> bool {
    matches!(
        hidpp_exchange_timeout(ch, dev_idx, FEAT_ROOT, 1, &[0x00, 0x00, 0xAA], 75),
        HidppReply::Data(reply) if reply[6] == 0xAA
    )
}

fn hidpp_get_feature(ch: HidppChannel, dev_idx: u8, feature_id: u16) -> Result<Option<u8>, ()> {
    let bytes = feature_id.to_be_bytes();
    match hidpp_exchange(ch, dev_idx, FEAT_ROOT, 0, &bytes) {
        HidppReply::Data(reply) => Ok((reply[4] != 0).then_some(reply[4])),
        HidppReply::Error | HidppReply::Timeout => Err(()),
    }
}

fn hidpp_device_name_and_kind(
    ch: HidppChannel,
    dev_idx: u8,
    fallback_name: &str,
) -> (String, DeviceKind) {
    let mut name = fallback_name.to_owned();
    let mut kind = classify_device_kind(&name, &[]);

    let Ok(Some(feat_idx)) = hidpp_get_feature(ch, dev_idx, FEAT_DEVICE_NAME) else {
        return (name, kind);
    };

    // Function 0: GetCount
    if let HidppReply::Data(reply) = hidpp_exchange(ch, dev_idx, feat_idx, 0, &[]) {
        let total = usize::from(reply[4]).min(64);
        if total > 0 {
            let chunk = if ch.report_id == HIDPP_LONG_ID { 16 } else { 3 };
            let mut raw_name = Vec::with_capacity(total);
            let mut offset = 0usize;
            while offset < total {
                if let HidppReply::Data(part) =
                    hidpp_exchange(ch, dev_idx, feat_idx, 1, &[offset as u8])
                {
                    let take = (total - offset).min(chunk);
                    raw_name.extend_from_slice(&part[4..4 + take]);
                    offset += take;
                } else {
                    break;
                }
            }
            let parsed = String::from_utf8_lossy(&raw_name)
                .trim_matches(|c: char| c == '\0' || c.is_whitespace())
                .to_owned();
            if !parsed.is_empty() {
                name = parsed;
            }
        }
    }

    // Function 2: GetDeviceType
    if let HidppReply::Data(reply) = hidpp_exchange(ch, dev_idx, feat_idx, 2, &[]) {
        kind = match reply[4] {
            0 | 2 => DeviceKind::Keyboard,
            3..=5 => DeviceKind::Mouse,
            8 => DeviceKind::Headphones,
            _ => classify_device_kind(&name, &[]),
        };
    } else {
        kind = classify_device_kind(&name, &[]);
    }

    (name, kind)
}

fn parse_unified_battery(params: &[u8]) -> Option<(u8, bool, Option<String>)> {
    if params.len() < 3 {
        return None;
    }
    let soc = params[0];
    let level_bits = params[1];
    let charge_state = params[2];
    let percent = if (1..=100).contains(&soc) {
        soc
    } else if charge_state == 3 || (level_bits & 0x08) != 0 {
        100
    } else if (level_bits & 0x04) != 0 {
        70
    } else if (level_bits & 0x02) != 0 {
        25
    } else if (level_bits & 0x01) != 0 {
        5
    } else {
        return None;
    };
    let charging = matches!(charge_state, 1 | 2 | 4);
    let status = match charge_state {
        1 | 2 | 4 => Some("Charging".into()),
        3 => Some("Full".into()),
        _ => None,
    };
    Some((percent, charging, status))
}

fn parse_battery_status(params: &[u8]) -> Option<(u8, bool, Option<String>)> {
    if params.len() < 3 {
        return None;
    }
    let percent = params[0];
    if percent > 100 {
        return None;
    }
    let state = params[2];
    let charging = matches!(state, 1 | 2 | 4);
    let status = match state {
        1 | 2 | 4 => Some("Charging".into()),
        3 => Some("Full".into()),
        _ => None,
    };
    Some((percent, charging, status))
}

/// Maps LiPo millivolts to 0–100% using the standard Logitech HID++ curve.
fn voltage_to_percent(mv: u16) -> u8 {
    const TABLE: &[(u16, u8)] = &[
        (4186, 100),
        (4067, 90),
        (3989, 80),
        (3922, 70),
        (3859, 60),
        (3811, 50),
        (3778, 40),
        (3751, 30),
        (3717, 20),
        (3671, 10),
        (3646, 5),
        (3500, 0),
    ];
    if mv >= TABLE[0].0 {
        return 100;
    }
    if mv <= TABLE[TABLE.len() - 1].0 {
        return 0;
    }
    for window in TABLE.windows(2) {
        let (hi_v, hi_p) = window[0];
        let (lo_v, lo_p) = window[1];
        if mv <= hi_v && mv >= lo_v {
            let span_v = u32::from(hi_v - lo_v);
            let span_p = u32::from(hi_p - lo_p);
            let offset = u32::from(mv - lo_v);
            return lo_p + ((offset * span_p + span_v / 2) / span_v) as u8;
        }
    }
    0
}

fn parse_battery_voltage(params: &[u8]) -> Option<(u8, bool, Option<String>)> {
    if params.len() < 3 {
        return None;
    }
    let mv = u16::from_be_bytes([params[0], params[1]]);
    if !(2000..=5000).contains(&mv) {
        return None;
    }
    let flags = params[2];
    let charging = (flags & 0x80) != 0;
    let percent = voltage_to_percent(mv);
    let status = charging.then(|| "Charging".into());
    Some((percent, charging, status))
}

fn hidpp_read_battery(ch: HidppChannel, dev_idx: u8) -> Option<(u8, bool, Option<String>)> {
    if !hidpp_ping(ch, dev_idx) {
        return None;
    }

    // 1. Unified Battery (0x1004) — modern Lightspeed / Bolt / PRO X Superlight / MX Master 3S
    match hidpp_get_feature(ch, dev_idx, FEAT_UNIFIED_BATTERY) {
        Ok(Some(feat)) => {
            if let HidppReply::Data(reply) = hidpp_exchange(ch, dev_idx, feat, 1, &[])
                && let Some(parsed) = parse_unified_battery(&reply[4..])
            {
                return Some(parsed);
            }
        }
        Ok(None) => {}
        Err(()) => return None,
    }

    // 2. Battery Level Status (0x1000) — older HID++ 2.0 peripherals
    match hidpp_get_feature(ch, dev_idx, FEAT_BATTERY_STATUS) {
        Ok(Some(feat)) => {
            if let HidppReply::Data(reply) = hidpp_exchange(ch, dev_idx, feat, 0, &[])
                && let Some(parsed) = parse_battery_status(&reply[4..])
            {
                return Some(parsed);
            }
        }
        Ok(None) => {}
        Err(()) => return None,
    }

    // 3. Battery Voltage (0x1001) — some G-series gaming mice
    if let Ok(Some(feat)) = hidpp_get_feature(ch, dev_idx, FEAT_BATTERY_VOLTAGE)
        && let HidppReply::Data(reply) = hidpp_exchange(ch, dev_idx, feat, 0, &[])
        && let Some(parsed) = parse_battery_voltage(&reply[4..])
    {
        return Some(parsed);
    }

    None
}

fn is_logitech_receiver_pid(pid: u16) -> bool {
    (0xC500..=0xC5FF).contains(&pid)
}

fn read_logitech_hidpp(interfaces: &[HidInterfaceInfo]) -> Vec<DeviceBattery> {
    // Prefer one long-report (0x11, len 20) HID++ interface per physical PID,
    // falling back to a short-report (0x10, len 7) interface if no long exists.
    let mut best_by_pid: HashMap<u16, (&HidInterfaceInfo, u8, usize)> = HashMap::new();
    for iface in interfaces {
        if iface.vid != LOGITECH_VID || iface.usage_page != 0xFF00 {
            continue;
        }
        let candidate = if iface.out_len == 20 && iface.in_len == 20 {
            Some((HIDPP_LONG_ID, 20usize))
        } else if iface.out_len == 7 && iface.in_len == 7 {
            Some((HIDPP_SHORT_ID, 7usize))
        } else {
            None
        };
        let Some((report_id, report_len)) = candidate else {
            continue;
        };
        best_by_pid
            .entry(iface.pid)
            .and_modify(|existing| {
                if report_id == HIDPP_LONG_ID && existing.1 != HIDPP_LONG_ID {
                    *existing = (iface, report_id, report_len);
                }
            })
            .or_insert((iface, report_id, report_len));
    }

    let mut out = Vec::new();
    for (pid, (iface, report_id, report_len)) in best_by_pid {
        let Some(handle) = open_hid_overlapped(&iface.path) else {
            continue;
        };
        let ch = HidppChannel {
            handle: handle.0,
            report_id,
            report_len,
        };
        let is_receiver = is_logitech_receiver_pid(pid);
        let slots: &[u8] = if is_receiver {
            &[1, 2, 3, 4, 5, 6]
        } else {
            &[0xFF, 1]
        };

        for &slot in slots {
            // Fast probe: ping slot then query battery features.
            let Some((percent, charging, status)) = hidpp_read_battery(ch, slot) else {
                continue;
            };
            let fallback = if iface.product.is_empty() {
                "Logitech Device"
            } else {
                &iface.product
            };
            let (name, kind) = hidpp_device_name_and_kind(ch, slot, fallback);
            out.push(DeviceBattery {
                id: format!("logi:{pid:04x}:{slot}"),
                name,
                kind,
                transport: if is_receiver {
                    DeviceTransport::Wireless
                } else {
                    DeviceTransport::Usb
                },
                percent: Some(percent),
                approximate: false,
                charging,
                wired: !is_receiver,
                status,
            });
            if !is_receiver {
                break;
            }
        }
    }
    out
}

// ---- Keychron HID (`VID 0x3434`) -----------------------------------------

fn parse_keychron_feature(buf: &[u8]) -> Option<(u8, bool)> {
    // Keychron Link feature report 0x51 / 0x52:
    // byte 0 = report id, byte 1 = percent (1..=100), byte 4 = charging (0/1).
    if buf.len() < 5 {
        return None;
    }
    let percent = buf[1];
    if !(1..=100).contains(&percent) {
        return None;
    }
    let charging = buf[4] == 1;
    Some((percent, charging))
}

fn parse_keychron_rawhid_a4(buf: &[u8]) -> Option<(u8, bool)> {
    // Community QMK `KC_GET_BATTERY` (0xA4) response on 0xFF60:0x0061:
    // [report_id(0x00), 0xA4, percent(1..=100), mv_lo, mv_hi, charging_state, ...]
    let payload = if buf.first() == Some(&0x00) {
        &buf[1..]
    } else {
        buf
    };
    if payload.len() < 5 || payload[0] != 0xA4 {
        return None;
    }
    let percent = payload[1];
    if !(1..=100).contains(&percent) {
        return None;
    }
    let charging = payload[4] == 1;
    Some((percent, charging))
}

fn read_keychron_hid(interfaces: &[HidInterfaceInfo]) -> Vec<DeviceBattery> {
    let mut out = Vec::new();
    let mut found_pids = std::collections::HashSet::new();

    for iface in interfaces {
        if iface.vid != KEYCHRON_VID || found_pids.contains(&iface.pid) {
            continue;
        }
        let is_link_dongle = iface.pid == 0xD030;
        let transport = if is_link_dongle {
            DeviceTransport::Wireless
        } else {
            DeviceTransport::Usb
        };
        let fallback_name = if !iface.product.is_empty() {
            iface.product.clone()
        } else if is_link_dongle {
            "Keychron Wireless".to_owned()
        } else {
            "Keychron Keyboard".to_owned()
        };

        // 1. Safe read-only Feature Report probe (0x52, then 0x51) for Keychron Link mice/devices.
        if iface.feat_len >= 5
            && let Some(handle) = open_hid_overlapped(&iface.path)
        {
            for report_id in [0x52u8, 0x51u8] {
                let mut buf = vec![0u8; iface.feat_len];
                buf[0] = report_id;
                if unsafe {
                    HidD_GetFeature(handle.0, buf.as_mut_ptr().cast::<c_void>(), buf.len() as u32)
                } && let Some((percent, charging)) = parse_keychron_feature(&buf)
                {
                    let kind = classify_device_kind(&fallback_name, &[]);
                    out.push(DeviceBattery {
                        id: format!("keychron:{:04x}", iface.pid),
                        name: fallback_name.clone(),
                        kind: if kind == DeviceKind::Other {
                            DeviceKind::Keyboard
                        } else {
                            kind
                        },
                        transport,
                        percent: Some(percent),
                        approximate: false,
                        charging,
                        wired: !is_link_dongle,
                        status: charging.then(|| "Charging".into()),
                    });
                    found_pids.insert(iface.pid);
                    break;
                }
            }
        }

        // 2. QMK Raw HID (0xFF60:0x0061) optional `0xA4` battery query (non-destructive; stock VIA replies 0xFF).
        if !found_pids.contains(&iface.pid)
            && iface.usage_page == 0xFF60
            && iface.usage == 0x0061
            && iface.out_len >= 32
            && iface.in_len >= 32
            && let Some(handle) = open_hid_overlapped(&iface.path)
        {
            let mut req = vec![0u8; iface.out_len];
            // Byte 0 is Report ID (0x00 when unnumbered 33-byte buffer, else command byte).
            if iface.out_len == 33 {
                req[0] = 0x00;
                req[1] = 0xA4;
            } else {
                req[0] = 0xA4;
            }
            if hid_write_timeout(handle.0, &req, 80) {
                let mut resp = vec![0u8; iface.in_len];
                if let Some(n) = hid_read_timeout(handle.0, &mut resp, 80)
                    && let Some((percent, charging)) = parse_keychron_rawhid_a4(&resp[..n])
                {
                    let kind = classify_device_kind(&fallback_name, &[]);
                    out.push(DeviceBattery {
                        id: format!("keychron:{:04x}", iface.pid),
                        name: fallback_name,
                        kind: if kind == DeviceKind::Other {
                            DeviceKind::Keyboard
                        } else {
                            kind
                        },
                        transport,
                        percent: Some(percent),
                        approximate: false,
                        charging,
                        wired: !is_link_dongle,
                        status: charging.then(|| "Charging".into()),
                    });
                    found_pids.insert(iface.pid);
                }
            }
        }
    }
    out
}

// ---- Standard HID Battery Strength (UsagePage 0x0006/0x0020 & 0x0085/0x0066) ----

fn read_standard_hid_battery(interfaces: &[HidInterfaceInfo]) -> Vec<DeviceBattery> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for iface in interfaces {
        if iface.feat_len < 2 || iface.vid == LOGITECH_VID {
            continue;
        }
        let key = (iface.vid, iface.pid);
        if seen.contains(&key) {
            continue;
        }
        let wide = HSTRING::from(&iface.path);
        let Ok(raw) = (unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                OPEN_EXISTING,
                Default::default(),
                None,
            )
        }) else {
            continue;
        };
        if raw == INVALID_HANDLE_VALUE {
            continue;
        }
        let handle = OwnedHandle(raw);

        let mut preparsed = PHIDP_PREPARSED_DATA::default();
        if unsafe { !HidD_GetPreparsedData(handle.0, &mut preparsed) } {
            continue;
        }

        let mut caps = HIDP_CAPS::default();
        let got_caps = unsafe { HidP_GetCaps(preparsed, &mut caps) }.is_ok();
        let feat_val_count = usize::from(caps.NumberFeatureValueCaps);
        let mut battery_reading: Option<u8> = None;

        if got_caps && feat_val_count > 0 {
            let mut val_caps = vec![HIDP_VALUE_CAPS::default(); feat_val_count];
            let mut len = caps.NumberFeatureValueCaps;
            if unsafe {
                HidP_GetValueCaps(HidP_Feature, val_caps.as_mut_ptr(), &mut len, preparsed)
            }
            .is_ok()
            {
                for cap in &val_caps[..usize::from(len)] {
                    let usage = unsafe { cap.Anonymous.NotRange.Usage };
                    let is_battery = (cap.UsagePage == 0x0006 && usage == 0x0020)
                        || (cap.UsagePage == 0x0085 && usage == 0x0066);
                    if !is_battery {
                        continue;
                    }
                    let mut report = vec![0u8; iface.feat_len];
                    report[0] = cap.ReportID;
                    if unsafe {
                        HidD_GetFeature(
                            handle.0,
                            report.as_mut_ptr().cast::<c_void>(),
                            report.len() as u32,
                        )
                    } {
                        let mut value = 0u32;
                        if unsafe {
                            HidP_GetUsageValue(
                                HidP_Feature,
                                cap.UsagePage,
                                Some(0),
                                usage,
                                &mut value,
                                preparsed,
                                &report,
                            )
                        }
                        .is_ok()
                        {
                            let max = if cap.LogicalMax > 0 {
                                cap.LogicalMax as u32
                            } else {
                                100
                            };
                            let pct = if max == 100 {
                                value.min(100) as u8
                            } else {
                                ((value.min(max) * 100 + max / 2) / max).min(100) as u8
                            };
                            battery_reading = Some(pct);
                            break;
                        }
                    }
                }
            }
        }
        let _ = unsafe { HidD_FreePreparsedData(preparsed) };

        if let Some(percent) = battery_reading {
            let name = if iface.product.is_empty() {
                "Wireless Device".to_owned()
            } else {
                iface.product.clone()
            };
            let kind = classify_device_kind(&name, &[]);
            out.push(DeviceBattery {
                id: format!("hid:{:04x}:{:04x}", iface.vid, iface.pid),
                name,
                kind,
                transport: DeviceTransport::Wireless,
                percent: Some(percent),
                approximate: false,
                charging: false,
                wired: false,
                status: None,
            });
            seen.insert(key);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_logitech_unified_battery_percentage_and_charging() {
        assert_eq!(
            parse_unified_battery(&[84, 0x04, 0x00, 0x00]),
            Some((84, false, None))
        );
        assert_eq!(
            parse_unified_battery(&[42, 0x04, 0x01, 0x01]),
            Some((42, true, Some("Charging".into())))
        );
        // Discrete fallback when SoC byte is 0.
        assert_eq!(
            parse_unified_battery(&[0, 0x02, 0x00, 0x00]),
            Some((25, false, None))
        );
        assert_eq!(
            parse_unified_battery(&[0, 0x00, 0x03, 0x01]),
            Some((100, false, Some("Full".into())))
        );
    }

    #[test]
    fn maps_logitech_lipo_voltage_curve_monotonically() {
        assert_eq!(voltage_to_percent(4250), 100);
        assert_eq!(voltage_to_percent(4186), 100);
        assert_eq!(voltage_to_percent(3811), 50);
        assert_eq!(voltage_to_percent(3717), 20);
        assert_eq!(voltage_to_percent(3500), 0);
        assert_eq!(voltage_to_percent(3200), 0);
        assert_eq!(
            parse_battery_voltage(&[0x0E, 0xE3, 0x80]), // 3811 mV, charging bit set
            Some((50, true, Some("Charging".into())))
        );
    }

    #[test]
    fn parses_keychron_feature_and_rawhid_packets() {
        assert_eq!(parse_keychron_feature(&[0x52, 76, 0x01, 0x00, 0x00]), Some((76, false)));
        assert_eq!(parse_keychron_feature(&[0x52, 88, 0x01, 0x00, 0x01]), Some((88, true)));
        assert_eq!(parse_keychron_feature(&[0x52, 0, 0x00, 0x00, 0x00]), None);
        assert_eq!(
            parse_keychron_rawhid_a4(&[0x00, 0xA4, 63, 0xD4, 0x0E, 0x01]),
            Some((63, true))
        );
        // Stock VIA unhandled response (0xFF) is ignored.
        assert_eq!(parse_keychron_rawhid_a4(&[0x00, 0xFF, 50, 0, 0, 0]), None);
    }

    #[test]
    fn cleans_bluetooth_names_and_classifies_device_kinds() {
        assert_eq!(clean_bluetooth_name("Galaxy Buds2 Pro Hands-Free AG Audio"), "Galaxy Buds2 Pro");
        assert_eq!(clean_bluetooth_name("Headphones (WH-1000XM4)"), "WH-1000XM4");
        assert_eq!(classify_device_kind("Galaxy Buds2 Pro", &[]), DeviceKind::Earbuds);
        assert_eq!(classify_device_kind("WH-1000XM4", &[]), DeviceKind::Headphones);
        assert_eq!(classify_device_kind("Keychron Q1 Max", &[]), DeviceKind::Keyboard);
        assert_eq!(classify_device_kind("PRO X 2", &[MOUSE_CLASS.into()]), DeviceKind::Mouse);
        assert_eq!(classify_device_kind("Xbox Wireless Controller", &[]), DeviceKind::Gamepad);
    }

    #[test]
    fn maps_xinput_battery_levels_and_wired_state() {
        let med = map_xinput_battery(0, BATTERY_TYPE_ALKALINE.0, BATTERY_LEVEL_MEDIUM.0).unwrap();
        assert_eq!(med.percent, Some(65));
        assert!(med.approximate);
        assert_eq!(med.status.as_deref(), Some("Medium"));

        let wired = map_xinput_battery(0, BATTERY_TYPE_WIRED.0, 0).unwrap();
        assert_eq!(wired.percent, None);
        assert!(wired.wired);
        assert_eq!(wired.status.as_deref(), Some("Wired"));
    }

    #[test]
    #[ignore = "reads live connected hardware on this PC"]
    fn live_reads_connected_device_batteries() {
        let devices = crate::devices::merge_readings(read_device_batteries());
        for d in &devices {
            eprintln!(
                "kind={:?} transport={:?} percent={:?} approx={} charging={} wired={} status={:?}",
                d.kind, d.transport, d.percent, d.approximate, d.charging, d.wired, d.status
            );
        }
    }
}
