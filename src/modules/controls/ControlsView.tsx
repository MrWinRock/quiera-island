import { useEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import * as ctl from "../../ipc/controls";
import type { Controls, RadioKind } from "../../ipc/controls";
import { levelAt, shownLevel, stepLevel } from "./format";
import { BluetoothIcon, HeadphonesIcon, MicIcon, SpeakerIcon, SunIcon, WifiIcon } from "./icons";
import { applyBrightness, refreshControls, setOutputsOpen, useBrightness, useControls, useOutputsOpen } from "./store";
import { useT } from "../../i18n";
import "./controls.css";

const ignore = () => {};
/** Volume changes sent while dragging, at most this often. */
const SEND_MS = 45;
const spring = { type: "spring", stiffness: 520, damping: 38 } as const;

const RADIOS: Record<RadioKind, { label: string; icon: ReactNode }> = {
  wifi: { label: "Wi-Fi", icon: <WifiIcon size={15} /> },
  bluetooth: { label: "Bluetooth", icon: <BluetoothIcon size={15} /> },
};

function Toggle({ kind, on }: { kind: RadioKind; on: boolean }) {
  const t = useT().controls;
  const [pending, setPending] = useState<boolean | null>(null);
  const shown = pending ?? on;
  return (
    <motion.button
      type="button"
      className={`ctl-toggle ${shown ? "ctl-toggle--on" : ""}`}
      aria-pressed={shown}
      whileTap={{ scale: 0.97 }}
      transition={spring}
      onClick={(e) => {
        e.stopPropagation();
        setPending(!shown);
        ctl
          .setRadio(kind, !shown)
          .catch(ignore)
          .finally(() => {
            refreshControls();
            // The radio takes a moment to report its new state.
            setTimeout(() => setPending(null), 1500);
          });
      }}
    >
      <span className="ctl-toggle-icon">{RADIOS[kind].icon}</span>
      <span className="ctl-toggle-text">
        <span className="ctl-toggle-label">{RADIOS[kind].label}</span>
        <span className="ctl-toggle-state">{shown ? t.on : t.off}</span>
      </span>
    </motion.button>
  );
}

/**
 * Dedicated unobstructed range slider with a clear rail, fill, and tactile thumb.
 * Supports pointer drag, click-to-jump, mouse-wheel fine nudging, and arrow keys.
 */
function TrackSlider({
  value,
  muted = false,
  label,
  tone = "accent",
  compact = false,
  commitOnly = false,
  onChange,
  onCommit,
}: {
  value: number;
  muted?: boolean;
  label: string;
  tone?: "accent" | "amber" | "app";
  compact?: boolean;
  commitOnly?: boolean;
  onChange(level: number): void;
  onCommit(level: number): void;
}) {
  const [dragging, setDragging] = useState(false);
  const railRef = useRef<HTMLDivElement>(null);
  const lastSend = useRef(0);
  const lastWheel = useRef(0);

  const emit = (e: React.PointerEvent<HTMLDivElement>, force: boolean) => {
    const box = (railRef.current ?? e.currentTarget).getBoundingClientRect();
    const next = levelAt(e.clientX, box.left, box.width);
    onChange(next);
    if (force || (!commitOnly && Date.now() - lastSend.current >= SEND_MS)) {
      lastSend.current = Date.now();
      onCommit(next);
    }
  };

  const visual = muted ? 0 : value;

  return (
    <div
      className={[
        "ctl-track-wrap",
        `ctl-track-wrap--${tone}`,
        compact && "ctl-track-wrap--compact",
        muted && "ctl-track-wrap--muted",
        dragging && "ctl-track-wrap--drag",
      ]
        .filter(Boolean)
        .join(" ")}
      role="slider"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={visual}
      tabIndex={0}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
        emit(e, false);
      }}
      onPointerMove={(e) => dragging && emit(e, false)}
      onPointerUp={(e) => {
        if (!dragging) return;
        setDragging(false);
        emit(e, true);
      }}
      onPointerCancel={() => setDragging(false)}
      onWheel={(e) => {
        e.stopPropagation();
        const now = Date.now();
        if (now - lastWheel.current < 35) return;
        lastWheel.current = now;
        const delta = e.deltaY < 0 ? 2 : -2;
        const next = stepLevel(visual, delta);
        onChange(next);
        onCommit(next);
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 1 : 5;
        const delta =
          e.key === "ArrowRight" || e.key === "ArrowUp"
            ? step
            : e.key === "ArrowLeft" || e.key === "ArrowDown"
              ? -step
              : 0;
        if (!delta) return;
        e.preventDefault();
        const next = stepLevel(visual, delta);
        onChange(next);
        onCommit(next);
      }}
    >
      <div className="ctl-track-inner" ref={railRef}>
        <div className="ctl-track-rail">
          <span className="ctl-track-fill" style={{ width: `${visual}%` }} />
        </div>
        <span className="ctl-track-thumb" style={{ left: `${visual}%` }} />
      </div>
    </div>
  );
}

/** Manages optimistic local state for a level while the OS catches up. */
function useOptimisticLevel(systemLevel: number) {
  const [local, setLocal] = useState<{ level: number; at: number }>();
  const shown = shownLevel(systemLevel, local, Date.now());
  const preview = (level: number) => setLocal({ level, at: Date.now() });
  return { shown, preview };
}

function OutputIcon({ form, size = 15 }: { form: string; size?: number }) {
  return form === "headphones" || form === "headset" ? <HeadphonesIcon size={size} /> : <SpeakerIcon size={size} />;
}

function Chevron({ open }: { open: boolean }) {
  return (
    <motion.svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      animate={{ rotate: open ? 180 : 0 }}
      transition={spring}
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </motion.svg>
  );
}

function AppIcon({ src, name }: { src: string; name: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    <span className="ctl-app-icon ctl-app-icon--letter">{name.slice(0, 1).toUpperCase()}</span>
  ) : (
    <img className="ctl-app-icon" src={src} alt="" draggable={false} onError={() => setFailed(true)} />
  );
}

function OutputDropdown({ outputs }: { outputs: Controls["outputs"] }) {
  const t = useT().controls;
  const [chosen, setChosen] = useState<string | null>(null);
  return (
    <motion.div
      key="outputs-dropdown"
      className="ctl-dropdown"
      role="listbox"
      aria-label={t.outputs}
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.16, ease: [0.33, 1, 0.68, 1] }}
    >
      <div className="ctl-dropdown-inner">
        {outputs.map((o) => {
          const active = chosen ? chosen === o.id : o.default;
          const kindLabel = t.deviceKind[o.form] ?? t.deviceKind.other;
          return (
            <button
              key={o.id}
              type="button"
              role="option"
              aria-selected={active}
              className={`ctl-output ${active ? "ctl-output--on" : ""}`}
              title={o.name}
              onClick={(e) => {
                e.stopPropagation();
                setChosen(o.id);
                ctl
                  .setOutput(o.id)
                  .catch(ignore)
                  .finally(() => {
                    refreshControls();
                    setTimeout(() => {
                      setChosen(null);
                      setOutputsOpen(false);
                    }, 260);
                  });
              }}
            >
              <span className={`ctl-output-badge ${active ? "ctl-output-badge--on" : ""}`}>
                <OutputIcon form={o.form} size={14} />
              </span>
              <span className="ctl-output-info">
                <span className="ctl-output-name">{o.name}</span>
                <span className="ctl-output-kind">{kindLabel}</span>
              </span>
              {o.battery != null && (
                <span className={`ctl-output-battery ${o.battery <= 15 ? "ctl-output-battery--low" : ""}`}>
                  {o.battery}%
                </span>
              )}
              {active && (
                <span className="ctl-output-check" aria-label={t.activeDevice}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m5 12.5 4.5 4.5L19 7.5" />
                  </svg>
                </span>
              )}
            </button>
          );
        })}
      </div>
    </motion.div>
  );
}

function MasterVolume({ level, muted }: { level: number; muted: boolean }) {
  const t = useT().controls;
  const { shown, preview } = useOptimisticLevel(level);
  const display = muted ? 0 : shown;

  const commit = (next: number) => {
    if (muted && next > 0) {
      ctl.setMute(false).catch(ignore);
    }
    ctl.setVolume(next).catch(ignore);
  };

  const nudge = (delta: number) => {
    const next = stepLevel(display, delta);
    preview(next);
    commit(next);
  };

  return (
    <div className="ctl-vol-block">
      <div className="ctl-vol-head">
        <div className="ctl-vol-title-wrap">
          <button
            type="button"
            className={`ctl-mute-btn ${muted ? "ctl-mute-btn--muted" : ""}`}
            aria-label={muted ? t.unmute : t.mute}
            title={muted ? t.unmute : t.mute}
            onClick={(e) => {
              e.stopPropagation();
              ctl.setMute(!muted).catch(ignore).finally(refreshControls);
            }}
          >
            <SpeakerIcon size={15} muted={muted} />
          </button>
          <span className="ctl-vol-label">{t.volume}</span>
        </div>

        <div className="ctl-stepper">
          <button
            type="button"
            className="ctl-step-btn"
            aria-label={t.volumeDown}
            title="-5%"
            onClick={(e) => {
              e.stopPropagation();
              nudge(-5);
            }}
          >
            −
          </button>
          <span className={`ctl-vol-val ${muted ? "ctl-vol-val--muted" : ""}`}>
            {muted ? t.muted : `${shown}%`}
          </span>
          <button
            type="button"
            className="ctl-step-btn"
            aria-label={t.volumeUp}
            title="+5%"
            onClick={(e) => {
              e.stopPropagation();
              nudge(5);
            }}
          >
            +
          </button>
        </div>
      </div>

      <TrackSlider
        value={shown}
        muted={muted}
        label={t.volume}
        tone="accent"
        onChange={preview}
        onCommit={commit}
      />
    </div>
  );
}

function BrightnessCard({ level, onError }: { level: number; onError(): void }) {
  const messages = useT();
  const t = messages.controls;
  const w = messages.workflow;
  const { shown, preview } = useOptimisticLevel(level);

  const commit = (next: number) => {
    applyBrightness(next).catch(onError);
  };

  const nudge = (delta: number) => {
    const next = stepLevel(shown, delta);
    preview(next);
    commit(next);
  };

  return (
    <div className="ctl-bright-card">
      <span className="ctl-bright-icon">
        <SunIcon size={15} />
      </span>
      <span className="ctl-bright-label">{w.brightness}</span>
      <div className="ctl-bright-slider">
        <TrackSlider
          value={shown}
          label={w.brightness}
          tone="amber"
          compact
          commitOnly
          onChange={preview}
          onCommit={commit}
        />
      </div>
      <div className="ctl-stepper ctl-stepper--sm">
        <button
          type="button"
          className="ctl-step-btn"
          aria-label={t.brightnessDown}
          onClick={(e) => {
            e.stopPropagation();
            nudge(-5);
          }}
        >
          −
        </button>
        <span className="ctl-vol-val">{shown}%</span>
        <button
          type="button"
          className="ctl-step-btn"
          aria-label={t.brightnessUp}
          onClick={(e) => {
            e.stopPropagation();
            nudge(5);
          }}
        >
          +
        </button>
      </div>
    </div>
  );
}

function AppRow({ app }: { app: Controls["apps"][number] }) {
  const t = useT().controls;
  const { shown, preview } = useOptimisticLevel(app.level);

  const commit = (next: number) => {
    if (app.muted && next > 0) {
      ctl.setAppMute(app.key, false).catch(ignore);
    }
    ctl.setAppVolume(app.key, next).catch(ignore);
  };

  return (
    <motion.div
      layout="position"
      className={`ctl-app-row ${app.muted ? "ctl-app-row--muted" : ""}`}
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={spring}
    >
      <button
        type="button"
        className={`ctl-app-mute ${app.muted ? "ctl-app-mute--muted" : ""}`}
        title={app.muted ? t.unmuteApp(app.name) : t.muteApp(app.name)}
        aria-label={app.muted ? t.unmuteApp(app.name) : t.muteApp(app.name)}
        onClick={(e) => {
          e.stopPropagation();
          ctl.setAppMute(app.key, !app.muted).catch(ignore).finally(refreshControls);
        }}
      >
        <AppIcon src={app.icon} name={app.name} />
        {app.muted && <span className="ctl-app-mute-dot" aria-hidden="true" />}
      </button>
      <span className="ctl-app-name" title={app.name}>{app.name}</span>
      <div className="ctl-app-slider">
        <TrackSlider
          value={shown}
          muted={app.muted}
          label={t.appVolume(app.name)}
          tone="app"
          compact
          onChange={preview}
          onCommit={commit}
        />
      </div>
      <span className={`ctl-app-val ${app.muted ? "ctl-app-val--muted" : ""}`}>
        {app.muted ? t.muted : `${shown}%`}
      </span>
    </motion.div>
  );
}

function AppList({ apps }: { apps: Controls["apps"] }) {
  return (
    <div className="ctl-list">
      <AnimatePresence initial={false}>
        {apps.map((a) => (
          <AppRow key={a.key} app={a} />
        ))}
      </AnimatePresence>
    </div>
  );
}

/** The Controls tab: radios, unified audio output dropdown + master volume, brightness, and app mixer. */
export function ControlsView() {
  const messages = useT();
  const t = messages.controls;
  const w = messages.workflow;
  const controls = useControls();
  const brightness = useBrightness();
  const outputsOpen = useOutputsOpen();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!outputsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOutputsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [outputsOpen]);

  if (!controls) return <div className="ctl" />;
  const { radios, outputs, volume, apps, microphoneMuted } = controls;
  const current = outputs.find((o) => o.default);

  return (
    <div className="ctl" onClick={(e) => e.stopPropagation()}>
      <div className="ctl-toggles">
        {radios.map((r) => (
          <Toggle key={r.kind} kind={r.kind} on={r.on} />
        ))}
        {microphoneMuted != null && (
          <motion.button
            type="button"
            className={`ctl-toggle ${microphoneMuted ? "ctl-toggle--muted" : "ctl-toggle--on"}`}
            aria-pressed={!microphoneMuted}
            aria-label={w.microphone}
            title={`${w.microphone} · Ctrl+Alt+M`}
            whileTap={{ scale: 0.97 }}
            transition={spring}
            onClick={(event) => {
              event.stopPropagation();
              setFailed(false);
              ctl.toggleMicrophone().catch(() => setFailed(true)).finally(refreshControls);
            }}
          >
            <span className="ctl-toggle-icon">
              <MicIcon size={15} muted={microphoneMuted} />
            </span>
            <span className="ctl-toggle-text">
              <span className="ctl-toggle-label">{w.microphone}</span>
              <span className="ctl-toggle-state">{microphoneMuted ? t.muted : t.on}</span>
            </span>
          </motion.button>
        )}
      </div>

      <div className="ctl-audio-card">
        {outputs.length > 0 && (
          <div className="ctl-output-wrap">
            <button
              type="button"
              className={`ctl-current ${outputsOpen ? "ctl-current--open" : ""}`}
              aria-expanded={outputsOpen}
              aria-haspopup="listbox"
              onClick={(e) => {
                e.stopPropagation();
                setOutputsOpen(!outputsOpen);
              }}
            >
              <span className="ctl-current-badge">
                {current ? <OutputIcon form={current.form} size={14} /> : <SpeakerIcon size={14} />}
              </span>
              <span className="ctl-current-text">
                <span className="ctl-current-label">{t.output}</span>
                <span className="ctl-current-name">{current?.name ?? t.noOutput}</span>
              </span>
              {current?.battery != null && (
                <span className={`ctl-output-battery ${current.battery <= 15 ? "ctl-output-battery--low" : ""}`}>
                  {current.battery}%
                </span>
              )}
              {outputs.length > 1 && (
                <span className="ctl-output-count">{outputs.length}</span>
              )}
              <span className="ctl-current-chevron">
                <Chevron open={outputsOpen} />
              </span>
            </button>

            <AnimatePresence initial={false}>
              {outputsOpen && <OutputDropdown outputs={outputs} />}
            </AnimatePresence>
          </div>
        )}

        {outputs.length > 0 && volume && <div className="ctl-divider" />}

        {volume && <MasterVolume level={volume.level} muted={volume.muted} />}
      </div>

      {brightness !== null && (
        <BrightnessCard
          level={brightness}
          onError={() => setFailed(true)}
        />
      )}

      {failed && (
        <div className="ctl-error" role="alert">
          {w.controlFailed}
        </div>
      )}

      {!outputsOpen && apps.length > 0 && (
        <div className="ctl-section">
          <div className="ctl-caption-row">
            <span className="ctl-caption">{t.apps}</span>
            <span className="ctl-caption-count">{apps.length}</span>
          </div>
          <AppList apps={apps} />
        </div>
      )}
    </div>
  );
}
