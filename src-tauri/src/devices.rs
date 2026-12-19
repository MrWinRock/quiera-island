//! Connected device batteries: Bluetooth (Classic & BLE), Logitech HID++ 2.0
//! (Lightspeed, Bolt, Unifying, USB), Xbox controllers (XInput & BLE), Keychron
//! HID, generic HID battery devices, and laptop system battery.
//!
//! A background watcher refreshes every 15 seconds, emits `devices://changed`
//! when readings change, and announces newly connected wireless peripherals or
//! low batteries via `peeks`. Device names are shown on the island, never logged.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::peeks::{BluetoothKind, SystemPeek, battery_low};
use crate::platform;

pub const CHANGED_EVENT: &str = "devices://changed";
const POLL_EVERY: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceKind {
    Laptop,
    Mouse,
    Keyboard,
    Gamepad,
    Earbuds,
    Headphones,
    Speaker,
    Other,
}

impl DeviceKind {
    fn sort_rank(self) -> u8 {
        match self {
            Self::Laptop => 0,
            Self::Mouse => 1,
            Self::Keyboard => 2,
            Self::Gamepad => 3,
            Self::Earbuds => 4,
            Self::Headphones => 5,
            Self::Speaker => 6,
            Self::Other => 7,
        }
    }

    pub fn is_audio(self) -> bool {
        matches!(self, Self::Earbuds | Self::Headphones | Self::Speaker)
    }

    pub fn to_peek_kind(self) -> BluetoothKind {
        match self {
            Self::Keyboard => BluetoothKind::Keyboard,
            Self::Mouse => BluetoothKind::Mouse,
            Self::Gamepad => BluetoothKind::Gamepad,
            Self::Headphones => BluetoothKind::Headphones,
            Self::Earbuds => BluetoothKind::Earbuds,
            Self::Laptop | Self::Speaker | Self::Other => BluetoothKind::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceTransport {
    Bluetooth,
    Wireless,
    Usb,
    System,
}

/// Mirrors `DeviceBattery` in `src/ipc/devices.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBattery {
    pub id: String,
    pub name: String,
    pub kind: DeviceKind,
    pub transport: DeviceTransport,
    /// Battery percentage (0–100), or None when wired with no battery level.
    pub percent: Option<u8>,
    /// True when the level is coarse/approximate (e.g. XInput 4-step level).
    pub approximate: bool,
    pub charging: bool,
    pub wired: bool,
    /// Optional status hint ("Wired", "Charging", "Full", "Low", etc.).
    pub status: Option<String>,
}

static SNAPSHOT: LazyLock<RwLock<Vec<DeviceBattery>>> = LazyLock::new(RwLock::default);
static REFRESH_LOCK: LazyLock<Mutex<()>> = LazyLock::new(Mutex::default);

/// Normalized token for cross-provider deduplication (e.g. BLE + XInput or USB + receiver).
fn normalized_name(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// Merges and deduplicates readings collected from all providers, preferring
/// exact percentage readings over coarse/approximate ones and richer names.
pub fn merge_readings(raw: Vec<DeviceBattery>) -> Vec<DeviceBattery> {
    let mut merged: Vec<DeviceBattery> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();

    // Exact readings first so they win over coarse XInput or duplicate transports.
    let mut ordered = raw;
    ordered.sort_by_key(|d| {
        (
            d.approximate,
            d.percent.is_none(),
            match d.transport {
                DeviceTransport::System => 0,
                DeviceTransport::Wireless => 1,
                DeviceTransport::Bluetooth => 2,
                DeviceTransport::Usb => 3,
            },
        )
    });

    for mut device in ordered {
        if let Some(p) = device.percent.as_mut() {
            *p = (*p).min(100);
        }
        device.name = device.name.trim().to_owned();
        if device.name.is_empty() {
            continue;
        }
        if !seen_ids.insert(device.id.clone()) {
            continue;
        }

        // Deduplicate XInput coarse gamepad against a connected Bluetooth Xbox gamepad
        // that already reports an exact 0–100% battery reading.
        if device.kind == DeviceKind::Gamepad && device.id.starts_with("xinput:") {
            let has_exact_bt_gamepad = merged.iter().any(|existing| {
                existing.kind == DeviceKind::Gamepad
                    && existing.transport == DeviceTransport::Bluetooth
                    && existing.percent.is_some()
                    && !existing.approximate
            });
            if has_exact_bt_gamepad {
                continue;
            }
        }

        // Deduplicate same peripheral appearing on two transports (e.g. Logitech USB + Lightspeed).
        let norm = normalized_name(&device.name);
        if !norm.is_empty()
            && let Some(existing) = merged.iter_mut().find(|existing| {
                existing.kind == device.kind && normalized_name(&existing.name) == norm
            })
        {
            if existing.percent.is_none() && device.percent.is_some() {
                existing.percent = device.percent;
                existing.approximate = device.approximate;
            }
            existing.charging |= device.charging;
            existing.wired |= device.wired;
            continue;
        }

        merged.push(device);
    }

    merged.sort_by(|a, b| {
        a.kind
            .sort_rank()
            .cmp(&b.kind.sort_rank())
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
    merged
}

struct KnownDevice {
    connected: bool,
    percent: Option<u8>,
    low_announced: bool,
    last_seen: Instant,
}

#[derive(Default)]
struct WatchTracker {
    initialized: bool,
    known: HashMap<String, KnownDevice>,
}

impl WatchTracker {
    /// Updates tracker state from the latest snapshot and returns any peeks to announce.
    fn update(&mut self, devices: &[DeviceBattery], now: Instant) -> Vec<SystemPeek> {
        let mut peeks = Vec::new();
        let present: HashSet<&str> = devices.iter().map(|d| d.id.as_str()).collect();

        for (id, entry) in self.known.iter_mut() {
            if !present.contains(id.as_str()) {
                entry.connected = false;
                entry.low_announced = false;
            }
        }

        for device in devices {
            // Laptop system battery is already handled by WM_POWERBROADCAST power peeks.
            if device.transport == DeviceTransport::System {
                continue;
            }
            let entry = self
                .known
                .entry(device.id.clone())
                .or_insert_with(|| KnownDevice {
                    connected: !self.initialized,
                    percent: device.percent,
                    low_announced: device.percent.is_some_and(battery_low),
                    last_seen: now,
                });

            let newly_connected = self.initialized && !entry.connected;
            if let Some(level) = device.percent {
                let low = !device.charging && !device.wired && battery_low(level);
                if newly_connected {
                    // Audio devices already trigger the AudioDevice peek with their battery.
                    if !device.kind.is_audio() {
                        peeks.push(SystemPeek::Bluetooth {
                            name: device.name.clone(),
                            device: device.kind.to_peek_kind(),
                            battery: level,
                            low,
                        });
                        if low {
                            entry.low_announced = true;
                        }
                    }
                } else if self.initialized && low && !entry.low_announced {
                    entry.low_announced = true;
                    peeks.push(SystemPeek::Bluetooth {
                        name: device.name.clone(),
                        device: device.kind.to_peek_kind(),
                        battery: level,
                        low: true,
                    });
                } else if !low {
                    entry.low_announced = false;
                }
                entry.percent = Some(level);
            }

            entry.connected = true;
            entry.last_seen = now;
        }

        // Forget long-disconnected entries so the map stays tiny.
        self.known
            .retain(|_, v| v.connected || now.saturating_duration_since(v.last_seen) < Duration::from_secs(3600));
        self.initialized = true;
        peeks
    }
}

static TRACKER: LazyLock<Mutex<WatchTracker>> = LazyLock::new(Mutex::default);

/// Polls all platform providers, updates the cached snapshot, and emits events/peeks.
fn poll_once(app: &AppHandle) -> Vec<DeviceBattery> {
    let _guard = REFRESH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let next = merge_readings(platform::read_device_batteries());
    let changed = {
        let mut current = SNAPSHOT.write().unwrap_or_else(|e| e.into_inner());
        if *current != next {
            *current = next.clone();
            true
        } else {
            false
        }
    };
    if changed && let Err(e) = app.emit(CHANGED_EVENT, &next) {
        log::warn!("could not emit device batteries: {e}");
    }
    let peeks = TRACKER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .update(&next, Instant::now());
    for peek in peeks {
        crate::peeks::announce(app, peek);
    }
    next
}

pub fn start(app: &AppHandle) {
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("quiera-devices".into())
        .spawn(move || {
            platform::lower_thread_priority();
            loop {
                poll_once(&app);
                std::thread::sleep(POLL_EVERY);
            }
        });
    if let Err(e) = spawned {
        log::error!("could not start the device battery watch: {e}");
    }
}

/// Returns the latest cached device battery readings immediately.
#[tauri::command]
pub fn devices_list() -> Vec<DeviceBattery> {
    SNAPSHOT.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Refreshes all connected device batteries off the UI thread.
#[tauri::command]
pub async fn devices_refresh(app: AppHandle) -> Vec<DeviceBattery> {
    tauri::async_runtime::spawn_blocking(move || poll_once(&app))
        .await
        .unwrap_or_else(|_| devices_list())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dev(
        id: &str,
        name: &str,
        kind: DeviceKind,
        transport: DeviceTransport,
        percent: Option<u8>,
    ) -> DeviceBattery {
        DeviceBattery {
            id: id.into(),
            name: name.into(),
            kind,
            transport,
            percent,
            approximate: false,
            charging: false,
            wired: false,
            status: None,
        }
    }

    #[test]
    fn merges_and_orders_devices_by_category_and_deduplicates_xinput_against_ble() {
        let mut xinput = dev(
            "xinput:0",
            "Xbox Controller",
            DeviceKind::Gamepad,
            DeviceTransport::Wireless,
            Some(65),
        );
        xinput.approximate = true;
        let ble_xbox = dev(
            "bt:xbox",
            "Xbox Wireless Controller",
            DeviceKind::Gamepad,
            DeviceTransport::Bluetooth,
            Some(78),
        );
        let mouse = dev(
            "logi:1",
            "PRO X 2",
            DeviceKind::Mouse,
            DeviceTransport::Wireless,
            Some(92),
        );
        let buds = dev(
            "bt:buds",
            "Galaxy Buds",
            DeviceKind::Earbuds,
            DeviceTransport::Bluetooth,
            Some(105), // clamped to 100
        );
        let kb = dev(
            "bt:keychron",
            "Keychron Q1 Max",
            DeviceKind::Keyboard,
            DeviceTransport::Bluetooth,
            Some(64),
        );

        let merged = merge_readings(vec![xinput, buds, kb, mouse, ble_xbox]);
        let names: Vec<_> = merged.iter().map(|d| (d.name.as_str(), d.percent)).collect();
        assert_eq!(
            names,
            vec![
                ("PRO X 2", Some(92)),
                ("Keychron Q1 Max", Some(64)),
                ("Xbox Wireless Controller", Some(78)),
                ("Galaxy Buds", Some(100)),
            ]
        );
    }

    #[test]
    fn keeps_xinput_controller_when_not_paired_over_bluetooth() {
        let mut xinput = dev(
            "xinput:0",
            "Xbox Controller",
            DeviceKind::Gamepad,
            DeviceTransport::Wireless,
            Some(65),
        );
        xinput.approximate = true;
        let merged = merge_readings(vec![xinput]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].percent, Some(65));
        assert!(merged[0].approximate);
    }

    #[test]
    fn tracker_stays_quiet_at_start_and_announces_connect_and_low_battery() {
        let mut tracker = WatchTracker::default();
        let t0 = Instant::now();
        let mouse = dev(
            "logi:1",
            "PRO X 2",
            DeviceKind::Mouse,
            DeviceTransport::Wireless,
            Some(50),
        );
        let buds = dev(
            "bt:buds",
            "Galaxy Buds",
            DeviceKind::Earbuds,
            DeviceTransport::Bluetooth,
            Some(40),
        );
        // Initial scan: already connected devices are not announced.
        assert!(tracker.update(std::slice::from_ref(&mouse), t0).is_empty());

        // New audio device connects: audio peek handles connect, not bluetooth peek.
        assert!(tracker.update(&[mouse.clone(), buds.clone()], t0 + Duration::from_secs(15)).is_empty());

        // New keyboard connects: announced once.
        let kb = dev(
            "bt:kb",
            "Keychron",
            DeviceKind::Keyboard,
            DeviceTransport::Bluetooth,
            Some(80),
        );
        let peeks = tracker.update(&[mouse.clone(), buds.clone(), kb.clone()], t0 + Duration::from_secs(30));
        assert_eq!(peeks.len(), 1);
        assert!(matches!(
            &peeks[0],
            SystemPeek::Bluetooth { name, device: BluetoothKind::Keyboard, battery: 80, low: false } if name == "Keychron"
        ));

        // Earbuds drop to 10%: announced once as low battery.
        let mut low_buds = buds.clone();
        low_buds.percent = Some(10);
        let peeks = tracker.update(&[mouse.clone(), low_buds.clone(), kb.clone()], t0 + Duration::from_secs(45));
        assert_eq!(peeks.len(), 1);
        assert!(matches!(
            &peeks[0],
            SystemPeek::Bluetooth { name, device: BluetoothKind::Earbuds, battery: 10, low: true } if name == "Galaxy Buds"
        ));

        // Still 10% next cycle: not spammed.
        assert!(tracker.update(&[mouse, low_buds, kb], t0 + Duration::from_secs(60)).is_empty());
    }
}
