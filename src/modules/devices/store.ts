/**
 * Connected device batteries, kept live by the backend's 15 s watcher and
 * refreshed on demand when the Devices tab opens or the user clicks Refresh.
 */
import { useSyncExternalStore } from "react";
import { getDevices, onDevices, refreshDevices, type DeviceBattery } from "../../ipc/devices";

export interface DevicesState {
  devices: DeviceBattery[];
  refreshing: boolean;
}

let state: DevicesState = { devices: [], refreshing: false };
const listeners = new Set<() => void>();

function publish() {
  for (const l of listeners) l();
}

function setDevices(devices: DeviceBattery[]) {
  state = { ...state, devices };
  publish();
}

export function refreshDevicesNow(): Promise<void> {
  if (state.refreshing) return Promise.resolve();
  state = { ...state, refreshing: true };
  publish();
  return refreshDevices()
    .then((devices) => {
      state = { devices, refreshing: false };
      publish();
    })
    .catch(() => {
      state = { ...state, refreshing: false };
      publish();
    });
}

export function startDevices(): () => void {
  let live = true;
  let unlisten: (() => void) | undefined;
  onDevices((devices) => {
    if (live) setDevices(devices);
  })
    .then((stop) => {
      if (live) unlisten = stop;
      else stop();
      return getDevices();
    })
    .then((initial) => {
      if (!live) return;
      if (initial.length > 0) setDevices(initial);
      else void refreshDevicesNow();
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

export function useDevices(): DevicesState {
  return useSyncExternalStore(subscribe, () => state);
}
