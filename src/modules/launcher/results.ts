import type { FileHit, LauncherApp } from "../../ipc/launcher";
import type { ClipItem } from "../../ipc/clipboard";
import type { SavedEntry } from "../../ipc/settings";
import { timerRequests } from "../timer/duration";
import { convertCurrency, convertUnit, parseCurrencyQuery } from "../tools/convert";
import { calculate } from "./calc";
import { normalize, rank } from "./search";

export type Result =
  | { kind: "timer"; id: string; ms: number; pomodoro: boolean }
  | { kind: "calc"; id: string; value: number }
  | { kind: "unit"; id: string; formatted: string; from: string; to: string }
  | { kind: "currency"; id: string; formatted: string; from: string; to: string }
  | { kind: "translate"; id: string; translated: string; targetLabel: string; loading?: boolean }
  | { kind: "app"; id: string; app: LauncherApp }
  | { kind: "file"; id: string; file: FileHit }
  | { kind: "web"; id: string; query: string }
  | { kind: "agent"; id: string; agent: "claude" | "codex"; task: string }
  | { kind: "settings"; id: string }
  | { kind: "clipboard"; id: string }
  | { kind: "review"; id: string }
  | { kind: "clip"; id: string; item: ClipItem }
  | SavedResult;

type SavedResult = { kind: "quicklink" | "snippet"; id: string; index: number; name: string };

export function clipboardQuery(query: string): string | null {
  const match = /^(?:clip|clipboard|presse-papiers)(?:[\s:]+(.*))?$/i.exec(query.trim());
  return match ? (match[1] ?? "").trim() : null;
}

/** Words that open Quiera's own settings. */
const SETTINGS_WORDS = ["reglages", "parametres", "settings", "preferences", "quiera"];

/** Whether the query asks for Quiera's settings ("régl", "paramètres"…). */
export function asksForSettings(query: string): boolean {
  const q = normalize(query).trim();
  return q.length >= 3 && SETTINGS_WORDS.some((word) => word.startsWith(q) || q.startsWith(word));
}

/**
 * "claude fix the tests", "codex: write the docs": a task for an agent,
 * started in a new terminal.
 */
export function agentRequest(query: string): { agent: "claude" | "codex"; task: string } | null {
  const match = /^\s*(claude|codex)\b[\s:,]+(.+)$/i.exec(query);
  if (!match) return null;
  const task = match[2].trim();
  return task ? { agent: match[1].toLowerCase() as "claude" | "codex", task } : null;
}

/** What fits in the window under the search bar. */
export const MAX_ROWS = 7;
/** Apps shown at most, so files keep room. */
const MAX_APPS = 3;

/**
 * The list under the search bar: a timer or a calculation when the text is
 * one, the best apps, then files, and always a web search last.
 */
export function compose(
  query: string,
  apps: LauncherApp[],
  files: FileHit[],
  usage: Record<string, number>,
  saved?: {
    quicklinks: SavedEntry[];
    snippets: SavedEntry[];
    clips: ClipItem[];
    clipboardEnabled: boolean;
    rates?: Record<string, number> | null;
    translation?: { translated: string; targetLabel: string; loading?: boolean } | null;
  },
): Result[] {
  const q = query.trim();
  if (saved && clipboardQuery(q) !== null) {
    return saved.clips.map((item) => ({ kind: "clip", id: `clip:${item.id}`, item }));
  }
  const normalized = normalize(q);
  const savedResults = (kind: "quicklink" | "snippet", entries: SavedEntry[]): SavedResult[] =>
    entries.flatMap((entry, index) => normalize(entry.name).includes(normalized)
      ? [{ kind, id: `${kind}:${index}`, index, name: entry.name }]
      : []);
  const quicklinks = savedResults("quicklink", saved?.quicklinks ?? []);
  if (!q) {
    const actions: Result[] = saved?.clipboardEnabled ? [{ kind: "clipboard", id: "clipboard" }] : [];
    return [...actions, ...quicklinks].slice(0, MAX_ROWS);
  }
  const list: Result[] = [];
  const asked = agentRequest(q);
  if (asked) list.push({ kind: "agent", id: `agent:${asked.agent}`, ...asked });
  if (asksForSettings(q)) list.push({ kind: "settings", id: "settings" });
  if (saved && /^(review|approval[s]?|demandes?)$/i.test(q)) list.push({ kind: "review", id: "review" });
  for (const { ms, pomodoro } of timerRequests(q)) list.push({ kind: "timer", id: `timer:${ms}:${pomodoro}`, ms, pomodoro });
  const value = calculate(q);
  if (value !== null) list.push({ kind: "calc", id: "calc", value });
  const unit = convertUnit(q);
  if (unit) list.push({ kind: "unit", id: "unit", formatted: unit.formatted, from: unit.from, to: unit.to });
  if (saved?.rates) {
    const curQuery = parseCurrencyQuery(q, saved.rates);
    if (curQuery) {
      const converted = convertCurrency(curQuery, saved.rates);
      if (converted) {
        list.push({
          kind: "currency",
          id: "currency",
          formatted: converted.formatted,
          from: converted.from,
          to: converted.to,
        });
      }
    }
  }
  if (saved?.translation) {
    list.push({
      kind: "translate",
      id: "translate",
      translated: saved.translation.translated,
      targetLabel: saved.translation.targetLabel,
      loading: saved.translation.loading,
    });
  }
  const snippets = savedResults("snippet", saved?.snippets ?? []);
  const exact = (result: SavedResult) => normalize(result.name) === normalized;
  const matches = [...quicklinks, ...snippets]
    .sort((a, b) => Number(exact(b)) - Number(exact(a)))
    .slice(0, 3);
  list.unshift(...matches.filter(exact));
  list.push(...matches.filter((result) => !exact(result)));
  list.splice(MAX_ROWS - 1);
  const appLimit = Math.min(MAX_APPS, MAX_ROWS - 1 - list.length);
  if (appLimit > 0) {
    for (const app of rank(apps, q, usage, appLimit)) list.push({ kind: "app", id: `app:${app.key}`, app });
  }
  const room = MAX_ROWS - 1 - list.length;
  for (const file of files.slice(0, Math.max(room, 0))) {
    list.push({ kind: "file", id: `file:${file.generation}:${file.id}`, file });
  }
  list.push({ kind: "web", id: "web", query: q });
  return list;
}
