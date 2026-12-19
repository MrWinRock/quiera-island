import { describe, expect, it } from "vitest";
import { calculate } from "../launcher/calc";
import { convertCurrency, convertUnit, parseCurrencyQuery, parseTranslateQuery } from "./convert";

describe("upgraded quick math", () => {
  it("evaluates percentages and math functions", () => {
    expect(calculate("15% of 240")).toBeCloseTo(36);
    expect(calculate("200 + 10%")).toBeCloseTo(220);
    expect(calculate("500 - 20%")).toBeCloseTo(400);
    expect(calculate("sqrt(144) + 5")).toBe(17);
    expect(calculate("2 * pi")).toBeCloseTo(Math.PI * 2);
    expect(calculate("spotify")).toBeNull();
    expect(calculate("2026")).toBeNull();
  });
});

describe("unit conversions", () => {
  it("converts length, mass, temperature, and data units", () => {
    expect(convertUnit("10 km to mi")?.value).toBeCloseTo(6.2137, 3);
    expect(convertUnit("32 f to c")?.value).toBeCloseTo(0, 3);
    expect(convertUnit("100 c in f")?.value).toBeCloseTo(212, 3);
    expect(convertUnit("2 gb to mb")?.value).toBe(2048);
    expect(convertUnit("5 kg to km")).toBeNull();
  });
});

describe("currency parsing and conversion", () => {
  const rates = { USD: 1, THB: 35, IDR: 16000, EUR: 0.92 };

  it("parses codes and symbols and converts accurately", () => {
    const q1 = parseCurrencyQuery("100 usd to thb", rates)!;
    expect(q1).toEqual({ amount: 100, from: "USD", to: "THB" });
    expect(convertCurrency(q1, rates)?.value).toBeCloseTo(3500);

    const q2 = parseCurrencyQuery("$50 in idr", rates)!;
    expect(q2).toEqual({ amount: 50, from: "USD", to: "IDR" });
    expect(convertCurrency(q2, rates)?.value).toBeCloseTo(800000);

    const q3 = parseCurrencyQuery("€10 to thb", rates)!;
    expect(q3).toEqual({ amount: 10, from: "EUR", to: "THB" });
  });
});

describe("translate query parsing", () => {
  it("parses target-only and pair syntax", () => {
    expect(parseTranslateQuery("tr th hello world")).toEqual({
      from: "auto",
      to: "th",
      text: "hello world",
    });
    expect(parseTranslateQuery("translate id->en selamat pagi")).toEqual({
      from: "id",
      to: "en",
      text: "selamat pagi",
    });
    expect(parseTranslateQuery("tr unknown foo")).toBeNull();
  });
});
