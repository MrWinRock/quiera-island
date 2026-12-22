import { useEffect, useMemo, useRef, useState } from "react";
import { checkCalendarLink, refreshCalendar, type CalendarEvent } from "../../ipc/calendar";
import { setIslandKeyboard } from "../../ipc/island";
import { openLink } from "../../ipc/notifications";
import type { WeekStart } from "../../ipc/settings";
import type { Size } from "../../island/geometry";
import { updateSettings, useSettings } from "../../settings/store";
import { localeOf, useLang, useT } from "../../i18n";
import { RefreshIcon } from "../devices/icons";
import {
  agenda,
  clock,
  dayDateOf,
  dayKey,
  daysFrom,
  eventDayKeys,
  eventsOnDay,
  formatDuration,
  isoWeekNumber,
  minutesUntil,
  monthGrid,
  monthNames,
  weekdayLabels,
  type DayDate,
} from "./format";
import { useCalendarNow } from "./store";
import "./calendar.css";

const ignore = () => {};

/** The closed island before a meeting. */
export const CALENDAR_ACTIVITY_SIZE: Size = [250, 34, 17];
/** The peek when the reminder starts. */
export const CALENDAR_PEEK_SIZE: Size = [380, 52, 24];

type PickerMode = "days" | "months" | "years";

const SERVICES: Record<NonNullable<CalendarEvent["service"]>, string> = {
  teams: "Teams",
  meet: "Meet",
  zoom: "Zoom",
  webex: "Webex",
};

const REMIND_OPTIONS = [5, 10, 15, 30] as const;

export function CalendarIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="5" width="17" height="15.5" rx="3" />
      <path d="M3.5 10h17M8 3v4M16 3v4" />
    </svg>
  );
}

function Chevron({ dir }: { dir: "prev" | "next" | "down" }) {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dir === "prev" ? (
        <path d="m15 18-6-6 6-6" />
      ) : dir === "next" ? (
        <path d="m9 18 6-6-6-6" />
      ) : (
        <path d="m6 9 6 6 6-6" />
      )}
    </svg>
  );
}

function SlidersMiniIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 7h8m4 0h4M4 17h4m4 0h8" />
      <circle cx="14" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

function PinIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 21s-6-5.5-6-10.5a6 6 0 1 1 12 0C18 15.5 12 21 12 21Z" />
      <circle cx="12" cy="10.5" r="2" />
    </svg>
  );
}

function ClockMiniIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function linkSummary(link: string): string {
  let host = "";
  try {
    host = new URL(link.replace(/^webcal:/i, "https:")).hostname;
  } catch {
    return "Calendar";
  }
  const name = host.includes("google.")
    ? "Google"
    : host.includes("outlook.") || host.includes("office365.")
      ? "Outlook"
      : host.includes("icloud.")
        ? "iCloud"
        : host;
  const end = link.replace(/\.ics$/i, "").slice(-4);
  return `${name} · …${end}`;
}

function Join({ event, compact = false, label }: { event: CalendarEvent; compact?: boolean; label?: string }) {
  const t = useT().calendar;
  if (!event.join) return null;
  const join = event.join;
  return (
    <button
      type="button"
      className={`cal-join ${compact ? "cal-join--compact" : ""}`}
      title={event.service ? SERVICES[event.service] : undefined}
      onClick={(e) => {
        e.stopPropagation();
        openLink(join).catch(ignore);
      }}
    >
      {label ?? t.join}
    </button>
  );
}

/** "in 8 min", or "Now" once it started. */
function useCountdown(event: CalendarEvent): string {
  const t = useT().calendar;
  const now = useCalendarNow();
  const minutes = minutesUntil(event.start, now);
  return minutes > 0 ? t.inMinutes(minutes) : t.now;
}

/** The closed island: the meeting, and how long until it starts. */
export function CalendarActivity({ event }: { event: CalendarEvent }) {
  const countdown = useCountdown(event);
  return (
    <div className="cal-activity">
      <CalendarIcon size={16} />
      <span className="cal-activity-title">{event.title}</span>
      <span className="cal-activity-when">{countdown}</span>
    </div>
  );
}

/** The reminder: the meeting, when, and a way in. */
export function CalendarPeek({ event }: { event: CalendarEvent }) {
  const countdown = useCountdown(event);
  return (
    <div className="cal-peek">
      <span className="cal-peek-icon">
        <CalendarIcon size={18} />
      </span>
      <span className="cal-peek-text">
        <span className="cal-peek-title">{event.title}</span>
        <span className="cal-peek-when">{countdown}</span>
      </span>
      <Join event={event} compact />
    </div>
  );
}

/** The calendar tab: interactive month/year calendar on the left, day agenda / event details / quick settings on the right. */
export function CalendarPanel({ events }: { events: readonly CalendarEvent[] }) {
  const messages = useT();
  const t = messages.calendar;
  const calSettings = messages.settings.calendar;
  const locale = localeOf(useLang());
  const now = useCalendarNow();
  const calendarPrefs = useSettings().calendar;
  const links = calendarPrefs.links;
  const weekStartsOn: 0 | 1 = calendarPrefs.weekStart === "sunday" ? 0 : 1;
  const showWeekNumbers = calendarPrefs.showWeekNumbers;

  const today = dayDateOf(now);
  const todayKey = dayKey(today.year, today.month, today.day);
  const [selected, setSelected] = useState<DayDate>(() => today);
  const [viewMonth, setViewMonth] = useState<{ year: number; month: number }>(() => ({
    year: today.year,
    month: today.month,
  }));
  const [pickerMode, setPickerMode] = useState<PickerMode>("days");
  const [yearPageStart, setYearPageStart] = useState(() => Math.floor(today.year / 12) * 12);
  const [activeEventId, setActiveEventId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const lastTodayKey = useRef(todayKey);
  const lastWheelAt = useRef(0);

  const [refreshing, setRefreshing] = useState(false);
  const [draft, setDraft] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => setIslandKeyboard(false), []);

  // Follow midnight rollover when the user was still sitting on today.
  useEffect(() => {
    const prevKey = lastTodayKey.current;
    if (prevKey === todayKey) return;
    lastTodayKey.current = todayKey;
    setSelected((cur) => {
      if (dayKey(cur.year, cur.month, cur.day) === prevKey) {
        setViewMonth({ year: today.year, month: today.month });
        return today;
      }
      return cur;
    });
  }, [todayKey, today.year, today.month, today.day]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (activeEventId) {
        e.stopPropagation();
        setActiveEventId(null);
      } else if (settingsOpen) {
        e.stopPropagation();
        setSettingsOpen(false);
      } else if (pickerMode !== "days") {
        e.stopPropagation();
        setPickerMode("days");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeEventId, settingsOpen, pickerMode]);

  const doRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    refreshCalendar()
      .catch(ignore)
      .finally(() => setTimeout(() => setRefreshing(false), 500));
  };

  const addLink = async () => {
    const trimmed = draft.trim();
    if (!trimmed || checking) return;
    if (links.includes(trimmed)) {
      setError(calSettings.already);
      return;
    }
    setChecking(true);
    setError(null);
    try {
      await checkCalendarLink(trimmed);
      await updateSettings((s) => ({
        ...s,
        calendar: { ...s.calendar, links: [...s.calendar.links, trimmed] },
      }));
      setDraft("");
      setIslandKeyboard(false);
    } catch (e) {
      setError(calSettings.failed(String(e)));
    } finally {
      setChecking(false);
    }
  };

  const removeLink = (gone: string) => {
    updateSettings((s) => ({
      ...s,
      calendar: { ...s.calendar, links: s.calendar.links.filter((l) => l !== gone) },
    })).catch(ignore);
  };

  const setWeekStart = (weekStart: WeekStart) => {
    updateSettings((s) => ({ ...s, calendar: { ...s.calendar, weekStart } })).catch(ignore);
  };

  const setShowWeekNumbers = (show: boolean) => {
    updateSettings((s) => ({ ...s, calendar: { ...s.calendar, showWeekNumbers: show } })).catch(ignore);
  };

  const setRemindMinutes = (remindMinutes: number) => {
    updateSettings((s) => ({ ...s, calendar: { ...s.calendar, remindMinutes } })).catch(ignore);
  };

  const stepMonth = (delta: number) => {
    setViewMonth(({ year, month }) => {
      const next = new Date(year, month + delta, 1);
      return { year: next.getFullYear(), month: next.getMonth() };
    });
  };

  const pickDay = (d: DayDate) => {
    setSelected(d);
    setActiveEventId(null);
    setSettingsOpen(false);
    setPickerMode("days");
    if (d.year !== viewMonth.year || d.month !== viewMonth.month) {
      setViewMonth({ year: d.year, month: d.month });
    }
  };

  const jumpToToday = () => {
    setSelected(today);
    setViewMonth({ year: today.year, month: today.month });
    setPickerMode("days");
    setActiveEventId(null);
  };

  const openEventDetail = (event: CalendarEvent) => {
    const d = dayDateOf(event.start);
    setSelected(d);
    if (d.year !== viewMonth.year || d.month !== viewMonth.month) {
      setViewMonth({ year: d.year, month: d.month });
    }
    setSettingsOpen(false);
    setCopiedLink(false);
    setActiveEventId(event.id);
  };

  const copyMeetingLink = (url: string) => {
    navigator.clipboard.writeText(url).then(() => {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1400);
    }).catch(ignore);
  };

  const selectedKey = dayKey(selected.year, selected.month, selected.day);
  const awayFromToday =
    viewMonth.year !== today.year ||
    viewMonth.month !== today.month ||
    selectedKey !== todayKey ||
    pickerMode !== "days";

  const weekdays = useMemo(() => weekdayLabels(locale, weekStartsOn), [locale, weekStartsOn]);
  const months = useMemo(() => monthNames(locale), [locale]);
  const cells = useMemo(
    () => monthGrid(viewMonth.year, viewMonth.month, now, weekStartsOn),
    [viewMonth.year, viewMonth.month, todayKey, weekStartsOn],
  );
  const weekRows = useMemo(() => {
    const rows: { week: number; days: typeof cells }[] = [];
    for (let i = 0; i < 6; i++) {
      const slice = cells.slice(i * 7, i * 7 + 7);
      // ISO week of the row's Thursday (or first Monday-based anchor) gives the accurate ISO week.
      const anchor = slice[3] ?? slice[0];
      rows.push({ week: isoWeekNumber(anchor.year, anchor.month, anchor.day), days: slice });
    }
    return rows;
  }, [cells]);

  const markedDays = useMemo(() => eventDayKeys(events, cells), [events, cells]);
  const dayEvents = useMemo(
    () => eventsOnDay(events, selected.year, selected.month, selected.day),
    [events, selected.year, selected.month, selected.day],
  );
  const activeEvent = useMemo(
    () => (activeEventId ? events.find((e) => e.id === activeEventId) ?? null : null),
    [events, activeEventId],
  );
  const upNext = useMemo(
    () =>
      agenda(events, now, 4)
        .filter((e) => {
          const d = dayDateOf(e.start);
          return dayKey(d.year, d.month, d.day) !== selectedKey;
        })
        .slice(0, 2),
    [events, now, selectedKey],
  );

  const monthTitle = new Date(viewMonth.year, viewMonth.month, 1).toLocaleDateString(locale, {
    month: "long",
    year: "numeric",
  });

  const selectedDateObj = new Date(selected.year, selected.month, selected.day);
  const selectedDiff = daysFrom(selectedDateObj.getTime(), now);
  const shortDate = selectedDateObj.toLocaleDateString(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(selected.year !== today.year ? { year: "numeric" } : {}),
  });
  const selectedHeading =
    selectedDiff === 0
      ? `${t.today} · ${shortDate}`
      : selectedDiff === 1
        ? `${t.tomorrow} · ${shortDate}`
        : selectedDiff === -1
          ? `${t.yesterday} · ${shortDate}`
          : shortDate;

  const upcomingDayLabel = (start: number) => {
    const diff = daysFrom(start, now);
    if (diff === 0) return t.today;
    if (diff === 1) return t.tomorrow;
    return new Date(start).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
  };

  const togglePicker = () => {
    if (pickerMode === "days") {
      setPickerMode("months");
    } else if (pickerMode === "months") {
      setYearPageStart(Math.floor(viewMonth.year / 12) * 12);
      setPickerMode("years");
    } else {
      setPickerMode("days");
    }
  };

  const stepPicker = (delta: number) => {
    if (pickerMode === "days") stepMonth(delta);
    else if (pickerMode === "months") setViewMonth((v) => ({ ...v, year: v.year + delta }));
    else setYearPageStart((y) => y + delta * 12);
  };

  return (
    <div className="cal-panel" onClick={(e) => e.stopPropagation()}>
      <div className="cal-split">
        <div
          className={`cal-month-card ${showWeekNumbers ? "cal-month-card--weeks" : ""}`}
          onWheel={(e) => {
            if (Math.abs(e.deltaY) < 8) return;
            const ts = Date.now();
            if (ts - lastWheelAt.current < 180) return;
            lastWheelAt.current = ts;
            stepPicker(e.deltaY > 0 ? 1 : -1);
          }}
        >
          <div className="cal-month-head">
            <button
              type="button"
              className={`cal-month-trigger ${pickerMode !== "days" ? "cal-month-trigger--open" : ""}`}
              title={pickerMode === "days" ? t.pickMonthYear : t.pickYear}
              onClick={togglePicker}
            >
              <span>
                {pickerMode === "days"
                  ? monthTitle
                  : pickerMode === "months"
                    ? String(viewMonth.year)
                    : `${yearPageStart} – ${yearPageStart + 11}`}
              </span>
              <Chevron dir="down" />
            </button>
            <div className="cal-month-nav">
              {awayFromToday && (
                <button
                  type="button"
                  className="cal-today-btn"
                  title={t.jumpToday}
                  onClick={jumpToToday}
                >
                  {t.today}
                </button>
              )}
              <button
                type="button"
                className="cal-nav-btn"
                aria-label={pickerMode === "days" ? t.prevMonth : pickerMode === "months" ? t.prevYear : t.prevYears}
                title={pickerMode === "days" ? t.prevMonth : pickerMode === "months" ? t.prevYear : t.prevYears}
                onClick={() => stepPicker(-1)}
              >
                <Chevron dir="prev" />
              </button>
              <button
                type="button"
                className="cal-nav-btn"
                aria-label={pickerMode === "days" ? t.nextMonth : pickerMode === "months" ? t.nextYear : t.nextYears}
                title={pickerMode === "days" ? t.nextMonth : pickerMode === "months" ? t.nextYear : t.nextYears}
                onClick={() => stepPicker(1)}
              >
                <Chevron dir="next" />
              </button>
            </div>
          </div>

          {pickerMode === "months" ? (
            <div className="cal-picker-grid" role="listbox" aria-label={t.pickMonthYear}>
              {months.map((label, m) => {
                const isCurrent = viewMonth.year === today.year && m === today.month;
                const isViewed = m === viewMonth.month;
                return (
                  <button
                    key={label}
                    type="button"
                    aria-selected={isViewed}
                    className={[
                      "cal-picker-item",
                      isCurrent && "cal-picker-item--now",
                      isViewed && "cal-picker-item--selected",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onClick={() => {
                      setViewMonth((v) => ({ ...v, month: m }));
                      setPickerMode("days");
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          ) : pickerMode === "years" ? (
            <div className="cal-picker-grid" role="listbox" aria-label={t.pickYear}>
              {Array.from({ length: 12 }, (_, idx) => yearPageStart + idx).map((yr) => {
                const isCurrent = yr === today.year;
                const isViewed = yr === viewMonth.year;
                return (
                  <button
                    key={yr}
                    type="button"
                    aria-selected={isViewed}
                    className={[
                      "cal-picker-item",
                      isCurrent && "cal-picker-item--now",
                      isViewed && "cal-picker-item--selected",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onClick={() => {
                      setViewMonth((v) => ({ ...v, year: yr }));
                      setPickerMode("months");
                    }}
                  >
                    {yr}
                  </button>
                );
              })}
            </div>
          ) : (
            <>
              <div className={`cal-weekdays ${showWeekNumbers ? "cal-weekdays--weeks" : ""}`} aria-hidden="true">
                {showWeekNumbers && <span className="cal-week-col-head">W</span>}
                {weekdays.map((label, i) => {
                  const isWeekend = weekStartsOn === 1 ? i >= 5 : i === 0 || i === 6;
                  return (
                    <span key={label} className={`cal-weekday ${isWeekend ? "cal-weekday--weekend" : ""}`}>
                      {label}
                    </span>
                  );
                })}
              </div>

              <div className="cal-weeks-grid" role="grid" aria-label={monthTitle}>
                {weekRows.map(({ week, days }) => (
                  <div key={`${days[0].key}-${week}`} className={`cal-week-row ${showWeekNumbers ? "cal-week-row--weeks" : ""}`} role="row">
                    {showWeekNumbers && <span className="cal-week-num" aria-hidden="true">{week}</span>}
                    {days.map((cell) => {
                      const isSelected = cell.key === selectedKey;
                      const hasEvents = markedDays.has(cell.key);
                      const fullLabel = new Date(cell.year, cell.month, cell.day).toLocaleDateString(locale, {
                        weekday: "long",
                        day: "numeric",
                        month: "long",
                        year: "numeric",
                      });
                      return (
                        <button
                          key={cell.key}
                          type="button"
                          aria-label={fullLabel}
                          aria-current={cell.isToday ? "date" : undefined}
                          aria-pressed={isSelected}
                          className={[
                            "cal-cell",
                            !cell.inMonth && "cal-cell--out",
                            cell.isWeekend && "cal-cell--weekend",
                            cell.isToday && "cal-cell--today",
                            isSelected && "cal-cell--selected",
                          ]
                            .filter(Boolean)
                            .join(" ")}
                          onClick={() => pickDay(cell)}
                        >
                          <span className="cal-cell-num">{cell.day}</span>
                          {hasEvents && <span className="cal-cell-dot" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="cal-agenda-pane">
          {settingsOpen ? (
            <>
              <div className="cal-header">
                <span className="cal-header-title">{t.options}</span>
                <button
                  type="button"
                  className="cal-chip-btn"
                  onClick={() => setSettingsOpen(false)}
                >
                  {t.done}
                </button>
              </div>
              <div className="cal-agenda-body cal-settings-body">
                <div className="cal-setting-row">
                  <span className="cal-setting-label">{t.weekStart}</span>
                  <div className="cal-seg">
                    <button
                      type="button"
                      className={`cal-seg-btn ${calendarPrefs.weekStart === "monday" ? "cal-seg-btn--on" : ""}`}
                      onClick={() => setWeekStart("monday")}
                    >
                      {t.monday}
                    </button>
                    <button
                      type="button"
                      className={`cal-seg-btn ${calendarPrefs.weekStart === "sunday" ? "cal-seg-btn--on" : ""}`}
                      onClick={() => setWeekStart("sunday")}
                    >
                      {t.sunday}
                    </button>
                  </div>
                </div>

                <div className="cal-setting-row">
                  <span className="cal-setting-label">{t.weekNumbers}</span>
                  <div className="cal-seg">
                    <button
                      type="button"
                      className={`cal-seg-btn ${showWeekNumbers ? "cal-seg-btn--on" : ""}`}
                      onClick={() => setShowWeekNumbers(true)}
                    >
                      {messages.controls.on}
                    </button>
                    <button
                      type="button"
                      className={`cal-seg-btn ${!showWeekNumbers ? "cal-seg-btn--on" : ""}`}
                      onClick={() => setShowWeekNumbers(false)}
                    >
                      {messages.controls.off}
                    </button>
                  </div>
                </div>

                <div className="cal-setting-row">
                  <span className="cal-setting-label">{t.remindBefore}</span>
                  <div className="cal-seg">
                    {REMIND_OPTIONS.map((mins) => (
                      <button
                        key={mins}
                        type="button"
                        className={`cal-seg-btn ${calendarPrefs.remindMinutes === mins ? "cal-seg-btn--on" : ""}`}
                        onClick={() => setRemindMinutes(mins)}
                      >
                        {mins}m
                      </button>
                    ))}
                  </div>
                </div>

                <div className="cal-setting-links">
                  <span className="cal-setting-label">{t.calendars}</span>
                  <div className="cal-setup-row">
                    <input
                      className="cal-setup-input"
                      type="url"
                      value={draft}
                      placeholder={t.addCalendar}
                      aria-label={calSettings.placeholder}
                      onFocus={() => setIslandKeyboard(true)}
                      onBlur={() => setIslandKeyboard(false)}
                      onChange={(e) => {
                        setDraft(e.target.value);
                        setError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void addLink();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="cal-join"
                      disabled={checking || !draft.trim()}
                      onClick={() => void addLink()}
                    >
                      {checking ? "…" : calSettings.add}
                    </button>
                  </div>
                  {error && <div className="cal-setup-error">{error}</div>}
                  {links.length > 0 && (
                    <div className="cal-link-pills">
                      {links.map((l) => (
                        <div key={l} className="cal-link-pill">
                          <span className="cal-link-pill-name">{linkSummary(l)}</span>
                          <button
                            type="button"
                            className="cal-link-pill-del"
                            aria-label={calSettings.remove}
                            title={calSettings.remove}
                            onClick={() => removeLink(l)}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : activeEvent ? (
            <>
              <div className="cal-header">
                <button
                  type="button"
                  className="cal-back-btn"
                  onClick={() => setActiveEventId(null)}
                >
                  <Chevron dir="prev" />
                  <span>{t.back}</span>
                </button>
                <div className="cal-header-right">
                  {activeEvent.join && (
                    <button
                      type="button"
                      className="cal-chip-btn"
                      onClick={() => copyMeetingLink(activeEvent.join!)}
                    >
                      {copiedLink ? t.copied : t.copyLink}
                    </button>
                  )}
                  <Join
                    event={activeEvent}
                    label={activeEvent.service ? t.joinWith(SERVICES[activeEvent.service]) : t.join}
                  />
                </div>
              </div>

              <div className="cal-agenda-body cal-detail">
                <div className="cal-detail-card">
                  <div className="cal-detail-top">
                    <span className="cal-detail-title">{activeEvent.title}</span>
                    {activeEvent.start <= now && now < activeEvent.end ? (
                      <span className="cal-badge cal-badge--live">{t.liveNow}</span>
                    ) : !activeEvent.allDay && activeEvent.start > now && activeEvent.start - now <= 60 * 60_000 ? (
                      <span className="cal-badge">{t.inMinutes(minutesUntil(activeEvent.start, now))}</span>
                    ) : null}
                  </div>

                  <div className="cal-detail-meta">
                    <div className="cal-detail-line">
                      <ClockMiniIcon />
                      <span>
                        {new Date(activeEvent.start).toLocaleDateString(locale, {
                          weekday: "short",
                          day: "numeric",
                          month: "short",
                        })}
                        {" · "}
                        {activeEvent.allDay
                          ? t.allDay
                          : `${clock(activeEvent.start, locale)} – ${clock(activeEvent.end, locale)}${
                              formatDuration(activeEvent.start, activeEvent.end)
                                ? ` (${formatDuration(activeEvent.start, activeEvent.end)})`
                                : ""
                            }`}
                      </span>
                    </div>
                    {activeEvent.location && (
                      <div className="cal-detail-line">
                        <PinIcon />
                        <span>{activeEvent.location}</span>
                      </div>
                    )}
                  </div>
                </div>

                {activeEvent.description ? (
                  <div className="cal-detail-notes">
                    <div className="cal-detail-notes-label">{t.notes}</div>
                    <p className="cal-detail-notes-text">{activeEvent.description}</p>
                  </div>
                ) : (
                  <div className="cal-detail-empty">{t.noDetails}</div>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="cal-header">
                <span className="cal-header-title">{selectedHeading}</span>
                <div className="cal-header-right">
                  {dayEvents.length > 0 && (
                    <span className="cal-count">{t.eventsCount(dayEvents.length)}</span>
                  )}
                  {links.length > 0 && (
                    <button
                      type="button"
                      className={`cal-refresh ${refreshing ? "cal-refresh--busy" : ""}`}
                      aria-label={t.refresh}
                      title={t.refresh}
                      disabled={refreshing}
                      onClick={doRefresh}
                    >
                      <RefreshIcon size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="cal-refresh"
                    aria-label={t.options}
                    title={t.options}
                    onClick={() => {
                      setActiveEventId(null);
                      setSettingsOpen(true);
                    }}
                  >
                    <SlidersMiniIcon />
                  </button>
                </div>
              </div>

              <div className="cal-agenda-body">
                {dayEvents.length > 0 ? (
                  dayEvents.map((e) => {
                    const live = e.start <= now && now < e.end;
                    return (
                      <div
                        key={e.id}
                        role="button"
                        tabIndex={0}
                        className={`cal-row cal-row--interactive ${live ? "cal-row--live" : ""}`}
                        onClick={() => openEventDetail(e)}
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter" || ev.key === " ") {
                            ev.preventDefault();
                            openEventDetail(e);
                          }
                        }}
                      >
                        <span className="cal-bar" />
                        <span className="cal-time">{e.allDay ? t.allDay : clock(e.start, locale)}</span>
                        <span className="cal-text">
                          <span className="cal-title">{e.title}</span>
                          {(e.location || !e.allDay) && (
                            <span className="cal-sub">
                              {e.allDay
                                ? e.location
                                : `${clock(e.start, locale)} – ${clock(e.end, locale)}${e.location ? ` · ${e.location}` : ""}`}
                            </span>
                          )}
                        </span>
                        <Join event={e} />
                      </div>
                    );
                  })
                ) : links.length === 0 ? (
                  <div className="cal-setup">
                    <div className="cal-setup-title">{t.connectTitle}</div>
                    <div className="cal-setup-hint">{t.connectHint}</div>
                    <div className="cal-setup-row">
                      <input
                        className="cal-setup-input"
                        type="url"
                        value={draft}
                        placeholder={calSettings.placeholder}
                        aria-label={calSettings.placeholder}
                        onFocus={() => setIslandKeyboard(true)}
                        onBlur={() => setIslandKeyboard(false)}
                        onChange={(e) => {
                          setDraft(e.target.value);
                          setError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void addLink();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="cal-join"
                        disabled={checking || !draft.trim()}
                        onClick={() => void addLink()}
                      >
                        {checking ? calSettings.checking : calSettings.add}
                      </button>
                    </div>
                    {error && <div className="cal-setup-error">{error}</div>}
                  </div>
                ) : (
                  <div className="cal-day-empty">
                    <div className="cal-empty-label">{t.noEventsDay}</div>
                    {upNext.length > 0 && (
                      <div className="cal-upnext">
                        <div className="cal-upnext-head">{t.upNext}</div>
                        {upNext.map((e) => (
                          <button
                            key={e.id}
                            type="button"
                            className="cal-upnext-row"
                            onClick={() => openEventDetail(e)}
                          >
                            <span className="cal-bar cal-bar--sm" />
                            <span className="cal-upnext-text">
                              <span className="cal-upnext-title">{e.title}</span>
                              <span className="cal-upnext-meta">
                                {upcomingDayLabel(e.start)} · {e.allDay ? t.allDay : clock(e.start, locale)}
                              </span>
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
