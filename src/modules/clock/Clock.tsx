import { useEffect, useState } from "react";
import type { CalendarEvent } from "../../ipc/calendar";
import type { WeatherSnapshot } from "../../ipc/weather";
import type { TemperatureUnit } from "../../ipc/settings";
import { openLink } from "../../ipc/notifications";
import type { Size } from "../../island/geometry";
import { localeOf, useLang, useT } from "../../i18n";
import { clock } from "../calendar/format";
import { CalendarIcon } from "../calendar/CalendarViews";
import { describeWmo, formatTemp } from "../weather/format";
import { WeatherGlyph } from "../weather/icons";
import { formatClock, formatDay, msUntilNextMinute } from "./time";
import "./clock.css";

/** The open panel when nothing plays: time, date, and optional weather/calendar preview. */
export const CLOCK_PANEL_SIZE: Size = [260, 92, 26];

export function clockPanelSize(hasWeather: boolean, hasEvent: boolean): Size {
  if (hasWeather && hasEvent) return [380, 186, 26];
  if (hasWeather || hasEvent) return [340, 142, 26];
  return CLOCK_PANEL_SIZE;
}

/** The current time, re-rendering once a minute, on the minute. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const date = new Date();
      setNow(date);
      timer = setTimeout(tick, msUntilNextMinute(date));
    };
    timer = setTimeout(tick, msUntilNextMinute(new Date()));
    return () => clearTimeout(timer);
  }, []);
  return now;
}

/** The pill at rest: just the time. */
export function IdleClock() {
  const now = useNow();
  const locale = "en-GB";
  return (
    <div className="clock-idle">
      <time dateTime={now.toISOString()}>{formatClock(now, locale)}</time>
    </div>
  );
}

interface ClockPanelProps {
  weather?: WeatherSnapshot | null;
  unit?: TemperatureUnit;
  nextEvent?: CalendarEvent | null;
  onOpenWeather?: () => void;
  onOpenCalendar?: () => void;
}

/** Open without music: the time, date, and quick previews of weather & next event. */
export function ClockPanel({
  weather = null,
  unit = "celsius",
  nextEvent = null,
  onOpenWeather,
  onOpenCalendar,
}: ClockPanelProps) {
  const now = useNow();
  const t = useT();
  const locale = localeOf(useLang());
  const weatherInfo = weather ? describeWmo(weather.code, weather.isDay) : null;

  return (
    <div className="clock-panel" onClick={(e) => e.stopPropagation()}>
      <time className="clock-panel-time" dateTime={now.toISOString()}>
        {formatClock(now, "en-GB")}
      </time>
      <span className="clock-panel-day">{formatDay(now, "en-GB")}</span>

      {(weather && weatherInfo) || nextEvent ? (
        <div className="clock-previews">
          {weather && weatherInfo && (
            <button className="clock-preview" onClick={() => onOpenWeather?.()}>
              <WeatherGlyph kind={weatherInfo.kind} size={15} />
              <strong className="clock-preview-val">{formatTemp(weather.tempC, unit)}</strong>
              <span className="clock-preview-text">{weatherInfo.label}</span>
              <span className="clock-preview-sub">{weather.location}</span>
            </button>
          )}
          {nextEvent && (
            <div className="clock-preview clock-preview--cal" onClick={() => onOpenCalendar?.()}>
              <span className="clock-preview-cal-icon">
                <CalendarIcon size={14} />
              </span>
              <span className="clock-preview-sub">
                {nextEvent.allDay ? t.calendar.allDay : clock(nextEvent.start, locale)}
              </span>
              <span className="clock-preview-text">{nextEvent.title}</span>
              {nextEvent.join && (
                <button
                  className="clock-preview-join"
                  onClick={(e) => {
                    e.stopPropagation();
                    openLink(nextEvent.join!).catch(() => {});
                  }}
                >
                  {t.calendar.join}
                </button>
              )}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
