import { describe, expect, it } from "vitest";
import type { CalendarEvent } from "../../ipc/calendar";
import { agenda, agendaSize, byDay, dayKey, daysFrom, eventDayKeys, eventsOnDay, fitAgenda, formatDuration, isoWeekNumber, minutesUntil, monthGrid, monthNames, nextMeeting, weekdayLabels } from "./format";

const MIN = 60_000;
const NOW = new Date(2026, 10, 4, 9, 50).getTime();

function event(id: string, startMin: number, lengthMin = 30, extra: Partial<CalendarEvent> = {}): CalendarEvent {
  const start = NOW + startMin * MIN;
  return { id, title: id, start, end: start + lengthMin * MIN, allDay: false, location: "", join: null, service: null, ...extra };
}

describe("nextMeeting", () => {
  it("announces a meeting within the reminder, and until a moment after it starts", () => {
    const daily = event("daily", 10);
    expect(nextMeeting([daily], NOW, 10 * MIN)).toBe(daily);
    expect(nextMeeting([daily], NOW, 5 * MIN)).toBeNull();
    expect(nextMeeting([daily], NOW + 14 * MIN, 10 * MIN)).toBe(daily);
    expect(nextMeeting([daily], NOW + 15 * MIN, 10 * MIN)).toBeNull();
  });

  it("takes the soonest, and never a whole day", () => {
    const later = event("later", 8);
    const sooner = event("sooner", 3);
    const holiday = event("holiday", 1, 24 * 60, { allDay: true });
    expect(nextMeeting([later, holiday, sooner], NOW, 10 * MIN)?.id).toBe("sooner");
    expect(nextMeeting([holiday], NOW, 10 * MIN)).toBeNull();
  });

  it("lets a short meeting end before the five minutes", () => {
    const quick = event("quick", -3, 2);
    expect(nextMeeting([quick], NOW, 10 * MIN)).toBeNull();
  });
});

describe("agenda", () => {
  it("keeps what is not over, by day", () => {
    const done = event("done", -60);
    const now = event("now", -10);
    const tomorrow = event("tomorrow", 24 * 60);
    const list = agenda([done, now, tomorrow], NOW);
    expect(list.map((e) => e.id)).toEqual(["now", "tomorrow"]);
    expect(byDay(list, NOW).map((d) => [d.day, d.events.length])).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });

  it("counts minutes and days as people do", () => {
    expect(minutesUntil(NOW + 8 * MIN + 10_000, NOW)).toBe(9);
    expect(minutesUntil(NOW - MIN, NOW)).toBe(0);
    expect(daysFrom(new Date(2026, 10, 5, 0, 30).getTime(), NOW)).toBe(1);
    expect(daysFrom(new Date(2026, 10, 4, 23, 59).getTime(), NOW)).toBe(0);
  });
});

describe("fitAgenda", () => {
  it("keeps a busy agenda inside the island, dropping the latest events", () => {
    // Six events over six days: taller than the island's window.
    const busy = [0, 1, 2, 3, 4, 5].map((day) => event(`e${day}`, day * 24 * 60 + 30));
    const fitted = fitAgenda(busy, NOW, 340);
    expect(fitted.length).toBeLessThan(busy.length);
    expect(agendaSize(byDay(fitted, NOW).length, fitted.length)[1]).toBeLessThanOrEqual(340);
    expect(fitted.map((e) => e.id)).toEqual(busy.slice(0, fitted.length).map((e) => e.id));
  });

  it("leaves a short agenda as it is", () => {
    const two = [event("a", 30), event("b", 90)];
    expect(fitAgenda(two, NOW, 340)).toEqual(two);
  });
});

describe("monthGrid", () => {
  it("builds a 42-cell Monday-first grid with accurate month boundaries and today marker", () => {
    // December 2026 starts on Tuesday (1st), has 31 days.
    const now = new Date(2026, 11, 21, 15, 0).getTime();
    const cells = monthGrid(2026, 11, now, 1);
    expect(cells).toHaveLength(42);
    // Leading Monday is 30 Nov 2026
    expect(cells[0]).toMatchObject({ year: 2026, month: 10, day: 30, inMonth: false, isToday: false });
    expect(cells[1]).toMatchObject({ year: 2026, month: 11, day: 1, inMonth: true, isToday: false });
    const todayCell = cells.find((c) => c.isToday);
    expect(todayCell).toMatchObject({ year: 2026, month: 11, day: 21, key: "2026-12-21", inMonth: true });
    // Dec 31 is index 31; Jan 1 2027 follows as out-of-month
    expect(cells[31]).toMatchObject({ year: 2026, month: 11, day: 31, inMonth: true });
    expect(cells[32]).toMatchObject({ year: 2027, month: 0, day: 1, inMonth: false });
  });

  it("handles leap year February", () => {
    const cells = monthGrid(2028, 1, new Date(2028, 1, 10).getTime(), 1);
    expect(cells.some((c) => c.key === "2028-02-29" && c.inMonth)).toBe(true);
    expect(weekdayLabels("en-GB", 1)).toHaveLength(7);
  });

  it("supports Sunday-first week grids, ISO week numbers, month names, and durations", () => {
    // December 2026 starts on Tuesday; Sunday-first leads with Nov 29 (Sun) and Nov 30 (Mon)
    const now = new Date(2026, 11, 21).getTime();
    const cells = monthGrid(2026, 11, now, 0);
    expect(cells[0]).toMatchObject({ year: 2026, month: 10, day: 29, inMonth: false });
    expect(cells[2]).toMatchObject({ year: 2026, month: 11, day: 1, inMonth: true });
    expect(weekdayLabels("en-GB", 0)[0]).toBe("Su");
    expect(monthNames("en-GB")).toHaveLength(12);
    expect(isoWeekNumber(2026, 11, 21)).toBe(52);
    expect(isoWeekNumber(2026, 0, 1)).toBe(1);
    expect(formatDuration(0, 30 * MIN)).toBe("30m");
    expect(formatDuration(0, 60 * MIN)).toBe("1h");
    expect(formatDuration(0, 90 * MIN)).toBe("1h 30m");
    expect(formatDuration(0, 0)).toBe("");
  });
});

describe("eventsOnDay and eventDayKeys", () => {
  it("matches single-day, all-day, and multi-day events without leaking onto the following day", () => {
    const allDayStart = new Date(2026, 11, 21, 0, 0).getTime();
    const allDayEnd = new Date(2026, 11, 22, 0, 0).getTime();
    const multiStart = new Date(2026, 11, 22, 9, 0).getTime();
    const multiEnd = new Date(2026, 11, 23, 17, 0).getTime();
    const timedStart = new Date(2026, 11, 21, 14, 0).getTime();
    const timedEnd = new Date(2026, 11, 21, 15, 0).getTime();
    const momentStart = new Date(2026, 11, 24, 10, 0).getTime();

    const list: CalendarEvent[] = [
      { id: "timed", title: "Standup", start: timedStart, end: timedEnd, allDay: false, location: "", join: null, service: null },
      { id: "holiday", title: "Solstice", start: allDayStart, end: allDayEnd, allDay: true, location: "", join: null, service: null },
      { id: "conf", title: "Summit", start: multiStart, end: multiEnd, allDay: false, location: "", join: null, service: null },
      { id: "moment", title: "Reminder", start: momentStart, end: momentStart, allDay: false, location: "", join: null, service: null },
    ];

    // All-day sorts before timed on Dec 21
    expect(eventsOnDay(list, 2026, 11, 21).map((e) => e.id)).toEqual(["holiday", "timed"]);
    // All-day on Dec 21 does NOT leak onto Dec 22; multi-day appears on Dec 22 and Dec 23
    expect(eventsOnDay(list, 2026, 11, 22).map((e) => e.id)).toEqual(["conf"]);
    expect(eventsOnDay(list, 2026, 11, 23).map((e) => e.id)).toEqual(["conf"]);
    // Zero-duration event appears on its day
    expect(eventsOnDay(list, 2026, 11, 24).map((e) => e.id)).toEqual(["moment"]);
    expect(eventsOnDay(list, 2026, 11, 25)).toEqual([]);

    const cells = monthGrid(2026, 11, allDayStart, 1);
    const keys = eventDayKeys(list, cells);
    expect([...keys].sort()).toEqual([
      dayKey(2026, 11, 21),
      dayKey(2026, 11, 22),
      dayKey(2026, 11, 23),
      dayKey(2026, 11, 24),
    ]);
  });
});
