import { performanceSnapshot, type Metric, type PerformanceSnapshot, type SampleRequest } from "../../ipc/performance";

export const HISTORY_MS = 60_000;
const CLOCK_JUMP_MS = 8_000;

/** Compact scalar point kept in the 60s ring buffer (no process lists or strings). */
export interface HistoryPoint {
  cpu: number | null;
  gpu: number | null;
  memoryPct: number | null;
  diskRead: number | null;
  diskWrite: number | null;
  received: number | null;
  sent: number | null;
  batteryPct: number | null;
}

export function toHistoryPoint(s: PerformanceSnapshot): HistoryPoint {
  return {
    cpu: s.cpu,
    gpu: s.gpu,
    memoryPct: s.memoryUsed == null || !s.memoryTotal ? null : (100 * s.memoryUsed) / s.memoryTotal,
    diskRead: s.diskRead ?? null,
    diskWrite: s.diskWrite ?? null,
    received: s.received,
    sent: s.sent,
    batteryPct: s.battery?.percent ?? null,
  };
}

export interface Sample {
  at: number;
  session: string;
  point: HistoryPoint;
}

export interface MonitorState {
  history: Sample[];
  latest: PerformanceSnapshot | null;
  processMetric: Metric | null;
  processObservations: number;
  observations: number;
  failed: boolean;
}

interface Watcher {
  metric: Metric;
  panel: boolean;
}

export function createMonitor(collect = performanceSnapshot) {
  let state: MonitorState = { history: [], latest: null, processMetric: null, processObservations: 0, observations: 0, failed: false };
  const listeners = new Set<() => void>();
  let watcher: Watcher | null = null;
  let backgroundEnabled = false;
  let session: string | null = null;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let lastStart = 0;

  function activeRequest(): SampleRequest | null {
    if (!session) return null;
    if (watcher) {
      return {
        session,
        metric: watcher.metric,
        panel: watcher.panel,
        background: !watcher.panel && backgroundEnabled,
      };
    }
    if (backgroundEnabled) {
      return { session, metric: "cpu", panel: false, background: true };
    }
    return null;
  }

  function publish(next: MonitorState) {
    state = next;
    listeners.forEach((listener) => listener());
  }

  function trimHistory(now: number): Sample[] {
    return state.history.filter((s) => s.at >= now - HISTORY_MS && s.at <= now);
  }

  function resetAll() {
    clearTimeout(timer);
    timer = undefined;
    lastStart = 0;
    publish({
      history: trimHistory(Date.now()),
      latest: null,
      processMetric: null,
      processObservations: 0,
      observations: 0,
      failed: false,
    });
  }

  function sync() {
    const needed = watcher !== null || backgroundEnabled;
    if (!needed) {
      session = null;
      generation++;
      resetAll();
      return;
    }
    if (!session) {
      session = crypto.randomUUID();
      lastStart = 0;
    }
    if (!watcher?.panel && (state.processMetric !== null || state.processObservations !== 0)) {
      publish({ ...state, processMetric: null, processObservations: 0 });
    }
    clearTimeout(timer);
    timer = undefined;
    void poll();
  }

  async function poll() {
    const request = activeRequest();
    if (!request || running) return;
    running = true;
    const myGen = generation;
    const now = Date.now();
    if (lastStart && (now - lastStart > CLOCK_JUMP_MS || now < lastStart)) {
      session = crypto.randomUUID();
      request.session = session;
      resetAll();
    }
    lastStart = now;
    const metric = request.metric;
    try {
      const snapshot = await collect({ ...request });
      if (myGen !== generation || session !== request.session) return;
      const current = activeRequest();
      if (!current) return;
      // If we upgraded from non-panel to panel mid-flight, discard the lighter reply
      // and immediately fetch a full panel snapshot.
      if (current.panel && !request.panel) return;
      const at = Date.now();
      if (at - now > CLOCK_JUMP_MS || at < now) {
        session = crypto.randomUUID();
        resetAll();
        return;
      }
      const history = trimHistory(at);
      history.push({ at, session: request.session, point: toHistoryPoint(snapshot) });
      const processMetric = request.panel && (metric === "cpu" || metric === "memory" || metric === "gpu") ? metric : null;
      const processObservations =
        processMetric === null
          ? 0
          : state.processMetric === processMetric
            ? state.processObservations + 1
            : 1;
      publish({
        history,
        latest: snapshot,
        processMetric,
        processObservations,
        observations: state.observations + 1,
        failed: false,
      });
    } catch {
      if (myGen === generation && activeRequest()) {
        session = crypto.randomUUID();
        lastStart = 0;
        publish({
          ...state,
          history: trimHistory(Date.now()),
          latest: null,
          processMetric: null,
          processObservations: 0,
          observations: 0,
          failed: true,
        });
      }
    } finally {
      running = false;
      const next = activeRequest();
      if (!next) {
        clearTimeout(timer);
        timer = undefined;
      } else if (myGen !== generation || (next.panel && !request.panel)) {
        void poll();
      } else {
        timer = setTimeout(poll, next.panel ? 1_000 : 2_000);
      }
    }
  }

  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setBackground(enabled: boolean) {
      if (backgroundEnabled === enabled) return;
      backgroundEnabled = enabled;
      sync();
    },
    select(metric: Metric) {
      if (watcher?.panel) watcher.metric = metric;
    },
    watch(metric: Metric, panel: boolean) {
      const next: Watcher = { metric, panel };
      const wasActive = watcher !== null || backgroundEnabled;
      const switchingSurface = watcher !== null && watcher.panel !== panel;
      watcher = next;
      if (!wasActive || (!backgroundEnabled && switchingSurface)) {
        session = crypto.randomUUID();
        generation++;
        resetAll();
      } else if (panel) {
        generation++;
      }
      sync();
      return () => {
        if (watcher === next) {
          watcher = null;
          if (!backgroundEnabled) {
            generation++;
          }
          sync();
        }
      };
    },
  };
}

export const monitor = createMonitor();
