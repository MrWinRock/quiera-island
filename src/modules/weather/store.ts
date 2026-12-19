/**
 * Live weather state shared by the idle clock readout, Home preview,
 * and Weather tab.
 */
import { useSyncExternalStore } from "react";
import { getWeather, onWeather, refreshWeather, type WeatherSnapshot } from "../../ipc/weather";

export interface WeatherState {
  data: WeatherSnapshot | null;
  loading: boolean;
  error: string | null;
}

let state: WeatherState = { data: null, loading: false, error: null };
const listeners = new Set<() => void>();

function publish() {
  for (const l of listeners) l();
}

export function refreshWeatherNow(): Promise<void> {
  if (state.loading) return Promise.resolve();
  state = { ...state, loading: true, error: null };
  publish();
  return refreshWeather()
    .then((data) => {
      state = { data, loading: false, error: null };
      publish();
    })
    .catch((err) => {
      state = { ...state, loading: false, error: String(err) };
      publish();
    });
}

export function startWeather(): () => void {
  let live = true;
  let unlisten: (() => void) | undefined;
  onWeather((data) => {
    if (!live) return;
    state = { data, loading: false, error: null };
    publish();
  })
    .then((stop) => {
      if (live) unlisten = stop;
      else stop();
      return getWeather();
    })
    .then((initial) => {
      if (!live) return;
      if (initial) {
        state = { data: initial, loading: false, error: null };
        publish();
      } else {
        void refreshWeatherNow();
      }
    })
    .catch(() => {});
  return () => {
    live = false;
    unlisten?.();
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useWeather(): WeatherState {
  return useSyncExternalStore(subscribe, () => state);
}
