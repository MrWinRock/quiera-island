/**
 * Quick math engine for both the Launcher and Tools tab:
 * - Arithmetic: + − × ÷ ^ and parentheses, dot or comma decimals ("3,5 * 2")
 * - Percentages: "15% of 240", "200 + 10%", "500 - 20%", "120 * 50%"
 * - Functions & constants: sqrt, abs, round, floor, ceil, sin, cos, tan, log, ln, pi, e
 *
 * Returns null for anything that is not a calculation so app names never show a result.
 */

const FUNCTIONS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt,
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  log: Math.log10,
  ln: Math.log,
};

const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  π: Math.PI,
  e: Math.E,
};

function evalBasic(raw: string): number | null {
  const text = raw.replace(/\s+/g, "");
  if (!text) return null;
  let pos = 0;

  const peek = () => text[pos];
  const eat = (chars: string) => {
    if (pos < text.length && chars.includes(text[pos].toLowerCase())) return text[pos++];
    return null;
  };

  function ident(): string {
    const start = pos;
    while (pos < text.length && /[a-zπ]/i.test(text[pos])) pos++;
    return text.slice(start, pos).toLowerCase();
  }

  function number(): number | null {
    const start = pos;
    while (pos < text.length && /[\d.,]/.test(text[pos])) pos++;
    const slice = text.slice(start, pos).replace(",", ".");
    if (!slice || (slice.match(/\./g)?.length ?? 0) > 1) return null;
    let value = Number(slice);
    if (!Number.isFinite(value)) return null;
    if (peek() === "%") {
      pos++;
      value /= 100;
    }
    return value;
  }

  function primary(): number | null {
    if (eat("(")) {
      const value = expression();
      if (value === null || !eat(")")) return null;
      return peek() === "%" ? (pos++, value / 100) : value;
    }
    if (pos < text.length && /[a-zπ]/i.test(text[pos])) {
      const name = ident();
      if (name in FUNCTIONS) {
        if (!eat("(")) return null;
        const arg = expression();
        if (arg === null || !eat(")")) return null;
        const out = FUNCTIONS[name](arg);
        return Number.isFinite(out) ? out : null;
      }
      if (name in CONSTANTS) return CONSTANTS[name];
      return null;
    }
    return number();
  }

  function unary(): number | null {
    if (eat("-")) {
      const value = unary();
      return value === null ? null : -value;
    }
    if (eat("+")) return unary();
    return power();
  }

  function power(): number | null {
    const base = primary();
    if (base === null) return null;
    if (eat("^")) {
      const exponent = unary();
      return exponent === null ? null : base ** exponent;
    }
    return base;
  }

  function term(): number | null {
    let value = unary();
    while (value !== null) {
      // Implicit product: "2(3+4)" or "2pi".
      if (peek() === "(" || (pos < text.length && text[pos].toLowerCase() !== "x" && /[a-zπ]/i.test(text[pos]) && !/[a-z]/.test(text[pos - 1] ?? ""))) {
        const right = unary();
        value = right === null ? null : value * right;
        continue;
      }
      const op = eat("*x×/÷");
      if (!op) break;
      const right = unary();
      if (right === null) return null;
      value = op === "/" || op === "÷" ? value / right : value * right;
    }
    return value;
  }

  function expression(): number | null {
    let value = term();
    while (value !== null) {
      const op = eat("+-");
      if (!op) break;
      // Handle "200 + 10%" / "500 - 20%" relative to base value.
      const saved = pos;
      const pctMatch = /^(\d+(?:[.,]\d+)?)%(?![\d.,(])/.exec(text.slice(pos));
      if (pctMatch) {
        const pct = Number(pctMatch[1].replace(",", "."));
        if (Number.isFinite(pct)) {
          pos = saved + pctMatch[0].length;
          const delta = (value * pct) / 100;
          value = op === "+" ? value + delta : value - delta;
          continue;
        }
      }
      const right = term();
      if (right === null) return null;
      value = op === "+" ? value + right : value - right;
    }
    return value;
  }

  const result = expression();
  return result !== null && pos === text.length && Number.isFinite(result) ? result : null;
}

export function calculate(input: string): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Natural percentage phrase: "15% of 240" or "12.5% of (100 + 20)"
  const pctOf = /^([+-]?\d+(?:[.,]\d+)?)\s*%\s+of\s+(.+)$/i.exec(trimmed);
  if (pctOf) {
    const pct = Number(pctOf[1].replace(",", "."));
    const rhs = evalBasic(pctOf[2]);
    if (Number.isFinite(pct) && rhs !== null) {
      const out = (pct / 100) * rhs;
      return Number.isFinite(out) ? out : null;
    }
    return null;
  }

  const compact = trimmed.replace(/\s+/g, "");
  const hasFn = /^(?:sqrt|abs|round|floor|ceil|sin|cos|tan|log|ln)\(/i.test(compact)
    || /[+\-*/x×÷^(](?:sqrt|abs|round|floor|ceil|sin|cos|tan|log|ln)\(/i.test(compact);
  const hasOp = /[\d%)][+\-*/x×÷^]|[\d%]\(|[a-zπ][+\-*/×÷^]/i.test(compact);
  if (!hasFn && !hasOp) return null;

  // Reject arbitrary words not in our math vocabulary.
  const stripped = compact.replace(/sqrt|abs|round|floor|ceil|sin|cos|tan|log|ln|pi|π|e/gi, "");
  if (!/^[\d.,+\-*/x×÷^()%]+$/i.test(stripped)) return null;

  return evalBasic(compact);
}

/** "1 234,5" in French, "1,234.5" in English: up to 10 decimals. */
export function formatNumber(value: number, locale = "en-GB"): string {
  return value.toLocaleString(locale, { maximumFractionDigits: 10 });
}
