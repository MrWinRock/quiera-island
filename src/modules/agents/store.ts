/** The agents' sessions, shared by the island's views, and a clock for their durations. */
import { useEffect, useState, useSyncExternalStore } from "react";
import { getAgentSessions, getAgentsUsage, refreshAgentsUsage, onAgentSessions, onAgentsUsage, type AgentSession, type AgentUsage } from "../../ipc/agents";

let sessions: AgentSession[] = [];
let usage: AgentUsage[] = [];
let started = false;
const listeners = new Set<() => void>();

function publish(next: AgentSession[]) {
  sessions = next;
  for (const l of listeners) l();
}

function publishUsage(next: AgentUsage[]) {
  usage = next;
  for (const l of listeners) l();
}

type RefreshState = "idle" | "loading" | "failed" | "unchanged" | "updated";
let refreshState: RefreshState = "idle";
let resetFeedback: ReturnType<typeof setTimeout> | undefined;

function setRefresh(state: RefreshState) {
  refreshState = state;
  for (const listener of listeners) listener();
}

/** One request for the whole island, even when the panel closes and reopens. */
export async function reloadUsage() {
  if (refreshState === "loading") return;
  clearTimeout(resetFeedback);
  setRefresh("loading");
  const previous = usage;
  const minimum = new Promise<void>((resolve) => setTimeout(resolve, 400));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let result: RefreshState;
  try {
    const next = await Promise.race([
      refreshAgentsUsage(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Usage refresh timed out")), 12_000);
      }),
    ]);
    // An event may already have delivered this snapshot or a newer one.
    if (usage === previous) publishUsage(next);
    result = usage.some((item) => item.updated > (previous.find((u) => u.agent === item.agent)?.updated ?? 0))
      ? "updated" : "unchanged";
  } catch {
    result = "failed";
  } finally {
    clearTimeout(timeout);
  }
  await minimum;
  setRefresh(result);
  resetFeedback = setTimeout(() => setRefresh("idle"), 2500);
}

export function useRefreshState() {
  return useSyncExternalStore(subscribe, () => refreshState);
}

export function startAgents(): void {
  if (started) return;
  started = true;
  // Listen first, then ask: an update between the two is not missed.
  onAgentSessions(publish)
    .then(() => getAgentSessions())
    .then(publish)
    .catch(() => {});
  onAgentsUsage(publishUsage)
    .then(() => getAgentsUsage())
    .then(publishUsage)
    .catch(() => {});
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAgentSessions(): AgentSession[] {
  return useSyncExternalStore(subscribe, () => sessions);
}

/** How much of each AI's usage limits is used, as last heard. */
export function useAgentsUsage(): AgentUsage[] {
  return useSyncExternalStore(subscribe, () => usage);
}

/** The time, every 10 seconds: enough for minutes of work. */
export function useAgentsNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
