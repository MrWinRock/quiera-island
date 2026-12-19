import { describe, expect, it } from "vitest";
import { dayLabel, describeWmo, formatTemp, formatWind } from "./format";

describe("weather format", () => {
  it("converts Celsius and Fahrenheit cleanly", () => {
    expect(formatTemp(28.4, "celsius")).toBe("28°");
    expect(formatTemp(0, "fahrenheit")).toBe("32°");
    expect(formatTemp(25, "fahrenheit")).toBe("77°");
    expect(formatWind(16, "celsius")).toBe("16 km/h");
    expect(formatWind(16, "fahrenheit")).toBe("10 mph");
  });

  it("maps WMO weather codes for day and night", () => {
    expect(describeWmo(0, true)).toEqual({ kind: "clear-day", label: "Clear" });
    expect(describeWmo(0, false)).toEqual({ kind: "clear-night", label: "Clear" });
    expect(describeWmo(63, true).kind).toBe("rain");
    expect(describeWmo(95, true).kind).toBe("storm");
  });

  it("formats first day as Today and later dates as short weekday", () => {
    expect(dayLabel("2026-12-20", 0, "Today", "en-GB")).toBe("Today");
    expect(dayLabel("2026-12-21", 1, "Today", "en-GB")).toMatch(/Mon/i);
  });
});
