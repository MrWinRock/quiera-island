import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type DeviceKind =
  | "laptop"
  | "mouse"
  | "keyboard"
  | "gamepad"
  | "earbuds"
  | "headphones"
  | "speaker"
  | "other";

export type DeviceTransport = "bluetooth" | "wireless" | "usb" | "system";

/** Mirrors `DeviceBattery` in `src-tauri/src/devices.rs`. */
export interface DeviceBattery {
  id: string;
  name: string;
  kind: DeviceKind;
  transport: DeviceTransport;
  percent: number | null;
  approximate: boolean;
  charging: boolean;
  wired: boolean;
  status: string | null;
}

export const getDevices = () => invoke<DeviceBattery[]>("devices_list");
export const refreshDevices = () => invoke<DeviceBattery[]>("devices_refresh");

export function onDevices(callback: (devices: DeviceBattery[]) => void): Promise<UnlistenFn> {
  return listen<DeviceBattery[]>("devices://changed", (event) => callback(event.payload));
}
