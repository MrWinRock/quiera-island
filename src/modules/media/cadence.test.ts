import { expect, it } from "vitest";
import { frameCadence } from "./cadence";

it.each([[120, 120, 120], [60, 120, 60], [144, 120, 120], [120, 60, 60], [120, 30, 30]])(
  "paces a %i Hz display at a %i fps target",
  (hz, fps, expected) => {
    const due = frameCadence(fps);
    const ticks = Array.from({ length: hz }, (_, i) => Math.round(i * 10000 / hz) / 10);
    expect(ticks.filter(due)).toHaveLength(expected);
  },
);

it("resumes immediately after a stall without a burst of frames", () => {
  const due = frameCadence(120);
  expect([0, 1, 5000, 5001, 5008.33].filter(due)).toEqual([0, 5000, 5008.33]);
});
