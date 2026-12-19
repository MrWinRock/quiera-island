import { useEffect } from "react";
import { motion } from "motion/react";
import type { DeviceBattery } from "../../ipc/devices";
import { useT } from "../../i18n";
import { batteryTone, type BatteryTone } from "./format";
import { BoltIcon, DeviceIcon, RefreshIcon } from "./icons";
import { refreshDevicesNow, useDevices } from "./store";
import "./devices.css";

const spring = { type: "spring", stiffness: 420, damping: 34 } as const;

function DeviceRing({ device, tone }: { device: DeviceBattery; tone: BatteryTone }) {
  const size = 42;
  const stroke = 3.2;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const fillRatio = device.percent !== null ? Math.max(0.03, Math.min(1, device.percent / 100)) : 1;

  return (
    <span className={`dev-ring dev-ring--${tone}`} aria-hidden="true">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={size / 2} cy={size / 2} r={r} className="dev-ring-track" strokeWidth={stroke} />
        <motion.circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          className={`dev-ring-fill dev-ring-fill--${tone}`}
          strokeWidth={stroke}
          strokeDasharray={circumference}
          initial={false}
          animate={{ strokeDashoffset: circumference * (1 - fillRatio) }}
          transition={spring}
        />
      </svg>
      <span className="dev-ring-icon">
        <DeviceIcon kind={device.kind} size={17} />
      </span>
      {device.charging && (
        <span className="dev-ring-bolt">
          <BoltIcon size={9} />
        </span>
      )}
    </span>
  );
}

function DeviceCard({ device }: { device: DeviceBattery }) {
  const messages = useT();
  const t = messages.devices;
  const tone = batteryTone(device);
  const transportLabel = t.transport[device.transport];
  const levelText =
    device.percent !== null
      ? `${device.approximate ? "~" : ""}${messages.percent(device.percent)}`
      : (device.status ?? t.wired);
  const subLabel = device.charging
    ? t.charging
    : device.status && device.percent !== null
      ? `${device.status} · ${transportLabel}`
      : transportLabel;

  return (
    <motion.div
      layout="position"
      className={`dev-card dev-card--${tone}`}
      title={`${device.name} — ${levelText} (${transportLabel})`}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={spring}
    >
      <DeviceRing device={device} tone={tone} />
      <div className="dev-info">
        <div className="dev-name">{device.name}</div>
        <div className="dev-meta">
          <span className={`dev-percent dev-percent--${tone}`}>{levelText}</span>
          <span className="dev-sub">{subLabel}</span>
        </div>
      </div>
    </motion.div>
  );
}

/** The Devices tab: connected peripherals and their battery levels. */
export function DevicesView() {
  const t = useT().devices;
  const { devices, refreshing } = useDevices();

  useEffect(() => {
    void refreshDevicesNow();
  }, []);

  return (
    <div className="dev" onClick={(e) => e.stopPropagation()}>
      <div className="dev-header">
        <div className="dev-title-row">
          <span className="dev-title">{t.title}</span>
          {devices.length > 0 && <span className="dev-count">{t.count(devices.length)}</span>}
        </div>
        <button
          className={`dev-refresh ${refreshing ? "dev-refresh--busy" : ""}`}
          aria-label={t.refresh}
          title={t.refresh}
          disabled={refreshing}
          onClick={() => void refreshDevicesNow()}
        >
          <RefreshIcon size={13} />
        </button>
      </div>

      {devices.length === 0 ? (
        <div className="dev-empty">
          <div className="dev-empty-title">{refreshing ? t.scanning : t.empty}</div>
          <div className="dev-empty-hint">{t.emptyHint}</div>
        </div>
      ) : (
        <div className={`dev-grid ${devices.length === 1 ? "dev-grid--single" : ""}`}>
          {devices.map((device) => (
            <DeviceCard key={device.id} device={device} />
          ))}
        </div>
      )}
    </div>
  );
}
