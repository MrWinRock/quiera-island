import type { CSSProperties } from "react";
import type { Settings, Theme } from "../ipc/settings";

export const themes = {
  midnight: { name: "Midnight", shell: "#000000", accent: "#a17aff" },
  ocean: { name: "Ocean", shell: "#031525", accent: "#38bdf8" },
  forest: { name: "Forest", shell: "#061b15", accent: "#42d6a4" },
  ember: { name: "Ember", shell: "#200e0c", accent: "#ff8760" },
  graphite: { name: "Graphite", shell: "#131416", accent: "#c7cbd2" },
} satisfies Record<Theme, { name: string; shell: string; accent: string }>;

export function themeStyle({ theme, accent, opacity }: Settings["general"]): CSSProperties {
  const palette = themes[theme] ?? themes.midnight;
  return {
    "--theme-shell": palette.shell,
    "--theme-color": accent || palette.accent,
    "--theme-opacity": opacity / 100,
  } as CSSProperties;
}
