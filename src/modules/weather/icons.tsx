import type { WeatherGlyphKind } from "./format";

const stroke = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

export function WeatherTabIcon({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
      <path d="M12 4v1.8M5.6 6.6l1.3 1.3M18.4 6.6l-1.3 1.3M4 13h1.8" />
      <path d="M9.2 12.2a3.3 3.3 0 0 1 6.1-1.2" />
      <path d="M8.5 19h8.2a3.3 3.3 0 0 0 .4-6.6 4.6 4.6 0 0 0-8.9-1A3.4 3.4 0 0 0 8.5 19Z" />
    </svg>
  );
}

export function WeatherGlyph({ kind, size = 18 }: { kind: WeatherGlyphKind; size?: number }) {
  switch (kind) {
    case "clear-day":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--sun" aria-hidden="true">
          <circle cx="12" cy="12" r="4.2" />
          <path d="M12 2.8v2M12 19.2v2M4.8 4.8l1.4 1.4M17.8 17.8l1.4 1.4M2.8 12h2M19.2 12h2M4.8 19.2l1.4-1.4M17.8 6.2l1.4-1.4" />
        </svg>
      );
    case "clear-night":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--night" aria-hidden="true">
          <path d="M19.2 14.5A7.5 7.5 0 0 1 9.5 4.8a7.5 7.5 0 1 0 9.7 9.7Z" />
        </svg>
      );
    case "partly-day":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--partly" aria-hidden="true">
          <path d="M12 3.5v1.5M5.8 6l1.1 1.1M18.2 6l-1.1 1.1M8.2 11a3.6 3.6 0 0 1 6.7-1.4" />
          <path d="M7.5 19h9a3.5 3.5 0 0 0 .4-7 4.7 4.7 0 0 0-9-1A3.5 3.5 0 0 0 7.5 19Z" />
        </svg>
      );
    case "partly-night":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--night" aria-hidden="true">
          <path d="M15.8 4.5a4.5 4.5 0 0 0 4.2 5.4" />
          <path d="M7.5 19h9a3.5 3.5 0 0 0 .4-7 4.7 4.7 0 0 0-9-1A3.5 3.5 0 0 0 7.5 19Z" />
        </svg>
      );
    case "cloudy":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--cloud" aria-hidden="true">
          <path d="M7 18.5h10a4 4 0 0 0 .6-7.9A5.5 5.5 0 0 0 6.8 9.2 4.2 4.2 0 0 0 7 18.5Z" />
        </svg>
      );
    case "fog":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--cloud" aria-hidden="true">
          <path d="M5 10h14M3.5 14h17M6.5 18h11" />
        </svg>
      );
    case "rain":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--rain" aria-hidden="true">
          <path d="M7 14.5h10a3.5 3.5 0 0 0 .5-7A5 5 0 0 0 7.2 6.5 3.8 3.8 0 0 0 7 14.5Z" />
          <path d="M8.5 17.5 7.5 20M12.5 17.5 11.5 20M16.5 17.5 15.5 20" />
        </svg>
      );
    case "snow":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--snow" aria-hidden="true">
          <path d="M7 14h10a3.5 3.5 0 0 0 .5-7A5 5 0 0 0 7.2 6 3.8 3.8 0 0 0 7 14Z" />
          <path d="M8.5 18h.01M12 19h.01M15.5 18h.01" strokeWidth="2.6" />
        </svg>
      );
    case "storm":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} className="wth-glyph wth-glyph--storm" aria-hidden="true">
          <path d="M7 14h10a3.5 3.5 0 0 0 .5-7A5 5 0 0 0 7.2 6 3.8 3.8 0 0 0 7 14Z" />
          <path d="M12.5 13.5 10 17.5h3l-1.5 3.5" />
        </svg>
      );
  }
}
