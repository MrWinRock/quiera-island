/**
 * The island's state machine: a pure `(state, event) → state` function.
 *
 * It decides *what* the island shows, never *how* it moves: the shell derives
 * a target shape from the state and springs toward it, so a transition is not
 * a state and can be interrupted at any time.
 *
 * Timing (hover intent, grace, peek duration) lives in `controller.ts`, which
 * turns pointer input and timers into the events below.
 */
import { primaryActivity, type Activity } from "./arbiter";

export type Surface = "hidden" | "idle" | "activity" | "peek" | "expanded" | "launcher";

export interface PeekState {
  id: string;
  /** Its time is up, but the pointer is on the island: it leaves with the pointer. */
  expired: boolean;
}

/** What the open panel shows: "home" is the player, or the clock without music. */
export type Tab = "home" | "timer" | "calendar" | "weather" | "tools" | "agents" | "controls" | "devices" | "performance" | "mirror" | "shelf" | "clipboard" | "notifications" | "progress";

/** The notification peek: opening the island over it leads to its tab. */
export const NOTIFICATION_PEEK = "system:notification";

/** The timer's live activity: opening the island over it leads to its tab. */
export const TIMER_ACTIVITY = "timer";

/** A meeting coming: its live activity and its reminder lead to the agenda. */
export const CALENDAR_ACTIVITY = "calendar";
export const CALENDAR_PEEK = "calendar";

/** AI agents at work, or waiting: their live activity and peeks lead to their tab. */
export const AGENTS_ACTIVITY = "agents";
export const AGENTS_PEEK = "agents";
export const PROGRESS_ACTIVITY = "progress";

/** Urgent activities (approval requests, ringing timer, welcome) always surface on the closed notch. */
const URGENT_ACTIVITY_PRIORITY = 40;

/** The tab that goes with a live activity, if one does. */
function tabOfActivity(id: string | undefined): Tab | null {
  if (id === TIMER_ACTIVITY) return "timer";
  if (id === CALENDAR_ACTIVITY) return "calendar";
  if (id === AGENTS_ACTIVITY) return "agents";
  if (id === PROGRESS_ACTIVITY) return "progress";
  return null;
}

/** The live activity that goes with a tab, if one does. */
function activityOfTab(tab: Tab): string | null {
  if (tab === "home") return "media";
  if (tab === "timer") return TIMER_ACTIVITY;
  if (tab === "calendar") return CALENDAR_ACTIVITY;
  if (tab === "agents") return AGENTS_ACTIVITY;
  if (tab === "progress") return PROGRESS_ACTIVITY;
  return null;
}

/**
 * Which live activity the closed notch shows. Urgent activities (a permission
 * waiting, a ringing timer, welcome) always take precedence; otherwise the
 * user's latest selected tab keeps its live activity on the closed notch.
 */
export function shownActivity(activities: readonly Activity[], pinnedTab: Tab | null): Activity | null {
  const top = primaryActivity(activities);
  if (!top || top.priority >= URGENT_ACTIVITY_PRIORITY || !pinnedTab) return top;
  const preferred = activityOfTab(pinnedTab);
  return (preferred && activities.find((a) => a.id === preferred)) || top;
}

export interface IslandState {
  visible: boolean;
  hovered: boolean;
  open: boolean;
  tab: Tab;
  /** Latest tab explicitly chosen by the user; kept across close/reopen. */
  pinnedTab: Tab | null;
  /** Files are being dragged over the island. */
  dragging: boolean;
  peek: PeekState | null;
  activities: Activity[];
  /** The launcher's search bar is open (and has the keyboard). */
  launcher: boolean;
}

export type IslandEvent =
  | { type: "hover.start" }
  | { type: "hover.end" }
  | { type: "press" }
  | { type: "close" }
  | { type: "peek.show"; id: string }
  | { type: "peek.expire"; id: string }
  | { type: "activity.set"; activity: Activity }
  | { type: "activity.clear"; id: string }
  | { type: "visibility"; visible: boolean }
  | { type: "tab.select"; tab: Tab }
  | { type: "drag.enter" }
  | { type: "drag.leave" }
  | { type: "drag.drop" }
  | { type: "launcher.open" }
  | { type: "launcher.close" };

export const initialState: IslandState = {
  visible: true,
  hovered: false,
  open: false,
  tab: "home",
  pinnedTab: null,
  dragging: false,
  peek: null,
  activities: [],
  launcher: false,
};

export function reduce(state: IslandState, event: IslandEvent): IslandState {
  switch (event.type) {
    case "hover.start":
      return state.visible && !state.hovered ? { ...state, hovered: true } : state;

    case "hover.end": {
      if (!state.hovered) return state;
      const peek = state.peek?.expired ? null : state.peek;
      // Files still being dragged over it keep the island open.
      return { ...state, hovered: false, open: state.dragging, peek };
    }

    case "launcher.open":
      // It replaces whatever shows, even over a fullscreen app.
      return { ...state, launcher: true, open: false, peek: null, dragging: false };

    case "launcher.close":
      return state.launcher ? { ...state, launcher: false } : state;

    case "press": {
      // Opening respects actionable peeks and urgent activities first, then
      // keeps the user's latest selected tab, else the active surface's tab.
      if (!state.visible || state.open || state.launcher) return state;
      const top = shownActivity(state.activities, state.pinnedTab);
      const urgentTab = !state.peek && top && top.priority >= URGENT_ACTIVITY_PRIORITY ? tabOfActivity(top.id) : null;
      const tab: Tab =
        state.peek?.id === NOTIFICATION_PEEK
          ? "notifications"
          : state.peek?.id === CALENDAR_PEEK
            ? "calendar"
            : state.peek?.id === AGENTS_PEEK
              ? "agents"
              : urgentTab ?? state.pinnedTab ?? ((!state.peek && tabOfActivity(top?.id)) || "home");
      return { ...state, open: true, tab, peek: null };
    }

    case "close":
      return state.open ? { ...state, open: false, dragging: false } : state;

    case "tab.select":
      return state.open && (state.tab !== event.tab || state.pinnedTab !== event.tab)
        ? { ...state, tab: event.tab, pinnedTab: event.tab }
        : state;

    case "drag.enter":
      // Files on the way: open on the shelf, ready to catch them.
      if (!state.visible) return state;
      return { ...state, dragging: true, open: true, tab: "shelf", peek: null };

    case "drag.leave":
      if (!state.dragging) return state;
      return { ...state, dragging: false, open: state.hovered };

    case "drag.drop":
      // Stays open to show what landed; the controller closes it later.
      return state.dragging ? { ...state, dragging: false } : state;

    case "peek.show":
      // An open panel already shows everything; a peek would only flash over it.
      if (!state.visible || state.open || state.launcher) return state;
      return { ...state, peek: { id: event.id, expired: false } };

    case "peek.expire":
      if (state.peek?.id !== event.id) return state;
      return state.hovered
        ? { ...state, peek: { ...state.peek, expired: true } }
        : { ...state, peek: null };

    case "activity.set": {
      const others = state.activities.filter((a) => a.id !== event.activity.id);
      return { ...state, activities: [...others, event.activity] };
    }

    case "activity.clear": {
      if (!state.activities.some((a) => a.id === event.id)) return state;
      return { ...state, activities: state.activities.filter((a) => a.id !== event.id) };
    }

    case "visibility":
      if (event.visible) return state.visible ? state : { ...state, visible: true };
      return { ...state, visible: false, hovered: false, open: false, dragging: false, peek: null };
  }
}

export function surfaceOf(state: IslandState): Surface {
  if (state.launcher) return "launcher";
  if (!state.visible) return "hidden";
  if (state.open) return "expanded";
  if (state.peek) return "peek";
  if (primaryActivity(state.activities)) return "activity";
  return "idle";
}
