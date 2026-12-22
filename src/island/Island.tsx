import { themeStyle } from "../settings/theme";
import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode, lazy, Suspense } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { createIslandController } from "../machine/controller";
import { AGENTS_ACTIVITY, AGENTS_PEEK, CALENDAR_ACTIVITY, CALENDAR_PEEK, initialState, PROGRESS_ACTIVITY, reduce, shownActivity, surfaceOf, TIMER_ACTIVITY, type Surface, type Tab } from "../machine/island-machine";
import { benchRequested, runBench } from "../dev/bench";
// Development only: loaded on demand, so neither it nor its CSS ships.
const DebugPanel = import.meta.env.DEV ? lazy(() => import("../dev/DebugPanel").then((m) => ({ default: m.DebugPanel }))) : null;
import { getFullscreen, onFullscreen } from "../ipc/system";
import { BIRTH, MAX_ISLAND_HEIGHT, targetBox, targetFor, type ShellTarget, type Size } from "./geometry";
import { IslandShell } from "./IslandShell";
import { useMedia } from "../modules/media/store";
import { useMediaActivity } from "../modules/media/useMediaActivity";
import { lyricsKind, useLyrics } from "../modules/media/lyrics";
import { MediaActivity, MediaExpanded, MediaPeek, mediaSize } from "../modules/media/views";
import { CLOCK_PANEL_SIZE, clockPanelSize, ClockPanel, IdleClock } from "../modules/clock/Clock";
import { IDLE_WEATHER_SIZE, WEATHER_PANEL_SIZE } from "../modules/weather/format";
import { startWeather, useWeather } from "../modules/weather/store";
import { IdleWeatherPin, WeatherView } from "../modules/weather/WeatherView";
import { TOOLS_PANEL_SIZE, ToolsView } from "../modules/tools/ToolsView";
import type { WeatherSnapshot } from "../ipc/weather";
import type { TemperatureUnit } from "../ipc/settings";
import { shelfContentSize } from "../modules/shelf/format";
import { ShelfView } from "../modules/shelf/ShelfView";
import { startShelf, useShelf } from "../modules/shelf/store";
import { useFileDrop } from "../modules/shelf/useFileDrop";
import { TAB_BAR_HEIGHT, TabBar } from "./TabBar";
import { orderTabs, tabShown } from "./tabs";
import { clipboardContentSize } from "../modules/clipboard/format";
import { ClipboardView } from "../modules/clipboard/ClipboardView";
import { startClipboard, useClipboard } from "../modules/clipboard/store";
import { notificationsContentSize } from "../modules/notifications/format";
import { NotificationsView } from "../modules/notifications/NotificationsView";
import { startNotifications, useNotifications } from "../modules/notifications/store";
import { ControlsView } from "../modules/controls/ControlsView";
import { DevicesView } from "../modules/devices/DevicesView";
import { devicesContentSize, lowBatteryCount } from "../modules/devices/format";
import { startDevices, useDevices } from "../modules/devices/store";
import { idlePinSize, PerformancePin, PerformanceView } from "../modules/performance/PerformanceView";
import { monitor as performanceMonitor } from "../modules/performance/store";
import type { Metric } from "../ipc/performance";
import { useCapabilities } from "../ipc/capabilities";
import { controlsContentSize } from "../modules/controls/format";
import { useBrightness, useControls, useControlsRefresh, useOutputsOpen } from "../modules/controls/store";
import { Launcher } from "../modules/launcher/Launcher";
import { launcherSize } from "../modules/launcher/search";
import { onLauncher } from "../ipc/launcher";
import { SYSTEM_PEEK_PREFIX, useSystemPeek, useSystemPeeks } from "../modules/system/store";
import { SystemPeekView, systemPeekSize } from "../modules/system/SystemPeekView";
import { getIslandAnchor, onIslandAnchor, onIslandNear, onIslandRest, onIslandToggle, setIslandMemory, setIslandPassThrough, type RegionRect } from "../ipc/island";
import type { ScreenAnchor } from "../ipc/settings";
import { useIslandRegion } from "./region";
import { useSettings } from "../settings/store";
import { startWelcome, useWelcome } from "../modules/welcome/store";
import { WELCOME_PILL_SIZE, WELCOME_SIZE, WelcomePill, WelcomeTour } from "../modules/welcome/WelcomeViews";
import { TIMER_ACTIVITY_SIZE, TimerActivity, TimerPanel, timerPanelSize } from "../modules/timer/TimerViews";
import { useTimer } from "../modules/timer/store";
import { CALENDAR_ACTIVITY_SIZE, CALENDAR_PEEK_SIZE, CalendarActivity, CalendarPanel, CalendarPeek } from "../modules/calendar/CalendarViews";
import { agenda, CALENDAR_PANEL_SIZE, fitAgenda } from "../modules/calendar/format";
import { startCalendar, useCalendarEvents, useNextMeeting } from "../modules/calendar/store";
import type { CalendarEvent } from "../ipc/calendar";
import { MIRROR_SIZE, MirrorView } from "../modules/mirror/MirrorView";
import {
  AGENTS_ACTIVITY_SIZE,
  AGENTS_OFFER_SIZE,
  AGENTS_PEEK_SIZE,
  AGENTS_REQUEST_SIZE,
  AgentsActivity,
  AgentsOffer,
  AgentsPanel,
  AgentsPeek,
  AgentsQuestion,
  AgentsRequest,
} from "../modules/agents/AgentsViews";
import { PLAN_CARD_SIZE, agentNews, agentsLayout, diffCardSize, leadSession, needsYou, questionCardSize, requestDetail } from "../modules/agents/format";
import { startAgents, useAgentSessions, useAgentsUsage } from "../modules/agents/store";
import { PROGRESS_SIZE, ProgressPanel, ProgressPill, useProgress, type ProgressItem } from "../modules/progress/ProgressView";
import { listen } from "@tauri-apps/api/event";
import { agentKeyboard, agentSound, connectClaude, onAgentsOffer, type AgentSession, type AgentUsage } from "../ipc/agents";
import { updateSettings } from "../settings/store";
import { BIRTH_IMPACT_MS, DURATIONS, REGION_HOLD_MS } from "./springs";
import "./island.css";

/** The welcome's activity: above music, so a first launch is greeted. */
const WELCOME = "welcome";
/** The welcome pill appears once the island has settled after its birth. */
const WELCOME_DELAY_MS = 1500;
/** A running timer shows over the music; ringing, over almost everything. */
const TIMER_PRIORITY = 20;
const TIMER_RINGING_PRIORITY = 50;
/** A meeting coming shows over the music, below the timer. */
const CALENDAR_PRIORITY = 15;
const CALENDAR_PEEK_MS = 6000;
/** An agent at work shows over the music; one waiting for its user, over the timer. */
const AGENTS_WORKING_PRIORITY = 12;
const AGENTS_WAITING_PRIORITY = 40;
const AGENTS_DONE_PEEK_MS = 5000;
const AGENTS_WAITING_PEEK_MS = 8000;
/** Claude Code found running: the offer to follow it, and its answer. */
const AGENTS_OFFER_PEEK = "agents:offer";
const AGENTS_OFFER_MS = 15_000;
const AGENTS_OFFER_DONE_MS = 4000;
/** The tab bar's side padding plus active label, and the room each of its buttons takes. */
const TAB_BAR_PADDING = 122;
const TAB_SLOT = 38;
/** Hovering a session row this long shows its steps. */
const AGENT_FOCUS_DELAY_MS = 120;

/** What the agents give the island to show. */
interface AgentsView {
  lead: { session: AgentSession; more: number } | null;
  shown: boolean;
  peek: AgentSession | null;
  /** The open panel: its rows, the session in focus and how many of its steps. */
  layout: ReturnType<typeof agentsLayout>;
  /** Each AI's usage limits. */
  usage: readonly AgentUsage[];
  onFocus(id: string): void;
  onShow(id: string): void;
  onBack?: () => void;
  offer: { state: "ask" | "done" | "failed"; onConnect(): void; onLater(): void } | null;
}

/** A permission or a question asked on the island: the card's size. */
function requestSize(session: AgentSession): Size {
  const request = session.request!;
  if (request.questions) return questionCardSize(request.questions);
  if (request.tool === "ExitPlanMode" && request.detail) return PLAN_CARD_SIZE;
  if (request.diff) return diffCardSize(request.diff);
  if (requestDetail(request)) return [500, 194, 28];
  return AGENTS_REQUEST_SIZE;
}

/** The bubble at the end of its rise, just before it meets the edge. */
const RISEN: ShellTarget = { ...BIRTH, y: 0 };
/** The bubble as it appears: below the edge, not yet painted. */
const UNBORN: ShellTarget = { ...BIRTH, fill: 0 };

/**
 * What a surface shows. The open panel shows the current tab: at home the
 * player, or the clock without music; or the shelf.
 */
function viewFor(
  surface: Surface,
  state: { tab: Tab; dragging: boolean; peekId: string | null; welcome: boolean; timer: boolean; timerSet: boolean },
  calendar: { meeting: CalendarEvent | null; shown: boolean; coming: readonly CalendarEvent[]; all: readonly CalendarEvent[] },
  weather: { data: WeatherSnapshot | null; unit: TemperatureUnit; showInIdle: boolean },
  agents: AgentsView,
  progress: { active: ProgressItem | null; items: ProgressItem[]; open(): void },
  pin: Metric | null,
  hasMedia: boolean,
  onLauncherRows: (rows: number) => void,
  onSelectTab: (tab: Tab) => void,
): { key: string; content: ReactNode } {
  const { tab, dragging, peekId, welcome, timer, timerSet } = state;
  switch (surface) {
    case "launcher":
      return { key: "launcher", content: <Launcher onRows={onLauncherRows} /> };
    case "hidden":
      return { key: surface, content: null };
    case "idle":
      return {
        key: surface,
        content: pin ? (
          <div className="clock-with-pin">
            <IdleClock />
            <PerformancePin metric={pin} />
          </div>
        ) : weather.showInIdle && weather.data ? (
          <div className="clock-with-pin">
            <IdleClock />
            <IdleWeatherPin />
          </div>
        ) : <IdleClock />,
      };
    case "activity":
      if (welcome) return { key: "activity:welcome", content: <WelcomePill /> };
      if (timer) return { key: "activity:timer", content: <TimerActivity /> };
      if (calendar.shown && calendar.meeting) return { key: "activity:calendar", content: <CalendarActivity event={calendar.meeting} /> };
      if (agents.shown && agents.lead) {
        const { session, more } = agents.lead;
        // A permission asked: the question itself, not just the pill.
        if (session.request) {
          const key = `activity:agents-request:${session.request.id}`;
          return { key, content: session.request.questions ? <AgentsQuestion session={session} onBack={agents.onBack} /> : <AgentsRequest session={session} onBack={agents.onBack} /> };
        }
        const usage = agents.usage.find((u) => u.agent === session.agent);
        return { key: "activity:agents", content: <AgentsActivity session={session} more={more} usage={usage} /> };
      }
      if (progress.active) return { key: "activity:progress", content: <ProgressPill item={progress.active} onOpen={progress.open} /> };
      return { key: surface, content: <MediaActivity /> };
    case "peek":
      // Peeks of different kinds crossfade; a peek updated in place does not.
      if (peekId?.startsWith(SYSTEM_PEEK_PREFIX)) return { key: `peek:${peekId}`, content: <SystemPeekView /> };
      if (peekId === CALENDAR_PEEK) return { key: "peek:calendar", content: calendar.meeting ? <CalendarPeek event={calendar.meeting} /> : null };
      if (peekId === AGENTS_PEEK) return { key: "peek:agents", content: agents.peek ? <AgentsPeek session={agents.peek} /> : null };
      if (peekId === AGENTS_OFFER_PEEK) return { key: "peek:agents-offer", content: agents.offer ? <AgentsOffer {...agents.offer} /> : null };
      return { key: "peek:media", content: <MediaPeek /> };
    case "expanded":
      // The wheels and the countdown crossfade.
      if (tab === "timer") return { key: timerSet ? "expanded:timer" : "expanded:timer-pick", content: <TimerPanel /> };
      if (tab === "mirror") return { key: "expanded:mirror", content: <MirrorView /> };
      if (tab === "calendar") return { key: "expanded:calendar", content: <CalendarPanel events={calendar.all} /> };
      if (tab === "weather") return { key: "expanded:weather", content: <WeatherView /> };
      if (tab === "tools") return { key: "expanded:tools", content: <ToolsView /> };
      if (tab === "agents") {
        const { rows, focus, steps } = agents.layout;
        return {
          key: "expanded:agents",
          content: <AgentsPanel rows={rows} focusId={focus} steps={steps} usage={agents.usage} onFocus={agents.onFocus} onShow={agents.onShow} />,
        };
      }
      if (tab === "shelf") return { key: "expanded:shelf", content: <ShelfView dragging={dragging} /> };
      if (tab === "clipboard") return { key: "expanded:clipboard", content: <ClipboardView /> };
      if (tab === "notifications") return { key: "expanded:notifications", content: <NotificationsView /> };
      if (tab === "controls") return { key: "expanded:controls", content: <ControlsView /> };
      if (tab === "devices") return { key: "expanded:devices", content: <DevicesView /> };
      if (tab === "performance") return { key: "expanded:performance", content: <PerformanceView /> };
      if (tab === "progress") return { key: "expanded:progress", content: <ProgressPanel items={progress.items} /> };
      if (welcome) return { key: "expanded:welcome", content: <WelcomeTour /> };
      return hasMedia
        ? { key: "expanded:media", content: <MediaExpanded /> }
        : {
            key: "expanded:clock",
            content: (
              <ClockPanel
                weather={weather.data}
                unit={weather.unit}
                nextEvent={calendar.coming[0] ?? null}
                onOpenWeather={() => onSelectTab("weather")}
                onOpenCalendar={() => onSelectTab("calendar")}
              />
            ),
          };
  }
}

/**
 * How content enters. Blur is costly on large areas (measured: frames of
 * 50–95 ms on the 600 × 196 panel with software rendering), so the panel
 * scales in instead; small compact content keeps the blur.
 */
/** A closed island this long asks for low memory. */
const LOW_MEMORY_AFTER_MS = 4000;

const ENTER: Record<Surface, { blur: number; scale: number }> = {
  hidden: { blur: 0, scale: 1 },
  idle: { blur: 0, scale: 1 },
  activity: { blur: 8, scale: 1 },
  peek: { blur: 8, scale: 1 },
  expanded: { blur: 0, scale: 1 },
  launcher: { blur: 0, scale: 0.98 },
};

export function Island() {
  const [state, dispatch] = useReducer(reduce, initialState);
  const controller = useMemo(() => createIslandController(dispatch), []);
  useEffect(() => () => controller.dispose(), [controller]);

  const settings = useSettings();
  const caps = useCapabilities();
  const hiddenTabs = caps.performance ? settings.tabs.hidden : [...settings.tabs.hidden, "performance"];
  const performanceEnabled = !hiddenTabs.includes("performance");
  const pin = performanceEnabled ? settings.performance.pin : null;
  useEffect(() => {
    performanceMonitor.setBackground(performanceEnabled);
    return () => performanceMonitor.setBackground(false);
  }, [performanceEnabled]);
  useEffect(() => {
    if (!performanceEnabled && state.tab === "performance") dispatch({ type: "tab.select", tab: "home" });
  }, [performanceEnabled, state.tab]);
  const systemReduced = useReducedMotion() ?? false;
  const motionSetting = settings.general.motion;
  const reducedMotion = motionSetting === "reduced" || (motionSetting === "system" && systemReduced);
  const [timeScale, setTimeScale] = useState(1);
  const [birth, setBirth] = useState(0);
  const [risen, setRisen] = useState(reducedMotion);
  const [debugRects, setDebugRects] = useState<RegionRect[]>([]);

  // Birth: the bubble rises, then meets the edge and becomes the island.
  useEffect(() => {
    // Reduced motion skips the birth. It can turn on after the first frame
    // (the settings arrive a moment later): the island is then born at once,
    // instead of staying a bubble forever.
    if (reducedMotion) {
      setRisen(true);
      return;
    }
    setRisen(false);
    const t = setTimeout(() => setRisen(true), BIRTH_IMPACT_MS * timeScale);
    return () => clearTimeout(t);
    // Replayed on demand from the debug panel (`birth`), not on speed changes.
  }, [birth, reducedMotion]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    // StrictMode mounts effects twice in development; only the live one runs.
    let live = true;
    benchRequested().then((yes) => {
      if (yes && live) void runBench(controller, dispatch);
    });
    return () => {
      live = false;
    };
  }, [controller]);

  // A fullscreen app on the island's monitor hides it, unless the settings
  // keep it on screen. Listen first, then ask, so a change between the two
  // is not missed. The shortcut shows or hides it by hand (`forced`), until
  // the fullscreen changes: the next game hides it again.
  const hideInFullscreen = settings.general.hideInFullscreen;
  const [fullscreen, setFullscreen] = useState(false);
  const [forced, setForced] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    const apply = (on: boolean) => {
      if (!live) return;
      setFullscreen(on);
      setForced(null);
    };
    onFullscreen(apply)
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
        return getFullscreen();
      })
      .then(apply)
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);
  const shown = forced ?? !(fullscreen && hideInFullscreen);
  useEffect(() => dispatch({ type: "visibility", visible: shown }), [shown]);
  const shownRef = useRef(shown);
  shownRef.current = shown;

  // A hidden island cannot see the pointer leave.
  useEffect(() => {
    if (!state.visible) controller.resetPointer();
  }, [state.visible, controller]);

  // The launcher's shortcut, handled by the backend (it gives the island the keyboard).
  const [launcherRows, setLauncherRows] = useState(0);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    onLauncher(
      () => {
        setLauncherRows(0);
        dispatch({ type: "launcher.open" });
      },
      () => dispatch({ type: "launcher.close" }),
    )
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  useFileDrop(controller);
  useMediaActivity(controller, dispatch);
  useSystemPeeks(controller);
  const systemPeek = useSystemPeek();
  const media = useMedia();
  useEffect(() => startShelf(), []);
  const shelfItems = useShelf();
  useEffect(() => startClipboard(), []);
  const clipItems = useClipboard();
  useEffect(() => startNotifications(), []);
  const notifItems = useNotifications();
  const controls = useControls();
  const outputsOpen = useOutputsOpen();
  useEffect(() => startDevices(), []);
  const { devices } = useDevices();
  useEffect(() => startWeather(), []);
  const weather = useWeather();
  const weatherInIdle = settings.weather.showInIdle && !hiddenTabs.includes("weather") && weather.data !== null;

  // First launch: a welcome pill, then the tour when opened.
  useEffect(() => startWelcome(), []);
  const welcome = useWelcome();
  useEffect(() => {
    if (!welcome) {
      dispatch({ type: "activity.clear", id: WELCOME });
      return;
    }
    const timer = setTimeout(() => dispatch({ type: "activity.set", activity: { id: WELCOME, priority: 100 } }), WELCOME_DELAY_MS);
    return () => clearTimeout(timer);
  }, [welcome]);
  const currentActivity = shownActivity(state.activities, state.pinnedTab);
  const progress = useProgress();
  const progressLive = progress.lead !== null && !hiddenTabs.includes("progress");
  useEffect(() => {
    dispatch(progressLive ? { type: "activity.set", activity: { id: PROGRESS_ACTIVITY, priority: 17 } } : { type: "activity.clear", id: PROGRESS_ACTIVITY });
  }, [progressLive]);
  const activeProgress = currentActivity?.id === PROGRESS_ACTIVITY ? progress.lead : null;
  const welcoming = welcome && currentActivity?.id === WELCOME;

  // The timer: a live activity while it exists.
  const timer = useTimer();
  const hasTimer = timer !== null;
  const timerRinging = timer?.phase === "ringing";
  useEffect(() => {
    if (!hasTimer) {
      dispatch({ type: "activity.clear", id: TIMER_ACTIVITY });
      return;
    }
    dispatch({ type: "activity.set", activity: { id: TIMER_ACTIVITY, priority: timerRinging ? TIMER_RINGING_PRIORITY : TIMER_PRIORITY } });
  }, [hasTimer, timerRinging]);
  const timing = hasTimer && currentActivity?.id === TIMER_ACTIVITY;

  // The calendar: a meeting coming is a live activity, announced once by a peek.
  useEffect(() => startCalendar(), []);
  const calendarEvents = useCalendarEvents();
  const meeting = useNextMeeting(settings.calendar.remindMinutes * 60_000);
  const meetingId = meeting?.id ?? null;
  const announced = useRef(new Set<string>());
  useEffect(() => {
    if (!meeting) {
      dispatch({ type: "activity.clear", id: CALENDAR_ACTIVITY });
      return;
    }
    dispatch({ type: "activity.set", activity: { id: CALENDAR_ACTIVITY, priority: CALENDAR_PRIORITY } });
    if (!announced.current.has(meeting.id) && meeting.start > Date.now()) {
      announced.current.add(meeting.id);
      controller.showPeek(CALENDAR_PEEK, CALENDAR_PEEK_MS);
    }
  }, [meetingId, controller]);
  const meetingShown = Boolean(meeting) && currentActivity?.id === CALENDAR_ACTIVITY;
  // As many as fit under the tab bar: a taller island would be cut flat.
  const coming = fitAgenda(agenda(calendarEvents, Date.now()), Date.now(), MAX_ISLAND_HEIGHT - TAB_BAR_HEIGHT);

  // AI agents: one at work is a live activity, above the music; one that
  // waits for its user, above almost everything. Finishing, or starting to
  // wait, is announced by a peek.
  useEffect(() => startAgents(), []);
  const agentSessions = useAgentSessions();
  const [review, setReview] = useState<{ id: string; keyboard: boolean } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const reviewed = review ? agentSessions.find((session) => session.id === review.id && session.request) : undefined;
  const reviewWithKeyboard = review?.keyboard === true;
  const agentLead = reviewed ? { session: reviewed, more: 0 } : leadSession(agentSessions);
  const agentActive = agentLead !== null;
  const agentWaiting = agentLead ? needsYou(agentLead.session) : false;
  useEffect(() => {
    if (!agentActive) {
      dispatch({ type: "activity.clear", id: AGENTS_ACTIVITY });
      return;
    }
    dispatch({ type: "activity.set", activity: { id: AGENTS_ACTIVITY, priority: agentWaiting ? AGENTS_WAITING_PRIORITY : AGENTS_WORKING_PRIORITY } });
  }, [agentActive, agentWaiting]);
  const agentsShown = agentActive && (Boolean(reviewed) || currentActivity?.id === AGENTS_ACTIVITY);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    listen<string>("agents://review", (event) => {
      dispatch({ type: "launcher.close" });
      setReview({ id: event.payload, keyboard: true });
    }).then((stop) => { if (live) unlisten = stop; else stop(); }).catch(() => {});
    return () => { live = false; unlisten?.(); };
  }, []);
  useEffect(() => {
    if (!review || reviewed) return;
    const timer = setTimeout(() => setReview(null), 150);
    return () => clearTimeout(timer);
  }, [review, reviewed]);
  useEffect(() => {
    if (!reviewWithKeyboard) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setReview(null);
    };
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("keydown", escape);
      agentKeyboard(false).catch(() => {});
    };
  }, [reviewWithKeyboard]);
  const reviewedId = reviewed?.request?.id;
  useEffect(() => {
    if (reviewedId === undefined || !reviewWithKeyboard) return;
    // Windows may give WebView2 the keyboard after the request is rendered.
    const focus = () => {
      const card = stageRef.current?.querySelector<HTMLElement>(`[data-agent-review="${reviewedId}"]`);
      if (card?.isConnected && !card.contains(document.activeElement)) {
        card.focus({ preventScroll: true });
      }
    };
    const frame = requestAnimationFrame(focus);
    const retry = setTimeout(focus, 80);
    window.addEventListener("focus", focus);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(retry);
      window.removeEventListener("focus", focus);
    };
  }, [review, reviewedId, reviewWithKeyboard]);
  // The agents tab follows the session under the pointer, showing its steps.
  // A short wait first: crossing rows with the pointer does not make the panel jump.
  const [agentFocus, setAgentFocus] = useState<string | null>(null);
  const focusTimer = useRef<number | undefined>(undefined);
  const focusAgentRow = (id: string) => {
    clearTimeout(focusTimer.current);
    focusTimer.current = window.setTimeout(() => setAgentFocus(id), AGENT_FOCUS_DELAY_MS);
  };
  useEffect(() => () => clearTimeout(focusTimer.current), []);
  const agentsUsage = useAgentsUsage();
  const agentsPanel = agentsLayout(agentSessions, agentFocus, MAX_ISLAND_HEIGHT - TAB_BAR_HEIGHT, agentsUsage);
  const [agentPeek, setAgentPeek] = useState<AgentSession | null>(null);
  const agentsBefore = useRef(agentSessions);
  useEffect(() => {
    const news = agentNews(agentsBefore.current, agentSessions);
    agentsBefore.current = agentSessions;
    if (!news) return;
    agentSound(news.kind).catch(() => {});
    // A permission held for the island shows as its own card, not a peek.
    if (news.session.request) return;
    setAgentPeek(news.session);
    controller.showPeek(AGENTS_PEEK, news.kind === "done" ? AGENTS_DONE_PEEK_MS : AGENTS_WAITING_PEEK_MS);
  }, [agentSessions, controller]);

  // Development aid: a test opens the island on a tab (see agents.rs, DevOpen).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    let live = true;
    let unlisten: (() => void) | undefined;
    listen<string>("island://dev-open", (e) => {
      if (e.payload === "close") {
        dispatch({ type: "close" });
        return;
      }
      dispatch({ type: "press" });
      dispatch({ type: "tab.select", tab: e.payload as Tab });
    })
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  // A permission or a question to answer shows as its card: a peek still on
  // screen (it started to wait a moment before asking) gives way at once.
  const requestId = agentLead?.session.request?.id ?? null;
  const peekId = state.peek?.id;
  useEffect(() => {
    if (requestId !== null && peekId === AGENTS_PEEK) dispatch({ type: "peek.expire", id: AGENTS_PEEK });
  }, [requestId, peekId]);

  // Claude Code started, and Quiera does not follow it yet: offer to, once.
  const [offer, setOffer] = useState<"ask" | "done" | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    onAgentsOffer(() => {
      setOffer("ask");
      controller.showPeek(AGENTS_OFFER_PEEK, AGENTS_OFFER_MS);
    })
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, [controller]);
  const answerOffer = (connect: boolean) => {
    updateSettings((s) => ({ ...s, agents: { ...s.agents, claudeAsked: true } })).catch(() => {});
    if (!connect) {
      dispatch({ type: "peek.expire", id: AGENTS_OFFER_PEEK });
      return;
    }
    connectClaude(true)
      .then((status) => setOffer(status.claude === "on" ? "done" : "failed"))
      .catch(() => setOffer("failed"))
      .finally(() => controller.showPeek(AGENTS_OFFER_PEEK, AGENTS_OFFER_DONE_MS));
  };

  const surface = reviewed && !state.launcher ? "activity" : surfaceOf(state);
  // What each tab holds: whether it is in the bar, and the bar's width.
  const tabCounts: Partial<Record<Tab, number>> = {
    shelf: shelfItems.length,
    clipboard: clipItems.length,
    notifications: notifItems.length,
    calendar: coming.length,
    agents: agentSessions.length + agentsUsage.length,
    progress: progress.items.length,
  };
  /** The open island is at least as wide as its tab bar (the tabs, and the settings at the end). */
  const tabsWidth = (counts: Partial<Record<Tab, number>>) =>
    TAB_BAR_PADDING + (orderTabs(settings.tabs.order).filter((def) => tabShown(def, state.tab, counts[def.id] ?? 0, hiddenTabs)).length + 1) * TAB_SLOT;

  // Buttons on the closed island (a permission, an offer, a way back to a
  // terminal): hovering them must not open the island under the pointer.
  const agentsButtons =
    (surface === "activity" && agentsShown && Boolean(agentLead?.session.request)) ||
    (surface === "peek" && (state.peek?.id === AGENTS_PEEK || state.peek?.id === AGENTS_OFFER_PEEK));
  const openOnHover = settings.general.openOnHover && !agentsButtons;
  useEffect(() => controller.setOpenOnHover(openOnHover), [controller, openOnHover]);

  // Closed, the island lets clicks go to the window under it (a browser's
  // tabs); the backend says when the pointer rests on it, and it opens.
  const closed = surface === "idle" || surface === "activity" || surface === "peek" || surface === "hidden";
  const passThrough = settings.general.passThrough && closed && !state.hovered && !state.dragging && !reviewed;
  useEffect(() => setIslandPassThrough(passThrough), [passThrough]);
  // The pointer on it shows at once (it grows a little, as when hovered).
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!passThrough) setNear(false);
  }, [passThrough]);
  useEffect(() => {
    let live = true;
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => (live ? stops.push(stop) : stop());
    onIslandRest(() => controller.pointerRest()).then(keep).catch(() => {});
    onIslandNear((on) => setNear(on)).then(keep).catch(() => {});
    // The shortcut: show the island (over a game), or hide it.
    onIslandToggle(() => setForced(!shownRef.current)).then(keep).catch(() => {});
    return () => {
      live = false;
      stops.forEach((stop) => stop());
    };
  }, [controller]);

  // A closed island asks WebView2 to keep its memory low; it is back to
  // normal as soon as the island opens (and the switch costs nothing seen).
  const roomy = surface === "expanded" || surface === "launcher";
  useEffect(() => {
    if (roomy) {
      setIslandMemory(false);
      return;
    }
    const timer = setTimeout(() => setIslandMemory(true), LOW_MEMORY_AFTER_MS);
    return () => clearTimeout(timer);
  }, [roomy]);

  // Keep the expanded Music panel from shrinking out from under the pointer when
  // skipping tracks (e.g. lyrics loading/absent or a brief SMTC blip).
  const mediaOpenSize = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const lyrics = useLyrics(media.state);
  const hasMedia = Boolean(media.state);
  // The controls are always offered: the open panel always has its tabs.
  const showTabs = surface === "expanded";
  const brightness = useBrightness();
  useControlsRefresh(surface === "expanded", surface === "expanded" && state.tab === "controls");
  let size = mediaSize(surface, media.state, lyricsKind(lyrics));
  if (surface !== "expanded" || state.tab !== "home" || welcoming) {
    mediaOpenSize.current = { w: 0, h: 0 };
  } else if (size) {
    mediaOpenSize.current = {
      w: Math.max(mediaOpenSize.current.w, size[0]),
      h: Math.max(mediaOpenSize.current.h, size[1]),
    };
    size = [mediaOpenSize.current.w, mediaOpenSize.current.h, size[2]];
  } else if (mediaOpenSize.current.w > 0 && mediaOpenSize.current.h > 0) {
    size = [mediaOpenSize.current.w, mediaOpenSize.current.h, 30];
  }
  if (surface === "idle" && pin) size = idlePinSize(pin);
  else if (surface === "idle" && weatherInIdle) size = IDLE_WEATHER_SIZE;
  if (surface === "peek" && state.peek?.id.startsWith(SYSTEM_PEEK_PREFIX)) size = systemPeekSize(systemPeek);
  if (surface === "launcher") size = launcherSize(launcherRows);
  if (surface === "activity" && welcoming) size = WELCOME_PILL_SIZE;
  if (surface === "activity" && timing) size = TIMER_ACTIVITY_SIZE;
  if (surface === "activity" && meetingShown) size = CALENDAR_ACTIVITY_SIZE;
  if (surface === "peek" && state.peek?.id === CALENDAR_PEEK) size = CALENDAR_PEEK_SIZE;
  if (surface === "activity" && agentsShown && agentLead) size = agentLead.session.request ? requestSize(agentLead.session) : AGENTS_ACTIVITY_SIZE;
  if (surface === "activity" && activeProgress && !reviewed) size = PROGRESS_SIZE;
  if (surface === "peek" && state.peek?.id === AGENTS_PEEK) size = AGENTS_PEEK_SIZE;
  if (surface === "peek" && state.peek?.id === AGENTS_OFFER_PEEK) size = AGENTS_OFFER_SIZE;
  const barWidth = showTabs ? tabsWidth(tabCounts) : 0;
  if (surface === "expanded") {
    const [w, h, r] =
      state.tab === "performance"
        ? [650, 326, 28]
        : state.tab === "progress"
        ? [460, Math.min(310, 20 + Math.max(1, progress.items.length) * 62), 28]
        : state.tab === "mirror"
        ? MIRROR_SIZE
        : state.tab === "calendar"
        ? CALENDAR_PANEL_SIZE
        : state.tab === "weather"
        ? WEATHER_PANEL_SIZE
        : state.tab === "tools"
        ? TOOLS_PANEL_SIZE
        : state.tab === "agents"
        ? agentsPanel.size
        : state.tab === "timer"
        ? timerPanelSize(timer)
        : state.tab === "shelf"
          ? [...shelfContentSize(shelfItems.length), 26]
          : state.tab === "clipboard"
            ? [...clipboardContentSize(clipItems.length), 26]
            : state.tab === "notifications"
              ? [...notificationsContentSize(notifItems.length), 26]
              : state.tab === "controls"
                ? [...controlsContentSize(controls?.apps.length ?? 0, outputsOpen, brightness != null, controls?.outputs.length ?? 3), 26]
                : state.tab === "devices"
                  ? [...devicesContentSize(devices.length), 26]
                  : welcoming
                  ? WELCOME_SIZE
                  : hasMedia
                    ? (size ?? CLOCK_PANEL_SIZE)
                    : clockPanelSize(weather.data !== null && !hiddenTabs.includes("weather"), coming.length > 0);
    size = showTabs ? [Math.max(w, 300, barWidth), h + TAB_BAR_HEIGHT, r] : [w, h, r];
  }
  const target = risen ? targetFor(surface, state.hovered || (near && passThrough), size) : RISEN;
  const viewSize = targetFor(surface, false, size);
  const tabOffset = showTabs ? TAB_BAR_HEIGHT : 0;

  const [anchor, setAnchor] = useState<ScreenAnchor>("center");
  useEffect(() => {
    let live = true;
    let heard = false;
    let stop: (() => void) | undefined;
    onIslandAnchor((next) => { if (live) { heard = true; setAnchor(next); } }).then((unlisten) => {
      if (!live) { unlisten(); return; }
      stop = unlisten;
      return getIslandAnchor().then((initial) => { if (live && !heard) setAnchor(initial); });
    }).catch(() => {});
    return () => { live = false; stop?.(); };
  }, []);
  const islandBox = targetBox(risen ? target : BIRTH, window.innerWidth, 2, anchor);
  useIslandRegion(islandBox ? [islandBox, ...debugRects] : debugRects, REGION_HOLD_MS);

  const view = viewFor(
    surface,
    { tab: state.tab, dragging: state.dragging, peekId: state.peek?.id ?? null, welcome: welcoming && !reviewed, timer: timing && !reviewed, timerSet: hasTimer },
    { meeting, shown: meetingShown && !reviewed, coming, all: calendarEvents },
    { data: hiddenTabs.includes("weather") ? null : weather.data, unit: settings.weather.unit, showInIdle: weatherInIdle },
    {
      lead: agentLead,
      shown: agentsShown,
      peek: agentPeek,
      layout: agentsPanel,
      usage: agentsUsage,
      onFocus: focusAgentRow,
      // A question is answered on its card: the island closes onto it.
      onShow: (id) => {
        dispatch({ type: "close" });
        setReview({ id, keyboard: false });
      },
      onBack: reviewed ? () => {
        setReview(null);
        dispatch({ type: "press" });
        dispatch({ type: "tab.select", tab: "agents" });
      } : undefined,
      offer: offer && { state: offer, onConnect: () => answerOffer(true), onLater: () => answerOffer(false) },
    },
    {
      active: reviewed ? null : activeProgress,
      items: progress.items,
      open: () => {
        dispatch({ type: "press" });
        dispatch({ type: "tab.select", tab: "progress" });
      },
    },
    pin,
    hasMedia,
    setLauncherRows,
    (tab) => dispatch({ type: "tab.select", tab }),
  );
  const content = risen ? view.content : null;
  const ease = [0.33, 1, 0.68, 1] as const;

  return (
    <div className="island-stage" style={themeStyle(settings.general)} data-anchor={anchor} ref={stageRef}>
      <IslandShell
        key={birth}
        target={target}
        initial={reducedMotion ? target : UNBORN}
        timeScale={timeScale}
        reducedMotion={reducedMotion}
        hoverBox={closed ? islandBox : undefined}
        onPointerEnter={controller.pointerEnter}
        onPointerLeave={controller.pointerLeave}
        onPress={controller.press}
      >
        <AnimatePresence initial={false}>
          {showTabs && (
            <motion.div
              key="tabs"
              className="island-view island-tab-strip"
              style={{ width: barWidth, height: TAB_BAR_HEIGHT }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1, transition: { duration: DURATIONS.contentIn * timeScale, delay: DURATIONS.contentInDelay * timeScale } }}
              exit={{ opacity: 0, transition: { duration: DURATIONS.contentOut * timeScale } }}
            >
              <TabBar
                tab={state.tab}
                hasMedia={hasMedia}
                counts={tabCounts}
                badges={{ agents: agentSessions.filter(needsYou).length, devices: lowBatteryCount(devices) }}
                order={settings.tabs.order}
                hidden={hiddenTabs}
                onSelect={(tab) => dispatch({ type: "tab.select", tab })}
              />
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence initial={false}>
          {content && (
            <motion.div
              key={view.key}
              data-agent-review={reviewedId}
              tabIndex={reviewed ? -1 : undefined}
              className="island-view"
              style={{ top: tabOffset, width: viewSize.width, height: viewSize.height - tabOffset, x: "-50%" }}
              initial={{ opacity: 0, y: showTabs ? 0 : 4, scale: ENTER[surface].scale, filter: `blur(${ENTER[surface].blur}px)` }}
              animate={{
                opacity: 1,
                y: 0,
                scale: 1,
                filter: "blur(0px)",
                transition: {
                  duration: DURATIONS.contentIn * timeScale,
                  delay: DURATIONS.contentInDelay * timeScale,
                  ease,
                },
              }}
              exit={{ opacity: 0, transition: { duration: DURATIONS.contentOut * timeScale } }}
            >
              {content}
            </motion.div>
          )}
        </AnimatePresence>
      </IslandShell>

      {DebugPanel && (
        <Suspense fallback={null}>
          <DebugPanel
          state={state}
          surface={surface}
          controller={controller}
          dispatch={dispatch}
          timeScale={timeScale}
          onTimeScale={setTimeScale}
          onRebirth={() => setBirth((b) => b + 1)}
          islandBox={islandBox}
          onRects={setDebugRects}
          />
        </Suspense>
      )}
    </div>
  );
}
