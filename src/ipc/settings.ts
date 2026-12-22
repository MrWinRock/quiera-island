import { invoke } from "@tauri-apps/api/core";
import type { Metric } from "./performance";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Shortcut = "Alt+Space" | "Ctrl+Alt+Space" | "Ctrl+Shift+Space" | "Alt+Q";
/** A shortcut people record (mirrors `Hotkey` in `src-tauri/src/settings.rs`): `key` 0 for none. */
export interface Hotkey {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  win: boolean;
  /** Windows' virtual-key code. */
  key: number;
  label: string;
  /** A key alone pressed twice in a row (Ctrl, Ctrl). */
  double: boolean;
}
export const SHORTCUTS: Shortcut[] = ["Alt+Space", "Ctrl+Alt+Space", "Ctrl+Shift+Space", "Alt+Q"];

export type Theme = "midnight" | "ocean" | "forest" | "ember" | "graphite";
export type ScreenAnchor = "left" | "center" | "right";
export type TemperatureUnit = "celsius" | "fahrenheit";
export type WeekStart = "monday" | "sunday";
export interface SavedEntry { name: string; value: string }

/** Mirrors `Settings` in `src-tauri/src/settings.rs`. */
export interface Settings {
  version: number;
  general: {
    startWithWindows: boolean;
    /** A monitor's name; null for the primary monitor. */
    screen: string | null;
    followActiveWindow: boolean;
    screenAnchors: Record<string, ScreenAnchor>;
    hideInFullscreen: boolean;
    openOnHover: boolean;
    /** Closed, the island lets clicks go to the window under it; it opens when the pointer rests on it. */
    passThrough: boolean;
    islandShortcut: Hotkey;
    motion: "system" | "reduced" | "full";
    /** Looks for a new version now and then. */
    checkUpdates: boolean;
    theme: Theme;
    accent: string;
    opacity: number;
    mediaFps: 30 | 60 | 120;
  };
  /** The island's tabs: their order (empty: the default one) and the hidden ones. */
  tabs: { order: string[]; hidden: string[] };
  performance: { pin: Metric | null };
  /** iCal links (secret), reminder lead time, and month view display preferences. */
  calendar: { links: string[]; remindMinutes: number; weekStart: WeekStart; showWeekNumbers: boolean };
  /** AI agents: answering their permissions from the island; Claude Code offered once. */
  agents: { approve: boolean; claudeAsked: boolean; usage: boolean; usageAlert: boolean; sound: boolean };
  launcher: { enabled: boolean; shortcut: Shortcut; indexFiles: boolean; quicklinks: SavedEntry[] };
  media: { lyrics: boolean; netease: boolean; lyricsOffsetMs: number };
  notifications: { enabled: boolean; peek: boolean; quietApps: SavedEntry[] };
  clipboard: { enabled: boolean; snippets: SavedEntry[] };
  peeks: { power: boolean; audioDevice: boolean; bluetooth: boolean; capsLock: boolean; volume: boolean };
  shelf: { keep: boolean };
  weather: { location: string; latitude: number | null; longitude: number | null; unit: TemperatureUnit; showInIdle: boolean };
}

/** Mirrors `MonitorInfo` in `src-tauri/src/island/mod.rs`. */
export interface Monitor {
  name: string;
  width: number;
  height: number;
  primary: boolean;
}

/** The defaults, as the backend has them, until it answers. */
export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  general: { startWithWindows: false, screen: null, followActiveWindow: false, screenAnchors: {}, hideInFullscreen: true, openOnHover: true, passThrough: true, islandShortcut: { ctrl: true, alt: true, shift: false, win: false, key: 0x49, label: "Ctrl+Alt+I", double: false }, motion: "system", checkUpdates: true, theme: "midnight", accent: "", opacity: 100, mediaFps: 120 },
  tabs: { order: [], hidden: [] },
  performance: { pin: null },
  calendar: { links: [], remindMinutes: 10, weekStart: "monday", showWeekNumbers: false },
  agents: { approve: true, claudeAsked: false, usage: true, usageAlert: true, sound: true },
  launcher: { enabled: true, shortcut: "Alt+Space", indexFiles: true, quicklinks: [] },
  media: { lyrics: true, netease: false, lyricsOffsetMs: 0 },
  notifications: { enabled: true, peek: true, quietApps: [] },
  clipboard: { enabled: true, snippets: [] },
  peeks: { power: true, audioDevice: true, bluetooth: true, capsLock: true, volume: true },
  shelf: { keep: false },
  weather: { location: "", latitude: null, longitude: null, unit: "celsius", showInIdle: true },
};

/**
 * The settings with every section and field present: what the backend
 * sends, completed from the defaults. A backend older than the interface
 * (in development, the interface reloads before the backend is rebuilt)
 * never leaves a section undefined.
 */
export function completeSettings(sent: Partial<Settings> | null | undefined): Settings {
  const out: Record<string, unknown> = {};
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    const value = (sent as Record<string, unknown> | null | undefined)?.[key];
    const isSection = typeof fallback === "object" && fallback !== null && !Array.isArray(fallback);
    out[key] = isSection && typeof value === "object" && value !== null ? { ...fallback, ...value } : (value ?? fallback);
  }
  const result = out as unknown as Settings;
  const general = result.general;
  if (![30, 60, 120].includes(general.mediaFps)) general.mediaFps = 120;
  if (!Number.isInteger(general.opacity) || general.opacity < 0 || general.opacity > 100) general.opacity = 100;
  if (!/^#[0-9a-f]{6}$/i.test(general.accent)) general.accent = "";
  return result;
}

export const getSettings = () => invoke<Settings>("settings_get").then(completeSettings);
export const saveSettings = (settings: Settings) => invoke<void>("settings_set", { settings });
export const openSettings = () => invoke<void>("settings_open");
export const getMonitors = () => invoke<Monitor[]>("settings_monitors");
/** The launcher shortcut held now (null when none could be). */
export const getHeldShortcut = () => invoke<Shortcut | null>("launcher_shortcut");

export function onSettings(callback: (settings: Settings) => void): Promise<UnlistenFn> {
  return listen<Settings>("settings://changed", (event) => callback(completeSettings(event.payload)));
}
