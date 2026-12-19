import type { DeviceKind } from "../../ipc/devices";

interface IconProps {
  size?: number;
}

const stroke = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

/** Battery icon for the island tab bar. */
export function BatteryTabIcon({ size = 17 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
      <rect x="2.5" y="7" width="16.5" height="10" rx="2.5" />
      <path d="M21.5 10.2v3.6" />
      <path d="M6.5 10.5v3M10.5 10.5v3M14.5 10.5v3" />
    </svg>
  );
}

export function RefreshIcon({ size = 13 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} strokeWidth={2.1} aria-hidden="true">
      <path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.5" />
      <path d="M20 4v4.5h-4.5" />
    </svg>
  );
}

export function BoltIcon({ size = 10 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M13.5 2 5 13.2h6L9.8 22 19 10.5h-6.2L13.5 2Z" />
    </svg>
  );
}

/** Crisp device silhouette shown inside each battery ring. */
export function DeviceIcon({ kind, size = 17 }: { kind: DeviceKind; size?: number }) {
  switch (kind) {
    case "mouse":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
          <rect x="6.5" y="3.5" width="11" height="17" rx="5.5" />
          <path d="M12 3.5v5.5" />
        </svg>
      );
    case "keyboard":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
          <rect x="2.5" y="6.5" width="19" height="11" rx="2" />
          <path d="M6.5 10.5h.01M10 10.5h.01M13.5 10.5h.01M17 10.5h.01M8 14h8" />
        </svg>
      );
    case "gamepad":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
          <path d="M7.5 8h9a4.5 4.5 0 0 1 4.3 5.8l-.9 3a2.3 2.3 0 0 1-3.9.8L14.5 16h-5L8 17.6a2.3 2.3 0 0 1-3.9-.8l-.9-3A4.5 4.5 0 0 1 7.5 8Z" />
          <path d="M7.5 11v3M6 12.5h3M15.5 11.5h.01M17.5 13.5h.01" />
        </svg>
      );
    case "earbuds":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
          <path d="M7.5 6.5a3 3 0 1 0 0 6h1.5v5.5a1.5 1.5 0 0 1-3 0v-2" />
          <path d="M16.5 6.5a3 3 0 1 1 0 6H15v5.5a1.5 1.5 0 0 0 3 0v-2" />
        </svg>
      );
    case "headphones":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
          <path d="M4 15v-3a8 8 0 0 1 16 0v3" />
          <path d="M4 15a2 2 0 0 1 2-2h1.5v7H6a2 2 0 0 1-2-2v-3Zm16 0a2 2 0 0 0-2-2h-1.5v7H18a2 2 0 0 0 2-2v-3Z" />
        </svg>
      );
    case "speaker":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
          <rect x="6" y="3.5" width="12" height="17" rx="2.5" />
          <circle cx="12" cy="14" r="3" />
          <path d="M12 7.5h.01" />
        </svg>
      );
    case "laptop":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
          <rect x="4" y="5" width="16" height="11" rx="1.8" />
          <path d="M2 19h20" />
        </svg>
      );
    case "other":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" {...stroke} aria-hidden="true">
          <path d="m7 7.5 10 9-5 4.5v-18l5 4.5-10 9" />
        </svg>
      );
  }
}
