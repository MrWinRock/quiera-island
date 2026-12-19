import { invoke } from "@tauri-apps/api/core";

/** Mirrors `TranslateResult` in `src-tauri/src/tools.rs`. */
export interface TranslateResult {
  translated: string;
  detectedLang: string | null;
  targetLang: string;
}

/** Mirrors `CurrencyRates` in `src-tauri/src/tools.rs`. */
export interface CurrencyRates {
  base: string;
  updatedAt: number;
  rates: Record<string, number>;
}

export const translateText = (text: string, from: string, to: string) =>
  invoke<TranslateResult>("tools_translate", { text, from, to });

export const getCurrencyRates = (force = false) =>
  invoke<CurrencyRates>("tools_rates", { force });
