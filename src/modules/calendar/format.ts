import type { CalendarEvent } from "../../ipc/calendar";
import type { Size } from "../../island/geometry";

const MINUTE = 60_000;
/** A meeting stays announced this long after it starts (time to join). */
export const LATE_MS = 5 * MINUTE;
/** Rows in the open panel, at most. */
export const AGENDA_ROWS = 6;
/** The Calendar tab: mini month grid on the left, selected day's schedule on the right. */
export const CALENDAR_PANEL_SIZE: Size = [598, 260, 26];

export interface DayDate {
  year: number;
  month: number;
  day: number;
}

export interface CalendarCell extends DayDate {
  key: string;
  inMonth: boolean;
  isToday: boolean;
  isWeekend: boolean;
}

/** Local YYYY-MM-DD key for a date or timestamp. */
export function dayKey(year: number, month: number, day: number): string {
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function dayDateOf(ms: number): DayDate {
  const d = new Date(ms);
  return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate() };
}

/**
 * A 6×7 (42-cell) calendar grid for `year`/`month` (0-indexed month).
 * Fixed 6 rows keep the island height steady when stepping through months.
 */
export function monthGrid(year: number, month: number, now: number, weekStartsOn: 0 | 1 = 1): CalendarCell[] {
  const today = dayDateOf(now);
  const firstDow = new Date(year, month, 1).getDay();
  const offset = (firstDow - weekStartsOn + 7) % 7;
  const cells: CalendarCell[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(year, month, 1 - offset + i);
    const y = d.getFullYear();
    const m = d.getMonth();
    const day = d.getDate();
    const dow = d.getDay();
    cells.push({
      year: y,
      month: m,
      day,
      key: dayKey(y, m, day),
      inMonth: y === year && m === month,
      isToday: y === today.year && m === today.month && day === today.day,
      isWeekend: dow === 0 || dow === 6,
    });
  }
  return cells;
}

/** Short 2-letter weekday headers in local order (Monday-first by default). */
export function weekdayLabels(locale = "en-GB", weekStartsOn: 0 | 1 = 1): string[] {
  // 2024-01-07 is a Sunday; 2024-01-08 is a Monday.
  const baseDay = weekStartsOn === 1 ? 8 : 7;
  const labels: string[] = [];
  for (let i = 0; i < 7; i++) {
    const label = new Date(2024, 0, baseDay + i).toLocaleDateString(locale, { weekday: "short" });
    labels.push(label.slice(0, 2));
  }
  return labels;
}

/** Localized short month names (Jan–Dec) for the month/year picker. */
export function monthNames(locale = "en-GB"): string[] {
  return Array.from({ length: 12 }, (_, m) =>
    new Date(2024, m, 1).toLocaleDateString(locale, { month: "short" }),
  );
}

/** ISO-8601 week number (1–53) for a local calendar date. */
export function isoWeekNumber(year: number, month: number, day: number): number {
  const utc = new Date(Date.UTC(year, month, day));
  const dow = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dow);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
}

/** Human-readable event duration like "30m", "1h", "1h 30m", or "" when zero. */
export function formatDuration(start: number, end: number): string {
  const mins = Math.max(0, Math.round((end - start) / MINUTE));
  if (mins === 0) return "";
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
}

/** Events overlapping the local calendar day `[dayStart, nextDayStart)`, all-day first then soonest. */
export function eventsOnDay(events: readonly CalendarEvent[], year: number, month: number, day: number): CalendarEvent[] {
  const start = new Date(year, month, day, 0, 0, 0, 0).getTime();
  const end = new Date(year, month, day + 1, 0, 0, 0, 0).getTime();
  return events
    .filter((e) => (e.end > e.start ? e.start < end && e.end > start : e.start >= start && e.start < end))
    .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start || a.title.localeCompare(b.title));
}

/** Keys (`YYYY-MM-DD`) among `cells` that contain at least one event. */
export function eventDayKeys(events: readonly CalendarEvent[], cells: readonly CalendarCell[]): Set<string> {
  const marked = new Set<string>();
  if (events.length === 0 || cells.length === 0) return marked;
  for (const cell of cells) {
    const start = new Date(cell.year, cell.month, cell.day, 0, 0, 0, 0).getTime();
    const end = new Date(cell.year, cell.month, cell.day + 1, 0, 0, 0, 0).getTime();
    for (const e of events) {
      const overlaps = e.end > e.start ? e.start < end && e.end > start : e.start >= start && e.start < end;
      if (overlaps) {
        marked.add(cell.key);
        break;
      }
    }
  }
  return marked;
}

/** The meeting to announce: starting within `remindMs`, or started a moment ago. */
export function nextMeeting(events: readonly CalendarEvent[], now: number, remindMs: number): CalendarEvent | null {
  let best: CalendarEvent | null = null;
  for (const e of events) {
    if (e.allDay) continue;
    const until = Math.min(Math.max(e.end, e.start + MINUTE), e.start + LATE_MS);
    if (e.start - now > remindMs || now >= until) continue;
    if (!best || e.start < best.start) best = e;
  }
  return best;
}

/** Whole minutes until `start`, rounded up: 8 min 10 s is "9 min". */
export function minutesUntil(start: number, now: number): number {
  return Math.max(0, Math.ceil((start - now) / MINUTE));
}

/** The coming events: the ones not over yet, soonest first. */
export function agenda(events: readonly CalendarEvent[], now: number, rows = AGENDA_ROWS): CalendarEvent[] {
  return events.filter((e) => e.end > now || (e.end === e.start && e.start + LATE_MS > now)).slice(0, rows);
}

function dayStart(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 0 today, 1 tomorrow… in local days. */
export function daysFrom(ms: number, now: number): number {
  return Math.round((dayStart(ms) - dayStart(now)) / 86_400_000);
}

/** The agenda in days: each day's label and its events. */
export function byDay(events: readonly CalendarEvent[], now: number): { day: number; events: CalendarEvent[] }[] {
  const days: { day: number; events: CalendarEvent[] }[] = [];
  for (const e of events) {
    const day = Math.max(0, daysFrom(e.start, now));
    const last = days[days.length - 1];
    if (last?.day === day) last.events.push(e);
    else days.push({ day, events: [e] });
  }
  return days;
}

/** "10:00", in the language's way. */
export function clock(ms: number, locale?: string): string {
  return new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
}

/** The open panel: a header bar, a title line per day, a row per event (as calendar.css lays them out). */
export function agendaSize(days: number, rows: number, hasLinks = true): Size {
  if (rows === 0) return hasLinks ? [420, 102, 26] : [430, 174, 26];
  return [420, 48 + days * 22 + Math.max(0, days - 1) * 2 + rows * 46, 26];
}

/** The coming events that fit in `maxHeight`: the latest ones give way. */
export function fitAgenda(events: readonly CalendarEvent[], now: number, maxHeight: number): CalendarEvent[] {
  const list = [...events];
  while (list.length > 1 && agendaSize(byDay(list, now).length, list.length, true)[1] > maxHeight) list.pop();
  return list;
}
