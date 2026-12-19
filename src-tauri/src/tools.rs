//! Quick utilities backend:
//! - Instant text translation (Google Translate keyless gtx endpoint with MyMemory fallback)
//! - Live currency exchange rates (open.er-api.com, cached 6 hours)
//!
//! Translated text is never logged.

use std::collections::HashMap;
use std::sync::{LazyLock, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

const TIMEOUT: Duration = Duration::from_secs(10);
const RATES_TTL: Duration = Duration::from_secs(6 * 3600);

/// Mirrors `TranslateResult` in `src/ipc/tools.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateResult {
    pub translated: String,
    pub detected_lang: Option<String>,
    pub target_lang: String,
}

/// Mirrors `CurrencyRates` in `src/ipc/tools.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrencyRates {
    pub base: String,
    pub updated_at: i64,
    pub rates: HashMap<String, f64>,
}

struct CachedRates {
    fetched: Instant,
    data: CurrencyRates,
}

static RATES_CACHE: LazyLock<RwLock<Option<CachedRates>>> = LazyLock::new(RwLock::default);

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

fn sanitize_lang(code: &str, fallback: &str) -> String {
    let clean: String = code
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(10)
        .collect();
    if clean.is_empty() {
        fallback.to_owned()
    } else {
        clean
    }
}

fn parse_google_gtx(json: &serde_json::Value, target_lang: String) -> Option<TranslateResult> {
    let segments = json.get(0)?.as_array()?;
    let mut out = String::new();
    for seg in segments {
        if let Some(part) = seg.get(0).and_then(|v| v.as_str()) {
            out.push_str(part);
        }
    }
    if out.is_empty() {
        return None;
    }
    let detected = json.get(2).and_then(|v| v.as_str()).map(str::to_owned);
    Some(TranslateResult {
        translated: out,
        detected_lang: detected,
        target_lang,
    })
}

#[derive(Deserialize)]
struct MyMemoryResp {
    #[serde(rename = "responseData")]
    response_data: Option<MyMemoryData>,
}

#[derive(Deserialize)]
struct MyMemoryData {
    #[serde(rename = "translatedText")]
    translated_text: Option<String>,
}

fn translate_blocking(text: &str, from: &str, to: &str) -> Result<TranslateResult, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(TranslateResult {
            translated: String::new(),
            detected_lang: None,
            target_lang: to.to_owned(),
        });
    }
    let clipped: String = trimmed.chars().take(1500).collect();
    let sl = sanitize_lang(from, "auto");
    let tl = sanitize_lang(to, "en");
    let http = agent();

    // Primary: keyless Google Translate gtx endpoint.
    let gtx_url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl={sl}&tl={tl}&dt=t&q={}",
        percent_encode(&clipped)
    );
    if let Ok(mut resp) = http.get(&gtx_url).call()
        && let Ok(val) = resp.body_mut().read_json::<serde_json::Value>()
        && let Some(parsed) = parse_google_gtx(&val, tl.clone())
    {
        return Ok(parsed);
    }

    // Fallback: MyMemory public translation API.
    let pair = format!(
        "{}|{}",
        if sl == "auto" { "autodetect" } else { &sl },
        tl
    );
    let mm_url = format!(
        "https://api.mymemory.translated.net/get?q={}&langpair={}",
        percent_encode(&clipped),
        percent_encode(&pair)
    );
    let resp: MyMemoryResp = http
        .get(&mm_url)
        .call()
        .map_err(|e| format!("translation failed: {e}"))?
        .body_mut()
        .read_json()
        .map_err(|e| format!("translation parse failed: {e}"))?;
    let translated = resp
        .response_data
        .and_then(|d| d.translated_text)
        .filter(|s| !s.is_empty())
        .ok_or("no translation returned")?;
    Ok(TranslateResult {
        translated,
        detected_lang: (sl != "auto").then_some(sl),
        target_lang: tl,
    })
}

#[derive(Deserialize)]
struct ErApiResp {
    base_code: Option<String>,
    time_last_update_unix: Option<i64>,
    rates: HashMap<String, f64>,
}

fn fetch_rates_blocking(force: bool) -> Result<CurrencyRates, String> {
    if !force {
        let cache = RATES_CACHE.read().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.as_ref()
            && entry.fetched.elapsed() < RATES_TTL
        {
            return Ok(entry.data.clone());
        }
    }

    let resp: ErApiResp = agent()
        .get("https://open.er-api.com/v6/latest/USD")
        .call()
        .map_err(|e| format!("exchange rates unavailable: {e}"))?
        .body_mut()
        .read_json()
        .map_err(|e| format!("exchange rates parse failed: {e}"))?;

    if resp.rates.is_empty() {
        return Err("empty exchange rate table".into());
    }
    let data = CurrencyRates {
        base: resp.base_code.unwrap_or_else(|| "USD".into()),
        updated_at: resp
            .time_last_update_unix
            .map(|s| s * 1000)
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis()),
        rates: resp.rates,
    };
    *RATES_CACHE.write().unwrap_or_else(|e| e.into_inner()) = Some(CachedRates {
        fetched: Instant::now(),
        data: data.clone(),
    });
    Ok(data)
}

#[tauri::command]
pub async fn tools_translate(
    text: String,
    from: String,
    to: String,
) -> Result<TranslateResult, String> {
    tauri::async_runtime::spawn_blocking(move || translate_blocking(&text, &from, &to))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn tools_rates(force: Option<bool>) -> Result<CurrencyRates, String> {
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || fetch_rates_blocking(force))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multi_segment_google_gtx_translation() {
        let json = serde_json::json!([
            [
                ["Hello ", "สวัสดี ", null, null, 1],
                ["world", "โลก", null, null, 1]
            ],
            null,
            "th"
        ]);
        let parsed = parse_google_gtx(&json, "en".into()).unwrap();
        assert_eq!(parsed.translated, "Hello world");
        assert_eq!(parsed.detected_lang.as_deref(), Some("th"));
        assert_eq!(parsed.target_lang, "en");
    }

    #[test]
    fn sanitizes_language_codes() {
        assert_eq!(sanitize_lang("zh-CN", "en"), "zh-CN");
        assert_eq!(sanitize_lang("  ", "auto"), "auto");
        assert_eq!(sanitize_lang("en&foo=bar", "auto"), "enfoobar");
    }
}
