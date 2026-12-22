/** Rows the lower list shows before it scrolls. */
export const VISIBLE_ROWS = 3;
/** Panel width: roomy slider travel for master volume, brightness, and app mixer. */
export const CONTROLS_WIDTH = 500;
/** Maximum content height under the 32px tab bar (372 - 32). */
const MAX_CONTENT_HEIGHT = 340;
/** One app row and gap. */
const APP_ROW = 36;
const APP_GAP = 5;
/** One output row inside the anchored dropdown. */
const OUTPUT_ROW = 34;
const OUTPUT_GAP = 3;
/** Optional brightness card + gap. */
const BRIGHTNESS_EXTRA = 54;

/**
 * The controls panel: toggles, unified audio card (output selector + anchored
 * dropdown + master volume), optional brightness slider, and app mixer.
 */
export function controlsContentSize(
  apps: number,
  outputsOpen = false,
  brightness = false,
  outputsCount = VISIBLE_ROWS,
): [width: number, height: number] {
  const base = 168 + (brightness ? BRIGHTNESS_EXTRA : 0);
  if (outputsOpen) {
    const visibleOutputs = Math.max(1, Math.min(outputsCount, 4));
    const dropdown = 12 + visibleOutputs * OUTPUT_ROW + (visibleOutputs - 1) * OUTPUT_GAP;
    return [CONTROLS_WIDTH, Math.min(MAX_CONTENT_HEIGHT, base + dropdown)];
  }
  const rows = Math.min(apps, VISIBLE_ROWS);
  if (rows === 0) return [CONTROLS_WIDTH, Math.min(MAX_CONTENT_HEIGHT, base)];
  // Gap, caption, gap, then the app rows.
  const appBlock = 8 + 16 + 5 + rows * APP_ROW + (rows - 1) * APP_GAP;
  return [CONTROLS_WIDTH, Math.min(MAX_CONTENT_HEIGHT, base + appBlock)];
}

/**
 * While the user moves a slider, the value read from the system lags
 * behind: the local one wins until `holdMs` after the last move.
 */
export function shownLevel(system: number, local: { level: number; at: number } | undefined, now: number, holdMs = 1200): number {
  return local && now - local.at < holdMs ? local.level : system;
}

/** A pointer's position on a slider as a level, 0–100. */
export function levelAt(x: number, left: number, width: number): number {
  if (width <= 0) return 0;
  return Math.round(Math.min(Math.max((x - left) / width, 0), 1) * 100);
}

/** Clamps a stepped slider value to 0–100. */
export function stepLevel(current: number, delta: number): number {
  return Math.round(Math.min(Math.max(current + delta, 0), 100));
}
