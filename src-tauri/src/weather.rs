//! Live weather via Open-Meteo (keyless) with automatic IP geolocation or
//! user-selected city. Refreshes every 30 minutes, when settings change,
//! and on demand. Coordinates and city names are never logged.

use std::sync::{LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::settings::{self, TemperatureUnit};

pub const UPDATED_EVENT: &str = "weather://updated";
const REFRESH_EVERY: Duration = Duration::from_secs(30 * 60);
const TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HourlyPoint {
    pub time: String,
    pub temp_c: f64,
    pub code: u8,
    pub is_day: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyPoint {
    pub date: String,
    pub min_c: f64,
    pub max_c: f64,
    pub code: u8,
    pub precip_prob: Option<u8>,
}

/// Mirrors `WeatherSnapshot` in `src/ipc/weather.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherSnapshot {
    pub location: String,
    pub unit: TemperatureUnit,
    pub temp_c: f64,
    pub feels_like_c: f64,
    pub high_c: f64,
    pub low_c: f64,
    pub humidity: u8,
    pub wind_kph: f64,
    pub code: u8,
    pub is_day: bool,
    pub hourly: Vec<HourlyPoint>,
    pub daily: Vec<DailyPoint>,
    pub updated_at: i64,
}

/// Mirrors `CityHit` in `src/ipc/weather.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CityHit {
    pub name: String,
    pub region: String,
    pub country: String,
    pub latitude: f64,
    pub longitude: f64,
}

struct CachedGeo {
    at: Instant,
    name: String,
    lat: f64,
    lon: f64,
}

static SNAPSHOT: LazyLock<RwLock<Option<WeatherSnapshot>>> = LazyLock::new(RwLock::default);
static REFRESH_LOCK: LazyLock<Mutex<()>> = LazyLock::new(Mutex::default);
static LAST_AUTO_GEO: LazyLock<Mutex<Option<CachedGeo>>> = LazyLock::new(Mutex::default);

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(TIMEOUT))
        .build()
        .new_agent()
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[derive(Deserialize)]
struct GeoJsResp {
    city: Option<String>,
    region: Option<String>,
    country: Option<String>,
    latitude: Option<String>,
    longitude: Option<String>,
}

fn auto_locate(http: &ureq::Agent) -> Result<(String, f64, f64), String> {
    {
        let cache = LAST_AUTO_GEO.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(geo) = cache.as_ref()
            && geo.at.elapsed() < Duration::from_secs(6 * 3600)
        {
            return Ok((geo.name.clone(), geo.lat, geo.lon));
        }
    }
    let resp: GeoJsResp = http
        .get("https://get.geojs.io/v1/ip/geo.json")
        .call()
        .map_err(|e| format!("location lookup failed: {e}"))?
        .body_mut()
        .read_json()
        .map_err(|e| format!("location parse failed: {e}"))?;
    let lat: f64 = resp
        .latitude
        .as_deref()
        .and_then(|s| s.parse().ok())
        .ok_or("missing latitude")?;
    let lon: f64 = resp
        .longitude
        .as_deref()
        .and_then(|s| s.parse().ok())
        .ok_or("missing longitude")?;
    let name = resp
        .city
        .filter(|s| !s.trim().is_empty())
        .or(resp.region.filter(|s| !s.trim().is_empty()))
        .or(resp.country.filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "Local weather".into());
    *LAST_AUTO_GEO.lock().unwrap_or_else(|e| e.into_inner()) = Some(CachedGeo {
        at: Instant::now(),
        name: name.clone(),
        lat,
        lon,
    });
    Ok((name, lat, lon))
}

#[derive(Deserialize)]
struct OpenMeteoCurrent {
    time: String,
    temperature_2m: f64,
    apparent_temperature: f64,
    relative_humidity_2m: f64,
    wind_speed_10m: f64,
    weather_code: u8,
    is_day: u8,
}

#[derive(Deserialize)]
struct OpenMeteoHourly {
    time: Vec<String>,
    temperature_2m: Vec<f64>,
    weather_code: Vec<u8>,
    is_day: Vec<u8>,
}

#[derive(Deserialize)]
struct OpenMeteoDaily {
    time: Vec<String>,
    temperature_2m_max: Vec<f64>,
    temperature_2m_min: Vec<f64>,
    weather_code: Vec<u8>,
    precipitation_probability_max: Option<Vec<Option<u8>>>,
}

#[derive(Deserialize)]
struct OpenMeteoResp {
    current: OpenMeteoCurrent,
    hourly: OpenMeteoHourly,
    daily: OpenMeteoDaily,
}

fn parse_open_meteo(
    resp: OpenMeteoResp,
    location: String,
    unit: TemperatureUnit,
    updated_at: i64,
) -> WeatherSnapshot {
    // Pick the next 6 hourly readings at or after the current local hour.
    let current_hour = resp.current.time.get(..13).unwrap_or(&resp.current.time);
    let start_idx = resp
        .hourly
        .time
        .iter()
        .position(|t| t.get(..13).unwrap_or(t) >= current_hour)
        .unwrap_or(0);
    let hourly: Vec<HourlyPoint> = resp
        .hourly
        .time
        .iter()
        .enumerate()
        .skip(start_idx)
        .take(6)
        .filter_map(|(i, t)| {
            Some(HourlyPoint {
                time: t.get(11..16).unwrap_or(t).to_owned(),
                temp_c: *resp.hourly.temperature_2m.get(i)?,
                code: *resp.hourly.weather_code.get(i)?,
                is_day: resp.hourly.is_day.get(i).copied().unwrap_or(1) != 0,
            })
        })
        .collect();

    let daily: Vec<DailyPoint> = resp
        .daily
        .time
        .iter()
        .enumerate()
        .take(5)
        .filter_map(|(i, date)| {
            Some(DailyPoint {
                date: date.clone(),
                min_c: *resp.daily.temperature_2m_min.get(i)?,
                max_c: *resp.daily.temperature_2m_max.get(i)?,
                code: *resp.daily.weather_code.get(i)?,
                precip_prob: resp
                    .daily
                    .precipitation_probability_max
                    .as_ref()
                    .and_then(|v| v.get(i))
                    .copied()
                    .flatten(),
            })
        })
        .collect();

    let high_c = daily
        .first()
        .map(|d| d.max_c)
        .unwrap_or(resp.current.temperature_2m);
    let low_c = daily
        .first()
        .map(|d| d.min_c)
        .unwrap_or(resp.current.temperature_2m);

    WeatherSnapshot {
        location,
        unit,
        temp_c: resp.current.temperature_2m,
        feels_like_c: resp.current.apparent_temperature,
        high_c,
        low_c,
        humidity: resp.current.relative_humidity_2m.round().clamp(0.0, 100.0) as u8,
        wind_kph: resp.current.wind_speed_10m,
        code: resp.current.weather_code,
        is_day: resp.current.is_day != 0,
        hourly,
        daily,
        updated_at,
    }
}

fn fetch_weather() -> Result<WeatherSnapshot, String> {
    let cfg = settings::get().weather;
    let http = agent();
    let (location, lat, lon) = match (cfg.latitude, cfg.longitude) {
        (Some(lat), Some(lon)) if !cfg.location.trim().is_empty() => (cfg.location.trim().to_owned(), lat, lon),
        _ => auto_locate(&http)?,
    };
    let url = format!(
        "https://api.open-meteo.com/v1/forecast?latitude={lat:.4}&longitude={lon:.4}&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code,is_day&hourly=temperature_2m,weather_code,is_day&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=5"
    );
    let resp: OpenMeteoResp = http
        .get(&url)
        .call()
        .map_err(|e| format!("weather request failed: {e}"))?
        .body_mut()
        .read_json()
        .map_err(|e| format!("weather parse failed: {e}"))?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    Ok(parse_open_meteo(resp, location, cfg.unit, now_ms))
}

#[derive(Deserialize)]
struct GeoSearchResp {
    results: Option<Vec<GeoSearchItem>>,
}

#[derive(Deserialize)]
struct GeoSearchItem {
    name: String,
    admin1: Option<String>,
    country: Option<String>,
    latitude: f64,
    longitude: f64,
}

fn search_cities_blocking(query: &str) -> Result<Vec<CityHit>, String> {
    let trimmed = query.trim();
    if trimmed.len() < 2 {
        return Ok(Vec::new());
    }
    let url = format!(
        "https://geocoding-api.open-meteo.com/v1/search?name={}&count=6&language=en&format=json",
        percent_encode(trimmed)
    );
    let resp: GeoSearchResp = agent()
        .get(&url)
        .call()
        .map_err(|e| format!("city search failed: {e}"))?
        .body_mut()
        .read_json()
        .map_err(|e| format!("city search parse failed: {e}"))?;
    Ok(resp
        .results
        .unwrap_or_default()
        .into_iter()
        .map(|item| CityHit {
            name: item.name,
            region: item.admin1.unwrap_or_default(),
            country: item.country.unwrap_or_default(),
            latitude: item.latitude,
            longitude: item.longitude,
        })
        .collect())
}

fn poll_once(app: &AppHandle) -> Result<WeatherSnapshot, String> {
    let _guard = REFRESH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let snap = fetch_weather()?;
    *SNAPSHOT.write().unwrap_or_else(|e| e.into_inner()) = Some(snap.clone());
    let _ = app.emit(UPDATED_EVENT, &snap);
    Ok(snap)
}

pub fn settings_changed(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        // Fast path: if only unit changed and we have a snapshot, update unit immediately.
        let unit = settings::get().weather.unit;
        {
            let mut guard = SNAPSHOT.write().unwrap_or_else(|e| e.into_inner());
            if let Some(snap) = guard.as_mut()
                && snap.unit != unit
            {
                snap.unit = unit;
                let _ = app.emit(UPDATED_EVENT, snap.clone());
            }
        }
        let _ = poll_once(&app);
    });
}

pub fn start(app: &AppHandle) {
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("quiera-weather".into())
        .spawn(move || {
            crate::platform::lower_thread_priority();
            loop {
                let _ = poll_once(&app);
                std::thread::sleep(REFRESH_EVERY);
            }
        });
    if let Err(e) = spawned {
        log::error!("could not start weather watcher: {e}");
    }
}

#[tauri::command]
pub fn weather_get() -> Option<WeatherSnapshot> {
    SNAPSHOT.read().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
pub async fn weather_refresh(app: AppHandle) -> Result<WeatherSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || poll_once(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn weather_search_city(query: String) -> Result<Vec<CityHit>, String> {
    tauri::async_runtime::spawn_blocking(move || search_cities_blocking(&query))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_city_search_queries() {
        assert_eq!(percent_encode("Ho Chi Minh"), "Ho%20Chi%20Minh");
        assert_eq!(percent_encode("São Paulo"), "S%C3%A3o%20Paulo");
    }

    #[test]
    fn parses_open_meteo_response_and_slices_upcoming_hours() {
        let raw: OpenMeteoResp = serde_json::from_value(serde_json::json!({
            "current": {
                "time": "2026-12-20T09:15",
                "temperature_2m": 28.4,
                "apparent_temperature": 31.0,
                "relative_humidity_2m": 74.2,
                "wind_speed_10m": 11.5,
                "weather_code": 2,
                "is_day": 1
            },
            "hourly": {
                "time": [
                    "2026-12-20T08:00",
                    "2026-12-20T09:00",
                    "2026-12-20T10:00",
                    "2026-12-20T11:00"
                ],
                "temperature_2m": [27.0, 28.4, 29.6, 30.8],
                "weather_code": [1, 2, 2, 3],
                "is_day": [1, 1, 1, 1]
            },
            "daily": {
                "time": ["2026-12-20", "2026-12-21"],
                "temperature_2m_max": [33.0, 32.0],
                "temperature_2m_min": [24.0, 23.5],
                "weather_code": [2, 61],
                "precipitation_probability_max": [20, 75]
            }
        }))
        .unwrap();
        let snap = parse_open_meteo(raw, "Bangkok".into(), TemperatureUnit::Celsius, 1234);
        assert_eq!(snap.location, "Bangkok");
        assert_eq!(snap.humidity, 74);
        assert_eq!(snap.high_c, 33.0);
        assert_eq!(snap.low_c, 24.0);
        assert_eq!(snap.hourly.len(), 3);
        assert_eq!(snap.hourly[0].time, "09:00");
        assert_eq!(snap.daily[1].precip_prob, Some(75));
    }
}
