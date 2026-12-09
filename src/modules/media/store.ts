/**
 * One subscription to the backend's media state, shared by every view.
 * Holds the accent colour of the current cover and an optimistic play
 * state, so the play button answers before the app confirms.
 */
import { useSyncExternalStore } from "react";
import { getMedia, onMedia, type MediaState, type RepeatMode } from "../../ipc/media";
import { extractAccent, NEUTRAL_ACCENT } from "./accent";

export interface MediaSnapshot {
  /** undefined until the backend has answered once. */
  state: MediaState | null | undefined;
  accent: string;
}

let snapshot: MediaSnapshot = { state: undefined, accent: NEUTRAL_ACCENT };
const listeners = new Set<() => void>();
let started = false;
let accentFor: string | null = null;
let nullTimer: ReturnType<typeof setTimeout> | null = null;
let skipUntil = 0;

/** Brief SMTC dropouts during track navigation must not drop the open player to the clock. */
const NULL_GRACE_MS = 900;
const SKIP_NULL_GRACE_MS = 2500;
const SKIP_WINDOW_MS = 3000;

function clearNullTimer() {
  if (nullTimer !== null) {
    clearTimeout(nullTimer);
    nullTimer = null;
  }
}

function publish(next: MediaSnapshot) {
  snapshot = next;
  for (const l of listeners) l();
}

function applyState(state: MediaState | null) {
  publish({ ...snapshot, state });
  const art = state?.artwork ?? null;
  if (art === accentFor) return;
  accentFor = art;
  if (!art) {
    publish({ ...snapshot, accent: NEUTRAL_ACCENT });
    return;
  }
  void extractAccent(art).then((accent) => {
    if (accentFor === art) publish({ ...snapshot, accent });
  });
}

function receive(state: MediaState | null) {
  if (state !== null) {
    clearNullTimer();
    applyState(state);
    return;
  }
  if (!snapshot.state) {
    clearNullTimer();
    applyState(null);
    return;
  }
  if (nullTimer !== null) return;
  const delay = Date.now() < skipUntil ? SKIP_NULL_GRACE_MS : NULL_GRACE_MS;
  nullTimer = setTimeout(() => {
    nullTimer = null;
    applyState(null);
  }, delay);
}

/** Notes that the user just clicked Previous/Next so brief SMTC gaps keep the player alive. */
export function markMediaSkip(): void {
  skipUntil = Date.now() + SKIP_WINDOW_MS;
}

/** Starts listening; later calls do nothing. */
export function startMedia(): void {
  if (started) return;
  started = true;
  onMedia(receive)
    .then(() => getMedia())
    .then((state) => {
      // An event may already have arrived; it is newer than this answer.
      if (snapshot.state === undefined) receive(state);
    })
    .catch(() => receive(null));
}

/** Flips the play state at once; the next backend state confirms or corrects it. */
export function setOptimisticPlaying(playing: boolean): void {
  if (!snapshot.state) return;
  publish({ ...snapshot, state: { ...snapshot.state, playing } });
}

/** Flips the shuffle state at once; the next backend state confirms or corrects it. */
export function setOptimisticShuffle(shuffle: boolean): void {
  if (!snapshot.state) return;
  publish({ ...snapshot, state: { ...snapshot.state, shuffle } });
}

/** Advances the repeat state at once; the next backend state confirms or corrects it. */
export function setOptimisticRepeat(repeat: RepeatMode): void {
  if (!snapshot.state) return;
  publish({ ...snapshot, state: { ...snapshot.state, repeat } });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMedia(): MediaSnapshot {
  return useSyncExternalStore(subscribe, () => snapshot);
}
