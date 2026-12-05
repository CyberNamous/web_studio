/**
 * editor.js — CodeMirror 6 editor module.
 *
 * A single CodeMirror instance is created once and reconfigured when the
 * active file, language or preferences change (never re-created), which keeps
 * resizing and tab switching cheap.
 */
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  highlightSpecialChars, drawSelection, dropCursor, rectangularSelection,
  crosshairCursor } from '@codemirror/view';
import { EditorState, Compartment, EditorSelection, Prec, countColumn } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentMore, indentLess, undo, redo, selectAll, toggleComment,
  cursorCharLeft, cursorCharRight, selectCharLeft, selectCharRight,
  cursorLineUp, cursorLineDown, selectLineUp, selectLineDown,
  cursorLineBoundaryBackward, cursorLineBoundaryForward,
  selectLineBoundaryBackward, selectLineBoundaryForward } from '@codemirror/commands';
import { indentOnInput, bracketMatching, foldGutter, foldKeymap, indentUnit, getIndentation, indentString } from '@codemirror/language';
import { searchKeymap, highlightSelectionMatches, openSearchPanel } from '@codemirror/search';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { lintKeymap } from '@codemirror/lint';
import { html } from '@codemirror/lang-html';
import { css as cssLang } from '@codemirror/lang-css';
import { javascript } from '@codemirror/lang-javascript';
import { oneDark } from '@codemirror/theme-one-dark';
import { formatCode, formatLanguageFor, mapOffset } from './formatter.js';

import {
  dracula, monokai, nord, solarizedDark, githubLight, vscodeDark, vscodeLight
} from '@uiw/codemirror-themes-all';

/** Map of editor theme name -> CodeMirror theme extension. */
export const EDITOR_THEMES = {
  oneDark: { label: 'One Dark', ext: oneDark },
  dracula: { label: 'Dracula', ext: dracula },
  monokai: { label: 'Monokai', ext: monokai },
  nord: { label: 'Nord', ext: nord },
  solarizedDark: { label: 'Solarized Dark', ext: solarizedDark },
  githubLight: { label: 'GitHub Light', ext: githubLight },
  vscodeDark: { label: 'VS Code Dark', ext: vscodeDark },
  vscodeLight: { label: 'VS Code Light', ext: vscodeLight }
};

export const DEFAULT_EDITOR_THEME = 'oneDark';

const langCompartment = new Compartment();
const themeCompartment = new Compartment();
const prefsCompartment = new Compartment();

/** GitHub Light / VS Code Light are light editor themes. */
export function editorThemeIsDark(key) {
  return !['githubLight', 'vscodeLight'].includes(key);
}

function languageFor(path = '') {
  const ext = path.toLowerCase().split('.').pop();
  if (ext === 'html' || ext === 'htm' || ext === 'svg') return html({ autoCloseTags: true });
  if (ext === 'css') return cssLang();
  if (ext === 'js' || ext === 'mjs' || ext === 'json') {
    return javascript({ json: ext === 'json' });
  }
  return html(); // closest default for plain text
}


const HTML_VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/**
 * Tab key: insert one indentation unit at the cursor (aligned to the tab stop),
 * or indent whole lines when the selection touches lines.
 */
function tabCommand(view) {
  const { state } = view;
  if (state.readOnly) return false;
  const touchesLines = state.selection.ranges.some((r) => !r.empty);
  if (touchesLines) return indentMore(view);
  const unit = state.facet(indentUnit);
  view.dispatch(state.changeByRange((range) => {
    let insert = unit;
    if (unit !== '\t') {
      const line = state.doc.lineAt(range.head);
      const col = countColumn(line.text.slice(0, range.head - line.from), state.tabSize);
      const width = unit.length || 2;
      insert = ' '.repeat(width - (col % width));
    }
    return {
      changes: { from: range.head, insert },
      range: EditorSelection.cursor(range.head + insert.length)
    };
  }), { scrollIntoView: true, userEvent: 'input' });
  return true;
}

/** Simulate typing so closeBrackets, auto-close tags and indent-on-input all apply. */
function typeInto(view, text) {
  const { from, to } = view.state.selection.main;
  const insert = () => view.state.update({
    changes: { from, to, insert: text },
    selection: { anchor: from + text.length },
    scrollIntoView: true,
    userEvent: 'input.type'
  });
  for (const handler of view.state.facet(EditorView.inputHandler)) {
    if (handler(view, from, to, text, insert)) return;
  }
  view.dispatch(insert());
}

const leadingWs = (s) => /^[\t ]*/.exec(s)[0];

export class Editor {
  /**
   * @param {HTMLElement} parent container element
   * @param {object} opts { settings, onDocChange(fileRecord, doc), onDirtyChange(bool), onCursor({line,col}) }
   */
  constructor(parent, opts = {}) {
    this.opts = opts;
    this.settings = opts.settings;
    this.currentFile = null;      // file record currently open
    this.openTabs = new Map();    // path -> { file, docString, dirty }
    this.dirty = false;

    this.selectMode = false;      // toolbar "Sel": navigation keys extend the selection

    this._updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) this._handleDocChange(update);
      if (update.selectionSet || update.focusChanged) this._emitSelection(update);
    });

    this.view = new EditorView({ parent, state: this._createState('', '') });
  }

  /** Extensions shared by every per-file EditorState. */
  _baseExtensions(path) {
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      // Code, not prose: stop mobile keyboards from auto-capitalising / auto-correcting.
      EditorView.contentAttributes.of({
        autocapitalize: 'off',
        autocorrect: 'off',
        autocomplete: 'off',
        spellcheck: 'false',
        enterkeyhint: 'enter',
        'data-gramm': 'false',
        'data-gramm_editor': 'false',
        'data-enable-grammarly': 'false'
      }),
      // Keep the caret clear of the screen edge / bottom toolbar when scrolled into view.
      EditorView.scrollMargins.of(() => ({ top: 8, bottom: 28 })),
      EditorView.domEventHandlers({
        paste: (event, view) => this._handlePaste(event, view)
      }),
      keymap.of([
        { key: 'Enter', run: (view) => this._enterBetweenTags(view) },
        { key: 'Shift-Alt-f', run: () => { this.runFormat(); return true; }, preventDefault: true },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        ...lintKeymap,
        { key: 'Tab', run: tabCommand, shift: indentLess }
      ]),
      langCompartment.of(this._langExt(path)),
      themeCompartment.of(this._themeExt()),
      prefsCompartment.of(this._prefsExt()),
      this._updateListener
    ];
  }

  /** A fresh EditorState (own undo history, selection) for one file. */
  _createState(doc, path) {
    return EditorState.create({ doc, extensions: this._baseExtensions(path) });
  }

  _langExt(path) {
    return languageFor(path);
  }

  _themeExt() {
    const key = this.settings?.editorTheme || DEFAULT_EDITOR_THEME;
    const theme = EDITOR_THEMES[key] || EDITOR_THEMES[DEFAULT_EDITOR_THEME];
    return theme.ext;
  }

  _prefsExt() {
    const s = this.settings || {};
    const size = Math.min(8, Math.max(1, Number(s.tabSize) || 2));
    const exts = [
      indentUnit.of(s.indentUnit === 'tabs' ? '\t' : ' '.repeat(size)),
      EditorState.tabSize.of(size)
    ];
    exts.push(EditorView.theme({
      '&': { fontSize: `${s.fontSize || 14}px` },
      '.cm-content': { fontFamily: s.fontFamily || 'monospace', tabSize: size, MozTabSize: size },
      '.cm-gutters': { fontFamily: s.fontFamily || 'monospace' }
    }));
    // Make matching / unmatched brackets clearly visible in every editor theme.
    exts.push(Prec.high(EditorView.theme({
      '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
        backgroundColor: 'rgba(79, 140, 255, 0.30)',
        outline: '1px solid var(--accent, #4f8cff)',
        borderRadius: '2px'
      },
      '.cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket': {
        backgroundColor: 'rgba(255, 85, 85, 0.30)',
        outline: '1px solid rgba(255, 85, 85, 0.8)',
        borderRadius: '2px'
      }
    })));
    exts.push(s.wordWrap ? EditorView.lineWrapping : []);
    return exts;
  }

  _handleDocChange(update) {
    if (!this.currentFile) return;
    const docString = update.state.doc.toString();
    const entry = this.openTabs.get(this.currentFile.path);
    const wasDirty = entry ? entry.dirty : false;
    if (entry) {
      entry.docString = docString;
      entry.dirty = true;
    }
    this.dirty = true;
    this.opts.onDocChange?.(this.currentFile, docString);
    if (!wasDirty) this.opts.onDirtyChange?.(true);
  }

  _emitSelection(update) {
    const sel = update.state.selection.main;
    const line = update.state.doc.lineAt(sel.head);
    this.opts.onCursor?.({ line: line.number, col: sel.head - line.from + 1 });
  }

  /**
   * Open a file record { path, content }. Every open file keeps its own EditorState, so the
   * cursor, selection, undo history and scroll position survive switching files.
   */
  openFile(fileRecord) {
    if (!fileRecord) return;
    this.saveViewState();

    let entry = this.openTabs.get(fileRecord.path);
    if (!entry) {
      entry = { file: fileRecord, docString: fileRecord.content, dirty: false, state: null, scrollTop: 0 };
      this.openTabs.set(fileRecord.path, entry);
    } else {
      entry.file = fileRecord; // refresh reference
    }

    this.currentFile = fileRecord;
    const reusable = entry.state && entry.state.doc.toString() === entry.docString;
    const state = reusable ? entry.state : this._createState(entry.docString, fileRecord.path);
    this.view.setState(state); // swaps the document without firing change listeners
    // Stored states may carry stale language/theme/prefs: bring them up to date.
    this.view.dispatch({
      effects: [
        langCompartment.reconfigure(languageFor(fileRecord.path)),
        themeCompartment.reconfigure(this._themeExt()),
        prefsCompartment.reconfigure(this._prefsExt())
      ]
    });
    this._applyScroll(entry.scrollTop || 0);
    this._emitSelection({ state: this.view.state });
    this.dirty = entry.dirty;
    this.opts.onDirtyChange?.(entry.dirty);
  }

  _applyScroll(top) {
    const scroller = this.view.scrollDOM;
    scroller.scrollTop = top;
    requestAnimationFrame(() => { scroller.scrollTop = top; this.view.requestMeasure(); });
  }

  /** Remember doc, state (selection + history) and scroll of the open file. */
  saveViewState() {
    if (!this.currentFile) return;
    const entry = this.openTabs.get(this.currentFile.path);
    if (!entry) return;
    entry.docString = this.view.state.doc.toString();
    entry.state = this.view.state;
    entry.scrollTop = this.view.scrollDOM.scrollTop;
  }

  /** Re-apply scroll after the editor panel was hidden (hidden elements lose their scroll offset). */
  restoreViewState() {
    const entry = this.currentFile && this.openTabs.get(this.currentFile.path);
    this.view.requestMeasure();
    if (entry) this._applyScroll(entry.scrollTop || 0);
  }

  /** Write the live view doc back into the tab entry. */
  _syncCurrentFromView() {
    if (!this.currentFile) return;
    const entry = this.openTabs.get(this.currentFile.path);
    if (entry) entry.docString = this.view.state.doc.toString();
  }

  /** Latest content for a file path (live if currently open). */
  getContent(path) {
    if (this.currentFile && this.currentFile.path === path) {
      this._syncCurrentFromView();
      return this.view.state.doc.toString();
    }
    return this.openTabs.get(path)?.docString ?? null;
  }

  /** Mark a path saved (after autosave persisted it). */
  markSaved(path) {
    const entry = this.openTabs.get(path);
    if (entry) entry.dirty = false;
    if (this.currentFile && this.currentFile.path === path) {
      this.dirty = false;
      this.opts.onDirtyChange?.(false);
    }
  }

  /** File was deleted/renamed externally. */
  closeFile(path) {
    const entry = this.openTabs.get(path);
    if (!entry) return;
    this.openTabs.delete(path);
    if (this.currentFile && this.currentFile.path === path) {
      this.currentFile = null;
      this.view.setState(this._createState('', ''));
    }
  }

  renameFile(oldPath, newPath) {
    const entry = this.openTabs.get(oldPath);
    if (!entry) return;
    this.openTabs.delete(oldPath);
    this.openTabs.set(newPath, entry);
    if (this.currentFile && this.currentFile.path === oldPath) {
      this.currentFile.path = newPath;
      this.view.dispatch({
        effects: langCompartment.reconfigure(languageFor(newPath))
      });
    }
  }

  /** Forget every open file (used when a different project is opened). */
  reset() {
    this.openTabs.clear();
    this.currentFile = null;
    this.dirty = false;
    this.selectMode = false;
    this.view.setState(this._createState('', ''));
  }

  /** After a save: clear the dirty flag of every file whose content is still what was saved. */
  markSavedIfUnchanged(snapshot) {
    let changed = false;
    for (const [path, text] of Object.entries(snapshot)) {
      const entry = this.openTabs.get(path);
      if (entry && entry.dirty && this.getContent(path) === text) {
        entry.dirty = false;
        changed = true;
        if (this.currentFile && this.currentFile.path === path) this.dirty = false;
      }
    }
    return changed;
  }

  hasUnsavedChanges() {
    this._syncCurrentFromView();
    for (const entry of this.openTabs.values()) if (entry.dirty) return true;
    return false;
  }

  dirtyPaths() {
    this._syncCurrentFromView();
    return [...this.openTabs.entries()].filter(([, e]) => e.dirty).map(([p]) => p);
  }

  /** Update editor preferences (theme / font / etc.) without recreating. */
  applySettings(settings) {
    this.settings = settings;
    this.view.dispatch({
      effects: [
        themeCompartment.reconfigure(this._themeExt()),
        prefsCompartment.reconfigure(this._prefsExt())
      ]
    });
  }


  /* ------------------------------------------------------------------ */
  /* Coding helpers: format, paste, toolbar actions                       */
  /* ------------------------------------------------------------------ */

  /** One indentation unit as configured in settings. */
  _indentString() {
    const s = this.settings || {};
    if (s.indentUnit === 'tabs') return '\t';
    return ' '.repeat(Math.min(8, Math.max(1, Number(s.tabSize) || 2)));
  }

  _notify(message, type = 'info', timeout) {
    this.opts.notify?.(message, type, timeout);
  }

  /** True when the open file is HTML-like (used for tag-aware Enter). */
  _isHtmlFile() {
    return formatLanguageFor(this.currentFile?.path || '') === 'html';
  }

  /** Enter between `<div>|</div>` opens an indented blank line. */
  _enterBetweenTags(view) {
    if (!this._isHtmlFile()) return false;
    const { state } = view;
    const sel = state.selection;
    if (state.readOnly || sel.ranges.length !== 1 || !sel.main.empty) return false;
    const pos = sel.main.head;
    const before = state.sliceDoc(Math.max(0, pos - 400), pos);
    const after = state.sliceDoc(pos, Math.min(state.doc.length, pos + 200));
    const open = /<([A-Za-z][\w:-]*)(?:\s[^<>]*)?>$/.exec(before);
    if (!open || open[0].endsWith('/>')) return false;
    const name = open[1];
    if (HTML_VOID.has(name.toLowerCase())) return false;
    if (!new RegExp(`^</${name}\\s*>`, 'i').test(after)) return false;
    const base = leadingWs(state.doc.lineAt(pos).text);
    const unit = state.facet(indentUnit);
    view.dispatch({
      changes: { from: pos, insert: `\n${base}${unit}\n${base}` },
      selection: EditorSelection.cursor(pos + 1 + base.length + unit.length),
      scrollIntoView: true,
      userEvent: 'input'
    });
    return true;
  }

  /**
   * Format the whole document. Only whitespace changes; cursor and selections are
   * mapped onto the same code, and only the changed region is replaced.
   * @returns {{ ok:boolean, changed?:boolean, reason?:string, warnings?:string[] }}
   */
  formatDocument() {
    const file = this.currentFile;
    if (!file) return { ok: false, reason: 'Open a file first.' };
    const lang = formatLanguageFor(file.path);
    if (!lang) return { ok: false, reason: 'Formatting is available for HTML, CSS, JavaScript and JSON files.' };

    const state = this.view.state;
    const oldText = state.doc.toString();
    if (!oldText.trim()) return { ok: true, changed: false };

    let result;
    try {
      result = formatCode(oldText, lang, { indent: this._indentString() });
    } catch (err) {
      return { ok: false, reason: err.message || 'Could not format this file.' };
    }
    const newText = result.text + '\n';
    if (newText === oldText) return { ok: true, changed: false, warnings: result.warnings };

    // Replace only the part that differs (keeps scroll position, folds and undo history small).
    let start = 0;
    const max = Math.min(oldText.length, newText.length);
    while (start < max && oldText.charCodeAt(start) === newText.charCodeAt(start)) start++;
    let endOld = oldText.length;
    let endNew = newText.length;
    while (endOld > start && endNew > start && oldText.charCodeAt(endOld - 1) === newText.charCodeAt(endNew - 1)) { endOld--; endNew--; }

    const ranges = state.selection.ranges.map((r) =>
      EditorSelection.range(mapOffset(oldText, newText, r.anchor), mapOffset(oldText, newText, r.head)));
    this.view.dispatch({
      changes: { from: start, to: endOld, insert: newText.slice(start, endNew) },
      selection: EditorSelection.create(ranges, state.selection.mainIndex),
      scrollIntoView: true,
      userEvent: 'format'
    });
    return { ok: true, changed: true, warnings: result.warnings };
  }

  /** Format and tell the user what happened (toolbar, shortcut and settings button). */
  runFormat() {
    const res = this.formatDocument();
    if (!res.ok) this._notify(res.reason, 'error');
    else if (res.warnings?.length) this._notify(res.warnings[0], 'info');
    else this._notify(res.changed ? 'Document formatted' : 'Already formatted', 'success', 1600);
    this.view.focus();
    return res;
  }

  /** Which formatter applies to pasted text at `pos`, or null to paste unchanged. */
  _pasteLanguage(state, pos, text) {
    const path = this.currentFile?.path || '';
    const lang = formatLanguageFor(path);
    if (lang !== 'html') return lang;
    // HTML file: figure out whether the caret is inside <script> / <style>.
    const before = state.sliceDoc(0, pos);
    const inRaw = (tag) => {
      const open = before.lastIndexOf(`<${tag}`);
      if (open === -1 || open < before.lastIndexOf(`</${tag}`)) return false;
      return before.indexOf('>', open) !== -1;
    };
    if (inRaw('script')) return 'js';
    if (inRaw('style')) return 'css';
    return text.trimStart().startsWith('<') ? 'html' : null;
  }

  /** Optional: format pasted code (setting `formatOnPaste`). Returns true if handled. */
  _handlePaste(event, view) {
    const raw = event.clipboardData?.getData('text/plain');
    if (!raw || !this._formatPaste(view, raw)) return false;
    event.preventDefault();
    return true;
  }

  /** Format `raw` and insert it at the selection. Returns false to let a normal paste happen. */
  _formatPaste(view, raw) {
    if (!this.settings?.formatOnPaste || !this.currentFile) return false;
    if (!raw || (!raw.includes('\n') && raw.length < 80)) return false; // tiny pastes: leave alone
    const sel = view.state.selection;
    if (view.state.readOnly || sel.ranges.length !== 1) return false;
    const { from, to } = sel.main;
    const lang = this._pasteLanguage(view.state, from, raw);
    if (!lang) return false;

    const line = view.state.doc.lineAt(from);
    const before = line.text.slice(0, from - line.from);
    const onlyIndentBefore = /^[\t ]*$/.test(before);
    let base = leadingWs(line.text);
    if (onlyIndentBefore) {
      const smart = getIndentation(view.state, from);
      if (smart != null && smart >= 0) base = indentString(view.state, smart);
    }

    let formatted;
    try {
      const startsAtLineIndent = onlyIndentBefore && sel.main.empty;
      formatted = formatCode(raw, lang, {
        indent: this._indentString(),
        base,
        firstLineBase: startsAtLineIndent ? base : ''
      }).text;
    } catch (err) {
      return false; // not valid on its own (e.g. a code fragment): fall back to a normal paste
    }
    if (/\n\s*$/.test(raw.replace(/\r\n?/g, '\n'))) formatted += '\n';

    const replaceFrom = onlyIndentBefore && sel.main.empty ? line.from : from;
    view.dispatch({
      changes: { from: replaceFrom, to, insert: formatted },
      selection: EditorSelection.cursor(replaceFrom + formatted.length),
      scrollIntoView: true,
      userEvent: 'input.paste'
    });
    return true;
  }

  /** Insert text as if typed (auto-closes brackets/quotes/tags, re-indents `}`). */
  typeText(text) {
    typeInto(this.view, text);
  }

  /** Toolbar: Tab / Shift-Tab. */
  indent() { tabCommand(this.view); }
  outdent() { indentLess(this.view); }

  /** Toolbar "Sel" toggle: while on, the navigation keys extend the selection. */
  toggleSelectMode(force) {
    this.selectMode = force !== undefined ? !!force : !this.selectMode;
    return this.selectMode;
  }

  /** Toolbar navigation: 'left' | 'right' | 'up' | 'down' | 'home' | 'end'. */
  move(kind) {
    const ext = this.selectMode;
    const cmds = {
      left: ext ? selectCharLeft : cursorCharLeft,
      right: ext ? selectCharRight : cursorCharRight,
      up: ext ? selectLineUp : cursorLineUp,
      down: ext ? selectLineDown : cursorLineDown,
      home: ext ? selectLineBoundaryBackward : cursorLineBoundaryBackward,
      end: ext ? selectLineBoundaryForward : cursorLineBoundaryForward
    };
    cmds[kind]?.(this.view);
  }

  selectAll() { selectAll(this.view); }
  toggleComment() { toggleComment(this.view); }
  find() { openSearchPanel(this.view); }
  blur() { this.view.contentDOM.blur(); }

  /** Copy (or cut) the selection; with no selection, the current line. */
  async copySelection(cut = false) {
    const view = this.view;
    const { state } = view;
    let ranges = state.selection.ranges.filter((r) => !r.empty);
    let wholeLine = false;
    if (!ranges.length) {
      const line = state.doc.lineAt(state.selection.main.head);
      ranges = [EditorSelection.range(line.from, Math.min(state.doc.length, line.to + 1))];
      wholeLine = true;
    }
    const text = ranges.map((r) => state.sliceDoc(r.from, r.to)).join('\n');
    if (!text) return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // Clipboard API blocked: fall back to the browser's own copy/cut on the live selection.
      if (!wholeLine) {
        try { copied = document.execCommand(cut ? 'cut' : 'copy'); } catch { /* ignore */ }
        if (copied && cut) { this._notify('Cut', 'success', 1200); return; }
      }
    }
    if (!copied) { this._notify('Copy was blocked by the browser. Long-press the selection and choose Copy.', 'error'); return; }
    if (cut) {
      view.dispatch({
        changes: ranges.map((r) => ({ from: r.from, to: r.to })),
        scrollIntoView: true,
        userEvent: 'delete.cut'
      });
    }
    this._notify(cut ? 'Cut' : (wholeLine ? 'Line copied' : 'Copied'), 'success', 1200);
  }

  /** Paste from the system clipboard (honours "Format on paste"). */
  async pasteFromClipboard() {
    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      this._notify('Paste was blocked by the browser. Long-press in the editor and choose Paste.', 'error');
      return;
    }
    if (!text) { this._notify('Clipboard is empty', 'info', 1200); return; }
    if (!this._formatPaste(this.view, text)) {
      this.view.dispatch(this.view.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input.paste' });
    }
  }

  /** Scroll the caret into view (used when the on-screen keyboard resizes the viewport). */
  revealCursor() {
    if (!this.view.hasFocus) return;
    this.view.dispatch({
      effects: EditorView.scrollIntoView(this.view.state.selection.main, { y: 'nearest', yMargin: 28 })
    });
  }

  undo() { undo(this.view); }
  redo() { redo(this.view); }

  focus() {
    this.view.focus();
  }

  destroy() {
    this.view?.destroy();
  }
}
