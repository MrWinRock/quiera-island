import type { TemperatureUnit } from "../../ipc/settings";
import type { Size } from "../../island/geometry";

export const WEATHER_PANEL_SIZE: Size = [460, 272, 26];
export const IDLE_WEATHER_SIZE: Size = [174, 34, 17];

export type WeatherGlyphKind =
  | "clear-day"
  | "clear-night"
  | "partly-day"
  | "partly-night"
  | "cloudy"
  | "fog"
  | "rain"
  | "snow"
  | "storm";

export function formatTemp(tempC: number, unit: TemperatureUnit): string {
  const value = unit === "fahrenheit" ? (tempC * 9) / 5 + 32 : tempC;
  return `${Math.round(value)}°`;
}

export function formatWind(kph: number, unit: TemperatureUnit): string {
  if (unit === "fahrenheit") return `${Math.round(kph * 0.621371)} mph`;
  return `${Math.round(kph)} km/h`;
}

/** Maps a WMO weather interpretation code to an icon kind and short label. */
export function describeWmo(code: number, isDay = true): { kind: WeatherGlyphKind; label: string } {
  if (code === 0) return { kind: isDay ? "clear-day" : "clear-night", label: "Clear" };
  if (code === 1) return { kind: isDay ? "clear-day" : "clear-night", label: "Mostly clear" };
  if (code === 2) return { kind: isDay ? "partly-day" : "partly-night", label: "Partly cloudy" };
  if (code === 3) return { kind: "cloudy", label: "Overcast" };
  if (code === 45 || code === 48) return { kind: "fog", label: "Foggy" };
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) {
    if (code <= 55) return { kind: "rain", label: "Drizzle" };
    if (code >= 65 || code === 82) return { kind: "rain", label: "Heavy rain" };
    return { kind: "rain", label: "Rain" };
  }
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
    return { kind: "snow", label: "Snow" };
  }
  if (code >= 95) return { kind: "storm", label: "Thunderstorm" };
  return { kind: "cloudy", label: "Cloudy" };
}

/** Formats "2026-12-20" into "Today" or a short weekday like "Mon". */
export function dayLabel(dateStr: string, index: number, todayLabel: string, locale = "en-GB"): string {
  if (index === 0) return todayLabel;
  const parts = dateStr.split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return dateStr;
  const date = new Date(parts[0], parts[1] - 1, parts[2]);
  return date.toLocaleDateString(locale, { weekday: "short" });
}
