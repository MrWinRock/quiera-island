import { useEffect, useState } from "react";
import { searchWeatherCity, type CityHit } from "../../ipc/weather";
import { setIslandKeyboard } from "../../ipc/island";
import { updateSettings, useSettings } from "../../settings/store";
import { localeOf, useLang, useT } from "../../i18n";
import { RefreshIcon } from "../devices/icons";
import { dayLabel, describeWmo, formatTemp, formatWind } from "./format";
import { WeatherGlyph } from "./icons";
import { refreshWeatherNow, useWeather } from "./store";
import "./weather.css";

const ignore = () => {};

/** Compact weather pill rendered beside the idle clock. */
export function IdleWeatherPin() {
  const { data } = useWeather();
  const unit = useSettings().weather.unit;
  if (!data) return null;
  const info = describeWmo(data.code, data.isDay);
  return (
    <span className="wth-idle-pin" title={`${data.location} · ${info.label}`}>
      <WeatherGlyph kind={info.kind} size={14} />
      <span>{formatTemp(data.tempC, unit)}</span>
    </span>
  );
}

/** The Weather tab: live conditions, hourly strip, 5-day forecast, and inline city switcher. */
export function WeatherView() {
  const t = useT().weather;
  const lang = useLang();
  const locale = localeOf(lang);
  const { data, loading, error } = useWeather();
  const weatherSettings = useSettings().weather;
  const unit = weatherSettings.unit;
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<CityHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!picking) {
      setIslandKeyboard(false);
      return;
    }
    setIslandKeyboard(true);
    return () => setIslandKeyboard(false);
  }, [picking]);

  useEffect(() => {
    if (!picking) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setHits([]);
      return;
    }
    let live = true;
    setSearching(true);
    const timer = setTimeout(() => {
      searchWeatherCity(trimmed)
        .then((res) => live && setHits(res))
        .catch(() => live && setHits([]))
        .finally(() => live && setSearching(false));
    }, 220);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [picking, query]);

  const chooseCity = (city: CityHit | null) => {
    setPicking(false);
    setQuery("");
    setHits([]);
    updateSettings((s) => ({
      ...s,
      weather: {
        ...s.weather,
        location: city ? city.name : "",
        latitude: city ? city.latitude : null,
        longitude: city ? city.longitude : null,
      },
    })).catch(ignore);
  };

  const toggleUnit = () => {
    const next = unit === "celsius" ? "fahrenheit" : "celsius";
    updateSettings((s) => ({ ...s, weather: { ...s.weather, unit: next } })).catch(ignore);
  };

  if (picking) {
    return (
      <div className="wth" onClick={(e) => e.stopPropagation()}>
        <div className="wth-search-bar">
          <input
            className="wth-search-input"
            autoFocus
            value={query}
            placeholder={t.searchPlaceholder}
            aria-label={t.searchPlaceholder}
            onFocus={() => setIslandKeyboard(true)}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setPicking(false);
              }
            }}
          />
          <button className="wth-chip" onClick={() => chooseCity(null)}>
            {t.auto}
          </button>
          <button className="wth-chip" onClick={() => setPicking(false)}>
            {t.cancel}
          </button>
        </div>
        <div className="wth-hits">
          {searching && <div className="wth-hit-empty">{t.searching}</div>}
          {!searching && query.trim().length >= 2 && hits.length === 0 && (
            <div className="wth-hit-empty">{t.noCities}</div>
          )}
          {hits.map((city) => (
            <button
              key={`${city.latitude}-${city.longitude}-${city.name}`}
              className="wth-hit"
              onClick={() => chooseCity(city)}
            >
              <span className="wth-hit-name">{city.name}</span>
              <span className="wth-hit-sub">
                {[city.region, city.country].filter(Boolean).join(", ")}
              </span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="wth wth--empty" onClick={(e) => e.stopPropagation()}>
        <div className="wth-empty-title">{loading ? t.loading : error ? t.failed : t.empty}</div>
        <div className="wth-empty-actions">
          <button className="wth-chip" onClick={() => void refreshWeatherNow()}>
            {t.retry}
          </button>
          <button className="wth-chip" onClick={() => setPicking(true)}>
            {t.chooseCity}
          </button>
        </div>
      </div>
    );
  }

  const info = describeWmo(data.code, data.isDay);
  const weekMin = Math.min(...data.daily.map((d) => d.minC), data.lowC);
  const weekMax = Math.max(...data.daily.map((d) => d.maxC), data.highC);
  const span = Math.max(1, weekMax - weekMin);

  return (
    <div className="wth" onClick={(e) => e.stopPropagation()}>
      <div className="wth-hero">
        <div className="wth-hero-left">
          <span className="wth-hero-icon">
            <WeatherGlyph kind={info.kind} size={30} />
          </span>
          <span className="wth-hero-temp">{formatTemp(data.tempC, unit)}</span>
          <div className="wth-hero-meta">
            <button className="wth-city-btn" title={t.chooseCity} onClick={() => setPicking(true)}>
              <span>{data.location}</span>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
            <span className="wth-cond">
              {info.label} · {t.feelsLike(formatTemp(data.feelsLikeC, unit))}
            </span>
          </div>
        </div>
        <div className="wth-hero-actions">
          <button className="wth-chip" onClick={toggleUnit} title={t.switchUnit}>
            {unit === "celsius" ? "°C" : "°F"}
          </button>
          <button
            className={`wth-icon-btn ${loading ? "wth-icon-btn--busy" : ""}`}
            aria-label={t.refresh}
            title={t.refresh}
            disabled={loading}
            onClick={() => void refreshWeatherNow()}
          >
            <RefreshIcon size={13} />
          </button>
        </div>
      </div>

      <div className="wth-stats">
        <span>H {formatTemp(data.highC, unit)} / L {formatTemp(data.lowC, unit)}</span>
        <span>{t.humidity} {data.humidity}%</span>
        <span>{t.wind} {formatWind(data.windKph, unit)}</span>
      </div>

      {data.hourly.length > 0 && (
        <div className="wth-hourly">
          {data.hourly.map((point, idx) => (
            <div key={point.time} className={`wth-hour ${idx === 0 ? "wth-hour--now" : ""}`}>
              <span className="wth-hour-time">{idx === 0 ? t.now : point.time}</span>
              <WeatherGlyph kind={describeWmo(point.code, point.isDay).kind} size={15} />
              <span className="wth-hour-temp">{formatTemp(point.tempC, unit)}</span>
            </div>
          ))}
        </div>
      )}

      {data.daily.length > 0 && (
        <div className="wth-daily">
          {data.daily.slice(0, 4).map((d, i) => {
            const leftPct = ((d.minC - weekMin) / span) * 100;
            const widthPct = Math.max(12, ((d.maxC - d.minC) / span) * 100);
            return (
              <div key={d.date} className="wth-day">
                <span className="wth-day-name">{dayLabel(d.date, i, t.today, locale)}</span>
                <WeatherGlyph kind={describeWmo(d.code, true).kind} size={14} />
                <span className="wth-day-low">{formatTemp(d.minC, unit)}</span>
                <span className="wth-day-track">
                  <span
                    className="wth-day-fill"
                    style={{ left: `${leftPct.toFixed(1)}%`, width: `${Math.min(100 - leftPct, widthPct).toFixed(1)}%` }}
                  />
                </span>
                <span className="wth-day-high">{formatTemp(d.maxC, unit)}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
