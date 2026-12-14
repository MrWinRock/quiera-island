import { expect, it } from "vitest";
import { en } from "../i18n/en";
import { fr } from "../i18n/fr";
import { matchesSection } from "./search";

it("finds controls across localized sections and ignores accents", () => {
  expect(matchesSection(fr, "general", " ECRAN ")).toBe(true);
  expect(matchesSection(en, "launcher", "folders pinned")).toBe(true);
  expect(matchesSection(en, "clipboard", "SNIPPETS")).toBe(true);
  expect(matchesSection(en, "tabs", "performance")).toBe(true);
  expect(matchesSection(en, "about", "updates")).toBe(true);
  expect(matchesSection(en, "media", "snippets")).toBe(false);
  expect(matchesSection(en, "agents", "   ")).toBe(true);
});
