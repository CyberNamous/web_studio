/**
 * formatter.js — small, dependency-free, client-side code formatter.
 *
 * Supports HTML (with embedded <style>/<script>), CSS, JavaScript and JSON.
 *
 * Design rules:
 *  - Only WHITESPACE is ever changed. No characters are added, removed or
 *    re-quoted, so formatting can never alter what the code means. This is
 *    enforced by `formatCode()`, which refuses any result whose non-whitespace
 *    characters differ from the input.
 *  - Whitespace inside strings, template literals, regex literals, <pre> and
 *    <textarea> is left untouched.
 *  - Line breaks the user already wrote are respected (nothing is ever joined
 *    onto one line), so automatic-semicolon-insertion behaviour is preserved.
 *  - Any unexpected input (unterminated string, unbalanced brackets, ...)
 *    makes the formatter throw; callers then leave the code unchanged.
 */

export class FormatError extends Error {}

const stripWs = (s) => s.replace(/\s+/g, '');

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/** Which formatter handles a file path (or null if unsupported). */
export function formatLanguageFor(path = '') {
  const ext = path.toLowerCase().split('.').pop();
  if (['html', 'htm', 'svg'].includes(ext)) return 'html';
  if (ext === 'css') return 'css';
  if (['js', 'mjs'].includes(ext)) return 'js';
  if (ext === 'json') return 'json';
  return null;
}

/**
 * Format `text` as `lang` ('html' | 'css' | 'js' | 'json').
 * @param {string} text
 * @param {string} lang
 * @param {object} [opts]
 * @param {string} [opts.indent='  ']        one indentation unit ("  " or "\t")
 * @param {string} [opts.base='']            prefix for every produced line (used for pasted code)
 * @param {string} [opts.firstLineBase]      prefix for the first line only (defaults to `base`)
 * @returns {{ text: string, warnings: string[] }}
 * @throws {FormatError} when the code cannot be formatted safely
 */
export function formatCode(text, lang, opts = {}) {
  const o = {
    indent: opts.indent ?? '  ',
    base: opts.base ?? '',
    firstLineBase: opts.firstLineBase ?? opts.base ?? '',
    warnings: []
  };
  const src = String(text).replace(/\r\n?/g, '\n');
  let out;
  try {
    if (lang === 'css') out = formatCss(src, o);
    else if (lang === 'js') out = formatJs(src, o);
    else if (lang === 'json') out = formatJson(src, o);
    else if (lang === 'html') out = formatHtml(src, o);
    else throw new FormatError(`Unsupported language: ${lang}`);
  } catch (err) {
    if (err instanceof FormatError) throw err;
    throw new FormatError(err?.message || 'Formatting failed');
  }
  if (stripWs(out) !== stripWs(src)) {
    throw new FormatError('Formatting was skipped because it would have changed the code.');
  }
  return { text: out, warnings: o.warnings };
}

/**
 * Map a cursor offset from `oldText` to `newText` when only whitespace changed.
 * Counts non-whitespace characters before the cursor, so the cursor stays
 * attached to the same piece of code.
 */
export function mapOffset(oldText, newText, pos) {
  let count = 0;
  for (let i = 0; i < pos; i++) if (!/\s/.test(oldText[i])) count++;

  // Whitespace run immediately before the cursor in the old text.
  let g = pos;
  while (g > 0 && /\s/.test(oldText[g - 1])) g--;
  const gapBefore = oldText.slice(g, pos);
  const nlBefore = (gapBefore.match(/\n/g) || []).length;

  // Position in the new text right after the same non-whitespace character.
  let q = 0;
  let seen = 0;
  while (q < newText.length && seen < count) {
    if (!/\s/.test(newText[q])) seen++;
    q++;
  }
  if (count === 0) q = 0;

  let e = q;
  while (e < newText.length && /\s/.test(newText[e])) e++;
  const newGap = newText.slice(q, e);

  if (nlBefore === 0) {
    const firstNl = newGap.indexOf('\n');
    const room = firstNl === -1 ? newGap.length : firstNl;
    return q + Math.min(gapBefore.length, room);
  }
  // Cursor was on a later line: land on the same-numbered line, after its indentation.
  let idx = -1;
  let found = 0;
  while (found < nlBefore) {
    const n = newGap.indexOf('\n', idx + 1);
    if (n === -1) break;
    idx = n;
    found++;
  }
  if (idx === -1) return q;
  let k = idx + 1;
  while (k < newGap.length && (newGap[k] === ' ' || newGap[k] === '\t')) k++;
  return q + k;
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/** Count newlines in a whitespace string. */
const nlCount = (s) => (s.match(/\n/g) || []).length;

/** Collects output lines and applies base prefixes (never to blank lines). */
class LineSink {
  constructor(o) {
    this.o = o;
    this.lines = [];
  }
  /** Push a line given its indentation prefix (relative to base) and text. A text containing
   *  newlines is a verbatim multi-line token: only its first line gets the prefix. */
  push(prefix, text) {
    const base = this.lines.length === 0 ? this.o.firstLineBase : this.o.base;
    this.lines.push(text === '' ? '' : base + prefix + text);
  }
  blank() {
    if (this.lines.length && this.lines[this.lines.length - 1] !== '') this.lines.push('');
  }
  toString() {
    while (this.lines.length && this.lines[this.lines.length - 1] === '') this.lines.pop();
    while (this.lines.length && this.lines[0] === '') this.lines.shift();
    return this.lines.join('\n');
  }
}

/** Re-indent the continuation lines of a block comment when it is a ` * ` style comment. */
function reindentBlockComment(text, prefix, base) {
  if (!text.includes('\n')) return text;
  const parts = text.split('\n');
  const rest = parts.slice(1);
  if (rest.every((l) => l.trim().startsWith('*'))) {
    return [parts[0], ...rest.map((l) => `${base}${prefix} ${l.trim()}`)].join('\n');
  }
  return text; // unknown layout: keep verbatim
}

/* ------------------------------------------------------------------ */
/* JSON                                                                */
/* ------------------------------------------------------------------ */

function formatJson(src, o) {
  if (!src.trim()) return '';
  try { JSON.parse(src); } catch (e) { throw new FormatError(`Invalid JSON: ${e.message}`); }
  const re = /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;
  const toks = src.match(re) || [];
  let out = '';
  let depth = 0;
  const nl = () => `\n${o.base}${o.indent.repeat(depth)}`;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const next = toks[i + 1];
    if (t === '{' || t === '[') {
      if (next === (t === '{' ? '}' : ']')) { out += t + next; i++; continue; }
      depth++; out += t + nl();
    } else if (t === '}' || t === ']') {
      depth--; out += nl() + t;
    } else if (t === ',') out += ',' + nl();
    else if (t === ':') out += ': ';
    else out += t;
  }
  return o.firstLineBase + out;
}

/* ------------------------------------------------------------------ */
/* CSS                                                                 */
/* ------------------------------------------------------------------ */

/** Collapse whitespace outside strings / url(...) and normalise comma spacing. */
function tidyCssValue(s) {
  let out = '';
  let i = 0;
  let pendingSpace = false;
  const push = (t) => { if (pendingSpace && out && !/[(\s]$/.test(out)) out += ' '; pendingSpace = false; out += t; };
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { pendingSpace = true; i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) { if (s[j] === '\\') j++; j++; }
      push(s.slice(i, j + 1)); i = j + 1; continue;
    }
    if ((c === 'u' || c === 'U') && /^url\(/i.test(s.slice(i, i + 4))) {
      let j = i + 4; let d = 1;
      while (j < s.length && d > 0) {
        if (s[j] === '"' || s[j] === "'") {
          const q = s[j]; j++;
          while (j < s.length && s[j] !== q) { if (s[j] === '\\') j++; j++; }
        } else if (s[j] === '(') d++;
        else if (s[j] === ')') d--;
        j++;
      }
      push(s.slice(i, j)); i = j; continue;
    }
    if (c === ',') { out = out.replace(/\s+$/, ''); out += ','; pendingSpace = true; i++; continue; }
    if (c === '(') { push('('); pendingSpace = false; i++; continue; }
    if (c === ')') { pendingSpace = false; out += ')'; i++; continue; }
    push(c); i++;
  }
  return out.trim();
}

function tidyCssDeclaration(raw) {
  const s = raw.trim();
  // first top-level colon splits property from value
  let depth = 0; let idx = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ':' && depth === 0) { idx = i; break; }
  }
  if (idx === -1) return tidyCssValue(s);
  const prop = s.slice(0, idx).trim();
  const val = tidyCssValue(s.slice(idx + 1));
  return val ? `${prop}: ${val}` : `${prop}:`;
}

function tidyCssSelector(raw) {
  const s = raw.trim();
  if (s.startsWith('@')) {
    // at-rule prelude: tidy features like (min-width:600px) -> (min-width: 600px)
    return tidyCssValue(s).replace(/\(\s*([\w-]+)\s*:\s*/g, '($1: ');
  }
  // split top-level commas, one selector per line
  const parts = []; let cur = ''; let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) { if (s[j] === '\\') j++; j++; }
      cur += s.slice(i, j + 1); i = j; continue;
    }
    if (c === '(' || c === '[') depth++;
    if (c === ')' || c === ']') depth--;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.replace(/\s+/g, ' ').trim());
}

function formatCss(src, o) {
  const sink = new LineSink(o);
  const n = src.length;
  let i = 0;
  let depth = 0;
  let buf = '';          // current statement text
  let bufNl = 0;         // newlines in the whitespace before the statement began
  let wsRun = '';        // whitespace seen since last token
  let sawNlSinceLast = false;
  let lastWasBlockOpenOrEnd = true;
  const ind = () => o.indent.repeat(depth);

  const flushDecl = (terminator) => {
    const text = buf.trim();
    buf = '';
    if (!text && !terminator) return;
    if (bufNl >= 2 && !lastWasBlockOpenOrEnd) sink.blank();
    const line = text ? tidyCssDeclaration(text) + terminator : terminator;
    sink.push(ind(), line);
    lastWasBlockOpenOrEnd = false;
  };

  while (i < n) {
    const c = src[i];

    if (/\s/.test(c)) {
      let j = i;
      while (j < n && /\s/.test(src[j])) j++;
      wsRun = src.slice(i, j);
      if (!buf.trim()) bufNl = nlCount(wsRun);
      buf += buf.trim() ? ' ' : '';
      if (nlCount(wsRun)) sawNlSinceLast = true;
      i = j; continue;
    }

    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) throw new FormatError('Unterminated CSS comment');
      const comment = src.slice(i, end + 2);
      i = end + 2;
      if (!buf.trim()) {
        const last = sink.lines.length - 1;
        const inline = !sawNlSinceLast && last >= 0 && sink.lines[last] !== '';
        if (inline) {
          sink.lines[last] += ` ${comment}`;
        } else {
          if (bufNl >= 2 && !lastWasBlockOpenOrEnd) sink.blank();
          sink.push(ind(), reindentBlockComment(comment, ind(), ''));
          lastWasBlockOpenOrEnd = false;
        }
        sawNlSinceLast = false;
        wsRun = '';
      } else {
        buf += comment; // comment in the middle of a statement: keep as text
      }
      continue;
    }

    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === '\\') j++; if (src[j] === '\n' && src[j - 1] !== '\\') throw new FormatError('Unterminated CSS string'); j++; }
      if (j >= n) throw new FormatError('Unterminated CSS string');
      buf += src.slice(i, j + 1); i = j + 1; sawNlSinceLast = false; continue;
    }

    if ((c === 'u' || c === 'U') && /^url\(/i.test(src.slice(i, i + 4)) && !/[\w-]$/.test(buf)) {
      let j = i + 4; let d = 1;
      while (j < n && d > 0) {
        if (src[j] === '"' || src[j] === "'") {
          const q = src[j]; j++;
          while (j < n && src[j] !== q) { if (src[j] === '\\') j++; j++; }
        } else if (src[j] === '(') d++;
        else if (src[j] === ')') d--;
        j++;
      }
      buf += src.slice(i, j); i = j; sawNlSinceLast = false; continue;
    }

    if (c === '(' ) {
      // copy balanced parens verbatim-ish (semicolons inside are not terminators)
      let j = i; let d = 0;
      while (j < n) {
        const ch = src[j];
        if (ch === '"' || ch === "'") { j++; while (j < n && src[j] !== ch) { if (src[j] === '\\') j++; j++; } }
        else if (ch === '(') d++;
        else if (ch === ')') { d--; if (d === 0) { j++; break; } }
        j++;
      }
      buf += src.slice(i, j).replace(/\s+/g, ' '); i = j; sawNlSinceLast = false; continue;
    }

    if (c === '{') {
      const sel = buf.trim();
      const nl = bufNl;
      buf = '';
      const sels = tidyCssSelector(sel);
      if (nl >= 2 && !lastWasBlockOpenOrEnd) sink.blank();
      // empty rule `a {}`
      let j = i + 1;
      while (j < n && /\s/.test(src[j])) j++;
      const lines = Array.isArray(sels) ? sels : [sels];
      lines.forEach((s, k) => sink.push(ind(), k === lines.length - 1 ? `${s}${s ? ' ' : ''}{` : `${s},`));
      if (src[j] === '}') {
        sink.lines[sink.lines.length - 1] += '}';
        i = j + 1;
        lastWasBlockOpenOrEnd = false;
      } else {
        depth++; i++;
        lastWasBlockOpenOrEnd = true;
      }
      sawNlSinceLast = false; bufNl = 0; continue;
    }

    if (c === '}') {
      if (buf.trim()) flushDecl('');
      buf = '';
      depth--;
      if (depth < 0) throw new FormatError('Unbalanced "}" in CSS');
      // no blank line before a closing brace
      while (sink.lines.length && sink.lines[sink.lines.length - 1] === '') sink.lines.pop();
      sink.push(ind(), '}');
      lastWasBlockOpenOrEnd = false;
      i++; sawNlSinceLast = false; bufNl = 0; continue;
    }

    if (c === ';') {
      if (!buf.trim()) { buf = ''; i++; continue; }
      flushDecl(';');
      i++; sawNlSinceLast = false; bufNl = 0; continue;
    }

    if (!buf.trim()) bufNl = bufNl || 0;
    buf += c; i++; sawNlSinceLast = false;
  }

  if (depth !== 0) throw new FormatError('Unbalanced "{" in CSS');
  if (buf.trim()) flushDecl('');
  return sink.toString();
}

/* ------------------------------------------------------------------ */
/* JavaScript                                                          */
/* ------------------------------------------------------------------ */

const JS_KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const JS_CONTROL_SPACE = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'typeof', 'void', 'delete', 'await', 'yield', 'function', 'async', 'throw', 'case', 'in', 'of', 'instanceof', 'else', 'do', 'new']);
const JS_OBJECT_BEFORE_BRACE = new Set(['return', 'typeof', 'void', 'delete', 'await', 'yield', 'throw', 'case', 'in', 'of', 'instanceof', 'new', 'default', 'export', 'import', 'extends']);
const JS_BLOCK_BEFORE_BRACE = new Set(['else', 'try', 'finally', 'do', 'catch', 'static']);
const JS_WORD_OPS = new Set(['typeof', 'void', 'delete', 'await', 'yield', 'new', 'return', 'throw', 'case', 'in', 'of', 'instanceof', 'else', 'do', 'default', 'export', 'import', 'extends', 'var', 'let', 'const']);
const JS_PUNCT = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
  '{', '}', '(', ')', '[', ']', ';', ',', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^', '!', '~', '?', ':', '=', '.', '@'
];
const BINARY_PUNCT = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=',
  '==', '===', '!=', '!==', '<', '>', '<=', '>=', '+', '-', '*', '/', '%', '**', '&&', '||', '??', '&', '|', '^', '<<', '>>', '>>>', '=>']);
const CONT_START = new Set(['.', '?.', '&&', '||', '??', '?', ':', '+', '-', '*', '/', '%', '**', '==', '===', '!=', '!==', '<', '>', '<=', '>=', '&', '|', '^', '<<', '>>', '>>>', '=', '+=', '-=', '*=', '/=', '%=', '=>', ',', 'instanceof', 'in']);
const CONT_END = new Set(['.', '?.', '&&', '||', '??', '?', '+', '-', '*', '/', '%', '**', '==', '===', '!=', '!==', '<', '>', '<=', '>=', '&', '|', '^', '<<', '>>', '>>>', '=', '+=', '-=', '*=', '/=', '%=', '=>', '&&=', '||=', '??=']);

const isIdStart = (c) => /[A-Za-z_$#\u00a0-\uffff\\]/.test(c);
const isIdPart = (c) => /[A-Za-z0-9_$\u00a0-\uffff\\\u200c\u200d]/.test(c);

/** Scan a quoted string starting at i; returns end index (exclusive). */
function scanString(src, i) {
  const q = src[i];
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (c === q) return j + 1;
    if (c === '\n') throw new FormatError('Unterminated string');
    j++;
  }
  throw new FormatError('Unterminated string');
}

/** Scan a template literal starting at the backtick; returns end index (exclusive). */
function scanTemplate(src, i) {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '`') return j + 1;
    if (c === '$' && src[j + 1] === '{') { j = scanTemplateExpr(src, j + 2); continue; }
    j++;
  }
  throw new FormatError('Unterminated template literal');
}

function scanTemplateExpr(src, i) {
  let depth = 1;
  let j = i;
  while (j < src.length) {
    const c = src[j];
    if (c === '"' || c === "'") { j = scanString(src, j); continue; }
    if (c === '`') { j = scanTemplate(src, j); continue; }
    if (c === '/' && src[j + 1] === '/') { while (j < src.length && src[j] !== '\n') j++; continue; }
    if (c === '/' && src[j + 1] === '*') { const e = src.indexOf('*/', j + 2); if (e === -1) throw new FormatError('Unterminated comment'); j = e + 2; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return j + 1; }
    j++;
  }
  throw new FormatError('Unterminated template expression');
}

/** Scan a regex literal at i; returns end index (exclusive) or -1 if it is not a valid regex. */
function scanRegex(src, i) {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const c = src[j];
    if (c === '\n') return -1;
    if (c === '\\') { j += 2; continue; }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      j++;
      while (j < src.length && /[A-Za-z]/.test(src[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

/**
 * Pass 1: tokenise and classify.
 * Token: { t:'w'|'s'|'n'|'tpl'|'re'|'p'|'lc'|'bc', v, nl, sp, ... }
 *   nl = newlines in preceding whitespace, sp = any preceding whitespace
 */
function tokenizeJs(src) {
  const toks = [];
  const n = src.length;
  let i = 0;
  let ws = '';

  // classification state
  const parenStack = [];   // { header:bool, kw:string|null } per open ( or [
  const braceStack = [];   // { block:bool, isDo:bool, isSwitch:bool }
  let pendingClass = false;
  let caseLabel = null;    // { ternary:number } while scanning a `case x:` label
  let afterCaseColon = false;
  const ternary = [0];     // pending `?` counts per bracket level
  let forParen = [];       // parallel to parenStack: for(...) header

  const prevSig = () => { for (let k = toks.length - 1; k >= 0; k--) if (toks[k].t !== 'lc' && toks[k].t !== 'bc') return toks[k]; return null; };
  const prevSigIdx = () => { for (let k = toks.length - 1; k >= 0; k--) if (toks[k].t !== 'lc' && toks[k].t !== 'bc') return k; return -1; };

  const regexAllowed = () => {
    const p = prevSig();
    if (!p) return true;
    if (p.t === 'p') {
      if (p.v === ')') return !!p.closesHeader;
      if (p.v === ']') return false;
      if (p.v === '}') return !!p.blockClose;
      if (p.v === '++' || p.v === '--') return false;
      return true;
    }
    if (p.t === 'w') return !p.prop && JS_KEYWORDS_BEFORE_REGEX.has(p.v);
    return false; // string, number, template, regex
  };
  const operandEnd = (p) => {
    if (!p) return false;
    if (p.t === 'p') return p.v === ')' || p.v === ']' || p.v === '}' || ((p.v === '++' || p.v === '--') && !!p.postfix);
    if (p.t === 'w') return p.prop || !JS_WORD_OPS.has(p.v);
    return true;
  };

  if (src.startsWith('#!')) {
    let e = src.indexOf('\n'); if (e === -1) e = n;
    toks.push({ t: 'lc', v: src.slice(0, e), nl: 0, sp: false });
    i = e;
  }

  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) {
      let j = i;
      while (j < n && /\s/.test(src[j])) j++;
      ws = src.slice(i, j); i = j; continue;
    }
    const base = { nl: nlCount(ws), sp: ws.length > 0 };
    ws = '';

    // comments
    if (c === '/' && src[i + 1] === '/') {
      let e = src.indexOf('\n', i); if (e === -1) e = n;
      toks.push({ ...base, t: 'lc', v: src.slice(i, e).replace(/\s+$/, '') }); i = e; continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2);
      if (e === -1) throw new FormatError('Unterminated comment');
      toks.push({ ...base, t: 'bc', v: src.slice(i, e + 2) }); i = e + 2; continue;
    }
    if (c === '"' || c === "'") {
      const e = scanString(src, i);
      toks.push({ ...base, t: 's', v: src.slice(i, e) }); i = e; continue;
    }
    if (c === '`') {
      const e = scanTemplate(src, i);
      toks.push({ ...base, t: 'tpl', v: src.slice(i, e) }); i = e; continue;
    }
    // numbers
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || '') && !operandEnd(prevSig()))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+n?|0[oO][0-7_]+n?|0[bB][01_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?n?)/.exec(src.slice(i, i + 80));
      if (!m) throw new FormatError('Bad number');
      toks.push({ ...base, t: 'n', v: m[0] }); i += m[0].length; continue;
    }
    // regex
    if (c === '/' && regexAllowed()) {
      const e = scanRegex(src, i);
      if (e !== -1) { toks.push({ ...base, t: 're', v: src.slice(i, e) }); i = e; continue; }
    }
    // identifiers / keywords
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(src[j])) j++;
      const v = src.slice(i, j);
      const p = prevSig();
      const tok = { ...base, t: 'w', v, prop: !!(p && p.t === 'p' && (p.v === '.' || p.v === '?.')) };
      if (!tok.prop) {
        if (v === 'class') pendingClass = true;
        if ((v === 'case' || v === 'default') && (!p || (p.t === 'p' && (p.v === '{' || p.v === ';' || p.v === '}' || p.caseColon)))) {
          const top = braceStack[braceStack.length - 1];
          if (top && top.isSwitch) { tok.caseStart = true; caseLabel = { depth: parenStack.length, tern: 0 }; }
        }
      }
      toks.push(tok); i = j; continue;
    }
    // punctuators
    let v = null;
    for (const cand of JS_PUNCT) { if (src.startsWith(cand, i)) { v = cand; break; } }
    if (!v) throw new FormatError(`Unexpected character "${c}"`);
    if (v === '?.' && /[0-9]/.test(src[i + 2] || '')) v = '?';
    const tok = { ...base, t: 'p', v };
    const p = prevSig();

    if (v === '(') {
      const isHeader = !!(p && p.t === 'w' && !p.prop && ['if', 'for', 'while', 'with', 'catch', 'switch'].includes(p.v));
      parenStack.push({ header: isHeader, kw: isHeader ? p.v : null });
      forParen.push(!!(p && p.t === 'w' && !p.prop && p.v === 'for') || !!(p && p.t === 'w' && p.v === 'await' && toks[prevSigIdx() - 1]?.v === 'for'));
      ternary.push(0);
      tok.header = isHeader;
      tok.kw = isHeader ? p.v : null;
    } else if (v === ')') {
      if (!parenStack.length) throw new FormatError('Unbalanced ")"');
      const closed = parenStack.pop();
      tok.closesHeader = closed.header;
      tok.kwSwitch = closed.kw === 'switch';
      forParen.pop();
      ternary.pop();
    } else if (v === '[') {
      parenStack.push({ header: false, kw: null }); forParen.push(false); ternary.push(0);
    } else if (v === ']') {
      if (!parenStack.length) throw new FormatError('Unbalanced "]"');
      parenStack.pop(); forParen.pop(); ternary.pop();
    } else if (v === '{') {
      let block;
      if (afterCaseColon) block = true;
      else if (pendingClass && (!p || !(p.t === 'p' && (p.v === '(' || p.v === ',' || p.v === '=')))) { block = true; pendingClass = false; tok.classBody = true; }
      else if (!p) block = true;
      else if (p.t === 'p') {
        if (p.v === ')' || p.v === '=>') block = true;
        else if (p.v === ';') block = true;
        else if (p.v === '{') block = braceStack[braceStack.length - 1]?.block ?? true;
        else if (p.v === '}') block = true;
        else block = false;
      } else if (p.t === 'w' && !p.prop) {
        if (JS_BLOCK_BEFORE_BRACE.has(p.v)) block = true;
        else if (JS_OBJECT_BEFORE_BRACE.has(p.v)) block = false;
        else block = true;
      } else block = false;
      tok.block = block;
      const isDo = !!(p && p.t === 'w' && p.v === 'do');
      const isSwitch = !!(p && p.t === 'p' && p.v === ')' && p.kwSwitch);
      tok.isSwitchBody = isSwitch;
      braceStack.push({ block, isDo, isSwitch });
      ternary.push(0);
      afterCaseColon = false;
    } else if (v === '}') {
      const b = braceStack.pop();
      if (!b) throw new FormatError('Unbalanced "}"');
      ternary.pop();
      tok.blockClose = b.block; tok.closesDo = b.isDo;
    } else if (v === '?') {
      ternary[ternary.length - 1]++;
      tok.ternary = true;
      if (caseLabel) caseLabel.tern++;
    } else if (v === ':') {
      if (caseLabel && caseLabel.tern === 0 && parenStack.length === caseLabel.depth) {
        tok.caseColon = true; caseLabel = null; afterCaseColon = true;
      } else if (ternary[ternary.length - 1] > 0) {
        ternary[ternary.length - 1]--; tok.ternaryColon = true;
        if (caseLabel) caseLabel.tern--;
      }
    } else if (v === ';') {
      tok.leadSemi = tok.nl > 0 && !(p && p.t === 'p' && p.v === ';');
      tok.inFor = forParen.length > 0 && forParen[forParen.length - 1];
      afterCaseColon = false;
    }
    if (v !== '{' && v !== ':') { if (v !== '(' && v !== '[') afterCaseColon = false; }

    // unary / postfix detection
    if (v === '+' || v === '-' || v === '!' || v === '~') {
      tok.unary = v === '!' || v === '~' || !operandEnd(p);
    } else if (v === '++' || v === '--') {
      const adjacent = p && operandEnd(p) && tok.nl === 0;
      tok.postfix = !!adjacent; tok.prefix = !adjacent;
    } else if (v === '...') tok.unary = true;
    else if (v === '*') {
      if (p && ((p.t === 'w' && (p.v === 'function' || p.v === 'yield') && !p.prop))) { tok.gen = 'kw'; }
      else if (p && p.t === 'w' && !p.prop && (p.v === 'async' || p.v === 'static') && /[A-Za-z_$#\[]/.test(src[i + 1] === ' ' ? (src[i + 2] || '') : (src[i + 1] || ''))) { tok.gen = 'member'; }
      else if (p && p.t === 'p' && ['{', ',', ';', '}'].includes(p.v) && !(p.v === '}' && !p.blockClose)) { tok.gen = 'member'; }
    }
    toks.push(tok); i += v.length;
  }

  if (parenStack.length || braceStack.length) throw new FormatError('Unbalanced brackets');

  return toks;
}

/* ---- Layout (pass 2) ---- */

function jsNeedSpace(p, t) {
  // p, t are tokens on the same line
  if (p.t === 'p' && p.v === ';' && p.leadSemi && t.nl === 0) return false;
  if ((t.t === 'lc' || t.t === 'bc') && p.t === 'p' && (p.v === '(' || p.v === '[')) return false;
  if (t.t === 'lc' || t.t === 'bc') return true;
  if (p.t === 'bc') return true;
  if (p.t === 'lc') return false;
  const pv = p.v; const tv = t.v;

  // hazards: never glue tokens that would merge into a different token
  if (p.t === 'p' && t.t === 'p') {
    if ((pv.endsWith('+') && tv.startsWith('+')) || (pv.endsWith('-') && tv.startsWith('-'))) return true;
    if (pv === '/' && (tv.startsWith('/') || tv.startsWith('*'))) return true;
  }
  if (p.t === 'p' && pv === '/' && t.t === 're') return true;
  if (p.t === 'n' && t.t === 'p' && (tv === '.' || tv === '?.') && /^\d+$/.test(pv)) return tv === '.';

  if (p.t === 'p' && (pv === '(' || pv === '[')) return false;
  if (p.t === 'p' && pv === '{') {
    if (p.block === false || p.block === true) return !(t.t === 'p' && tv === '}');
    return true;
  }
  if (t.t === 'p') {
    if (tv === ')' || tv === ']') return false;
    if (tv === '}') return !(p.t === 'p' && pv === '{');
    if (tv === ',' || tv === ';') return false;
    if (tv === '.' || tv === '?.') return false;
    if (tv === ':') return !!t.ternaryColon;
    if (tv === '?') return true;
    if (tv === '++' || tv === '--') return !!t.prefix;
    if (tv === '{') return true;
    if (tv === '(') {
      if (p.t === 'w') return !p.prop && JS_CONTROL_SPACE.has(pv) && !(pv === 'async' && false);
      if (p.t === 'p') {
        if (pv === ')' || pv === ']' || pv === '}') return pv === '}' ? false : false;
        if (p.unary || p.prefix || pv === '...' || pv === '.' || pv === '?.') return false;
        if (p.gen === 'kw') return true;
        return true;
      }
      return false; // string / template / regex / number directly followed by "(" e.g. tagged or call
    }
    if (tv === '[') {
      if (p.t === 'w') return !p.prop && JS_WORD_OPS.has(pv);
      if (p.t === 'p') {
        if (pv === ')' || pv === ']' || pv === '}') return false;
        if (p.unary || p.prefix || pv === '...' || pv === '.' || pv === '?.') return false;
        return true;
      }
      return false;
    }
    if (tv === '*' && t.gen === 'kw') return false;
  }
  if (p.t === 'p') {
    if (pv === ',' || pv === ';') return true;
    if (pv === '.' || pv === '?.') return false;
    if (pv === ':') return true;
    if (p.unary || p.prefix) return false;
    if (pv === '*' && p.gen === 'member') return false;
    if (pv === '*' && p.gen === 'kw') return true;
    if (pv === '++' || pv === '--') return true; // postfix followed by something
    if (pv === ')' || pv === ']') return true;
    if (pv === '}') return true;
  }
  // tagged template literal: `tag\`x\``
  if (t.t === 'tpl' && (p.t === 'w' || (p.t === 'p' && (pv === ')' || pv === ']'))) && !t.sp) return false;
  return true;
}

function formatJs(src, o) {
  const toks = tokenizeJsMarked(src);
  const sink = new LineSink(o);
  const frames = [];        // { tok, openIndent, isSwitch, caseOpen, kind }
  let lineIndent = 0;       // indent level of the line currently being built
  let cur = '';             // text of the current line
  let curPrefix = '';
  let started = false;
  let pendingBreak = false; // a layout rule wants a line break before the next real token
  let pendingBlank = false;
  let prevTok = null;       // previous significant or comment token on the output
  let prevSig = null;       // previous non-comment token
  let lastWasLineComment = false;
  let atBlockStart = false; // just after a block "{"

  const ind = (lvl) => o.indent.repeat(Math.max(0, lvl));

  const flush = () => {
    if (started) sink.push(curPrefix, cur);
    cur = ''; started = false;
  };

  const nextSigIndex = (from) => { for (let k = from; k < toks.length; k++) if (toks[k].t !== 'lc' && toks[k].t !== 'bc') return k; return -1; };

  const computeIndent = (t, idx) => {
    const top = frames[frames.length - 1];
    const isCloser = t.t === 'p' && (t.v === '}' || t.v === ')' || t.v === ']');
    if (isCloser && top) return top.openIndent;
    let lvl = top ? top.openIndent + 1 : 0;
    if (top && top.isSwitch) {
      const labelLine = t.caseStart;
      if (!labelLine) lvl += top.caseOpen ? 1 : 0;
    }
    if (t.t === 'lc' || t.t === 'bc') {
      const ni = nextSigIndex(idx + 1);
      const nt = ni === -1 ? null : toks[ni];
      if (nt && nt.t === 'p' && (nt.v === '}' || nt.v === ')' || nt.v === ']') && top) return top.openIndent + 1 - 0 === lvl ? lvl : lvl;
      if (nt && nt.caseStart && top && top.isSwitch) return top.openIndent + 1;
      return lvl;
    }
    // continuation lines
    if (prevSig && !t.caseStart) {
      const startsCont = (t.t === 'p' && CONT_START.has(t.v) && !t.gen && !(t.v === ',' && top && top.kind !== 'block'))
        || (t.t === 'w' && !t.prop && (t.v === 'instanceof' || t.v === 'in') );
      const prevIsKw = prevSig.t === 'w' && !prevSig.prop && (prevSig.v === 'else' || prevSig.v === 'do');
      const endsCont = (prevSig.t === 'p' && ((CONT_END.has(prevSig.v) && !(prevSig.unary || prevSig.prefix || prevSig.postfix)) || (prevSig.v === ':' && !prevSig.caseColon) || (prevSig.v === ',' && top && top.kind === 'block' && false) || (prevSig.closesHeader)))
        || prevIsKw;
      const allman = t.t === 'p' && t.v === '{' && t.block && (prevIsKw || (prevSig.t === 'p' && prevSig.v === ')'));
      if ((startsCont || endsCont) && !allman) lvl += 1;
    }
    return lvl;
  };

  const startLine = (t, idx, blank) => {
    flush();
    if (blank) sink.blank();
    lineIndent = computeIndent(t, idx);
    curPrefix = ind(lineIndent);
    started = true;
    cur = '';
  };

  for (let idx = 0; idx < toks.length; idx++) {
    const t = toks[idx];
    const isComment = t.t === 'lc' || t.t === 'bc';
    const next = toks[idx + 1];

    // ---- decide whether this token starts a new line ----
    let newLine = false;
    let blank = false;
    if (!started) newLine = true;
    else if (lastWasLineComment) newLine = true;
    else if (t.nl > 0) newLine = true;
    else if (pendingBreak && !(isComment && t.nl === 0 && t.t === 'lc')) newLine = !(isComment && t.nl === 0);
    if (t.nl >= 2) blank = true;

    // never keep blank lines directly after "{" or before "}"
    if (blank && prevSig && prevSig.t === 'p' && prevSig.v === '{' && atBlockStart) blank = false;
    if (blank && t.t === 'p' && t.v === '}') blank = false;
    if (blank && !prevTok) blank = false;

    // closing block brace always starts a line (when block is non-empty)
    if (t.t === 'p' && t.v === '}' && t.blockClose && prevSig && !(prevSig.t === 'p' && prevSig.v === '{')) newLine = true;

    if (newLine) {
      startLine(t, idx, blank);
    } else if (cur !== '' || started) {
      if (prevTok && jsNeedSpace(prevTok, t)) cur += ' ';
    }
    if (!started) { started = true; curPrefix = ind(computeIndent(t, idx)); }

    // ---- emit the token ----
    let text = t.v;
    if (t.t === 'bc') text = reindentBlockComment(t.v, curPrefix, o.base);
    cur += text;

    // ---- frame bookkeeping ----
    if (t.t === 'p') {
      if (t.v === '(' || t.v === '[' || t.v === '{') {
        frames.push({
          tok: t,
          openIndent: lineIndent,
          kind: t.v === '{' ? (t.block ? 'block' : 'object') : 'bracket',
          isSwitch: !!t.isSwitchBody,
          caseOpen: false
        });
      } else if (t.v === ')' || t.v === ']' || t.v === '}') {
        frames.pop();
      }
      const top = frames[frames.length - 1];
      if (t.caseStart && top) top.caseOpen = true;
    }
    if (t.t === 'w' && t.caseStart) {
      const top = frames[frames.length - 1];
      if (top) top.caseOpen = true;
    }

    // ---- decide breaks that must follow this token ----
    // a same-line block comment must not swallow a pending break
    const carryBreak = pendingBreak && t.t === 'bc' && t.nl === 0;
    pendingBreak = false;
    lastWasLineComment = t.t === 'lc';
    const nt = next || null;
    const nextIsSameLineComment = nt && (nt.t === 'lc' || nt.t === 'bc') && nt.nl === 0;
    if (t.t === 'p') {
      if (t.v === '{' && t.block) {
        const emptyBlock = nt && nt.t === 'p' && nt.v === '}';
        if (!emptyBlock && nt) pendingBreak = true;
      } else if (t.v === ';' && !t.inFor) {
        if (nt && !(t.leadSemi && nt.nl === 0 && nt.t !== 'lc')) pendingBreak = true;
      } else if (t.v === '}' && t.blockClose) {
        if (nt && !(nt.t === 'lc' || nt.t === 'bc')) {
          const nv = nt.v;
          const stays = nt.t === 'p' && [')', ']', '}', ',', ';', '.', '?.', '(', '[', ':', '?', '`'].includes(nv)
            || (nt.t === 'p' && BINARY_PUNCT.has(nv) && nv !== '+' && nv !== '-' )
            || (nt.t === 'w' && !nt.prop && (['else', 'catch', 'finally', 'instanceof', 'in', 'of', 'as', 'from'].includes(nv) || (nv === 'while' && t.closesDo)))
            || nt.t === 'tpl';
          if (!stays) pendingBreak = true;
        }
      } else if (t.caseColon) {
        if (nt && !(nt.t === 'p' && nt.v === '{')) pendingBreak = true;
      }
    }
    if (carryBreak) pendingBreak = true;
    if (!isComment) atBlockStart = t.t === 'p' && t.v === '{' && !!t.block;
    void nextIsSameLineComment;

    prevTok = t;
    if (!isComment) prevSig = t;
  }
  flush();
  if (frames.length) throw new FormatError('Unbalanced brackets');
  return sink.toString();
}

const tokenizeJsMarked = tokenizeJs;

/* ------------------------------------------------------------------ */
/* HTML                                                                */
/* ------------------------------------------------------------------ */

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const BLOCK_TAGS = new Set(['html', 'head', 'body', 'address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'dd', 'div', 'dl', 'dt', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'section', 'summary',
  'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'ul', 'title', 'meta', 'link', 'base', 'script', 'style', 'noscript',
  'template', 'option', 'optgroup', 'legend', 'menu', 'center', 'pre', 'textarea']);
const SVG_INLINE = new Set(['tspan', 'textpath']);
const RAW_TAGS = new Set(['script', 'style']);
const VERBATIM_TAGS = new Set(['pre', 'textarea']);
const IMPLIED_CLOSE = {
  li: ['li'], dt: ['dt', 'dd'], dd: ['dt', 'dd'], tr: ['tr', 'td', 'th'], td: ['td', 'th'], th: ['td', 'th'],
  option: ['option'], optgroup: ['optgroup', 'option'], thead: ['tbody', 'tfoot'], tbody: ['thead', 'tbody', 'tfoot'], tfoot: ['thead', 'tbody'],
  p: ['p']
};
const P_CLOSERS = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul']);

function parseHtml(src) {
  const root = { type: 'root', children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  let i = 0;
  const n = src.length;

  const addText = (text) => {
    if (!text) return;
    const t = top();
    const last = t.children[t.children.length - 1];
    if (last && last.type === 'text') last.value += text;
    else t.children.push({ type: 'text', value: text });
  };

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt === -1) { addText(src.slice(i)); break; }
    if (lt > i) addText(src.slice(i, lt));
    i = lt;

    if (src.startsWith('<!--', i)) {
      const e = src.indexOf('-->', i + 4);
      if (e === -1) throw new FormatError('Unterminated HTML comment');
      top().children.push({ type: 'comment', raw: src.slice(i, e + 3) }); i = e + 3; continue;
    }
    if (src.startsWith('<![CDATA[', i)) {
      const e = src.indexOf(']]>', i);
      if (e === -1) throw new FormatError('Unterminated CDATA');
      addText(src.slice(i, e + 3)); i = e + 3; continue;
    }
    if (src[i + 1] === '!' || src[i + 1] === '?') {
      const e = scanTagEnd(src, i);
      top().children.push({ type: 'doctype', raw: src.slice(i, e) }); i = e; continue;
    }
    if (src[i + 1] === '/') {
      const m = /^<\/([A-Za-z][^\s>/]*)\s*>/.exec(src.slice(i, i + 200));
      if (!m) { addText('<'); i++; continue; }
      const name = m[1].toLowerCase();
      let k = stack.length - 1;
      while (k > 0 && stack[k].name !== name) k--;
      if (k > 0) { stack[k].endRaw = m[0]; stack.length = k; }
      else top().children.push({ type: 'stray', raw: m[0] });
      i += m[0].length; continue;
    }
    if (/[A-Za-z]/.test(src[i + 1] || '')) {
      const e = scanTagEnd(src, i);
      const raw = src.slice(i, e);
      const nm = /^<([^\s/>]+)/.exec(raw);
      const name = nm[1].toLowerCase();
      const selfClose = /\/\s*>$/.test(raw);

      // implied end tags
      const tp = top();
      if (tp.type === 'el') {
        if (IMPLIED_CLOSE[tp.name]?.includes(name)) { stack.pop(); }
        else if (tp.name === 'p' && P_CLOSERS.has(name)) { stack.pop(); }
      }
      const el = { type: 'el', name, startRaw: raw, children: [], selfClose, endRaw: '', srcStart: i };
      top().children.push(el);
      i = e;
      if (selfClose || VOID_TAGS.has(name)) { el.void = true; continue; }
      if (RAW_TAGS.has(name) || VERBATIM_TAGS.has(name)) {
        const re = new RegExp(`</${name}\\s*>`, 'i');
        const m = re.exec(src.slice(i));
        if (!m) throw new FormatError(`Unterminated <${name}>`);
        el.rawContent = src.slice(i, i + m.index);
        el.endRaw = m[0];
        i += m.index + m[0].length;
        continue;
      }
      stack.push(el);
      continue;
    }
    addText('<'); i++;
  }
  return root;
}

/** Find the end (exclusive) of a tag starting at i, honouring quoted attribute values. */
function scanTagEnd(src, i) {
  let j = i + 1;
  let q = null;
  while (j < src.length) {
    const c = src[j];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === '>') return j + 1;
    j++;
  }
  throw new FormatError('Unterminated tag');
}

/** Normalise the whitespace of an opening tag. */
function tidyStartTag(raw, depthIndent, o, forceSingle = false) {
  const m = /^<([^\s/>]+)([\s\S]*?)(\/?)>$/.exec(raw);
  if (!m) return raw;
  const [, name, rest, slash] = m;
  // split attributes at whitespace outside quotes
  const attrs = [];
  let cur = ''; let q = null; let hadNewline = false; let sawNl = false;
  const pushAttr = () => { if (cur) { attrs.push(cur); cur = ''; } };
  for (let k = 0; k < rest.length; k++) {
    const c = rest[k];
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (/\s/.test(c)) { if (c === '\n') { sawNl = true; } pushAttr(); if (sawNl && attrs.length) hadNewline = true; continue; }
    cur += c;
  }
  pushAttr();
  // glue `=` that got separated: `a = "b"` -> `a="b"` is NOT done (keeps non-ws chars and spacing semantics)
  const close = slash ? ` ${slash}`.replace(/^ $/, '') : '';
  const closeStr = slash ? (/\s\/>$/.test(raw) ? ' />' : '/>') : '>';
  if (!attrs.length) return `<${name}${closeStr}`;
  if (hadNewline && !forceSingle && attrs.length > 1) {
    const pad = o.base + depthIndent + o.indent;
    return `<${name} ${attrs[0]}\n${attrs.slice(1).map((a) => `${pad}${a}`).join('\n')}${closeStr}`;
  }
  void close;
  return `<${name} ${attrs.join(' ')}${closeStr}`;
}

function attrOf(startRaw, attr) {
  const m = new RegExp(`\\s${attr}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(startRaw);
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : null;
}

function formatHtml(src, o) {
  const root = parseHtml(src);
  const sink = new LineSink(o);

  const isBlockName = (el, inSvg) => {
    if (inSvg) return !SVG_INLINE.has(el.name);
    return BLOCK_TAGS.has(el.name);
  };

  const blockish = (node, inSvg) => {
    if (node.type === 'comment' || node.type === 'doctype' || node.type === 'stray') return true;
    if (node.type === 'text') return false;
    const svg = inSvg || node.name === 'svg';
    if (node.name === 'svg') return node.children.some((c) => blockish(c, true));
    if (isBlockName(node, inSvg)) return true;
    if (RAW_TAGS.has(node.name) || VERBATIM_TAGS.has(node.name)) return true;
    return node.children.some((c) => blockish(c, svg));
  };

  /** Inline-flow string for pure-inline nodes. Newlines are kept as "\n" markers. */
  const inlineString = (node, depthIndent) => {
    if (node.type === 'text') return normaliseText(node.value);
    if (node.type === 'el') {
      const start = tidyStartTag(node.startRaw, depthIndent, o, true);
      if (node.void) return start;
      return start + node.children.map((c) => inlineString(c, depthIndent)).join('') + node.endRaw.replace(/\s+/g, '');
    }
    return '';
  };

  const normaliseText = (t) => {
    // spaces collapse to one; whitespace runs containing a newline become a single newline
    return t.replace(/[ \t\r\f\v]*\n[ \t\r\f\v\n]*/g, (m) => (m.split('\n').length - 1 >= 2 ? '\n\n' : '\n')).replace(/[ \t\r\f\v]+/g, ' ');
  };

  const emitFlow = (parts, depthIndent, level) => {
    // parts: array of strings (with \n markers) forming one inline paragraph
    let s = parts.join('');
    s = s.replace(/^[\s]+/, '').replace(/[\s]+$/, '');
    if (!s) return;
    const lines = s.split('\n');
    lines.forEach((ln, k) => {
      const t = ln.replace(/^ +| +$/g, '');
      if (t === '') { if (k > 0 && lines[k - 1].trim() !== '') sink.blank(); return; }
      sink.push(depthIndent, t);
    });
    void level;
  };

  const renderChildren = (children, level, inSvg) => {
    const depthIndent = o.indent.repeat(level);
    let flow = [];
    const flush = () => { if (flow.length) { emitFlow(flow, depthIndent, level); flow = []; } };
    let gapNl = 0;

    for (let idx = 0; idx < children.length; idx++) {
      const node = children[idx];
      if (node.type === 'text' && !blockish(node, inSvg)) {
        flow.push(normaliseText(node.value)); continue;
      }
      if (blockish(node, inSvg)) {
        // blank-line preservation between block nodes
        const prev = children[idx - 1];
        const hadBlank = prev && prev.type === 'text' && /\n[ \t\r]*\n/.test(prev.value);
        flush();
        if (hadBlank && sink.lines.length) sink.blank();
        renderBlock(node, level, inSvg);
        void gapNl;
      } else {
        flow.push(inlineString(node, depthIndent));
      }
    }
    flush();
  };

  const renderBlock = (node, level, inSvg) => {
    const depthIndent = o.indent.repeat(level);
    if (node.type === 'comment') {
      sink.push(depthIndent, reindentBlockComment(node.raw, depthIndent, o.base).replace(/^<!--/, '<!--'));
      return;
    }
    if (node.type === 'doctype' || node.type === 'stray') { sink.push(depthIndent, node.raw.replace(/\s+/g, ' ')); return; }

    const start = tidyStartTag(node.startRaw, depthIndent, o);
    if (node.void) { sink.push(depthIndent, start); return; }

    if (VERBATIM_TAGS.has(node.name)) {
      sink.push(depthIndent, start + node.rawContent + node.endRaw);
      return;
    }

    if (RAW_TAGS.has(node.name)) {
      const content = node.rawContent;
      const endTag = node.endRaw.replace(/\s+/g, '');
      if (!content.trim()) { sink.push(depthIndent, start + endTag); return; }
      let lang = null;
      if (node.name === 'style') lang = 'css';
      else {
        const type = (attrOf(node.startRaw, 'type') || '').toLowerCase();
        if (!type || /^(module|(text|application)\/(x-)?(javascript|ecmascript))$/.test(type)) lang = 'js';
        else if (/json/.test(type)) lang = 'json';
      }
      if (lang) {
        try {
          const innerOpts = { ...o, base: o.base + depthIndent + o.indent, firstLineBase: o.base + depthIndent + o.indent, warnings: o.warnings };
          const inner = lang === 'css' ? formatCss(content, innerOpts) : lang === 'js' ? formatJs(content, innerOpts) : formatJson(content, innerOpts);
          if (stripWs(inner) !== stripWs(content)) throw new FormatError('changed');
          sink.push(depthIndent, start);
          // lines already carry their base prefix
          for (const ln of inner.split('\n')) sink.lines.push(ln);
          sink.push(depthIndent, endTag);
          return;
        } catch (err) {
          o.warnings.push(`Left <${node.name}> content unformatted (${err.message}).`);
        }
      }
      sink.push(depthIndent, start + content + endTag);
      return;
    }

    const svg = inSvg || node.name === 'svg';
    const endTag = node.endRaw ? node.endRaw.replace(/\s+/g, '') : '';
    const kids = node.children;
    if (!kids.length) { sink.push(depthIndent, start + endTag); return; }

    const hasBlockKid = kids.some((c) => blockish(c, svg));
    const textHasNewline = kids.some((c) => c.type === 'text' && c.value.includes('\n'));
    const startMultiline = start.includes('\n');
    const hadInnerNewline = textHasNewline || kids.some((c) => c.type === 'el' && c.startRaw.includes('\n'));

    if (!hasBlockKid && !hadInnerNewline && !startMultiline) {
      const inner = kids.map((c) => inlineString(c, depthIndent)).join('').trim();
      sink.push(depthIndent, `${start}${inner}${endTag}`);
      return;
    }
    sink.push(depthIndent, start);
    renderChildren(kids, level + 1, svg);
    if (endTag) sink.push(depthIndent, endTag);
  };

  renderChildren(root.children, 0, false);
  return sink.toString();
}
