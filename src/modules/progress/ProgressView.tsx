import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { useT } from "../../i18n";
import type { Size } from "../../island/geometry";
import "./progress.css";

export interface ProgressItem {
  id: string;
  label: string;
  state: "running" | "succeeded" | "failed";
  percent: number | null;
  detail: string | null;
  result: string | null;
  updated: number;
  expires: number;
}

const COMPLETE_PILL_MS = 8000;
export const PROGRESS_SIZE: Size = [310, 36, 18];

export function useProgress() {
  const [items, setItems] = useState<ProgressItem[]>([]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let live = true;
    let heard = false;
    let stop: (() => void) | undefined;
    listen<ProgressItem[]>("progress://changed", ({ payload }) => {
      if (!live) return;
      heard = true;
      setNow(Date.now());
      setItems(payload);
    }).then((unlisten) => {
      if (!live) { unlisten(); return; }
      stop = unlisten;
      return invoke<ProgressItem[]>("progress_items").then((initial) => { if (live && !heard) setItems(initial); });
    }).catch(() => {});
    return () => { live = false; stop?.(); };
  }, []);
  useEffect(() => {
    const next = Math.min(...items.flatMap((item) => item.state === "running" ? [item.expires] : [item.expires, item.updated + COMPLETE_PILL_MS]).filter((deadline) => deadline > now));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [items, now]);
  const visible = items.filter((item) => item.expires > now);
  const running = visible.find((item) => item.state === "running");
  const recent = visible.find((item) => item.state !== "running" && item.updated + COMPLETE_PILL_MS > now);
  return { items: visible, lead: running ?? recent ?? null };
}

export function ProgressIcon({ size = 17 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm2 4 3 3-3 3m6 0h4" /></svg>;
}

function ProgressLabel({ item }: { item: ProgressItem }) {
  const t = useT().progress;
  return <span className="progress-label" data-state={item.state}>{item.state === "running" && item.percent !== null ? `${item.percent}%` : t[item.state]}</span>;
}

function ProgressBar({ item }: { item: ProgressItem }) {
  return (
    <progress className="progress-meter" aria-label={item.label} max={100} value={item.percent ?? undefined} />
  );
}

export function ProgressPill({ item, onOpen }: { item: ProgressItem; onOpen(): void }) {
  return <button className="progress-pill" onClick={(event) => { event.stopPropagation(); onOpen(); }}>
    <ProgressIcon size={16} />
    <span className="progress-title">{item.label}</span>
    {item.state === "running" && <ProgressBar item={item} />}
    <ProgressLabel item={item} />
  </button>;
}

export function ProgressPanel({ items }: { items: ProgressItem[] }) {
  const t = useT().progress;
  const [failed, setFailed] = useState<string | null>(null);
  if (items.length === 0) return <div className="progress-empty">{t.empty}</div>;
  return <ul className="progress-list">
    {[...items].sort((a, b) => Number(b.state === "running") - Number(a.state === "running")).map((item) => (
      <li key={item.id} className="progress-row">
        <ProgressIcon />
        <div className="progress-info">
          <strong title={item.label}>{item.label}</strong>
          {item.detail && <span title={item.detail}>{item.detail}</span>}
          {item.state === "running" && <ProgressBar item={item} />}
          {failed === item.id && <span className="progress-error" role="alert">{t.openFailed}</span>}
        </div>
        <ProgressLabel item={item} />
        {item.result && <button className="progress-result" onClick={(event) => {
          event.stopPropagation();
          setFailed(null);
          invoke("progress_open", { id: item.id }).catch(() => setFailed(item.id));
        }}>{t.open}</button>}
      </li>
    ))}
  </ul>;
}
