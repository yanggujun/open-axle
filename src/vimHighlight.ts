/**
 * vimHighlight.ts - Monaco-powered language highlighting for the vim text pane.
 *
 * src/vimView.ts is a pure BUFFER engine: it owns motions, operators, undo and
 * registers, and it deliberately knows nothing about rendering - getLines()
 * hands out strings and the host decides what they look like. src/vimTextPane.ts
 * draws those strings, which is why the vim surface was plainly monochrome while
 * the very same file in the plain editor (src/fileEditor.ts) came out coloured.
 *
 * This module supplies the missing half WITHOUT touching the engine. It owns
 * every Monaco API call and hands the pane coloured runs, one line at a time, so
 * highlighting stays purely additive: an unknown extension or a build without
 * Monaco both degrade to the plain text the pane drew before this module
 * existed. No motion, operator, register
 * or undo path in vimView.ts is aware that this file exists.
 *
 * WHY THE TOKENIZER AND NOT A WHOLE EDITOR: monaco.editor.create() would bring a
 * second scrolling, measuring, DOM-owning surface into a pane that already has
 * its own - the vim pane wants the COLOURS, not an editor. monaco.editor
 * .tokenize() is the same tokenizer create() runs internally, so the colours
 * match the plain editor, at the cost of one SYNCHRONOUS call per visible line -
 * which matters, because the pane repaints inside a keydown handler and cannot
 * await.
 *
 * WHY NOT @monaco-editor/loader: that package fetches Monaco from a CDN at
 * runtime. This is an Electron renderer that has to work offline, and
 * package.json already carries monaco-editor ^0.52.2 plus
 * monaco-editor-webpack-plugin, so the tokenizer is in the bundle already.
 *
 * IMPORT SPECIFIER: 'monaco-editor' is deliberate and must stay in step with
 * src/fileEditor.ts, which imports the very same specifier. Two DIFFERENT
 * specifiers ('monaco-editor' plus a deep 'monaco-editor/esm/...' path) would
 * bundle two Monaco instances whose language registries are separate, and the
 * copy this module got would report no languages - a silent, colourless
 * failure. One specifier, one instance, one registry.
 */
import * as monaco from 'monaco-editor';
// The extension -> language table now has ONE home, shared with the Monaco
// dialog (src/fileEditor.ts), so a file cannot be coloured in one surface and
// left plain in the other.
import { basenameOf, extensionOf, monacoLanguageFor, PLAIN_TEXT_EXTENSIONS } from './languages';

/** One coloured run of one buffer line. */
export interface HighlightToken {
  /** First column of the run (0-based, inclusive). */
  start: number;
  /** End column of the run (0-based, exclusive). */
  end: number;
  /** The run's text, exactly as it appears in the buffer. */
  text: string;
  /** Monaco token type, e.g. "keyword.ts" or "string.quoted.double.json". */
  type: string;
  /** CSS class to put on the span; an empty string means "inherit". */
  className: string;
}

/** The tokenized form of one line. */
export interface HighlightedLine {
  /** The line this result describes - also half of the cache key. */
  text: string;
  /** Coloured runs, left to right, covering the whole line. */
  tokens: HighlightToken[];
}

/** id of the injected stylesheet, so it is created at most once per document. */
const STYLE_ID = 'vim-highlight-styles';

/**
 * TOKEN RULES - a mirror of the `vs-dark` TOKEN THEME the plain editor runs.
 *
 * Monaco paints a token by looking its type up in the theme's rule trie and
 * matching the LONGEST LEADING SEGMENT PREFIX: 'string.escape.sequence.java'
 * resolves to the rule 'string.escape', and 'delimiter.html' to
 * 'delimiter.html' rather than to the plain 'delimiter' entry. The pane cannot
 * reach that trie (TokenTheme is private), so the rules are restated here and
 * matched with the same semantics - see tokenClassOf().
 *
 * TWO RULES FOR KEEPING THIS HONEST, both learned from the drift this table
 * already suffered:
 *
 *   1. THE VALUES ARE MONACO'S `vs-dark`, NOT VS CODE'S "Dark+". The two are
 *      close but not equal, and the difference is exactly what made the vim
 *      view look 'almost right' beside the editor: `vs-dark` paints comments
 *      #608B4E and NOT italic, keeps plain `identifier` at the DEFAULT
 *      foreground, uses #74B0DF for `variable` and #569CD6 for `constant`.
 *      Copying Dark+ (#6A9955 + italic comments, #9CDCFE identifiers, #4FC1FF
 *      constants) made every comment in every file slant and every variable
 *      turn blue in one surface only.
 *
 *   2. A TOKEN THAT PAINTS THE DEFAULT FOREGROUND HAS NO RULE. Monaco's
 *      `identifier`, `operator`, `delimiter` and empty token all resolve to
 *      #D4D4D4, which is precisely what .vim-pane-line already inherits - so
 *      listing them here would only add spans that change nothing, and an
 *      unmapped token correctly falls back to plain text (className '').
 *
 * Only the families that DIFFER from the default are therefore listed. A rule
 * for 'delimiter.html' or 'attribute.value' exists because it paints something
 * other than the default; the bare 'delimiter' / 'attribute' families do not.
 */
export interface TokenRule {
  /** Monaco token selector; matched as a leading segment prefix. */
  token: string;
  /** The declarations the span carries. */
  css: string;
}

/**
 * WHERE THESE VALUES COME FROM, AND WHY IT MATTERS.
 *
 * Every colour below is COPIED, not derived, from the `vs_dark` theme's rules
 * array in the installed package:
 *
 *   node_modules/monaco-editor/esm/vs/editor/standalone/common/themes.js
 *
 * It has to be copied because Monaco resolves token colours through a private
 * TokenTheme built from its theme service, and that object is not reachable from
 * outside the editor - so there is no runtime call that asks 'what colour does
 * vs-dark paint a comment'.
 *
 * CONSEQUENCE: this table is a TRANSCRIPTION and transcriptions drift. It has
 * already been wrong twice in this file's life, both times because values were
 * written from memory rather than read. When monaco-editor is upgraded, diff the
 * `vs_dark.rules` block above against this list - anything that disagrees makes
 * the vim view and the plain editor paint the same token differently.
 *
 * Two rules of thumb that follow from the theme file:
 *   - A token the theme does NOT list is painted the DEFAULT foreground
 *     (#D4D4D4). So an absent rule here means 'inherit', which is why invented
 *     families ('function', 'predefined', 'class', 'preprocessor') were removed:
 *     they tinted tokens the plain editor leaves plain.
 *   - The theme matches by LONGEST leading segment prefix, which is why
 *     subtypes such as 'string.key.json' and 'metatag.html' appear here at all.
 *     See tokenClassOf().
 */
const TOKEN_RULES: TokenRule[] = [
  // ---- diagnostics and text styles -------------------------------------
  { token: 'invalid', css: 'color:#f44747;' },
  { token: 'emphasis', css: 'font-style:italic;' },
  { token: 'strong', css: 'font-weight:bold;' },

  // ---- comments: no italics, the way vs-dark paints them ---------------
  { token: 'comment', css: 'color:#608b4e;' },

  // ---- literals -------------------------------------------------------
  { token: 'number', css: 'color:#b5cea8;' },
  { token: 'number.hex', css: 'color:#5bb498;' },
  // CORRECTION: vs-dark's regexp is #B46695. An earlier note here claimed it
  // was #D16969 and "the same value VS Code calls Dark+" - that was asserted
  // from memory and it is wrong. themes.js is the authority:
  //   vs_dark.rules -> { token: 'regexp', foreground: 'B46695' }
  // (the LIGHT theme uses 800000, and the D16969 in the old table matched
  // neither). Left visible rather than silently overwritten because a reader
  // who saw the old comment deserves to know which of the two was wrong.
  { token: 'regexp', css: 'color:#b46695;' },
  { token: 'string', css: 'color:#ce9178;' },
  // vs-dark defines NO 'string.escape' rule, so escape sequences are painted
  // the same orange as the string around them. The two rules that used to sit
  // here invented a separate shade and tinted tokens the plain editor leaves
  // untouched - a difference in exactly one of the two surfaces.
  { token: 'string.sql', css: 'color:#ff0000;' },
  // JSON is the one grammar whose SUB-TYPES vs-dark paints individually, and
  // it is the one most likely to be open in this application: an object KEY is
  // light blue while a string VALUE is orange, and `true` / `false` / `null`
  // go through 'keyword.json'. Matching only 'string' / 'keyword' here paints a
  // whole JSON file one colour in vim view and correctly in the grid view, which
  // is exactly the sort of difference this table exists to prevent.
  { token: 'string.key.json', css: 'color:#9cdcfe;' },
  { token: 'string.value.json', css: 'color:#ce9178;' },

  // ---- names ----------------------------------------------------------
  // NOTE there is no plain 'identifier' rule: vs-dark leaves identifiers at
  // the default foreground, which is why they must NOT be tinted here.
  { token: 'variable', css: 'color:#74b0df;' },
  { token: 'variable.predefined', css: 'color:#4864aa;' },
  { token: 'variable.parameter', css: 'color:#9cdcfe;' },
  { token: 'constant', css: 'color:#569cd6;' },
  { token: 'key', css: 'color:#9cdcfe;' },

  // ---- types ----------------------------------------------------------
  // #3DC9B0, not the #4EC9B0 I had assumed: vs-dark and VS Code's "Dark+"
  // differ by a shade here.
  { token: 'type', css: 'color:#3dc9b0;' },

  // ---- keywords and operators -----------------------------------------
  { token: 'keyword', css: 'color:#569cd6;' },
  { token: 'keyword.flow', css: 'color:#c586c0;' },
  { token: 'keyword.flow.scss', css: 'color:#569cd6;' },
  { token: 'operator.scss', css: 'color:#909090;' },
  { token: 'operator.sql', css: 'color:#778899;' },
  { token: 'operator.swift', css: 'color:#909090;' },
  { token: 'predefined.sql', css: 'color:#ff00ff;' },

  // ---- markup ---------------------------------------------------------
  // Ordinary delimiters are #DCDCDC - a shade LIGHTER than the #D4D4D4 default,
  // so they do have a rule. HTML/XML delimiters are grey, and an attribute's
  // NAME and VALUE are painted quite differently; collapsing the families would
  // lose all of that.
  { token: 'delimiter', css: 'color:#dcdcdc;' },
  { token: 'delimiter.html', css: 'color:#808080;' },
  { token: 'delimiter.xml', css: 'color:#808080;' },
  { token: 'tag', css: 'color:#569cd6;' },
  { token: 'tag.id.pug', css: 'color:#4f76ac;' },
  { token: 'tag.class.pug', css: 'color:#4f76ac;' },
  { token: 'meta.tag', css: 'color:#ce9178;' },
  { token: 'meta.scss', css: 'color:#a79873;' },
  // 'metatag' is the RED used by template languages; the HTML/XML variants keep
  // the tag blue, and their CONTENT is light blue.
  { token: 'metatag', css: 'color:#dd6a6f;' },
  { token: 'metatag.html', css: 'color:#569cd6;' },
  { token: 'metatag.xml', css: 'color:#569cd6;' },
  { token: 'metatag.content.html', css: 'color:#9cdcfe;' },
  { token: 'metatag.php', css: 'font-weight:bold;' },
  { token: 'attribute.name', css: 'color:#9cdcfe;' },
  { token: 'attribute.value', css: 'color:#ce9178;' },
  { token: 'attribute.value.number.css', css: 'color:#b5cea8;' },
  { token: 'attribute.value.unit.css', css: 'color:#b5cea8;' },

  // ---- annotations ----------------------------------------------------
  { token: 'annotation', css: 'color:#cc6666;' }
];

/**
 * CSS class for a rule, derived from its token selector.
 *
 * 'attribute.value' becomes 'vim-tok-attribute-value': dots are not legal in a
 * single class name, and going through the selector guarantees the stylesheet
 * and the matcher cannot disagree about which class a rule produces.
 */
function ruleClassName(rule: TokenRule): string {
  return 'vim-tok-' + rule.token.replace(/\./g, '-');
}

// The three tables that used to sit here - EXTENSION_LANGUAGE, NAME_LANGUAGE
// and PLAIN_TEXT_EXTENSIONS - now live in ./languages, shared with the Monaco
// dialog. They are imported above; guessLanguageId() is built on them below.

/**
 * How many WHOLE-BUFFER tokenizations to remember.
 *
 * Small on purpose. The key is the entire buffer text (a tokenizer run can only
 * be reused when its INPUT is identical), so every distinct edit produces a new
 * entry and the map fills while typing. A handful of entries covers the cases
 * that matter - the repaint after a keystroke, the repaint a scroll triggers,
 * and a second pane opening the same file - and clearing the whole map on
 * overflow is cheaper than an LRU and impossible to get subtly wrong.
 */
const BUFFER_CACHE_LIMIT = 8;

// The module-wide default language and the pluggable-tokenizer slot that used
// to live here went with their setters: the vim pane always passes the language
// explicitly (one id per pane, so two panes on different files stay
// independent), and Monaco is the only tokenizer this project builds.
/** Whether the palette stylesheet has been installed into this document. */
let stylesInstalled = false;
/** Whether the one-shot diagnostic has already been printed. */
let diagnosed = false;
/** Lazily built list of registered languages, or null when Monaco is absent. */
let languageList: Array<{ id: string; extensions?: string[]; filenames?: string[] }> | null = null;
/**
 * Whole-buffer tokenizations already computed, keyed by 'language:text'.
 *
 * The unit is a TOKENIZER RUN over the entire buffer, not a line: only a run
 * that saw every preceding line can report that the current line is inside a
 * block comment or a template literal. That is the whole reason this cache
 * exists in this shape - see tokenizeBufferCached().
 */
const bufferCache = new Map<string, HighlightedLine[]>();

// ==========================================================================
// Public API
// ==========================================================================

/**
 * True when coloured runs can actually be produced right now.
 *
 * Monaco is the only tokenizer this project builds, so the answer is exactly
 * "is its tokenize() reachable" - and a host without Monaco answers false
 * instead of throwing on every repaint.
 */
export function isHighlightAvailable(): boolean {
  try {
    return !!monaco && !!monaco.editor
      && typeof (monaco.editor as { tokenize?: unknown }).tokenize === 'function';
  } catch {
    // A host without Monaco (headless tests, a main-process import) simply gets
    // no colours instead of an exception on every repaint.
    return false;
  }
}

// The language/theme and pluggable-tokenizer seams that used to live here -
// setHighlightLanguage, getHighlightLanguage, setHighlighter and
// clearHighlightCache - had no caller: the vim pane is the module's only
// consumer, and it always passes the language EXPLICITLY to tokenizeLines()
// (a per-pane id, so the two panes showing different files stay independent)
// and never swaps the Monaco tokenizer. Monaco is the only backend, so the
// default language and the custom-tokenizer indirection were dead weight.

// escapeHtml() lived here only to make innerHTML assignment safe, and its two
// callers (highlightLinesToHtml and colorizeLines) were the only writers of
// innerHTML in this module. The vim pane builds DOM nodes with textContent
// instead - it has to interleave the visual selection between the token runs -
// so escaping was never needed on the live path and the helper went with them.

/**
 * Resolve a file path or bare name to a Monaco language id, or "".
 *
 * THREE STEPS, each a fallback for the last:
 *   1. whole-file names (Dockerfile, Makefile) and the static extension table,
 *      mirrored from src/fileEditor.ts so both surfaces agree;
 *   2. Monaco's own registry - every ILanguageExtensionPoint's `extensions` and
 *      `filenames` are matched - which is what keeps this correct when the
 *      webpack plugin's `languages` list changes;
 *   3. "" - the caller's cue to render plain text.
 *
 * A resolved id is NOT required to be currently registered. The bundle may prune
 * a grammar, and monaco.editor.tokenize() then simply yields plaintext tokens;
 * refusing the id up front is what made the earlier version fail silently.
 */
export function guessLanguageId(filePath: string): string {
  const raw = (filePath ?? '').trim();
  if (raw.length === 0) return '';

  // basenameOf() understands both separators, so there is no manual
  // normalisation loop here any more.
  const base = basenameOf(raw);
  if (base.length === 0) return '';

  // Deliberately uncoloured files stay uncoloured on BOTH surfaces. Tested
  // BEFORE the shared map so no grammar can claim a .txt / .log / .csv file.
  const ext = extensionOf(base);
  if (ext.length > 0 && PLAIN_TEXT_EXTENSIONS.has(ext)) return '';

  // ---- 1. the shared table (source of truth) --------------------------
  const id = monacoLanguageFor(base);
  if (id !== 'plaintext') return usable(id);

  // ---- 2. ask Monaco what it registered -------------------------------
  // Reached only for a grammar ./languages has never heard of, so added or
  // renamed grammars still resolve without touching the table.
  if (ext.length === 0) return byFileName(base);
  return byExtensionOrName(ext, base);
}

/**
 * Tokenize whole buffer lines.
 *
 * A line whose language is unknown, or whose tokenization fails, comes back with
 * an EMPTY token list - the caller's cue to paint the line as plain text (the
 * pane writes textContent, so nothing is escaped on this path). Results are
 * memoised by (language, text), so scrolling and re-painting an unchanged line
 * costs one Map lookup rather than another tokenizer run.
 */
export function tokenizeLines(
  lines: readonly string[],
  // "" means "do not colour": the vim pane always passes the language it
  // resolved for its own file, so this default exists only for a caller that
  // genuinely has none - and then plain text is the correct answer.
  languageId: string = ''
): HighlightedLine[] {
  const lang = normalizeLanguage(languageId);
  if (lang.length === 0 || !isHighlightAvailable()) {
    diagnose('disabled', lang);
    return lines.map((text): HighlightedLine => ({ text, tokens: [] }));
  }
  ensureHighlightStyles();

  // ONE tokenizer run over the WHOLE buffer.
  //
  // This used to loop, calling monaco.editor.tokenize() once PER LINE. A grammar
  // is stateful across lines - '/*' opens a comment that runs until '*/', a
  // backtick opens a template literal that runs to the next backtick - and a
  // run started on a single line always begins in the grammar's INITIAL state.
  // So every line INSIDE a block comment was tokenized as if it were ordinary
  // code and painted as code, while the plain Monaco editor (which tokenizes its
  // model, not a window of lines) painted it green. That was the reported bug,
  // and it was never a colour problem: the comment colour in TOKEN_RULES was
  // already correct.
  //
  // The cost is that a keystroke now tokenizes the whole file instead of the
  // visible window. tokenizeBufferCached() memoises the run, so the repaints
  // that follow WITHOUT an edit - a scroll, a resize - reuse the matrix, and only
  // a change pays for it again. Correctness first: a comment painted as code is
  // worse than a few milliseconds on a large file.
  const matrix = tokenizeBufferCached(lines, lang);

  const out: HighlightedLine[] = [];
  let producedTokens = false;
  for (const line of matrix) {
    if (line.tokens.length > 0) producedTokens = true;
    out.push(line);
  }
  // A registered-looking id can still tokenize to nothing; say so once rather
  // than leaving a colourless pane with no explanation.
  if (!producedTokens) diagnose('no-tokens', lang);
  return out;
}

// The two innerHTML paths that used to live here - highlightLinesToHtml (escaping
// token runs into markup) and colorizeLines (awaiting Monaco's colorize() for its
// private .mtk1..mtkN classes) - had no caller. The vim pane builds DOM nodes
// instead, because it has to interleave the visual selection BETWEEN the token
// runs, and its palette is emitted as .vim-tok-* rules rather than Monaco's own
// theme classes. Rendering the buffer is the pane's job; this module only
// tokenizes, which is why tokenizeLines() is the single entry point that stayed.

/**
 * Install the palette stylesheet once per document.
 *
 * The rules live here rather than in vimTextPane.css so the whole highlighting
 * feature - tokenizer, palette and cache - stays one unit.
 */
export function ensureHighlightStyles(): void {
  if (stylesInstalled) return;
  stylesInstalled = true;
  try {
    if (typeof document === 'undefined') return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = buildStyleSheet();
    document.head.appendChild(style);
  } catch {
    // A non-DOM host keeps the colours it already inherits.
  }
}

// ==========================================================================
// Internals
// ==========================================================================

/** Turn the token rules into one stylesheet body. */
function buildStyleSheet(): string {
  const rules: string[] = [];
  for (const rule of TOKEN_RULES) {
    // Scoped under .vim-pane-line so the colour is authoritative: a bare
    // .vim-tok-* class is the weakest selector there is, and a future `color`
    // on the line (today's has none, and no !important) would quietly win.
    //
    // The class name is taken from ruleClassName() rather than rebuilt here, so
    // the selector a rule emits and the class tokenClassOf() returns are the
    // same string BY CONSTRUCTION - the previous version derived both from a
    // shared key as well, but nothing stopped the two loops above and below
    // from disagreeing once the palette grew sub-types ('attribute.value').
    rules.push('.vim-pane-line .' + ruleClassName(rule) + '{' + rule.css + '}');
  }
  return rules.join('\n');
}

/**
 * The languages this build registered, normalised for matching.
 *
 * Returns null when Monaco cannot be queried at all, which is different from an
 * empty list: only the former means "give up quietly".
 */
function registeredLanguages(): Array<{ id: string; extensions?: string[]; filenames?: string[] }> | null {
  if (languageList) return languageList;
  try {
    const list = monaco.languages.getLanguages();
    const normalised: Array<{ id: string; extensions?: string[]; filenames?: string[] }> = [];
    for (const entry of list) {
      normalised.push({
        id: String(entry.id ?? '').toLowerCase(),
        extensions: Array.isArray(entry.extensions)
          ? entry.extensions.map((e) => String(e).toLowerCase())
          : undefined,
        filenames: Array.isArray(entry.filenames)
          ? entry.filenames.map((e) => String(e).toLowerCase())
          : undefined
      });
    }
    languageList = normalised;
    return normalised;
  } catch {
    return null;
  }
}

/** Match a bare filename against every registered language's `filenames`. */
function byFileName(base: string): string {
  const list = registeredLanguages();
  if (!list) return '';
  for (const entry of list) {
    if (entry.filenames && entry.filenames.indexOf(base) >= 0) return usable(entry.id);
  }
  return '';
}

/** Match an extension (with its dot) or a filename against the registry. */
function byExtensionOrName(extension: string, base: string): string {
  const list = registeredLanguages();
  if (!list) return '';
  for (const entry of list) {
    if (entry.filenames && entry.filenames.indexOf(base) >= 0) return usable(entry.id);
    if (entry.extensions && entry.extensions.indexOf(extension) >= 0) return usable(entry.id);
  }
  return '';
}

/**
 * The id, lower-cased, or "" when it means "do not colour".
 *
 * 'plaintext' is Monaco's deliberately monochrome language, so it is treated as
 * "no highlighting" rather than tokenized into one grey run.
 */
function usable(id: string): string {
  const lower = (id ?? '').trim().toLowerCase();
  if (lower.length === 0 || lower === 'plaintext') return '';
  return lower;
}

/** Lower-case and validate a language id; "" when it is not usable. */
function normalizeLanguage(languageId: string | null | undefined): string {
  const id = (languageId ?? '').trim().toLowerCase();
  if (id.length === 0) return '';
  if (id === 'plaintext') return '';
  // Monaco ids are attempted even when the registry does not list them, because
  // a pruned grammar simply tokenizes to plaintext instead of failing.
  return id;
}

/**
 * Print the one-shot diagnostic that makes a colourless pane explainable.
 *
 * Highlighting fails SOFT by design, which used to mean it also failed SILENTLY;
 * a single warning naming the resolved language, whether Monaco is reachable and
 * how many languages the build registered is enough to tell "unknown extension"
 * apart from "the bundle pruned the grammar" apart from "Monaco is missing".
 */
function diagnose(reason: 'disabled' | 'no-tokens', languageId: string): void {
  if (diagnosed) return;
  diagnosed = true;
  try {
    const list = registeredLanguages();
    console.warn(
      '[vimHighlight] syntax highlighting inactive (' + reason + ')',
      {
        languageId: languageId.length > 0 ? languageId : '(none)',
        available: isHighlightAvailable(),
        registeredLanguages: list ? list.length : -1
      }
    );
  } catch {
    // No console (or no Monaco) - nothing useful to add.
  }
}

/**
 * Tokenize the WHOLE buffer once, reusing a previous run when the text matches.
 *
 * This is the function that makes comments paint correctly. `monaco.editor`
 * .tokenize(text, languageId) runs the grammar over `text` and returns ONE ROW
 * PER LINE, carrying the grammar's state forward as it goes - so a row knows it
 * is inside a block comment because the ROWS BEFORE IT said so. Called per line
 * (as this module used to), every call starts from the initial state and the
 * middle of a comment looks like code.
 *
 * Every failure shape collapses to "no tokens": a thrown grammar error, a
 * missing or non-array result, or rows that do not line up with the input. The
 * caller then paints plain text, which is what this module has always promised
 * for an unknown or unregistered language.
 */
function tokenizeBufferCached(lines: readonly string[], languageId: string): HighlightedLine[] {
  const text = lines.join('\n');
  const key = languageId + ':' + text;
  const hit = bufferCache.get(key);
  if (hit) return hit;

  const out: HighlightedLine[] = [];

  let rows: Array<Array<{ offset: number; type: string }>> | null = null;
  try {
    rows = monaco.editor.tokenize(text, languageId) as Array<Array<{ offset: number; type: string }>> | null;
  } catch {
    // An unregistered language or a grammar error must never break a repaint.
    rows = null;
  }

  if (!rows || rows.length === 0) {
    for (const line of lines) out.push({ text: line, tokens: [] });
  } else {
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? '';
      const row = rows[i];
      // A row can be absent when the grammar stops emitting (or emits fewer rows
      // than the text has lines); those lines are painted uncoloured rather than
      // misaligned against another line's tokens.
      out.push({
        text: lineText,
        tokens: row ? runsFromRow(row, lineText) : []
      });
    }
  }

  // A run that produced NO COLOUR is deliberately NOT memoised.
  //
  // monaco.editor.tokenize() answers with plaintext rows while a language's
  // grammar is still registering, and that answer used to be cached under
  // 'language:text' like any other - so the first paint of a pane opened inside
  // that window pinned the file to plain text for the tab's whole life, however
  // long the user stayed in it. That is the reported "sometimes a code file is
  // not highlighted in vim mode": whether a file came out coloured depended on
  // a race the user could not see. Leaving the miss UNCACHED costs one tokenizer
  // call on the next repaint and lets the colours appear as soon as the grammar
  // answers.
  //
  // The test is on className, not on "any token at all": a row carrying only
  // default-foreground tokens (identifiers, punctuation) is exactly as
  // colourless to the eye as no tokens, and tokenClassOf() returns '' for those
  // by design. A genuinely monochrome file therefore also stays uncached and
  // pays one tokenizer run per repaint - the same correctness-first trade this
  // module already makes for the whole-buffer run above.
  const coloured = out.some((line) =>
    line.tokens.some((token) => token.className.length > 0));
  if (coloured) {
    if (bufferCache.size >= BUFFER_CACHE_LIMIT) bufferCache.clear();
    bufferCache.set(key, out);
  }
  return out;
}

/**
 * Turn ONE row of the token matrix into explicit [start, end) runs.
 *
 * Monaco reports tokens as { offset, type } and leaves the text between offsets
 * implicit, so the offsets are converted to explicit runs here and runs sharing
 * a class are merged, which keeps the DOM small on long runs of punctuation.
 * `text` is the LINE this row describes, and offsets are clamped to it: a
 * grammar may report an offset past the end of the line, and a token that
 * overruns would silently eat the following line's characters.
 */
function runsFromRow(row: Array<{ offset: number; type: string }>, text: string): HighlightToken[] {
  if (!row || row.length === 0 || text.length === 0) return [];

  const merged: HighlightToken[] = [];
  for (let i = 0; i < row.length; i++) {
    const start = Math.max(0, Math.min(row[i].offset, text.length));
    const nextOffset = i + 1 < row.length ? row[i + 1].offset : text.length;
    const end = Math.max(start, Math.min(nextOffset, text.length));
    if (end <= start) continue;

    const type = row[i].type ?? '';
    const className = tokenClassOf(type);
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    if (prev && prev.className === className && prev.end === start) {
      prev.end = end;
      prev.text += text.slice(start, end);
      continue;
    }
    merged.push({ start, end, text: text.slice(start, end), type, className });
  }
  return merged;
}

/**
 * The rules, sorted LONGEST SELECTOR FIRST.
 *
 * Built once at module load because tokenClassOf() runs once per token on every
 * cache miss, and because it turns "find the longest matching prefix" into
 * "return the first match in this array" - which is exactly the lookup order
 * Monaco's token theme uses, without a trie of our own.
 */
const TOKEN_RULES_LONGEST_FIRST: readonly TokenRule[] = TOKEN_RULES.slice()
  .sort((a, b) => b.token.length - a.token.length);

/**
 * True when `prefix` is a WHOLE run of leading dot-separated segments of `type`.
 *
 * The dot test is what stops a short rule from claiming a longer family:
 * without it 'tag' would also match 'metatag.html' and 'number' would match
 * 'number.hex' AND, worse, any future 'numberish.x'. Monaco's token theme
 * segments the type on '.' and compares segment by segment, which is the same
 * test expressed as a string operation.
 */
function isTokenPrefix(prefix: string, type: string): boolean {
  if (prefix.length > type.length) return false;
  if (!type.startsWith(prefix)) return false;
  return type.length === prefix.length || type.charAt(prefix.length) === '.';
}

/**
 * Map a Monaco token type to the class of the rule that paints it.
 *
 * Returns '' when NO rule matches, which means the span inherits the line's own
 * colour - the same default foreground Monaco would have used, because a token
 * with no matching theme rule is painted #d4d4d4 by both surfaces.
 *
 * The previous version looked up only the FIRST dot-segment of the type. That
 * is why the two surfaces still disagreed after the palette values were fixed:
 * vs-dark deliberately paints several subtypes differently from their family,
 * and collapsing the type threw those differences away -
 *
 *   'attribute.value.html'  ->  string orange, NOT attribute-name blue
 *   'delimiter.html'        ->  grey,        NOT the default delimiter colour
 *   'metatag.html'          ->  tag blue,    NOT the plain metatag red
 *   'variable.parameter.ts' ->  #9CDCFE,     NOT the plain variable blue-grey
 *
 * - so the vim pane has to answer the same question the theme asks, not a
 * coarser one.
 */
function tokenClassOf(type: string): string {
  if (type.length === 0) return '';
  const lower = type.toLowerCase();
  for (const rule of TOKEN_RULES_LONGEST_FIRST) {
    if (isTokenPrefix(rule.token, lower)) return ruleClassName(rule);
  }
  return '';
}
