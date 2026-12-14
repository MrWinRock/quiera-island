import { describe, expect, it } from "vitest";
import { en } from "./en";
import { localeOf, useLang } from "./index";

describe("English interface", () => {
  it("formats counts and legacy shortcuts in English", () => {
    expect(localeOf(useLang())).toBe("en-GB");
    expect(en.shelf.count(3)).toBe("3 items");
    expect(en.shortcut("Ctrl+Maj+Espace")).toBe("Ctrl+Shift+Space");
    expect(en.percent(76)).toBe("76%");
  });
});
