import { useEffect, useMemo, useRef, useState } from "react";
import { launchAgent, reviewNextAgent } from "../../ipc/agents";
import { AgentsIcon } from "../agents/AgentsViews";
import { closeLauncher, getLauncherApps, launchApp, openFile, openQuicklink, searchFiles, type FileHit, type LauncherApp } from "../../ipc/launcher";
import { copyItem, copySnippet, searchClipboard, type ClipItem } from "../../ipc/clipboard";
import { openLink } from "../../ipc/notifications";
import { openSettings } from "../../ipc/settings";
import { translateText } from "../../ipc/tools";
import { arrivedLabel } from "../notifications/format";
import { languageLabel, parseCurrencyQuery, parseTranslateQuery } from "../tools/convert";
import { ensureRates, useRates } from "../tools/ratesStore";
import { formatNumber } from "./calc";
import { formatDuration } from "../timer/duration";
import { primeChime } from "../timer/chime";
import { startTimer } from "../timer/store";
import { TimerIcon } from "../timer/TimerViews";
import { clipboardQuery, compose, MAX_ROWS, type Result } from "./results";
import { useSettings } from "../../settings/store";
import { ClipboardIcon, PinIcon } from "../clipboard/icons";
import { localeOf, useLang, useT } from "../../i18n";
import "./launcher.css";

const ignore = () => {};
const USAGE_KEY = "quiera.launcher.usage";
/** Files are searched once typing pauses this long. */
const FILE_DELAY_MS = 90;

/** How often each app was opened from here, to rank it higher. Per device. */
function readUsage(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(USAGE_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function countUse(key: string) {
  try {
    const usage = readUsage();
    usage[key] = (usage[key] ?? 0) + 1;
    localStorage.setItem(USAGE_KEY, JSON.stringify(usage));
  } catch {
    // Storage unavailable: the ranking just does not learn.
  }
}

/** "D:\nom a trouver\src" → "D:\…\nom a trouver\src": the end says the most. */
function shortFolder(folder: string, max = 54): string {
  if (folder.length <= max) return folder;
  const root = folder.slice(0, 3);
  return `${root}…${folder.slice(folder.length - (max - root.length - 1))}`;
}

function SearchIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4.5 4.5" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z" />
    </svg>
  );
}

function GlobeIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.5 2.6 2.5 14.4 0 17M12 3.5c-2.5 2.6-2.5 14.4 0 17" />
    </svg>
  );
}

function Icon({ src, name }: { src: string; name: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    <span className="launch-icon launch-icon--letter">{name.slice(0, 1).toUpperCase()}</span>
  ) : (
    <img className="launch-icon" src={src} alt="" draggable={false} onError={() => setFailed(true)} />
  );
}

function Row({ result, selected, copied, agentMissing = false }: { result: Result; selected: boolean; copied: boolean; agentMissing?: boolean }) {
  const messages = useT();
  const t = messages.launcher;
  const locale = localeOf(useLang());
  switch (result.kind) {
    case "review":
      return <><span className="launch-icon launch-icon--glyph"><AgentsIcon size={18} /></span><span className="launch-title">{messages.workflow.pendingApprovals}</span><span className="launch-hint">{t.open}</span></>;
    case "clipboard":
    case "clip":
    case "quicklink":
    case "snippet":
      return (
        <>
          <span className="launch-icon launch-icon--glyph">{result.kind === "quicklink" ? <PinIcon size={15} /> : <ClipboardIcon size={18} />}</span>
          <span className="launch-title">
            {result.kind === "clipboard" ? t.clipboard : result.kind === "clip" ? result.item.preview : result.name}
          </span>
          <span className="launch-hint">
            {copied ? t.copiedCheck : result.kind === "clipboard" ? t.searchClipboard : result.kind === "quicklink" ? (selected ? t.open : t.quicklink) : (selected ? t.copy : result.kind === "clip" ? t.clipboard : t.snippet)}
          </span>
        </>
      );
    case "app":
      return (
        <>
          <Icon src={result.app.icon} name={result.app.name} />
          <span className="launch-title">{result.app.name}</span>
          <span className="launch-hint">{selected ? t.open : t.app}</span>
        </>
      );
    case "file":
      return (
        <>
          <Icon src={result.file.icon} name={result.file.name} />
          <span className="launch-text">
            <span className="launch-title">{result.file.name}</span>
            <span className="launch-sub">{shortFolder(result.file.folder)}</span>
          </span>
          <span className="launch-hint">
            {selected
              ? t.openFile
              : result.file.modified
                ? arrivedLabel(result.file.modified * 1000, Date.now(), locale, messages.time.yesterdayAt)
                : result.file.dir
                  ? t.folder
                  : t.file}
          </span>
        </>
      );
    case "timer":
      return (
        <>
          <span className="launch-icon launch-icon--glyph">
            <TimerIcon />
          </span>
          <span className="launch-title">{(result.pomodoro ? t.pomodoro : t.timer)(formatDuration(result.ms))}</span>
          <span className="launch-hint">{selected ? t.start : messages.timer.title}</span>
        </>
      );
    case "calc":
      return (
        <>
          <span className="launch-icon launch-icon--glyph">=</span>
          <span className="launch-title launch-title--big">{formatNumber(result.value, locale)}</span>
          <span className="launch-hint">{copied ? t.copiedCheck : selected ? t.copy : t.calc}</span>
        </>
      );
    case "unit":
      return (
        <>
          <span className="launch-icon launch-icon--glyph">⇄</span>
          <span className="launch-title launch-title--big">{result.formatted}</span>
          <span className="launch-hint">{copied ? t.copiedCheck : selected ? t.copy : `${result.from} → ${result.to}`}</span>
        </>
      );
    case "currency":
      return (
        <>
          <span className="launch-icon launch-icon--glyph">$</span>
          <span className="launch-title launch-title--big">{result.formatted}</span>
          <span className="launch-hint">{copied ? t.copiedCheck : selected ? t.copy : `${result.from} → ${result.to}`}</span>
        </>
      );
    case "translate":
      return (
        <>
          <span className="launch-icon launch-icon--glyph">A</span>
          <span className="launch-title">{result.loading ? messages.tools.translating : result.translated}</span>
          <span className="launch-hint">{copied ? t.copiedCheck : selected && !result.loading ? t.copy : result.targetLabel}</span>
        </>
      );
    case "settings":
      return (
        <>
          <span className="launch-icon launch-icon--glyph">
            <GearIcon />
          </span>
          <span className="launch-title">{t.settings}</span>
          <span className="launch-hint">{selected ? t.open : "Quiera"}</span>
        </>
      );
    case "agent":
      return (
        <>
          <span className="launch-icon launch-icon--glyph launch-icon--agent">
            <AgentsIcon size={18} />
          </span>
          <span className="launch-title">
            {messages.agents.launch(messages.agents.name(result.agent))} : <strong>{result.task}</strong>
          </span>
          <span className="launch-hint">{agentMissing ? messages.agents.launchMissing(messages.agents.name(result.agent)) : selected ? t.start : messages.agents.launchHint}</span>
        </>
      );
    case "web":
      return (
        <>
          <span className="launch-icon launch-icon--glyph">
            <GlobeIcon />
          </span>
          <span className="launch-title">
            {t.webBefore}
            <strong>{result.query}</strong>
            {t.webAfter}
          </span>
          <span className="launch-hint">{selected ? t.open : "Google"}</span>
        </>
      );
  }
}

/**
 * The launcher: a search bar in the island. A timer ("5 min", "pomodoro")
 * or a calculation when the text is one, apps (ranked by name, then by use), files and folders of the drives,
 * and always a web search. Arrows move, Enter opens, Ctrl+Enter shows a file
 * in its folder, Escape clears then closes.
 */
export function Launcher({ onRows }: { onRows(rows: number): void }) {
  const t = useT().launcher;
  const [query, setQuery] = useState("");
  const [apps, setApps] = useState<LauncherApp[]>([]);
  const [files, setFiles] = useState<{ query: string; hits: FileHit[]; ready: boolean }>({ query: "", hits: [], ready: true });
  const [selected, setSelected] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [clips, setClips] = useState<{ query: string; items: ClipItem[] } | null>(null);
  const [trState, setTrState] = useState<{ query: string; translated: string; targetLabel: string; loading: boolean } | null>(null);
  const { data: rates } = useRates();
  const { launcher, clipboard } = useSettings();
  const clipQuery = clipboardQuery(query);
  const trQuery = useMemo(() => parseTranslateQuery(query), [query]);
  // The agent asked for is not installed: its row says so.
  const [missing, setMissing] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const usage = useMemo(readUsage, []);

  useEffect(() => {
    getLauncherApps().then(setApps).catch(ignore);
  }, []);

  useEffect(() => {
    if (parseCurrencyQuery(query, rates?.rates)) void ensureRates();
  }, [query, rates?.rates]);

  useEffect(() => {
    if (!trQuery) {
      setTrState(null);
      return;
    }
    let live = true;
    const raw = query.trim();
    const label = languageLabel(trQuery.to);
    setTrState({ query: raw, translated: "", targetLabel: label, loading: true });
    const timer = setTimeout(() => {
      translateText(trQuery.text, trQuery.from, trQuery.to)
        .then((res) => {
          if (live) setTrState({ query: raw, translated: res.translated, targetLabel: label, loading: false });
        })
        .catch(() => {
          if (live) setTrState(null);
        });
    }, 280);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, trQuery]);

  // Files, once typing pauses; an answer for an older query is dropped.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2 || clipQuery !== null) {
      setFiles({ query: q, hits: [], ready: true });
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      searchFiles(q, MAX_ROWS)
        .then(({ ready, hits }) => live && setFiles({ query: q, hits, ready }))
        .catch(ignore);
    }, FILE_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, clipQuery]);

  useEffect(() => {
    if (clipQuery === null || !clipboard.enabled) return;
    let live = true;
    const timer = setTimeout(() => {
      searchClipboard(clipQuery)
        .then((items) => live && setClips({ query: clipQuery, items }))
        .catch(ignore);
    }, FILE_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [clipQuery, clipboard.enabled]);

  // The window gets the keyboard a moment after the island opens.
  useEffect(() => {
    const focus = () => input.current?.focus();
    focus();
    const timer = setTimeout(focus, 60);
    window.addEventListener("focus", focus);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", focus);
    };
  }, []);

  // Clicking elsewhere closes it; the keyboard already went there.
  useEffect(() => {
    const blur = () => closeLauncher(false).catch(ignore);
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, []);

  const fileHits = files.query === query.trim() ? files.hits : [];
  const activeTr = trState && trState.query === query.trim() ? trState : null;
  const results = compose(query, apps, fileHits, usage, {
    quicklinks: launcher.quicklinks,
    snippets: clipboard.snippets,
    clips: clips && clips.query === clipQuery && clipboard.enabled ? clips.items : [],
    clipboardEnabled: clipboard.enabled,
    rates: rates?.rates ?? null,
    translation: activeTr ? { translated: activeTr.translated, targetLabel: activeTr.targetLabel, loading: activeTr.loading } : null,
  });
  const status = feedback || (clipQuery !== null && results.length === 0 && (!clipboard.enabled || clips?.query === clipQuery) ? t.noClips : "");
  const list = status ? results.slice(0, MAX_ROWS - 1) : results;
  const selectedIndex = Math.min(selected, Math.max(0, list.length - 1));
  const rows = list.length + Number(Boolean(status));
  useEffect(() => onRows(rows), [rows, onRows]);
  useEffect(() => {
    setSelected(0);
    setCopied(null);
    setFeedback("");
  }, [query]);

  const run = (result: Result | undefined, reveal: boolean) => {
    if (!result) return;
    const confirmCopy = () => {
      setCopied(result.id);
      setTimeout(() => closeLauncher(true).catch(ignore), 300);
    };
    const failed = () => setFeedback(t.actionFailed);
    switch (result.kind) {
      case "review":
        reviewNextAgent().then((opened) => { if (!opened) setFeedback(t.noApprovals); }).catch(failed);
        break;
      case "clipboard":
        setQuery("clip ");
        input.current?.focus();
        break;
      case "clip":
        copyItem(result.item.id).then(confirmCopy).catch(failed);
        break;
      case "snippet":
        copySnippet(result.index).then(confirmCopy).catch(failed);
        break;
      case "quicklink":
        openQuicklink(result.index).catch(failed);
        break;
      case "app":
        countUse(result.app.key);
        launchApp(result.app.key).catch(ignore);
        break;
      case "file":
        openFile(result.file, reveal).catch(ignore);
        break;
      case "timer":
        // Now, during the key press or click: the chime may sound later.
        primeChime();
        startTimer(result.ms, result.pomodoro);
        closeLauncher(true).catch(ignore);
        break;
      case "calc":
        navigator.clipboard
          .writeText(String(result.value))
          .then(confirmCopy)
          .catch(ignore);
        break;
      case "unit":
      case "currency":
        navigator.clipboard
          .writeText(result.formatted)
          .then(confirmCopy)
          .catch(ignore);
        break;
      case "translate":
        if (!result.loading && result.translated) {
          navigator.clipboard
            .writeText(result.translated)
            .then(confirmCopy)
            .catch(ignore);
        }
        break;
      case "settings":
        openSettings()
          .then(() => closeLauncher(false))
          .catch(ignore);
        break;
      case "agent":
        launchAgent(result.agent, result.task)
          .then(() => closeLauncher(false))
          .catch(() => setMissing(result.id));
        break;
      case "web":
        openLink(`https://www.google.com/search?q=${encodeURIComponent(result.query)}`)
          .then(() => closeLauncher(false))
          .catch(ignore);
        break;
    }
  };

  return (
    <div className="launch">
      <div className="launch-bar">
        <SearchIcon />
        <input
          ref={input}
          className="launch-input"
          value={query}
          placeholder={t.placeholder}
          aria-label={t.placeholder}
          role="combobox"
          aria-expanded={list.length > 0}
          aria-controls={list.length > 0 ? "launcher-results" : undefined}
          aria-activedescendant={list.length > 0 ? `launcher-result-${selectedIndex}` : undefined}
          aria-autocomplete="list"
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              if (query) setQuery("");
              else closeLauncher(true).catch(ignore);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelected(Math.min(selectedIndex + 1, Math.max(0, list.length - 1)));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelected(Math.max(selectedIndex - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              run(list[selectedIndex], e.ctrlKey);
            }
          }}
        />
        {!files.ready && <span className="launch-indexing">{t.indexing}</span>}
      </div>
      {list.length > 0 && (
        <div className="launch-list" id="launcher-results" role="listbox" aria-label={t.placeholder}>
          {list.map((result, i) => (
            <div
              key={result.id}
              id={`launcher-result-${i}`}
              role="option"
              aria-selected={i === selectedIndex}
              className={`launch-row ${i === selectedIndex ? "launch-row--on" : ""}`}
              onPointerEnter={() => setSelected(i)}
              onClick={(e) => {
                e.stopPropagation();
                run(result, e.ctrlKey);
              }}
            >
              <Row result={result} selected={i === selectedIndex} copied={copied === result.id} agentMissing={missing === result.id} />
            </div>
          ))}
        </div>
      )}
      {status && <div className="launch-row launch-status" role="status">{status}</div>}
    </div>
  );
}
