import { describe, expect, it } from "vitest";
import { completeSettings, DEFAULT_SETTINGS } from "./settings";

describe("completeSettings", () => {
  it("leaves the idle clock unpinned for existing installations", () => {
    expect(completeSettings({ version: 1 }).performance.pin).toBeNull();
    expect(completeSettings({ performance: { pin: "network" } }).performance.pin).toBe("network");
  });

  it("fills a section an older backend does not send", () => {
    const { calendar, ...older } = DEFAULT_SETTINGS;
    expect(calendar).toBeDefined();
    expect(completeSettings(older).calendar).toEqual(DEFAULT_SETTINGS.calendar);
  });

  it("fills a field missing from a section, and keeps what is sent", () => {
    const sent = { ...DEFAULT_SETTINGS, peeks: { power: false, audioDevice: true, capsLock: true, volume: true } };
    const settings = completeSettings(sent as never);
    expect(settings.peeks.power).toBe(false);
    expect(settings.peeks.bluetooth).toBe(true);
    expect(completeSettings({ ...DEFAULT_SETTINGS, version: 3 }).version).toBe(3);
  });

  it("defaults older settings to 120 fps and rejects invalid appearance values", () => {
    const old = completeSettings({ general: { language: "fr" } } as never);
    expect(old.general.mediaFps).toBe(120);
    expect(old.general.theme).toBe("midnight");
    const bad = completeSettings({ general: { mediaFps: 0, opacity: 105, accent: "invalid" } } as never);
    expect(bad.general).toMatchObject({ mediaFps: 120, opacity: 100, accent: "" });
  });

  it("keeps custom colors, transparency and a lower frame rate", () => {
    const appearance = { theme: "forest", accent: "#F77708", opacity: 47, mediaFps: 60 } as const;
    const saved = completeSettings({ general: { ...DEFAULT_SETTINGS.general, ...appearance } });
    expect(saved.general).toMatchObject(appearance);
  });

  it.each([0, 1, 79, 89, 99, 100])("keeps %i percent opacity", (opacity) => {
    expect(completeSettings({ general: { ...DEFAULT_SETTINGS.general, opacity } }).general.opacity).toBe(opacity);
  });

  it("gives the defaults for nothing at all", () => {
    expect(completeSettings(null)).toEqual(DEFAULT_SETTINGS);
  });
});
