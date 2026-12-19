/**
 * Shared live exchange rates store used by both the Tools tab and Launcher.
 */
import { useSyncExternalStore } from "react";
import { getCurrencyRates, type CurrencyRates } from "../../ipc/tools";

export interface RatesState {
  data: CurrencyRates | null;
  loading: boolean;
  error: string | null;
}

let state: RatesState = { data: null, loading: false, error: null };
const listeners = new Set<() => void>();

function publish() {
  for (const l of listeners) l();
}

export function ensureRates(force = false): Promise<void> {
  if (state.loading) return Promise.resolve();
  if (!force && state.data) return Promise.resolve();
  state = { ...state, loading: true, error: null };
  publish();
  return getCurrencyRates(force)
    .then((data) => {
      state = { data, loading: false, error: null };
      publish();
    })
    .catch((err) => {
      state = { ...state, loading: false, error: String(err) };
      publish();
    });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRates(): RatesState {
  return useSyncExternalStore(subscribe, () => state);
}
