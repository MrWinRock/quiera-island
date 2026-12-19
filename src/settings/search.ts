import type { Messages } from "../i18n";
import { normalize } from "../modules/launcher/search";

type Section = keyof Messages["settings"]["sections"];

// Index the names of controls, never user-entered settings or private values.
export function matchesSection(messages: Messages, id: Section, query: string) {
  const { settings, workflow, tabs } = messages;
  const name = settings.sections[id];
  const extra: Partial<Record<Section, string[]>> = {
    appearance: ["fps", "refresh rate", "transparency", "midnight ocean forest ember graphite"],
    tabs: [...Object.values(tabs), "battery", "translate", "currency", "math", "weather"],
    weather: ["temperature", "celsius", "fahrenheit", "city", "forecast"],
    peeks: ["battery", "mouse", "keyboard", "controller", "earbuds", "bluetooth"],
    general: [workflow.screenAnchor, workflow.followScreen],
    notifications: [workflow.quietApps],
    launcher: [workflow.quicklinks],
    clipboard: [workflow.snippets],
    agents: ["OpenCode"],
    about: [settings.updates.title, settings.releases],
  };
  const labels = Object.entries(settings[id])
    .filter(([key, value]) => typeof value === "string" && !key.endsWith("Hint"))
    .map(([, value]) => value);
  const index = normalize([name, ...labels, ...(extra[id] ?? [])].join(" "));
  return normalize(query).trim().split(/\s+/).every((word) => index.includes(word));
}
