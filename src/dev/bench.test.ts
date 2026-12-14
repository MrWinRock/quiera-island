import { describe, expect, it } from "vitest";
import { frameStats } from "./bench";

describe("frameStats", () => {
  it("summarises the gaps between frames", () => {
    expect(frameStats([0, 16, 33, 83, 100])).toEqual({ frames: 5, fps: 40, meanMs: 25, maxMs: 50, over20ms: 1 });
  });

  it("reports 120 fps from display timestamps", () => {
    expect(frameStats([0, 8.33, 16.67, 25]).fps).toBe(120);
  });

  it("handles a single frame", () => {
    expect(frameStats([5])).toEqual({ frames: 1, fps: 0, meanMs: 0, maxMs: 0, over20ms: 0 });
  });
});
