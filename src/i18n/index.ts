import { en } from "./en";

export type Messages = typeof en;
export type Lang = "en";

export const useT = () => en;
export const tNow = () => en;
export const useLang = (): Lang => "en";
export const localeOf = (_lang: Lang) => "en-GB";
