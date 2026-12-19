import { useEffect, useState } from "react";
import { setIslandKeyboard } from "../../ipc/island";
import { translateText, type TranslateResult } from "../../ipc/tools";
import type { Size } from "../../island/geometry";
import { localeOf, useLang, useT } from "../../i18n";
import { calculate, formatNumber } from "../launcher/calc";
import { RefreshIcon } from "../devices/icons";
import {
  convertCurrency,
  convertUnit,
  formatCurrencyAmount,
  LANGUAGES,
  languageLabel,
  parseCurrencyQuery,
  POPULAR_CURRENCIES,
} from "./convert";
import { ensureRates, useRates } from "./ratesStore";
import "./tools.css";

export const TOOLS_PANEL_SIZE: Size = [460, 266, 26];

type ToolMode = "translate" | "convert";

const STORAGE_FROM = "quiera.tools.trFrom";
const STORAGE_TO = "quiera.tools.trTo";
const STORAGE_CUR_FROM = "quiera.tools.curFrom";
const STORAGE_CUR_TO = "quiera.tools.curTo";

function readPref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

export function ToolsTabIcon({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1" />
      <path d="m22 22-5-10-5 10M14 18h6" />
    </svg>
  );
}

function SwapIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 16V4m0 0-3 3m3-3 3 3M17 8v12m0 0 3-3m-3 3-3-3" />
    </svg>
  );
}

function TranslatePane() {
  const t = useT().tools;
  const [from, setFrom] = useState(() => readPref(STORAGE_FROM, "auto"));
  const [to, setTo] = useState(() => readPref(STORAGE_TO, "en"));
  const [text, setText] = useState("");
  const [result, setResult] = useState<TranslateResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const trimmed = text.trim();
    if (!trimmed) {
      setResult(null);
      setError(null);
      setBusy(false);
      return;
    }
    let live = true;
    setBusy(true);
    setError(null);
    const timer = setTimeout(() => {
      translateText(trimmed, from, to)
        .then((res) => {
          if (!live) return;
          setResult(res);
          setBusy(false);
        })
        .catch(() => {
          if (!live) return;
          setError(t.translateFailed);
          setBusy(false);
        });
    }, 320);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [text, from, to, t.translateFailed]);

  const swap = () => {
    const nextFrom = to;
    const nextTo = from === "auto" ? (result?.detectedLang ?? "en") : from;
    if (nextFrom === nextTo) return;
    setFrom(nextFrom);
    setTo(nextTo);
    writePref(STORAGE_FROM, nextFrom);
    writePref(STORAGE_TO, nextTo);
    if (result?.translated) setText(result.translated);
  };

  const copyResult = () => {
    if (!result?.translated) return;
    navigator.clipboard.writeText(result.translated).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    }).catch(() => {});
  };

  return (
    <div className="tls-pane">
      <div className="tls-lang-bar">
        <select
          className="tls-select"
          aria-label={t.fromLang}
          value={from}
          onChange={(e) => {
            setFrom(e.target.value);
            writePref(STORAGE_FROM, e.target.value);
          }}
        >
          <option value="auto">{t.autoDetect}</option>
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>{l.label}</option>
          ))}
        </select>
        <button className="tls-swap" title={t.swap} aria-label={t.swap} onClick={swap}>
          <SwapIcon />
        </button>
        <select
          className="tls-select"
          aria-label={t.toLang}
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
            writePref(STORAGE_TO, e.target.value);
          }}
        >
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>{l.label}</option>
          ))}
        </select>
      </div>

      <textarea
        className="tls-textarea"
        rows={2}
        value={text}
        placeholder={t.translatePlaceholder}
        onFocus={() => setIslandKeyboard(true)}
        onBlur={() => setIslandKeyboard(false)}
        onChange={(e) => setText(e.target.value)}
      />

      <div className="tls-output">
        <div className="tls-output-body">
          {error ? (
            <span className="tls-error">{error}</span>
          ) : busy ? (
            <span className="tls-muted">{t.translating}</span>
          ) : result?.translated ? (
            <span className="tls-output-text">{result.translated}</span>
          ) : (
            <span className="tls-muted">{t.resultPlaceholder}</span>
          )}
        </div>
        <div className="tls-output-foot">
          <span className="tls-detected">
            {result?.detectedLang && from === "auto" ? t.detected(languageLabel(result.detectedLang)) : ""}
          </span>
          {result?.translated && (
            <button className="tls-copy-btn" onClick={copyResult}>
              {copied ? t.copied : t.copy}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ConvertPane() {
  const t = useT().tools;
  const locale = localeOf(useLang());
  const { data: rates, loading } = useRates();
  const [expr, setExpr] = useState("");
  const [amountText, setAmountText] = useState("100");
  const [curFrom, setCurFrom] = useState(() => readPref(STORAGE_CUR_FROM, "USD"));
  const [curTo, setCurTo] = useState(() => readPref(STORAGE_CUR_TO, "THB"));
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    void ensureRates();
  }, []);

  const copy = (key: string, value: string) => {
    navigator.clipboard.writeText(value).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1200);
    }).catch(() => {});
  };

  // Evaluate the smart math / unit / currency expression bar.
  const exprResult = (() => {
    const q = expr.trim();
    if (!q) return null;
    if (rates) {
      const cq = parseCurrencyQuery(q, rates.rates);
      if (cq) {
        const res = convertCurrency(cq, rates.rates, locale);
        if (res) return { display: res.formatted, copyText: res.formatted, tag: `${res.from} → ${res.to}` };
      }
    }
    const unit = convertUnit(q, locale);
    if (unit) return { display: unit.formatted, copyText: unit.formatted, tag: `${unit.from} → ${unit.to}` };
    const math = calculate(q);
    if (math !== null) return { display: formatNumber(math, locale), copyText: String(math), tag: t.math };
    return null;
  })();

  const parsedAmount = Number(amountText.replace(/[,_]/g, ""));
  const pairResult =
    rates && Number.isFinite(parsedAmount) && parsedAmount >= 0
      ? convertCurrency({ amount: parsedAmount, from: curFrom, to: curTo }, rates.rates, locale)
      : null;

  const swapCurrency = () => {
    setCurFrom(curTo);
    setCurTo(curFrom);
    writePref(STORAGE_CUR_FROM, curTo);
    writePref(STORAGE_CUR_TO, curFrom);
  };

  return (
    <div className="tls-pane">
      <div className="tls-expr-box">
        <input
          className="tls-expr-input"
          value={expr}
          placeholder={t.exprPlaceholder}
          aria-label={t.exprPlaceholder}
          onFocus={() => setIslandKeyboard(true)}
          onBlur={() => setIslandKeyboard(false)}
          onChange={(e) => setExpr(e.target.value)}
        />
        {exprResult && (
          <button
            className="tls-expr-result"
            title={t.copy}
            onClick={() => copy("expr", exprResult.copyText)}
          >
            <strong>{exprResult.display}</strong>
            <span>{copiedKey === "expr" ? t.copied : exprResult.tag}</span>
          </button>
        )}
      </div>

      <div className="tls-cur-card">
        <div className="tls-cur-head">
          <span className="tls-cur-title">{t.currency}</span>
          <button
            className={`tls-refresh ${loading ? "tls-refresh--busy" : ""}`}
            title={t.refreshRates}
            aria-label={t.refreshRates}
            disabled={loading}
            onClick={() => void ensureRates(true)}
          >
            <RefreshIcon size={12} />
          </button>
        </div>

        <div className="tls-cur-row">
          <input
            className="tls-cur-amount"
            inputMode="decimal"
            value={amountText}
            aria-label={t.amount}
            onFocus={() => setIslandKeyboard(true)}
            onBlur={() => setIslandKeyboard(false)}
            onChange={(e) => setAmountText(e.target.value)}
          />
          <select
            className="tls-select tls-select--cur"
            aria-label={t.fromCurrency}
            value={curFrom}
            onChange={(e) => {
              setCurFrom(e.target.value);
              writePref(STORAGE_CUR_FROM, e.target.value);
            }}
          >
            {POPULAR_CURRENCIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
          <button className="tls-swap" title={t.swap} aria-label={t.swap} onClick={swapCurrency}>
            <SwapIcon />
          </button>
          <select
            className="tls-select tls-select--cur"
            aria-label={t.toCurrency}
            value={curTo}
            onChange={(e) => {
              setCurTo(e.target.value);
              writePref(STORAGE_CUR_TO, e.target.value);
            }}
          >
            {POPULAR_CURRENCIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>

        <div className="tls-cur-out">
          {pairResult ? (
            <>
              <div className="tls-cur-val-wrap">
                <strong className="tls-cur-val">{pairResult.formatted}</strong>
                <span className="tls-cur-rate">
                  1 {curFrom} = {formatCurrencyAmount(pairResult.rate, curTo, locale)}
                </span>
              </div>
              <button className="tls-copy-btn" onClick={() => copy("cur", pairResult.formatted)}>
                {copiedKey === "cur" ? t.copied : t.copy}
              </button>
            </>
          ) : (
            <span className="tls-muted">{loading ? t.loadingRates : t.ratesUnavailable}</span>
          )}
        </div>
      </div>
    </div>
  );
}

/** The Tools tab: Translate, Quick Math, Units, and Live Currency Converter. */
export function ToolsView() {
  const t = useT().tools;
  const [mode, setMode] = useState<ToolMode>("translate");

  useEffect(() => () => setIslandKeyboard(false), []);

  return (
    <div className="tls" onClick={(e) => e.stopPropagation()}>
      <div className="tls-seg" role="tablist">
        <button
          role="tab"
          aria-selected={mode === "translate"}
          className={`tls-seg-btn ${mode === "translate" ? "tls-seg-btn--on" : ""}`}
          onClick={() => setMode("translate")}
        >
          {t.translate}
        </button>
        <button
          role="tab"
          aria-selected={mode === "convert"}
          className={`tls-seg-btn ${mode === "convert" ? "tls-seg-btn--on" : ""}`}
          onClick={() => setMode("convert")}
        >
          {t.mathCurrency}
        </button>
      </div>
      {mode === "translate" ? <TranslatePane /> : <ConvertPane />}
    </div>
  );
}
