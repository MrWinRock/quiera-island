import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useIsPresent } from "motion/react";
import { localeOf, useLang, useT, type Lang } from "../../i18n";
import {
  metrics,
  openTaskManager,
  type Metric,
  type PanelTab,
  type PerformanceSnapshot,
} from "../../ipc/performance";
import type { Size } from "../../island/geometry";
import { updateSettings, useSettings } from "../../settings/store";
import { HISTORY_MS, monitor, type HistoryPoint, type MonitorState, type Sample } from "./store";
import "./performance.css";

/** Compact idle island size reserving width for the clock and changing digits. */
export function idlePinSize(metric: Metric): Size {
  if (metric === "network") return [256, 34, 17];
  if (metric === "memory") return [236, 34, 17];
  return [204, 34, 17];
}

export function missingLabel(
  state: Pick<MonitorState, "failed" | "observations">,
  collecting: string,
  unavailable: string,
) {
  return state.failed || state.observations > 1 ? unavailable : collecting;
}

export function processMissingLabel(
  state: Pick<MonitorState, "failed" | "processMetric" | "processObservations">,
  metric: "cpu" | "memory" | "gpu",
  collecting: string,
  unavailable: string,
) {
  if (state.failed) return unavailable;
  const needed = metric === "memory" ? 1 : 2;
  return state.processMetric === metric && state.processObservations >= needed ? unavailable : collecting;
}

function isPinnableMetric(tab: PanelTab): tab is Metric {
  return (metrics as readonly string[]).includes(tab);
}

function pollMetricFor(tab: PanelTab): Metric {
  if (tab === "memory" || tab === "gpu") return tab;
  // Keep top CPU processes populated when viewing CPU, Drives, Network, or Battery.
  return "cpu";
}

function useMonitor(metric: Metric, panel: boolean, active: boolean) {
  const present = useIsPresent();
  const selected = useRef(metric);
  const pin = panel ? null : metric;
  useEffect(() => {
    selected.current = metric;
    if (panel && active && present) monitor.select(metric);
  }, [metric, panel, active, present]);
  useEffect(() => {
    if (active && present) return monitor.watch(pin ?? selected.current, panel);
  }, [pin, panel, active, present]);
  return useSyncExternalStore(monitor.subscribe, monitor.get);
}

function bytes(value: number, lang: Lang, rate = false) {
  const units = lang === "fr" ? ["o", "Kio", "Mio", "Gio", "Tio"] : ["B", "KiB", "MiB", "GiB", "TiB"];
  const index = Math.min(4, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)));
  const amount = (value / 1024 ** index).toLocaleString(localeOf(lang), { maximumFractionDigits: index ? 1 : 0 });
  return `${amount} ${units[index]}${rate ? "/s" : ""}`;
}

function compactBytes(value: number, lang: Lang, rate = false) {
  const units = lang === "fr" ? ["o", "Ko", "Mo", "Go", "To"] : ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(4, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)));
  const amount = (value / 1024 ** index).toLocaleString(localeOf(lang), { maximumFractionDigits: index >= 2 ? 1 : 0 });
  return `${amount} ${units[index]}${rate ? "/s" : ""}`;
}

function linkSpeed(bps: number, lang: Lang) {
  const units = ["bps", "Kbps", "Mbps", "Gbps"];
  const index = Math.min(3, Math.floor(Math.log(Math.max(1, bps)) / Math.log(1000)));
  const amount = (bps / 1000 ** index).toLocaleString(localeOf(lang), { maximumFractionDigits: index >= 3 ? 1 : 0 });
  return `${amount} ${units[index]}`;
}

function formatPct(value: number, lang: Lang, decimals = 0) {
  return value.toLocaleString(localeOf(lang), {
    style: "unit",
    unit: "percent",
    maximumFractionDigits: decimals,
  });
}

function formatDuration(secs: number) {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function reading(s: PerformanceSnapshot | null, metric: Metric, lang: Lang, missing: string) {
  if (!s) return missing;
  if (metric === "network") return s.received == null ? missing : "↓ " + bytes(s.received, lang, true);
  if (metric === "memory") return s.memoryUsed == null ? missing : bytes(s.memoryUsed, lang);
  const value = s[metric];
  return value == null ? missing : Math.round(value).toLocaleString(localeOf(lang), { style: "unit", unit: "percent" });
}

function cardReading(s: PerformanceSnapshot | null, tab: PanelTab, lang: Lang) {
  if (!s) return "—";
  if (tab === "cpu") return s.cpu == null ? "—" : formatPct(Math.round(s.cpu), lang);
  if (tab === "gpu") return s.gpu == null ? "—" : formatPct(Math.round(s.gpu), lang);
  if (tab === "memory") {
    if (s.memoryUsed == null || !s.memoryTotal) return "—";
    return formatPct(Math.round((100 * s.memoryUsed) / s.memoryTotal), lang);
  }
  if (tab === "drives") {
    if (s.diskRead == null && s.diskWrite == null) return "—";
    return compactBytes((s.diskRead ?? 0) + (s.diskWrite ?? 0), lang, true);
  }
  if (tab === "network") {
    if (s.received == null && s.sent == null) return "—";
    return compactBytes((s.received ?? 0) + (s.sent ?? 0), lang, true);
  }
  if (tab === "battery") {
    return s.battery ? formatPct(s.battery.percent, lang) : "—";
  }
  return "—";
}

type Series = Metric | "sent" | "drives" | "diskWrite" | "battery";

function point(p: HistoryPoint, key: Series): number | null {
  if (key === "network") return p.received;
  if (key === "sent") return p.sent;
  if (key === "drives") {
    if (p.diskRead == null && p.diskWrite == null) return null;
    return (p.diskRead ?? 0) + (p.diskWrite ?? 0);
  }
  if (key === "diskWrite") return p.diskWrite;
  if (key === "battery") return p.batteryPct;
  if (key === "memory") return p.memoryPct;
  return p[key];
}

export function chartPath(history: Sample[], key: Series, end: number, max: number) {
  let previous = "";
  const path: string[] = [];
  for (const { at, point: samplePoint, session } of history) {
    const value = point(samplePoint, key);
    if (value === null || at < end - HISTORY_MS) {
      previous = "";
      continue;
    }
    const x = 400 * (1 - (end - at) / HISTORY_MS);
    const y = 39 - 38 * Math.min(1, Math.max(0, value / max));
    path.push(`${session === previous ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`);
    // A short stroke also makes an isolated first observation visible.
    if (session !== previous) path.push("h-0.1");
    previous = session;
  }
  return path.join(" ");
}

function buildChartGeometry(
  history: Sample[],
  key: Series,
  end: number,
  max: number,
  width: number,
  height: number,
  padY = 2,
): { line: string; area: string } {
  const usableH = height - padY * 2;
  const segments: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  let previous = "";

  for (const { at, point: samplePoint, session } of history) {
    const value = point(samplePoint, key);
    if (value === null || at < end - HISTORY_MS) {
      if (current.length) {
        segments.push(current);
        current = [];
      }
      previous = "";
      continue;
    }
    if (session !== previous && current.length) {
      segments.push(current);
      current = [];
    }
    const x = width * (1 - (end - at) / HISTORY_MS);
    const y = height - padY - usableH * Math.min(1, Math.max(0, value / max));
    current.push([x, y]);
    previous = session;
  }
  if (current.length) segments.push(current);

  const lineParts: string[] = [];
  const areaParts: string[] = [];
  for (const pts of segments) {
    if (pts.length === 1) {
      const [x, y] = pts[0];
      lineParts.push(`M${x.toFixed(1)} ${y.toFixed(1)} h-0.5`);
      areaParts.push(`M${(x - 1).toFixed(1)} ${height} L${(x - 1).toFixed(1)} ${y.toFixed(1)} L${x.toFixed(1)} ${y.toFixed(1)} L${x.toFixed(1)} ${height} Z`);
      continue;
    }
    const lineSeg = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
    lineParts.push(lineSeg);
    const [firstX] = pts[0];
    const [lastX] = pts[pts.length - 1];
    areaParts.push(`${lineSeg} L${lastX.toFixed(1)} ${height} L${firstX.toFixed(1)} ${height} Z`);
  }
  return { line: lineParts.join(" "), area: areaParts.join(" ") };
}

function seriesMax(history: Sample[], tab: PanelTab): number {
  if (tab === "network") {
    return Math.max(1024, ...history.flatMap(({ point: p }) => [p.received ?? 0, p.sent ?? 0]));
  }
  if (tab === "drives") {
    return Math.max(1024, ...history.flatMap(({ point: p }) => [(p.diskRead ?? 0) + (p.diskWrite ?? 0)]));
  }
  return 100;
}

function MiniSparkline({ history, tab }: { history: Sample[]; tab: PanelTab }) {
  const end = Math.max(Date.now(), history.at(-1)?.at ?? 0);
  const max = seriesMax(history, tab);
  const { line, area } = buildChartGeometry(history, tab, end, max, 100, 16, 1.5);
  return (
    <svg className="perf-spark" viewBox="0 0 100 16" preserveAspectRatio="none" aria-hidden="true">
      {area && <path className="perf-spark-area" d={area} />}
      {line && <path className="perf-spark-line" d={line} />}
    </svg>
  );
}

interface RingSegment {
  value: number;
  color: string;
}

function GaugeRing({
  size,
  stroke = 4.5,
  segments,
  center,
  caption,
  sub,
}: {
  size: number;
  stroke?: number;
  segments: RingSegment[];
  center: string;
  caption?: string;
  sub?: string;
}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  let offset = 0;

  return (
    <div className="perf-gauge">
      <div className="perf-gauge-ring" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
          <circle
            className="perf-gauge-track"
            cx={size / 2}
            cy={size / 2}
            r={r}
            strokeWidth={stroke}
          />
          {segments.map((seg, i) => {
            const clamped = Math.max(0, Math.min(100 - offset, seg.value));
            const dash = (clamped / 100) * c;
            const dashOffset = -(offset / 100) * c;
            offset += clamped;
            if (clamped <= 0.05) return null;
            return (
              <circle
                key={i}
                className="perf-gauge-arc"
                cx={size / 2}
                cy={size / 2}
                r={r}
                strokeWidth={stroke}
                stroke={seg.color}
                strokeDasharray={`${dash} ${c}`}
                strokeDashoffset={dashOffset}
                transform={`rotate(-90 ${size / 2} ${size / 2})`}
              />
            );
          })}
        </svg>
        <div className="perf-gauge-center">
          <strong className={size >= 60 ? "perf-gauge-val--lg" : "perf-gauge-val"}>{center}</strong>
          {sub && <span className="perf-gauge-sub">{sub}</span>}
        </div>
      </div>
      {caption && <span className="perf-gauge-caption">{caption}</span>}
    </div>
  );
}

function SectionHeading({ label, extra }: { label: string; extra?: string }) {
  return (
    <div className="perf-divider">
      <span className="perf-divider-line" />
      <span className="perf-divider-label">{label}</span>
      {extra && <span className="perf-divider-extra">{extra}</span>}
      <span className="perf-divider-line" />
    </div>
  );
}

function DetailRow({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="perf-detail-row">
      <span className="perf-detail-key">
        <i className="perf-swatch" style={{ background: color }} />
        <span>{label}</span>
      </span>
      <strong className="perf-detail-val" title={value}>{value}</strong>
    </div>
  );
}

function UsageHistory({ history, tab, lang }: { history: Sample[]; tab: PanelTab; lang: Lang }) {
  const gradId = useId();
  const end = Math.max(Date.now(), history.at(-1)?.at ?? 0);
  const max = seriesMax(history, tab);
  const primary = buildChartGeometry(history, tab, end, max, 260, 92, 3);
  const secondary =
    tab === "network"
      ? buildChartGeometry(history, "sent", end, max, 260, 92, 3)
      : tab === "drives"
        ? buildChartGeometry(history, "diskWrite", end, max, 260, 92, 3)
        : null;
  const scaleLabel =
    tab === "network" || tab === "drives" ? compactBytes(max, lang, true) : "100%";

  return (
    <div className="perf-graph-box">
      <span className="perf-graph-scale">{scaleLabel}</span>
      <svg className="perf-history-svg" viewBox="0 0 260 92" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#1e96ff" stopOpacity="0.88" />
            <stop offset="100%" stopColor="#0a84ff" stopOpacity="0.45" />
          </linearGradient>
        </defs>
        <path className="perf-grid-line" d="M0 23H260 M0 46H260 M0 69H260" />
        {primary.area && <path fill={`url(#${gradId})`} d={primary.area} />}
        {primary.line && <path className="perf-history-stroke" d={primary.line} />}
        {secondary?.line && <path className="perf-history-secondary" d={secondary.line} />}
      </svg>
    </div>
  );
}

function PerCoreBars({ cores, coreTypes, lang }: { cores: number[]; coreTypes: number[]; lang: Lang }) {
  const hasHybrid = coreTypes.length === cores.length && coreTypes.includes(1) && coreTypes.includes(0);
  if (!cores.length) {
    return (
      <div className="perf-bars-box perf-bars-box--empty">
        <div className="perf-bars-grid">
          {Array.from({ length: 12 }, (_, i) => (
            <div key={i} className="perf-core-col">
              <div className="perf-core-fill" style={{ height: "4%" }} />
            </div>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="perf-bars-box">
      <div className="perf-bars-grid">
        {cores.map((val, i) => {
          const isEff = hasHybrid && coreTypes[i] === 1;
          const h = Math.max(4, Math.min(100, val));
          return (
            <div
              key={i}
              className="perf-core-col"
              title={`Core ${i}: ${formatPct(Math.round(val), lang)}`}
            >
              <div
                className={`perf-core-fill ${isEff ? "perf-core-fill--eff" : ""}`}
                style={{ height: `${h.toFixed(1)}%` }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function HorizontalBars({
  items,
}: {
  items: Array<{ label: string; valueText: string; pct: number; color: string }>;
}) {
  return (
    <div className="perf-hbars-box">
      {items.map((item) => (
        <div key={item.label} className="perf-hbar-row">
          <div className="perf-hbar-head">
            <span>{item.label}</span>
            <strong>{item.valueText}</strong>
          </div>
          <div className="perf-hbar-track">
            <div
              className="perf-hbar-fill"
              style={{
                width: `${Math.max(2, Math.min(100, item.pct)).toFixed(1)}%`,
                background: item.color,
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

const PROCESS_COLORS = [
  "#0a84ff",
  "#30d158",
  "#5e5ce6",
  "#ff9f0a",
  "#64d2ff",
  "#ff375f",
  "#bf5af2",
  "#32d79c",
];

function processColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("spotify")) return "#1db954";
  if (lower.includes("edge") || lower.includes("chrome") || lower.includes("code")) return "#0a84ff";
  if (lower.includes("discord")) return "#5865f2";
  if (lower.includes("explorer")) return "#f2b84b";
  if (lower.includes("firefox")) return "#ff7139";
  let hash = 0;
  for (let i = 0; i < lower.length; i++) hash = (hash * 31 + lower.charCodeAt(i)) | 0;
  return PROCESS_COLORS[Math.abs(hash) % PROCESS_COLORS.length];
}

function cleanProcessName(name: string): string {
  return name.replace(/\.exe$/i, "");
}

function ProcessIcon({ name, icon }: { name: string; icon?: string | null }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [icon]);
  if (icon && !failed) {
    return (
      <img
        className="perf-proc-icon"
        src={icon}
        alt=""
        width={15}
        height={15}
        draggable={false}
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span className="perf-proc-badge" style={{ background: processColor(name) }}>
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

function tempColor(c: number): string {
  if (c >= 85) return "#ff453a";
  if (c >= 70) return "#ff9f0a";
  return "#30d158";
}

function batteryColor(pct: number): string {
  if (pct <= 15) return "#ff453a";
  if (pct <= 30) return "#ff9f0a";
  return "#30d158";
}

function LeftColumn({
  tab,
  s,
  lang,
  missing,
}: {
  tab: PanelTab;
  s: PerformanceSnapshot | null;
  lang: Lang;
  missing: string;
}) {
  const t = useT().performance;

  if (tab === "cpu") {
    const total = s?.cpu ?? 0;
    const sys = s?.cpuSystem ?? 0;
    const user = s?.cpuUser ?? Math.max(0, total - sys);
    const idle = s?.cpuIdle ?? Math.max(0, 100 - total);
    const cores = s?.cpuCores ?? [];
    const types = s?.cpuCoreTypes ?? [];
    const hasHybrid = types.length === cores.length && types.includes(1) && types.includes(0);
    let perfAvg: number | null = null;
    let effAvg: number | null = null;
    if (hasHybrid) {
      const pVals = cores.filter((_, i) => types[i] === 0);
      const eVals = cores.filter((_, i) => types[i] === 1);
      if (pVals.length) perfAvg = pVals.reduce((a, b) => a + b, 0) / pVals.length;
      if (eVals.length) effAvg = eVals.reduce((a, b) => a + b, 0) / eVals.length;
    }

    const temp = s?.cpuTemp ?? null;
    const ghz = s?.cpuGhz ?? null;
    const maxGhz = s?.cpuMaxGhz ?? 5.0;
    const ghzPct = ghz != null ? Math.min(100, (ghz / Math.max(1, maxGhz * 1.3)) * 100) : 0;

    return (
      <div className="perf-col-left">
        <div className="perf-gauges">
          {temp != null ? (
            <GaugeRing
              size={46}
              stroke={4}
              segments={[{ value: Math.min(100, temp), color: tempColor(temp) }]}
              center={`${Math.round(temp)}°C`}
              caption={t.temperature}
            />
          ) : (
            <GaugeRing
              size={46}
              stroke={4}
              segments={[{ value: total, color: "#30d158" }]}
              center={cores.length ? String(cores.length) : "—"}
              caption={t.cores}
            />
          )}
          <GaugeRing
            size={64}
            stroke={5.5}
            segments={[
              { value: sys, color: "#ff453a" },
              { value: user, color: "#0a84ff" },
            ]}
            center={s?.cpu == null ? "—" : formatPct(Math.round(total), lang)}
          />
          <GaugeRing
            size={46}
            stroke={4}
            segments={[{ value: ghzPct, color: "#0a84ff" }]}
            center={ghz != null ? ghz.toFixed(2) : "—"}
            caption={t.ghz}
          />
        </div>
        <SectionHeading label={t.details} />
        <div className="perf-details">
          <DetailRow color="#ff453a" label={t.system} value={s?.cpuSystem == null ? missing : formatPct(Math.round(sys), lang)} />
          <DetailRow color="#0a84ff" label={t.user} value={s?.cpuUser == null ? missing : formatPct(Math.round(user), lang)} />
          <DetailRow color="#55555d" label={t.idle} value={s?.cpuIdle == null ? missing : formatPct(Math.round(idle), lang)} />
          {hasHybrid ? (
            <>
              <DetailRow color="#4cc9f0" label={t.effCores} value={effAvg == null ? "—" : formatPct(Math.round(effAvg), lang)} />
              <DetailRow color="#6c5ce7" label={t.perfCores} value={perfAvg == null ? "—" : formatPct(Math.round(perfAvg), lang)} />
            </>
          ) : (
            <>
              <DetailRow color="#6c5ce7" label={t.processesCount} value={s?.processCount != null ? s.processCount.toLocaleString(localeOf(lang)) : "—"} />
              <DetailRow color="#4cc9f0" label={t.uptime} value={s?.uptimeSecs != null ? formatDuration(s.uptimeSecs) : "—"} />
            </>
          )}
        </div>
      </div>
    );
  }

  if (tab === "gpu") {
    const gpuPct = s?.gpu ?? 0;
    const vramUsed = s?.gpuVramUsed ?? null;
    const vramTotal = s?.gpuVramTotal ?? null;
    const vramPct = vramUsed != null && vramTotal ? (100 * vramUsed) / vramTotal : 0;
    const engines = s?.gpuEngines ?? [];
    const engineColors = ["#0a84ff", "#6c5ce7", "#4cc9f0", "#30d158"];

    return (
      <div className="perf-col-left">
        <div className="perf-gauges perf-gauges--pair">
          <GaugeRing
            size={64}
            stroke={5.5}
            segments={[{ value: gpuPct, color: "#0a84ff" }]}
            center={s?.gpu == null ? "—" : formatPct(Math.round(gpuPct), lang)}
            caption={t.gpu}
          />
          <GaugeRing
            size={52}
            stroke={4.5}
            segments={[{ value: vramPct, color: "#6c5ce7" }]}
            center={vramUsed != null && vramTotal ? formatPct(Math.round(vramPct), lang) : "—"}
            caption={t.vram}
          />
        </div>
        <SectionHeading label={t.details} />
        <div className="perf-details">
          {s?.adapter && <div className="perf-adapter-name" title={s.adapter}>{s.adapter}</div>}
          <DetailRow
            color="#6c5ce7"
            label={t.vram}
            value={vramUsed != null && vramTotal ? `${compactBytes(vramUsed, lang)} / ${compactBytes(vramTotal, lang)}` : missing}
          />
          {engines.slice(0, 3).map((eng, i) => (
            <DetailRow
              key={eng.name}
              color={engineColors[i % engineColors.length]}
              label={eng.name}
              value={formatPct(Math.round(eng.value), lang)}
            />
          ))}
        </div>
      </div>
    );
  }

  if (tab === "memory") {
    const used = s?.memoryUsed ?? null;
    const total = s?.memoryTotal ?? null;
    const pct = used != null && total ? (100 * used) / total : 0;
    const committed = s?.memoryCommitted ?? null;
    const commitLimit = s?.memoryCommitLimit ?? null;
    const commitPct = committed != null && commitLimit ? (100 * committed) / commitLimit : 0;

    return (
      <div className="perf-col-left">
        <div className="perf-gauges perf-gauges--pair">
          <GaugeRing
            size={64}
            stroke={5.5}
            segments={[{ value: pct, color: "#0a84ff" }]}
            center={used != null && total ? formatPct(Math.round(pct), lang) : "—"}
            caption={total ? compactBytes(total, lang) : t.memory}
          />
          <GaugeRing
            size={52}
            stroke={4.5}
            segments={[{ value: commitPct, color: "#4cc9f0" }]}
            center={committed != null && commitLimit ? formatPct(Math.round(commitPct), lang) : "—"}
            caption={t.committed}
          />
        </div>
        <SectionHeading label={t.details} />
        <div className="perf-details">
          <DetailRow color="#0a84ff" label={t.inUse} value={used != null ? bytes(used, lang) : missing} />
          <DetailRow color="#55555d" label={t.available} value={s?.memoryAvailable != null ? bytes(s.memoryAvailable, lang) : "—"} />
          <DetailRow color="#4cc9f0" label={t.cached} value={s?.memoryCached != null ? bytes(s.memoryCached, lang) : "—"} />
          <DetailRow color="#6c5ce7" label={t.paged} value={s?.memoryPaged != null ? bytes(s.memoryPaged, lang) : "—"} />
          <DetailRow color="#ff9f0a" label={t.nonPaged} value={s?.memoryNonPaged != null ? bytes(s.memoryNonPaged, lang) : "—"} />
        </div>
      </div>
    );
  }

  if (tab === "drives") {
    const active = s?.diskActive ?? 0;
    const read = s?.diskRead ?? null;
    const write = s?.diskWrite ?? null;
    const drives = s?.drives ?? [];

    return (
      <div className="perf-col-left">
        <div className="perf-gauges perf-gauges--pair">
          <GaugeRing
            size={64}
            stroke={5.5}
            segments={[{ value: active, color: "#4cc9f0" }]}
            center={s?.diskActive == null ? "—" : formatPct(Math.round(active), lang)}
            caption={t.active}
          />
          <div className="perf-io-stack">
            <div className="perf-io-item">
              <span>{t.read}</span>
              <strong style={{ color: "#4aa8ff" }}>{read == null ? "—" : compactBytes(read, lang, true)}</strong>
            </div>
            <div className="perf-io-item">
              <span>{t.write}</span>
              <strong style={{ color: "#32d79c" }}>{write == null ? "—" : compactBytes(write, lang, true)}</strong>
            </div>
          </div>
        </div>
        <SectionHeading label={t.details} />
        <div className="perf-details">
          <DetailRow color="#0a84ff" label={t.read} value={read == null ? missing : bytes(read, lang, true)} />
          <DetailRow color="#32d79c" label={t.write} value={write == null ? missing : bytes(write, lang, true)} />
          <DetailRow color="#4cc9f0" label={t.active} value={s?.diskActive == null ? "—" : formatPct(Math.round(active), lang)} />
          {drives.slice(0, 2).map((d) => (
            <DetailRow
              key={d.name}
              color="#6c5ce7"
              label={d.name}
              value={`${compactBytes(d.used, lang)} / ${compactBytes(d.total, lang)}`}
            />
          ))}
        </div>
      </div>
    );
  }

  if (tab === "network") {
    const rx = s?.received ?? null;
    const tx = s?.sent ?? null;
    return (
      <div className="perf-col-left">
        <div className="perf-net-hero">
          <div className="perf-net-stat">
            <span>↓ {t.receive}</span>
            <strong style={{ color: "#4aa8ff" }}>{rx == null ? missing : compactBytes(rx, lang, true)}</strong>
          </div>
          <div className="perf-net-stat">
            <span>↑ {t.send}</span>
            <strong style={{ color: "#32d79c" }}>{tx == null ? missing : compactBytes(tx, lang, true)}</strong>
          </div>
        </div>
        <SectionHeading label={t.details} />
        <div className="perf-details">
          <DetailRow color="#0a84ff" label={t.interface} value={s?.networkName ?? "—"} />
          <DetailRow color="#6c5ce7" label={t.linkSpeed} value={s?.networkLinkBps != null ? linkSpeed(s.networkLinkBps, lang) : "—"} />
          <DetailRow color="#4cc9f0" label={t.totalReceived} value={s?.networkTotalReceived != null ? compactBytes(s.networkTotalReceived, lang) : "—"} />
          <DetailRow color="#32d79c" label={t.totalSent} value={s?.networkTotalSent != null ? compactBytes(s.networkTotalSent, lang) : "—"} />
        </div>
      </div>
    );
  }

  const bat = s?.battery ?? null;
  const pct = bat?.percent ?? 0;
  const statusText = bat
    ? bat.charging
      ? t.charging
      : bat.pluggedIn
        ? t.pluggedIn
        : t.onBattery
    : missing;

  return (
    <div className="perf-col-left">
      <div className="perf-gauges perf-gauges--single">
        <GaugeRing
          size={70}
          stroke={6}
          segments={[{ value: pct, color: batteryColor(pct) }]}
          center={bat ? formatPct(pct, lang) : "—"}
          caption={statusText}
        />
      </div>
      <SectionHeading label={t.details} />
      <div className="perf-details">
        <DetailRow color={batteryColor(pct)} label={t.status} value={statusText} />
        <DetailRow
          color="#4cc9f0"
          label={t.remaining}
          value={bat?.remainingSecs != null ? formatDuration(bat.remainingSecs) : "—"}
        />
        <DetailRow
          color="#6c5ce7"
          label={t.uptime}
          value={s?.uptimeSecs != null ? formatDuration(s.uptimeSecs) : "—"}
        />
      </div>
    </div>
  );
}

function MiddleBottom({ tab, s, lang }: { tab: PanelTab; s: PerformanceSnapshot | null; lang: Lang }) {
  const t = useT().performance;

  if (tab === "cpu") {
    return (
      <>
        <SectionHeading label={t.perCore} />
        <PerCoreBars cores={s?.cpuCores ?? []} coreTypes={s?.cpuCoreTypes ?? []} lang={lang} />
      </>
    );
  }

  if (tab === "memory") {
    const total = s?.memoryTotal ?? 0;
    const used = s?.memoryUsed ?? 0;
    const cached = Math.min(s?.memoryCached ?? 0, Math.max(0, total - used));
    const usedPct = total ? (100 * used) / total : 0;
    const cachedPct = total ? (100 * cached) / total : 0;
    const committed = s?.memoryCommitted ?? 0;
    const commitLimit = s?.memoryCommitLimit ?? 0;
    const commitPct = commitLimit ? (100 * committed) / commitLimit : 0;
    return (
      <>
        <SectionHeading label={t.memoryBreakdown} />
        <div className="perf-hbars-box">
          <div className="perf-hbar-row">
            <div className="perf-hbar-head">
              <span>{t.inUse}</span>
              <strong>{total ? `${compactBytes(used, lang)} / ${compactBytes(total, lang)}` : "—"}</strong>
            </div>
            <div className="perf-hbar-track perf-hbar-track--multi">
              <div className="perf-hbar-fill" style={{ width: `${usedPct.toFixed(1)}%`, background: "#0a84ff" }} />
              <div className="perf-hbar-fill" style={{ width: `${cachedPct.toFixed(1)}%`, background: "#4cc9f0" }} />
            </div>
          </div>
          <div className="perf-hbar-row">
            <div className="perf-hbar-head">
              <span>{t.committed}</span>
              <strong>{commitLimit ? `${compactBytes(committed, lang)} / ${compactBytes(commitLimit, lang)}` : "—"}</strong>
            </div>
            <div className="perf-hbar-track">
              <div className="perf-hbar-fill" style={{ width: `${Math.min(100, commitPct).toFixed(1)}%`, background: "#6c5ce7" }} />
            </div>
          </div>
        </div>
      </>
    );
  }

  if (tab === "gpu") {
    const engines = s?.gpuEngines ?? [];
    const colors = ["#0a84ff", "#6c5ce7", "#4cc9f0", "#30d158"];
    const items = engines.length
      ? engines.slice(0, 3).map((e, i) => ({
          label: e.name,
          valueText: formatPct(Math.round(e.value), lang),
          pct: e.value,
          color: colors[i % colors.length],
        }))
      : [
          {
            label: t.vram,
            valueText:
              s?.gpuVramUsed != null && s?.gpuVramTotal
                ? `${compactBytes(s.gpuVramUsed, lang)} / ${compactBytes(s.gpuVramTotal, lang)}`
                : "—",
            pct: s?.gpuVramUsed != null && s?.gpuVramTotal ? (100 * s.gpuVramUsed) / s.gpuVramTotal : 0,
            color: "#6c5ce7",
          },
        ];
    return (
      <>
        <SectionHeading label={t.engines} />
        <HorizontalBars items={items} />
      </>
    );
  }

  if (tab === "drives") {
    const drives = s?.drives ?? [];
    const items = drives.slice(0, 3).map((d) => {
      const pct = d.total ? (100 * d.used) / d.total : 0;
      return {
        label: d.name,
        valueText: `${compactBytes(d.used, lang)} / ${compactBytes(d.total, lang)}`,
        pct,
        color: pct > 88 ? "#ff453a" : pct > 75 ? "#ff9f0a" : "#0a84ff",
      };
    });
    return (
      <>
        <SectionHeading label={t.volumes} />
        {items.length ? (
          <HorizontalBars items={items} />
        ) : (
          <div className="perf-hbars-box perf-hbars-box--empty">—</div>
        )}
      </>
    );
  }

  if (tab === "network") {
    const rx = s?.received ?? 0;
    const tx = s?.sent ?? 0;
    const peak = Math.max(1024, rx, tx);
    return (
      <>
        <SectionHeading label={t.throughput} />
        <HorizontalBars
          items={[
            { label: `↓ ${t.receive}`, valueText: compactBytes(rx, lang, true), pct: (100 * rx) / peak, color: "#0a84ff" },
            { label: `↑ ${t.send}`, valueText: compactBytes(tx, lang, true), pct: (100 * tx) / peak, color: "#32d79c" },
          ]}
        />
      </>
    );
  }

  const pct = s?.battery?.percent ?? 0;
  return (
    <>
      <SectionHeading label={t.battery} />
      <HorizontalBars
        items={[
          { label: t.battery, valueText: s?.battery ? formatPct(pct, lang) : "—", pct, color: batteryColor(pct) },
        ]}
      />
    </>
  );
}

export function PerformanceView({ active = true }: { active?: boolean }) {
  const [tab, selectTab] = useState<PanelTab>("cpu");
  const pollMetric = pollMetricFor(tab);
  const state = useMonitor(pollMetric, true, active);
  const t = useT().performance;
  const lang = useLang();
  const [error, setError] = useState<"openFailed" | "pinFailed" | null>(null);
  const settingsPin = useSettings().performance.pin;
  const pinnable = isPinnableMetric(tab);
  const pinned = pinnable && settingsPin === tab;
  const s = state.latest;
  const missing = missingLabel(state, t.collecting, t.unavailable);
  const resourceButtons = useRef<(HTMLButtonElement | null)[]>([]);

  const visibleTabs: PanelTab[] = s?.battery
    ? ["cpu", "gpu", "memory", "drives", "network", "battery"]
    : ["cpu", "gpu", "memory", "drives", "network"];

  const effectiveTab: PanelTab = visibleTabs.includes(tab) ? tab : "cpu";

  function onResourceKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + visibleTabs.length) % visibleTabs.length;
    selectTab(visibleTabs[next]);
    resourceButtons.current[next]?.focus();
  }

  function togglePin() {
    if (!isPinnableMetric(effectiveTab)) return;
    setError(null);
    updateSettings((old) => ({
      ...old,
      performance: { ...old.performance, pin: pinned ? null : effectiveTab },
    })).catch(() => setError("pinFailed"));
  }

  const processMetric = pollMetric as "cpu" | "memory" | "gpu";
  const showProcesses = state.processMetric === processMetric && (s?.processes.length ?? 0) > 0;

  return (
    <section className="perf" onClick={(event) => event.stopPropagation()}>
      <div className="perf-cards" style={{ gridTemplateColumns: `repeat(${visibleTabs.length}, minmax(0, 1fr))` }}>
        {visibleTabs.map((key, index) => (
          <button
            key={key}
            ref={(el) => {
              resourceButtons.current[index] = el;
            }}
            className="perf-card"
            aria-pressed={key === effectiveTab}
            onClick={() => selectTab(key)}
            onKeyDown={(event) => onResourceKeyDown(event, index)}
          >
            <div className="perf-card-top">
              <span className="perf-card-label">{t[key]}</span>
              <strong className="perf-card-value">{cardReading(s, key, lang)}</strong>
            </div>
            {key === "battery" ? (
              <div className="perf-card-bar">
                <div
                  className="perf-card-bar-fill"
                  style={{
                    width: `${s?.battery?.percent ?? 0}%`,
                    background: batteryColor(s?.battery?.percent ?? 0),
                  }}
                />
              </div>
            ) : (
              <MiniSparkline history={state.history} tab={key} />
            )}
          </button>
        ))}
      </div>

      <div className="perf-body">
        <LeftColumn tab={effectiveTab} s={s} lang={lang} missing={missing} />

        <div className="perf-col-mid">
          <SectionHeading label={t.usageHistory} />
          <UsageHistory history={state.history} tab={effectiveTab} lang={lang} />
          <MiddleBottom tab={effectiveTab} s={s} lang={lang} />
        </div>

        <div className="perf-col-right">
          <SectionHeading label={t.processes} />
          <div className="perf-procs">
            {showProcesses && s ? (
              <ol>
                {s.processes.slice(0, 7).map((p) => {
                  const display = cleanProcessName(p.name);
                  const valText =
                    processMetric === "memory"
                      ? compactBytes(p.value, lang)
                      : formatPct(p.value, lang, 1);
                  return (
                    <li key={p.pid} title={p.name}>
                      <ProcessIcon name={display} icon={p.icon} />
                      <span className="perf-proc-name">{display}</span>
                      <span className="perf-proc-val">{valText}</span>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <small className="perf-procs-empty">
                {processMissingLabel(state, processMetric, t.collecting, t.unavailable)}
              </small>
            )}
          </div>
          <div className="perf-actions">
            {pinnable && (
              <button aria-pressed={pinned} onClick={togglePin} title={pinned ? t.unpin : t.pin}>
                {pinned ? t.unpin : t.pin}
              </button>
            )}
            <button
              title={t.openTaskManager}
              onClick={() => {
                setError(null);
                openTaskManager().catch(() => setError("openFailed"));
              }}
            >
              {t.taskManager} ↗
            </button>
          </div>
          {error && (
            <small className="perf-error" role="status">
              {t[error]}
            </small>
          )}
        </div>
      </div>
    </section>
  );
}

export function PerformancePin({ metric, active = true }: { metric: Metric; active?: boolean }) {
  const state = useMonitor(metric, false, active);
  const t = useT().performance;
  const lang = useLang();
  const value = reading(state.latest, metric, lang, "—");
  return (
    <span className="perf-pin" title={metric === "network" ? t.receive : t[metric]}>
      <span>{t[metric]}</span> {value}
    </span>
  );
}
