import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { TemperatureUnit } from "./settings";

export interface HourlyPoint {
  time: string;
  tempC: number;
  code: number;
  isDay: boolean;
}

export interface DailyPoint {
  date: string;
  minC: number;
  maxC: number;
  code: number;
  precipProb: number | null;
}

/** Mirrors `WeatherSnapshot` in `src-tauri/src/weather.rs`. */
export interface WeatherSnapshot {
  location: string;
  unit: TemperatureUnit;
  tempC: number;
  feelsLikeC: number;
  highC: number;
  lowC: number;
  humidity: number;
  windKph: number;
  code: number;
  isDay: boolean;
  hourly: HourlyPoint[];
  daily: DailyPoint[];
  updatedAt: number;
}

export interface CityHit {
  name: string;
  region: string;
  country: string;
  latitude: number;
  longitude: number;
}

export const getWeather = () => invoke<WeatherSnapshot | null>("weather_get");
export const refreshWeather = () => invoke<WeatherSnapshot>("weather_refresh");
export const searchWeatherCity = (query: string) => invoke<CityHit[]>("weather_search_city", { query });

export function onWeather(callback: (snapshot: WeatherSnapshot) => void): Promise<UnlistenFn> {
  return listen<WeatherSnapshot>("weather://updated", (event) => callback(event.payload));
}
