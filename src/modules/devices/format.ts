import type { DeviceBattery } from "../../ipc/devices";

export const LOW_BATTERY_THRESHOLD = 15;
export const WARN_BATTERY_THRESHOLD = 30;
/** Rows shown in the 2-column grid before scrolling behind a fade. */
export const VISIBLE_ROWS = 3;
const CARD_HEIGHT = 68;
const ROW_GAP = 8;
/** Header bar + top/bottom padding. */
const CHROME_HEIGHT = 50;

export function devicesContentSize(count: number): [width: number, height: number] {
  if (count === 0) return [460, 146];
  const rows = Math.min(Math.ceil(count / 2), VISIBLE_ROWS);
  return [460, CHROME_HEIGHT + rows * CARD_HEIGHT + (rows - 1) * ROW_GAP];
}

export type BatteryTone = "good" | "warn" | "low" | "wired";

export function batteryTone(device: Pick<DeviceBattery, "percent" | "charging" | "wired">): BatteryTone {
  if (device.charging) return "good";
  if (device.percent === null) return "wired";
  if (device.percent <= LOW_BATTERY_THRESHOLD) return "low";
  if (device.percent <= WARN_BATTERY_THRESHOLD) return "warn";
  return "good";
}

export function lowBatteryCount(devices: readonly DeviceBattery[]): number {
  let count = 0;
  for (const d of devices) {
    if (!d.charging && !d.wired && d.percent !== null && d.percent <= LOW_BATTERY_THRESHOLD) {
      count++;
    }
  }
  return count;
}
