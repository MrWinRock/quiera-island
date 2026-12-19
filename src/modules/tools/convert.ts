/**
 * Offline unit converter, live currency query parser/formatter, and
 * launcher translate command parser.
 */

export interface UnitConversion {
  amount: number;
  from: string;
  to: string;
  value: number;
  formatted: string;
}

export interface CurrencyQuery {
  amount: number;
  from: string;
  to: string;
}

export interface CurrencyConversion extends CurrencyQuery {
  value: number;
  rate: number;
  formatted: string;
}

export interface TranslateQuery {
  from: string;
  to: string;
  text: string;
}

type LinearUnit = { factor: number; label: string; group: string };

const LINEAR_UNITS: Record<string, LinearUnit> = {
  // Length (base: meter)
  mm: { factor: 0.001, label: "mm", group: "length" },
  cm: { factor: 0.01, label: "cm", group: "length" },
  m: { factor: 1, label: "m", group: "length" },
  meter: { factor: 1, label: "m", group: "length" },
  meters: { factor: 1, label: "m", group: "length" },
  km: { factor: 1000, label: "km", group: "length" },
  in: { factor: 0.0254, label: "in", group: "length" },
  inch: { factor: 0.0254, label: "in", group: "length" },
  inches: { factor: 0.0254, label: "in", group: "length" },
  ft: { factor: 0.3048, label: "ft", group: "length" },
  feet: { factor: 0.3048, label: "ft", group: "length" },
  yd: { factor: 0.9144, label: "yd", group: "length" },
  mi: { factor: 1609.344, label: "mi", group: "length" },
  mile: { factor: 1609.344, label: "mi", group: "length" },
  miles: { factor: 1609.344, label: "mi", group: "length" },
  // Mass (base: gram)
  mg: { factor: 0.001, label: "mg", group: "mass" },
  g: { factor: 1, label: "g", group: "mass" },
  kg: { factor: 1000, label: "kg", group: "mass" },
  oz: { factor: 28.349523125, label: "oz", group: "mass" },
  lb: { factor: 453.59237, label: "lb", group: "mass" },
  lbs: { factor: 453.59237, label: "lb", group: "mass" },
  // Volume (base: ml)
  ml: { factor: 1, label: "ml", group: "volume" },
  l: { factor: 1000, label: "L", group: "volume" },
  liter: { factor: 1000, label: "L", group: "volume" },
  liters: { factor: 1000, label: "L", group: "volume" },
  cup: { factor: 236.588, label: "cup", group: "volume" },
  cups: { factor: 236.588, label: "cup", group: "volume" },
  floz: { factor: 29.5735, label: "fl oz", group: "volume" },
  gal: { factor: 3785.41, label: "gal", group: "volume" },
  // Data (base: byte, binary 1024)
  b: { factor: 1, label: "B", group: "data" },
  kb: { factor: 1024, label: "KB", group: "data" },
  mb: { factor: 1024 ** 2, label: "MB", group: "data" },
  gb: { factor: 1024 ** 3, label: "GB", group: "data" },
  tb: { factor: 1024 ** 4, label: "TB", group: "data" },
  // Time (base: second)
  ms: { factor: 0.001, label: "ms", group: "time" },
  s: { factor: 1, label: "s", group: "time" },
  sec: { factor: 1, label: "s", group: "time" },
  min: { factor: 60, label: "min", group: "time" },
  h: { factor: 3600, label: "h", group: "time" },
  hr: { factor: 3600, label: "h", group: "time" },
  d: { factor: 86400, label: "d", group: "time" },
  day: { factor: 86400, label: "d", group: "time" },
  days: { factor: 86400, label: "d", group: "time" },
};

const TEMP_ALIASES: Record<string, "C" | "F" | "K"> = {
  c: "C",
  "°c": "C",
  celsius: "C",
  f: "F",
  "°f": "F",
  fahrenheit: "F",
  k: "K",
  kelvin: "K",
};

function convertTemp(amount: number, from: "C" | "F" | "K", to: "C" | "F" | "K"): number {
  const c = from === "C" ? amount : from === "F" ? ((amount - 32) * 5) / 9 : amount - 273.15;
  return to === "C" ? c : to === "F" ? (c * 9) / 5 + 32 : c + 273.15;
}

export function convertUnit(input: string, locale = "en-GB"): UnitConversion | null {
  const match = /^\s*([+-]?\d+(?:[.,]\d+)?)\s*([°a-z]+)\s+(?:to|in|->|=)\s+([°a-z]+)\s*$/i.exec(input);
  if (!match) return null;
  const amount = Number(match[1].replace(",", "."));
  if (!Number.isFinite(amount)) return null;
  const rawFrom = match[2].toLowerCase();
  const rawTo = match[3].toLowerCase();

  const tFrom = TEMP_ALIASES[rawFrom];
  const tTo = TEMP_ALIASES[rawTo];
  if (tFrom && tTo && tFrom !== tTo) {
    const value = convertTemp(amount, tFrom, tTo);
    const unit = tTo === "K" ? "K" : `°${tTo}`;
    return {
      amount,
      from: tFrom === "K" ? "K" : `°${tFrom}`,
      to: unit,
      value,
      formatted: `${value.toLocaleString(locale, { maximumFractionDigits: 2 })} ${unit}`,
    };
  }

  const uFrom = LINEAR_UNITS[rawFrom];
  const uTo = LINEAR_UNITS[rawTo];
  if (!uFrom || !uTo || uFrom.group !== uTo.group || uFrom.label === uTo.label) return null;
  const value = (amount * uFrom.factor) / uTo.factor;
  return {
    amount,
    from: uFrom.label,
    to: uTo.label,
    value,
    formatted: `${value.toLocaleString(locale, { maximumFractionDigits: 4 })} ${uTo.label}`,
  };
}

export const POPULAR_CURRENCIES = [
  "USD",
  "EUR",
  "GBP",
  "THB",
  "IDR",
  "JPY",
  "SGD",
  "MYR",
  "KRW",
  "CNY",
  "VND",
  "AUD",
  "CAD",
  "CHF",
  "INR",
  "PHP",
  "TWD",
  "HKD",
] as const;

const SYMBOL_TO_CODE: Record<string, string> = {
  "$": "USD",
  "€": "EUR",
  "£": "GBP",
  "¥": "JPY",
  "฿": "THB",
  "₩": "KRW",
  "₹": "INR",
  "₫": "VND",
  "₱": "PHP",
  rp: "IDR",
};

const ZERO_DECIMAL_CURRENCIES = new Set(["IDR", "JPY", "KRW", "VND"]);

function resolveCurrencyToken(token: string, knownCodes?: Record<string, number>): string | null {
  const lower = token.toLowerCase();
  if (lower in SYMBOL_TO_CODE) return SYMBOL_TO_CODE[lower];
  const upper = token.toUpperCase();
  if (!/^[A-Z]{3}$/.test(upper)) return null;
  if (knownCodes) return upper in knownCodes ? upper : null;
  return (POPULAR_CURRENCIES as readonly string[]).includes(upper) ? upper : null;
}

export function parseCurrencyQuery(input: string, knownCodes?: Record<string, number>): CurrencyQuery | null {
  const trimmed = input.trim();
  // Prefix symbol: "$100 to thb", "€50 in usd", "Rp 250000 to usd"
  const symMatch = /^([$€£¥฿₩₹₫₱]|rp)\s*(\d[\d,._]*)\s*(?:(?:to|in|->|=)\s+)?([a-z]{3}|[$€£¥฿₩₹₫₱])$/i.exec(trimmed);
  if (symMatch) {
    const amount = Number(symMatch[2].replace(/[,_]/g, ""));
    const from = resolveCurrencyToken(symMatch[1], knownCodes);
    const to = resolveCurrencyToken(symMatch[3], knownCodes);
    if (Number.isFinite(amount) && amount > 0 && from && to && from !== to) {
      return { amount, from, to };
    }
  }
  // Standard code: "100 usd to thb", "50 eur in idr", "100 usd thb"
  const codeMatch = /^(\d[\d,._]*)\s*([a-z]{3})\s+(?:(?:to|in|->|=)\s+)?([a-z]{3})$/i.exec(trimmed);
  if (codeMatch) {
    const amount = Number(codeMatch[1].replace(/[,_]/g, ""));
    const from = resolveCurrencyToken(codeMatch[2], knownCodes);
    const to = resolveCurrencyToken(codeMatch[3], knownCodes);
    if (Number.isFinite(amount) && amount > 0 && from && to && from !== to) {
      return { amount, from, to };
    }
  }
  return null;
}

export function formatCurrencyAmount(value: number, code: string, locale = "en-GB"): string {
  const maxFrac = ZERO_DECIMAL_CURRENCIES.has(code) && value >= 10 ? 0 : value < 1 ? 4 : 2;
  return `${value.toLocaleString(locale, { minimumFractionDigits: maxFrac === 2 ? 2 : 0, maximumFractionDigits: maxFrac })} ${code}`;
}

export function convertCurrency(
  query: CurrencyQuery,
  rates: Record<string, number>,
  locale = "en-GB",
): CurrencyConversion | null {
  const fromRate = rates[query.from];
  const toRate = rates[query.to];
  if (!fromRate || !toRate || fromRate <= 0 || toRate <= 0) return null;
  const rate = toRate / fromRate;
  const value = query.amount * rate;
  return {
    ...query,
    value,
    rate,
    formatted: formatCurrencyAmount(value, query.to, locale),
  };
}

export const LANGUAGES: readonly { code: string; label: string }[] = [
  { code: "en", label: "English" },
  { code: "th", label: "Thai" },
  { code: "id", label: "Indonesian" },
  { code: "ja", label: "Japanese" },
  { code: "ko", label: "Korean" },
  { code: "zh-CN", label: "Chinese" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "vi", label: "Vietnamese" },
  { code: "ms", label: "Malay" },
  { code: "pt", label: "Portuguese" },
  { code: "it", label: "Italian" },
  { code: "ru", label: "Russian" },
  { code: "ar", label: "Arabic" },
  { code: "hi", label: "Hindi" },
  { code: "nl", label: "Dutch" },
  { code: "tr", label: "Turkish" },
];

const LANG_ALIASES: Record<string, string> = {
  en: "en", english: "en",
  th: "th", thai: "th",
  id: "id", indo: "id", indonesian: "id",
  ja: "ja", jp: "ja", japanese: "ja",
  ko: "ko", kr: "ko", korean: "ko",
  zh: "zh-CN", cn: "zh-CN", "zh-cn": "zh-CN", chinese: "zh-CN",
  es: "es", spanish: "es",
  fr: "fr", french: "fr",
  de: "de", german: "de",
  vi: "vi", vn: "vi", vietnamese: "vi",
  ms: "ms", malay: "ms",
  pt: "pt", portuguese: "pt",
  it: "it", italian: "it",
  ru: "ru", russian: "ru",
  ar: "ar", arabic: "ar",
  hi: "hi", hindi: "hi",
  nl: "nl", dutch: "nl",
  tr: "tr", turkish: "tr",
};

/** Parses "tr th hello world", "translate en สวัสดี", or "tr id->en selamat pagi". */
export function parseTranslateQuery(input: string): TranslateQuery | null {
  const match = /^(?:tr|translate)\s+([a-z-]+)(?:\s*(?:->|to)\s*([a-z-]+))?\s+(.+)$/i.exec(input.trim());
  if (!match) return null;
  const text = match[3].trim();
  if (!text) return null;
  if (match[2]) {
    const from = LANG_ALIASES[match[1].toLowerCase()];
    const to = LANG_ALIASES[match[2].toLowerCase()];
    if (!from || !to) return null;
    return { from, to, text };
  }
  const to = LANG_ALIASES[match[1].toLowerCase()];
  if (!to) return null;
  return { from: "auto", to, text };
}

export function languageLabel(code: string | null | undefined): string {
  if (!code) return "";
  const lower = code.toLowerCase();
  const found = LANGUAGES.find((l) => l.code.toLowerCase() === lower);
  return found ? found.label : code.toUpperCase();
}
