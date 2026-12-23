/**
 * vimView.ts - Standalone Vim-like editor engine.
 *
 * Implements a useful subset of Vim's built-in behaviour without any
 * dependency on the host project's UI or runtime.  Everything is kept in a
 * single class so the host application can embed it anywhere.
 *
 * Implemented functionality (built-in only):
 *   - Modes     : Normal, Insert, Replace, Visual (charwise), Visual-line, Cmdline
 *   - Motions   : h j k l w W b B e E ge gE 0 ^ $ gg G f F t T ; , { } ( )
 *                 % _ + - <CR> | gj gk Ctrl-f Ctrl-b
 *   - Operators : d c y > < = g~ gu gU  (counts, registers, doubling)
 *   - Commands  : x X D C s S Y p P J gJ r ~ . u Ctrl-r i I a A o O v V R : / ?
 *   - Ctrl keys (normal): Ctrl-d Ctrl-u half-screen, Ctrl-e Ctrl-y one line,
 *                 Ctrl-f Ctrl-b full page, Ctrl-a Ctrl-x number +/-, Ctrl-r redo,
 *                 Ctrl-l repaint. 'scroll' sets the Ctrl-d/Ctrl-u distance
 *                 (a count writes it; unset means half the 'lines' height).
 *   - Ctrl keys (insert): Ctrl-d Ctrl-t dedent/indent, Ctrl-e Ctrl-y copy the
 *                 char below/above, Ctrl-r insert a register, Ctrl-v literal
 *                 next key, Ctrl-o one normal command, Ctrl-a re-insert last
 *                 typed text, Ctrl-w delete word back, Ctrl-u delete to line
 *                 start. ESC cancels any armed one-shot prefix.
 *   - Registers : "  0  1..9  a..z  A..Z  -  _  +  *
 *   - Undo / redo, dot-repeat
 *   - Ex        : :w :q :wq :x :e :<n> :$ :set :s :%s :noh :normal
 *   - .vimrc    : loaded from $USERPROFILE (Windows), then $HOME / %HOME%
 *                 ONLY when the host injects an `fs` through VimViewOptions;
 *                 this file names no Node core module, so a bundler building
 *                 it for a browser/renderer target never has to resolve one.
 *                 Without an injected fs the engine runs on its built-in
 *                 defaults and loads no vimrc (see defaultFs below).
 */

// Runtime probes only - always reached through a `typeof ...` guard so the
// engine keeps working where the binding is absent.
//
// NOTE: there is deliberately NO `declare const require` here. This engine is
// bundled by webpack for the Electron RENDERER, and a free `require('fs')`
// call is a literal module id that webpack resolves at BUILD time - a renderer
// target has no Node core module to link, which is what produced
// "Module not found: Error: Can't resolve 'fs' in .../src". File access is the
// main process's job in this application; see defaultFs() below.
declare const process: any;

export type VimMode = 'normal' | 'insert' | 'replace' | 'visual' | 'visual-line' | 'cmdline';

export interface Cursor { line: number; col: number; }
export interface VimRegister { text: string; linewise: boolean; }
/**
 * One match of the CURRENT search pattern, in BUFFER coordinates.
 *
 * Handed out by VimView.getSearchMatches() so the host can paint `hlsearch`:
 * EVERY hit in the whole file, not just the one the cursor landed on. The
 * engine stays a pure buffer - it only answers WHERE the matches are, and the
 * pane decides what they look like.
 */
export interface SearchMatch {
  /** 0-based column of the match's first character (inclusive). */
  start: number;
  /** 0-based column just past the match's last character (exclusive). */
  end: number;
}
export interface Snapshot {
  lines: string[];
  cursor: Cursor;
  mode: VimMode;
  registers: Map<string, VimRegister>;
}

export interface VimFs {
  readFile(path: string, encoding: 'utf8'): string;
  existsSync(path: string): boolean;
}

export interface VimViewOptions {
  initialText?: string;
  vimrcText?: string;
  noVimrc?: boolean;
  onChange?: (view: VimView) => void;
  fs?: VimFs;
  env?: Record<string, string | undefined>;
  platform?: string;
}

/**
 * Default filesystem access: NONE.
 *
 * This engine used to reach for Node's fs itself:
 *
 *     const fs = typeof require !== 'undefined' ? require('fs') : null;
 *
 * That is a BUILD-time problem, not a runtime one. `require('fs')` is a call
 * with a literal module id, so webpack resolves it while bundling this file for
 * the Electron renderer - and a renderer target has no Node core module to
 * link, which is reported as
 *
 *     WARNING in ./src/vimView.ts
 *     Module not found: Error: Can't resolve 'fs' in ...\src
 *
 * The `typeof` guard does not help: the analyser never runs the code, it reads
 * the call site. Since this application keeps all file access in the MAIN
 * process, the renderer has nothing legitimate to read here anyway.
 *
 * Filesystem access is therefore INJECTED. The host passes `fs` through
 * VimViewOptions (and may pass `vimrcText` directly to skip the search, or
 * `noVimrc` to disable it), which is the same seam the original API already
 * offered for testing. Without an injected fs the engine simply runs on its
 * built-in defaults: locateVimrc() finds nothing, loadVimrc() returns false and
 * `:e` is a no-op - every one of those paths already guards on `this.fs`.
 */
function defaultFs(): VimFs | null {
  return null;
}

function defaultEnv(): Record<string, string | undefined> {
  try {
    if (typeof process !== 'undefined' && process.env) return process.env;
  } catch { /* ignore */ }
  return {};
}

function defaultPlatform(): string {
  try {
    if (typeof process !== 'undefined' && process.platform) return process.platform;
  } catch { /* ignore */ }
  return '';
}

/** Motion result: where the cursor goes, and how the operator should treat it. */
export interface MotionResult {
  line: number;
  col: number;
  kind: 'charwise' | 'linewise';
  inclusive: boolean;
  jumped: boolean;
  /**
   * Explicit region START, set by text objects only.
   *
   * A text object does not necessarily start where the cursor is: `diw` with
   * the cursor in the middle of a word deletes from the START of that word, and
   * `di(` deletes everything between the parentheses that ENCLOSE the cursor.
   * A plain motion can only say where it ends, so an object that begins to the
   * left needs these two fields; every ordinary motion leaves them undefined
   * and applyOperator() falls back to the cursor position it started from.
   */
  startLine?: number;
  startCol?: number;
}

// ==========================================================================
// Vim pattern engine
//
// The engine used to hand the raw Vim pattern straight to `new RegExp()`,
// which is wrong for most real patterns: Vim's `\(`, `\|`, `\+`, `\{n,m}`,
// `\<`, `[[:alpha:]]` and `\d` are not JavaScript syntax, and `+ ? ( ) | { }`
// mean the opposite of what they mean here. These helpers translate a Vim
// pattern into an equivalent JavaScript source so the rest of the engine can
// keep using RegExp.
// ==========================================================================

/** Characters that need a backslash to stand for themselves in a JS regexp. */
const JS_META = '\\^$.*+?()[]{}|/';

/** Escape one character so that it matches itself literally. */
export function escapeRegexLiteral(ch: string): string {
  return ch.length === 1 && JS_META.indexOf(ch) >= 0 ? '\\' + ch : ch;
}

/** Escape a whole string so that it matches itself literally. */
export function escapeRegexLiteralText(text: string): string {
  let out = '';
  for (const ch of text) out += escapeRegexLiteral(ch);
  return out;
}

/**
 * Classes Vim spells with a backslash and JavaScript spells as a bracket
 * expression. `\s` is [ \t] in Vim, NOT JavaScript whitespace, and `\w`
 * excludes the extra characters JavaScript allows, so both are written out.
 */
const VIM_CLASS_ATOMS: Record<string, string> = {
  s: '[ \\t]', S: '[^ \\t]',
  d: '[0-9]', D: '[^0-9]',
  w: '[0-9A-Za-z_]', W: '[^0-9A-Za-z_]',
  a: '[A-Za-z]', A: '[^A-Za-z]',
  l: '[a-z]', L: '[^a-z]',
  u: '[A-Z]', U: '[^A-Z]',
  x: '[0-9A-Fa-f]', X: '[^0-9A-Fa-f]',
  o: '[0-7]', O: '[^0-7]',
  h: '[A-Za-z_]', H: '[^A-Za-z_]'
};

/** [[:name:]] bodies exactly as they appear inside a JS bracket expression. */
const VIM_POSIX_CLASSES: Record<string, string> = {
  alpha: 'A-Za-z',
  digit: '0-9',
  lower: 'a-z',
  upper: 'A-Z',
  alnum: '0-9A-Za-z',
  space: ' \\t\\n\\r',
  blank: ' \\t',
  punct: '!-/:-@\\[-`{-~',
  xdigit: '0-9A-Fa-f',
  cntrl: '\\x00-\\x1f\\x7f',
  print: '\\x20-\\x7e',
  graph: '\\x21-\\x7e',
  return: '\\r',
  tab: '\\t',
  escape: '\\x1b',
  backspace: '\\x08',
  ident: '0-9A-Za-z_',
  keyword: '0-9A-Za-z_',
  fname: '0-9A-Za-z_./'
};

/** Translate the body of a Vim `\{...}` multi into a JavaScript quantifier. */
export function vimQuantifier(body: string): string {
  const text = body.trim();
  if (text === '') return '*';
  const lazy = text.charAt(0) === '-';
  const rest = lazy ? text.slice(1) : text;
  let core: string;
  if (rest === '') core = '*';
  else if (/^[0-9]+$/.test(rest)) core = '{' + rest + '}';
  else if (/^,[0-9]*$/.test(rest)) {
    const hi = rest.slice(1);
    core = hi === '' ? '*' : '{0,' + hi + '}';
  } else if (/^[0-9]+,[0-9]*$/.test(rest)) {
    const comma = rest.indexOf(',');
    const lo = rest.slice(0, comma);
    const hi = rest.slice(comma + 1);
    core = hi === '' ? '{' + lo + ',}' : '{' + lo + ',' + hi + '}';
  } else core = '*';
  return lazy ? core + '?' : core;
}

/** Vim's four 'magic' levels; the level may change in the middle of a pattern. */
type MagicLevel = 'v' | 'm' | 'M' | 'V';

/** Result of translating one Vim pattern. */
export interface TranslatedPattern {
  /** JavaScript regular-expression source, without delimiters or flags. */
  source: string;
  /**
   * Inline `\c` / `\C` override. `null` means the pattern did not say, so the
   * caller decides from the `[i]`/`[I]` flags and 'ignorecase'/'smartcase'.
   */
  ignoreCase: boolean | null;
}

/**
 * Translate a Vim pattern into JavaScript regular-expression source.
 *
 * The translation covers the parts of |pattern| a text editor actually needs:
 * the four magic levels, the backslash character classes, `\{n,m}` and the
 * other multi-character quantifiers, `\(`/`\)`/`\%(` groups, `\|`
 * alternation, `\<`/`\>` word boundaries, `\1`-`\9` back references,
 * `\c`/`\C` case overrides, and `~` for the previous substitute string.
 *
 * Constructs JavaScript cannot express (`\zs`, `\ze`, `\@=`, `\%V`, `\%#`)
 * are dropped rather than throwing, so a pattern that merely CONTAINS one still
 * matches everything else it was meant to match.
 *
 * `previousSubstitute` supplies the text `~` stands for; pass an empty string
 * when there is no previous substitute.
 */
export function translateVimPattern(pattern: string, previousSubstitute = ''): TranslatedPattern {
  let out = '';
  let ignoreCase: boolean | null = null;
  let level: MagicLevel = 'm';
  let i = 0;

  /** Is this character magic at the current level (so it needs no escaping)? */
  const isMagic = (ch: string): boolean => {
    switch (level) {
      case 'v': return /[^0-9A-Za-z_]/.test(ch);
      case 'm': return '.*[~'.indexOf(ch) >= 0;
      case 'M': return false;
      default: return false;
    }
  };

  /**
   * `^` and `$` are anchors only where Vim treats them as anchors: at the
   * edges of the pattern and next to `\(`, `\)` and `\|`. JavaScript would
   * silently never match a mid-pattern `^` instead of matching it literally,
   * so the position is decided here rather than left to RegExp.
   */
  const anchorOk = (anchor: string, at: number): boolean => {
    if (level === 'V') return false;
    if (anchor === '^') {
      if (at === 0) return true;
      const before = pattern.charAt(at - 1);
      return before === '(' || before === '|' || before === '&';
    }
    if (at === pattern.length - 1) return true;
    const after = pattern.charAt(at + 1);
    return after === ')' || after === '|' || after === '\\';
  };

  /** Read a `[...]` collection, expanding [[:name:]] and `\` atoms inside it. */
  const readCollection = (start: number): [string, number] => {
    let j = start + 1;
    let body = '';
    if (pattern.charAt(j) === '^') { body += '^'; j += 1; }
    if (pattern.charAt(j) === ']') { body += '\\]'; j += 1; }
    while (j < pattern.length && pattern.charAt(j) !== ']') {
      const c = pattern.charAt(j);
      if (c === '[' && pattern.charAt(j + 1) === ':') {
        const end = pattern.indexOf(':]', j + 2);
        if (end > 0) {
          const name = pattern.slice(j + 2, end).toLowerCase();
          body += VIM_POSIX_CLASSES[name] ?? '';
          j = end + 2;
          continue;
        }
      }
      if (c === '\\') {
        const e = pattern.charAt(j + 1);
        const atom = VIM_CLASS_ATOMS[e];
        if (atom) { body += atom.slice(1, atom.length - 1); j += 2; continue; }
        if (e === 'n') { body += '\\n'; j += 2; continue; }
        if (e === 't') { body += '\\t'; j += 2; continue; }
        if (e === 'e') { body += '\\x1b'; j += 2; continue; }
        if (e === ']' || e === '[' || e === '^' || e === '-' || e === '\\') {
          body += '\\' + e;
          j += 2;
          continue;
        }
        body += escapeRegexLiteral(e);
        j += 2;
        continue;
      }
      if (c === ']' || c === '[' || c === '^' || c === '\\' || c === '/') body += '\\' + c;
      else body += c;
      j += 1;
    }
    return ['[' + body + ']', Math.min(j + 1, pattern.length)];
  };

  while (i < pattern.length) {
    const ch = pattern.charAt(i);

    // ---- backslash sequences -------------------------------------------
    if (ch === '\\') {
      const next = pattern.charAt(i + 1);
      i += 2;

      // Magic-level and case switches are directives, not output.
      if (next === 'v') { level = 'v'; continue; }
      if (next === 'm') { level = 'm'; continue; }
      if (next === 'M') { level = 'M'; continue; }
      if (next === 'V') { level = 'V'; continue; }
      if (next === 'c') { ignoreCase = true; continue; }
      if (next === 'C') { ignoreCase = false; continue; }

      const atom = VIM_CLASS_ATOMS[next];
      if (atom) { out += atom; continue; }

      if (next === '{') {
        const close = pattern.indexOf('}', i);
        if (close < 0) { out += '\\{'; continue; }
        out += vimQuantifier(pattern.slice(i, close));
        i = close + 1;
        continue;
      }

      if (next === '%') {
        const kind = pattern.charAt(i);
        if (kind === '(') { i += 1; out += '(?:'; continue; }
        const lower = kind.toLowerCase();
        if (lower === 'd' || lower === 'x' || lower === 'o' || lower === 'u') {
          let j = i + 1;
          let digits = '';
          while (j < pattern.length && digits.length < 8 && /[0-9A-Fa-f]/.test(pattern.charAt(j))) {
            digits += pattern.charAt(j);
            j += 1;
          }
          if (digits.length > 0) {
            const base = lower === 'x' ? 16 : lower === 'o' ? 8 : 10;
            const code = parseInt(digits, base);
            if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
              let hex = code.toString(16);
              while (hex.length < 4) hex = '0' + hex;
              out += '\\u' + hex;
              i = j;
              continue;
            }
          }
        }
        // \%V, \%#, \%>23l and friends have no JavaScript equivalent, so the
        // marker and its argument are consumed and dropped.
        let j = i;
        while (j < pattern.length && /[0-9a-zA-Z<>'.]/.test(pattern.charAt(j))) j += 1;
        i = j;
        continue;
      }

      switch (next) {
        case '<': out += '\\b'; continue;
        case '>': out += '\\b'; continue;
        case '(': out += '('; continue;
        case ')': out += ')'; continue;
        case '|': out += '|'; continue;
        case '+': out += '+'; continue;
        case '=': out += '?'; continue;
        case '?': out += '?'; continue;
        case '&': out += '&'; continue;
        case 'n': out += '\\n'; continue;
        case 't': out += '\\t'; continue;
        case 'e': out += '\\x1b'; continue;
        case 'r': out += '\\r'; continue;
        case '\\': out += '\\\\'; continue;
        case '/': out += '\\/'; continue;
        case '1': case '2': case '3': case '4': case '5':
        case '6': case '7': case '8': case '9':
          out += '\\' + next;
          continue;
        case 'z': {
          const mark = pattern.charAt(i);
          if (mark === 's' || mark === 'e') { i += 1; continue; }
          out += 'z';
          continue;
        }
        default:
          out += escapeRegexLiteral(next);
          continue;
      }
    }

    // ---- anchors --------------------------------------------------------
    if (level !== 'V' && (ch === '^' || ch === '$') && anchorOk(ch, i)) {
      out += ch;
      i += 1;
      continue;
    }

    // ---- magic characters -----------------------------------------------
    if (isMagic(ch)) {
      if (ch === '~') {
        out += escapeRegexLiteralText(previousSubstitute);
        i += 1;
        continue;
      }
      if (ch === '[') {
        const pair = readCollection(i);
        out += pair[0];
        i = pair[1];
        continue;
      }
      // A leading '*' has nothing to quantify, so Vim reads it literally.
      if (ch === '*' && out.length === 0) {
        out += '\\*';
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    out += escapeRegexLiteral(ch);
    i += 1;
  }

  return { source: out, ignoreCase };
}

/** Apply one case mode to a character, leaving non-letters alone. */
function applyCaseMode(ch: string, upper: boolean): string {
  return upper ? ch.toUpperCase() : ch.toLowerCase();
}

/**
 * Expand a `:substitute` replacement string, Vim style (|sub-replace-special|).
 *
 * The return value is a LIST OF LINES rather than one string, because two of
 * the escapes really break the line: `\r` and `<CR>` split the replaced text
 * into two buffer lines (`:s/$/\r/` is the classic way to add a blank line
 * below every line). The previous version emitted a literal carriage return
 * there, so such a substitution never broke anything.
 *
 * Supported: `&` (`\&` when literal), `\0`-`\9` capture groups, `~` the
 * previous substitute string, `\\`, `\b`, `\t`, `\n`, `\r`, `<CR>`, and the
 * case escapes `\u \l \U \L \e \E`. Case conversion applies to WHAT the
 * escape inserts — including an inserted capture group — which is what makes
 * `:%s/\w\+/\u&/g` capitalise every word and `:%s/\w\+/\L\u\0/g` lower-case
 * a word before capitalising its first letter.
 *
 * `flags` is accepted so a future "nomagic" replacement mode can flip the
 * meaning of `&` and `~`; the current call sites pass the substitute flags.
 */
export function expandVimReplacement(
  repl: string,
  match: string,
  groups: string[],
  previousSub: string,
  flags = ''
): string[] {
  // In a nomagic replacement '&' and '~' are literal and the backslashed
  // forms are special; the documentation describes exactly that inversion.
  const nomagic = flags.indexOf('V') >= 0;
  const ampIsSpecial = !nomagic;
  const tildeIsSpecial = !nomagic;

  let out = '';
  /** Case run: null when inactive, otherwise true = upper, false = lower. */
  let run: boolean | null = null;
  /** One-shot case for the very next inserted character. */
  let oneShot: boolean | null = null;

  const push = (text: string): void => {
    for (const ch of text) {
      if (run !== null) out += applyCaseMode(ch, run);
      else if (oneShot !== null) { out += applyCaseMode(ch, oneShot); oneShot = null; }
      else out += ch;
    }
  };

  const pushLineBreak = (): void => { out += '\n'; };

  let i = 0;
  while (i < repl.length) {
    const ch = repl.charAt(i);

    // Literal <CR> typed into the command line splits the line too.
    if (ch === '\r') { pushLineBreak(); i += 1; continue; }

    if (ch === '&') {
      if (ampIsSpecial) push(match);
      else out += '&';
      i += 1;
      continue;
    }

    if (ch === '~') {
      if (tildeIsSpecial) push(previousSub);
      else out += '~';
      i += 1;
      continue;
    }

    if (ch !== '\\') {
      push(ch);
      i += 1;
      continue;
    }

    // ---- backslash escape ----
    const next = repl.charAt(i + 1);
    i += 2;

    switch (next) {
      case '&':
        if (ampIsSpecial) out += '&';
        else push(match);
        continue;
      case '~':
        if (tildeIsSpecial) out += '~';
        else push(previousSub);
        continue;
      case '0': push(match); continue;
      case '1': case '2': case '3': case '4': case '5':
      case '6': case '7': case '8': case '9': {
        const idx = next.charCodeAt(0) - 49;
        const val = groups[idx];
        push(typeof val === 'string' ? val : '');
        continue;
      }
      case 'u': oneShot = true; continue;
      case 'l': oneShot = false; continue;
      case 'U': run = true; continue;
      case 'L': run = false; continue;
      case 'e': case 'E': run = null; oneShot = null; continue;
      case 'r': pushLineBreak(); continue;
      case 'n': out += '\n'; continue;
      case 't': push('\t'); continue;
      case 'b': push('\b'); continue;
      case '\\': push('\\'); continue;
      case 'x': {
        // \xNN is a byte written in hex.
        let digits = '';
        let j = i;
        while (j < repl.length && digits.length < 2 && /[0-9A-Fa-f]/.test(repl.charAt(j))) {
          digits += repl.charAt(j);
          j += 1;
        }
        if (digits.length > 0) {
          push(String.fromCharCode(parseInt(digits, 16)));
          i = j;
        } else push('x');
        continue;
      }
      case '<': {
        // <CR> possibly written in key notation.
        const close = repl.indexOf('>', i);
        if (close > 0) {
          const name = repl.slice(i, close).toLowerCase();
          if (name === 'cr' || name === 'enter' || name === 'return') {
            pushLineBreak();
            i = close + 1;
            continue;
          }
          if (name === 'tab') { push('\t'); i = close + 1; continue; }
          if (name === 'esc') { push('\x1b'); i = close + 1; continue; }
        }
        push('<');
        continue;
      }
      case '': push('\\'); continue;
      default:
        push(next);
        continue;
    }
  }

  return out.split('\n');
}

/** Options that decide case sensitivity for one pattern. */
export interface VimRegexpOptions {
  /** Substitute flags, so `[i]` / `[I]` can override the options. */
  flags?: string;
  /** Value of 'ignorecase'. */
  ignorecase?: boolean;
  /** Value of 'smartcase'. */
  smartcase?: boolean;
  /** Text `~` stands for inside the pattern. */
  previousSubstitute?: string;
  /** Add the global flag (needed to walk every match on a line). */
  global?: boolean;
}

/**
 * Compile a Vim pattern into a RegExp, or null when it cannot be compiled.
 *
 * Nothing here throws: a malformed pattern is a normal user mistake, and the
 * search and substitute paths report it themselves (E486 for "not found" and
 * the substitute error line), which is what keeps a typo from breaking the
 * whole editor session.
 *
 * Case sensitivity follows the documented precedence (|pattern|, |:s_flags|):
 * an inline `\c` / `\C` decides; otherwise the `[i]` / `[I]` substitute flags
 * decide; otherwise 'ignorecase' applies, and 'smartcase' cancels it when the
 * pattern contains an uppercase character.
 */
export function compileVimRegExp(pattern: string, opts: VimRegexpOptions = {}): RegExp | null {
  const translated = translateVimPattern(pattern, opts.previousSubstitute ?? '');
  const flags = opts.flags ?? '';

  let ignoreCase: boolean;
  if (translated.ignoreCase !== null) {
    ignoreCase = translated.ignoreCase;
  } else if (flags.indexOf('i') >= 0) {
    ignoreCase = true;
  } else if (flags.indexOf('I') >= 0) {
    ignoreCase = false;
  } else {
    ignoreCase = opts.ignorecase === true
      && (opts.smartcase !== true || !/[A-Z]/.test(pattern));
  }

  let jsFlags = ignoreCase ? 'i' : '';
  if (opts.global) jsFlags += 'g';

  try {
    return new RegExp(translated.source, jsFlags);
  } catch {
    // Some Vim-only constructs still leave an unbalanced group. Retrying with
    // every group and quantifier neutralised is better than refusing to search.
    try {
      const safe = translated.source.replace(/[()]/g, '\\$&');
      return new RegExp(safe, jsFlags);
    } catch {
      return null;
    }
  }
}

export class VimView {
  // ---- Buffer state ----
  private lines: string[] = [''];
  private cursor: Cursor = { line: 0, col: 0 };
  private mode: VimMode = 'normal';

  // ---- Pending input ----
  private count = 0;
  private pendingRegister: string | null = null;
  private awaitingRegister = false;
  private pendingOperator: string | null = null;
  private pendingPrefix: 'g' | null = null;
  private pendingCharSearch: 'f' | 'F' | 't' | 'T' | null = null;
  /**
   * Armed by `m`, '`' and "'": the NEXT key names the mark and is consumed by
   * it, so `ma` sets mark a instead of running the `a` append command.
   */
  private pendingMark: 'set' | 'jump' | 'jump-line' | null = null;
  /**
   * Armed by `i` / `a` after an operator (or in Visual mode): the NEXT key names
   * the text object and is consumed by it, so `di(` deletes the inner '(' ')'
   * block instead of dropping the operator and then running `(` as a motion.
   *
   * This is the state that was missing altogether: without it `d` sat in
   * pendingOperator, `i` failed every branch of handleOperatorPendingKey(), the
   * operator was cancelled and the object key leaked out as a plain command
   * (`di(` moved a sentence backwards instead of deleting anything).
   */
  private pendingTextObject: 'i' | 'a' | null = null;

  // ---- Command line ----
  private cmdline = '';
  private cmdlineType: ':' | '/' | '?' = ':';
  /** Insertion point inside cmdline, 0..cmdline.length (|cmdline-editing|). */
  private cmdlineCursor = 0;
  /**
   * Command-line history. Vim keeps the tables apart - one for ':' commands
   * and one for search strings - and only lets you walk the table that
   * matches the kind of line being typed (|cmdline-history|).
   */
  private cmdHistory: string[] = [];
  private searchHistory: string[] = [];
  /** Index into the active table; -1 means "the line being typed". */
  private historyIndex = -1;
  /** The partly typed line, parked while the history is being browsed. */
  private historyStash = '';
  /** CTRL-V: the next key is inserted literally. */
  private cmdlinePendingLiteral = false;
  /** CTRL-R: the next key names a register to insert. */
  private cmdlinePendingRegister = false;

  // ---- Registers ----
  private registers = new Map<string, VimRegister>();

  // ---- Undo / redo ----
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];

  // ---- Dot-repeat ----
  private lastChange: string | null = null;
  private recordingChange = false;
  private recordedKeys: string[] = [];

  // ---- Search ----
  private lastSearch: { pattern: string; forward: boolean } | null = null;
  /**
   * True once ':noh[lsearch]' has been run for the CURRENT search pattern.
   *
   * This is the one-shot half of Vim's hlsearch behaviour, and it is kept
   * apart from the 'hlsearch' option on purpose:
   *
   *   - the OPTION says whether matches are painted at all;
   *   - this flag says the user asked for the paint to stop UNTIL THE NEXT
   *     SEARCH, without changing the option.
   *
   * Vim behaves exactly that way - ':noh' clears the current highlight and the
   * next '/' re-enables it - which is why every search path (doSearch,
   * searchKeyword, repeatSearch) clears this flag again.
   */
  private searchHighlightOff = false;
  /**
   * One-shot: the LAST search command LANDED on a match, so the host may centre
   * the screen on it.
   *
   * Set by searchFrom() and read once through consumeSearchJump(). It is a flag
   * rather than a callback because every search path - `/`, `?`, `n`, `N`, `*`,
   * `#` - runs through searchFrom(), so one assignment here covers them all and
   * the host needs a single hook. A FAILED search leaves it clear, so 'pattern
   * not found' does not move the view.
   */
  private searchJumped = false;
  /**
   * The compiled regexp of {@link lastSearch}, memoised.
   *
   * getSearchMatches() walks every match on a line and the pane asks it once
   * per VISIBLE line on every repaint, so compiling the pattern each time would
   * re-run the whole vim-to-JS translation per row. The key carries the pattern
   * AND the options that change what it matches (ignorecase / smartcase) plus
   * the previous substitute text, which '~' expands, so a ':set ignorecase'
   * invalidates the entry instead of leaving a stale pattern behind.
   */
  private searchRegexCache: {
    key: string;
    source: string;
    flags: string;
  } | null = null;
  /**
   * Last `:substitute`: its pattern, its replacement and its flags.
   *
   * Kept apart from lastSearch because Vim remembers the two separately
   * (|last-pattern|): an empty pattern in `:s` means "the previous substitute
   * pattern", while an empty pattern in `/` means "the previous search".
   */
  private lastSubstitute: { pattern: string; replacement: string; flags: string } | null = null;
  /** The replacement string `~` stands for (|s~|). */
  private lastSubstituteText = '';
  /** Last status message, for the host to show ("3 matches on 2 lines"). */
  private lastMessage = '';
  /** Marks set with `m{a-z}`, used by the range grammar (|:'x|). */
  private marks = new Map<string, number>();
  /**
   * Column of every mark, parallel to {@link marks} (which keeps the LINE for
   * the range grammar). `m{a-z}` records both so `` `a `` can return to the
   * exact position while `'a` only needs the line.
   */
  private markCols = new Map<string, number>();
  /**
   * State of a `:s///c` run that is waiting for answers.
   *
   * Confirm mode cannot finish inside one command: Vim asks after every match
   * and consumes y/n/a/q/l/<Esc> as they arrive, so the run is parked here
   * between keystrokes and feedOneKey routes the answer to it (see
   * handleConfirmKey). `line` and `from` are where the next search resumes, so
   * a replacement that split a line does not desynchronise the walk.
   */
  private confirm: {
    pattern: string;
    replacement: string;
    flags: string;
    globalReplace: boolean;
    endLine: number;
    line: number;
    from: number;
    /** Matches applied so far, for the closing report. */
    done: number;
    /** "last": apply everything up to the end, then stop asking. */
    applyRest: boolean;
  } | null = null;
  /** Number of matches the current confirm prompt is sitting on. */
  private confirmPrompt = '';

  // ---- Visual ----
  private visualStart: Cursor | null = null;

  // ---- Char search ----
  private lastCharSearch: { ch: string; forward: boolean; till: boolean } | null = null;

  // ---- Options ----
  private options: Record<string, string | number | boolean> = {
    shiftwidth: 8, tabstop: 8, expandtab: false,
    autoindent: false, number: false, ignorecase: false,
    smartcase: false, wrapscan: true, tildeop: false,
    // 'hlsearch' paints EVERY match of the current search pattern, the way
    // Vim does. It is ON by default here (Vim's own default), and the flag
    // lives in the options table so ':set nohlsearch' / ':set hlsearch' work
    // through the ordinary :set parser and a vimrc can set it like any other
    // option. The one-shot ':noh[lsearch]' switch is NOT this option - see
    // searchHighlightOff - so a plain ':noh' clears the paint without
    // permanently turning the feature off.
    hlsearch: true,
    // 'lines' is the WINDOW HEIGHT. CTRL-F / CTRL-B page by it and CTRL-D /
    // CTRL-U take half of it (see scrollSize()), the same numbers Vim uses on
    // a 20-line terminal.
    lines: 20,
    // 'history' caps the ':' and search history tables (|cmdline-history|).
    // Only the number of remembered lines is modelled; the tables themselves
    // live on the instance because they are runtime state, not options.
    history: 50,
    // 'scroll' is deliberately NOT seeded: when it is unset scrollSize() falls
    // back to half the window, and a count on CTRL-D / CTRL-U writes it so the
    // following presses keep that distance - exactly Vim's behaviour. It can
    // also be set from a vimrc or with ':set scroll=N'.
  };

  // ---- Mappings (best-effort, stored, single-line) ----
  private mappings = new Map<string, string>();

  // ---- Environment ----
  private fs: VimFs | null;
  private env: Record<string, string | undefined>;
  private platform: string;
  private onChange?: (view: VimView) => void;

  constructor(opts: VimViewOptions = {}) {
    this.fs = opts.fs ?? defaultFs();
    this.env = opts.env ?? defaultEnv();
    this.platform = opts.platform ?? defaultPlatform();
    this.onChange = opts.onChange;
    this.initRegisters();
    if (opts.initialText != null) this.setText(opts.initialText);
    if (opts.vimrcText != null) this.applyVimrc(opts.vimrcText);
    else if (!opts.noVimrc) this.loadVimrc();
  }

  // ======================================================================
  // Public API
  // ======================================================================

  public getLines(): string[] { return this.lines.slice(); }
  public getText(): string { return this.lines.join('\n'); }

  public setText(text: string): void {
    this.lines = text.split(/\r?\n/);
    if (this.lines.length === 0) this.lines = [''];
    this.cursor = { line: 0, col: 0 };
    this.undoStack = [];
    this.redoStack = [];
    this.changed();
  }

  public getCursor(): Cursor { return { ...this.cursor }; }

  /**
   * True ONCE after a search command landed on a match, then false.
   *
   * A search is the one motion whose target is not where the reader is looking,
   * so the host centres the screen on it. The flag is SET by searchFrom() and
   * CONSUMED here - reading it clears it - which makes the question "did the
   * last key search, and where did it land" answerable without the pane having
   * to remember what the user pressed.
   */
  public consumeSearchJump(): boolean {
    if (!this.searchJumped) {
      return false;
    }
    this.searchJumped = false;
    return true;
  }

  /**
   * Move the cursor to a buffer position, without touching the MODE.
   *
   * The mouse needs this: a click in src/vimTextPane.ts resolves a pointer
   * position to a line and column, and the cursor has to land there while
   * staying in whatever mode the user was in (clicking in insert mode must not
   * drop back to normal, which is why the pane does not simply feed `h` / `j`
   * a number of times - those would also move the SCROLL position and would be
   * interpreted as commands in normal mode).
   *
   * Both parts are CLAMPED, because the caller computes them from pixel
   * arithmetic and can overshoot by a row past the end of the buffer or a
   * column past the end of a line. Note the asymmetry callers have to respect:
   * in normal mode a cursor may not sit past the last character (Vim keeps it
   * on a real character), while insert mode allows one position past the end.
   * That rule belongs to the CALLER's mode handling, not here - this method
   * only guarantees the result is inside the buffer.
   */
  public setCursor(cursor: Cursor): void {
    const line = Math.max(0, Math.min(Math.floor(cursor.line), this.lines.length - 1));
    const text = this.lines[line] ?? '';
    const col = Math.max(0, Math.min(Math.floor(cursor.col), text.length));
    if (this.cursor.line === line && this.cursor.col === col) return;
    this.cursor = { line, col };
    // The cursor moving is not a buffer CHANGE, so the undo stack and the
    // modified flag are deliberately untouched; the host repaints on its own.
    this.changed();
  }
  public getMode(): VimMode { return this.mode; }
  public getCmdline(): string { return this.cmdline; }
  public getCmdlineType(): ':' | '/' | '?' { return this.cmdlineType; }
  /**
   * Caret position inside the command line, 0..getCmdline().length.
   *
   * The line is editable in the middle now (|cmdline-editing| allows the
   * cursor keys, <Del> and CTRL-W), so the host needs this to draw the caret
   * where the next character will be inserted instead of assuming the end.
   */
  public getCmdlineCursor(): number { return this.cmdlineCursor; }

  public getOption(name: string): string | number | boolean | undefined {
    return this.options[name];
  }

  public setOption(name: string, value: string | number | boolean): void {
    this.options[name] = this.coerceOption(name, value);
    // Turning 'hlsearch' back ON also revives the paint of the search that is
    // already in effect, the way Vim does: the highlight is hidden by ':noh'
    // until the option is set again, and a re-set is exactly that.
    if (name === 'hlsearch' && this.options['hlsearch'] === true) {
      this.searchHighlightOff = false;
    }
    this.changed();
  }

  /**
   * Every match of the current search pattern on ONE line, for `hlsearch`.
   *
   * Returns [] when there is nothing to paint: no previous search, the
   * 'hlsearch' option is off, ':noh[lsearch]' has been run since the last
   * search, or the pattern cannot be compiled. The last case matters - a bad
   * pattern leaves lastSearch set (Vim remembers it too) and every repaint
   * would otherwise throw inside the tokenizer instead of drawing the file.
   *
   * Matches are the ones the SEARCH ITSELF would find: the same translated
   * regexp, the same 'ignorecase' / 'smartcase' handling and the same
   * '~' substitution, so what is painted is what `n` walks. Zero-length
   * matches are skipped exactly as findMatchAt() skips them, which is also
   * what stops a pattern like `a*` from emitting a highlight at every column.
   *
   * OUT OF RANGE lines answer [] rather than throwing: the pane reads this per
   * visible row and a repaint can race a buffer that just shrank.
   */
  public getSearchMatches(line: number): SearchMatch[] {
    if (this.options['hlsearch'] === false) return [];
    if (this.searchHighlightOff) return [];
    const last = this.lastSearch;
    if (!last) return [];
    const text = this.lines[line];
    if (text == null || text.length === 0) return [];

    const ignorecase = this.options['ignorecase'] === true;
    const smartcase = this.options['smartcase'] === true;
    // The cache key names everything that changes the TRANSLATED pattern, so a
    // ':set ignorecase' or a new ':s' replacement ('~') produces a new entry
    // instead of painting the previous interpretation of the same string.
    const key = last.pattern + '\u0000' + (ignorecase ? 'i' : '-') + (smartcase ? 's' : '-')
      + '\u0000' + this.lastSubstituteText;
    if (!this.searchRegexCache || this.searchRegexCache.key !== key) {
      const compiled = compileVimRegExp(last.pattern, {
        ignorecase,
        smartcase,
        previousSubstitute: this.lastSubstituteText
      });
      if (!compiled) {
        // A pattern that does not compile is remembered as 'no pattern' so the
        // failure is not recomputed on every line of every repaint.
        this.searchRegexCache = { key, source: '', flags: '' };
        return [];
      }
      this.searchRegexCache = {
        key,
        source: compiled.source,
        flags: compiled.flags.indexOf('g') >= 0 ? compiled.flags : compiled.flags + 'g'
      };
    }
    if (this.searchRegexCache.source.length === 0) return [];

    const out: SearchMatch[] = [];
    let re: RegExp;
    try {
      re = new RegExp(this.searchRegexCache.source, this.searchRegexCache.flags);
    } catch {
      return [];
    }
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        // Zero-width match: step over it, the same way findMatchAt() does, or
        // the loop would never advance.
        re.lastIndex += 1;
        continue;
      }
      out.push({ start: m.index, end: m.index + m[0].length });
    }
    return out;
  }

  public getRegisters(): Map<string, VimRegister> {
    return new Map(this.registers);
  }

  public hasPendingInput(): boolean {
    return this.awaitingRegister || this.pendingRegister !== null
      || this.pendingOperator !== null || this.pendingPrefix !== null
      || this.pendingCharSearch !== null || this.pendingMark !== null
      || this.pendingTextObject !== null
      || this.mode === 'cmdline';
  }

  /** Feed a sequence of raw keys into the engine.  Supports <Esc>/<CR>/<C-x>/etc. */
  public feedKeys(keys: string): void {
    let i = 0;
    while (i < keys.length) {
      const pair = this.readKeyToken(keys, i);
      i = pair[1];
      this.feedOneKey(pair[0]);
    }
  }

  // ======================================================================
  // Key tokenization
  // ======================================================================

  private readKeyToken(keys: string, i: number): [string, number] {
    if (keys[i] === '<') {
      const end = keys.indexOf('>', i);
      if (end > i) {
        const name = keys.slice(i + 1, end);
        const mapped = this.normalizeKey(name);
        if (mapped !== null) return [mapped, end + 1];
      }
    }
    return [keys[i], i + 1];
  }

  /**
   * The plain token for one BARE `<...>` name - the name with its modifier
   * prefixes already stripped - or null when the name is unknown.
   */
  private baseKeyToken(lower: string): string | null {
    switch (lower) {
      case 'esc': return '\x1b';
      case 'cr': case 'enter': case 'return': return '\r';
      case 'tab': return '\t';
      case 'bs': case 'backspace': return '\x08';
      case 'del': case 'delete': return '\x7f';
      case 'space': return ' ';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'bar': return '|';
      case 'leader': return '\\';
      // Cursor keys keep their identity. Folding them into h/j/k/l/0/$ would
      // lose the distinction the command line needs (there <Left> moves the
      // caret and <Up> walks the history), and it would break a vimrc mapping
      // such as `noremap <Down> gj`.
      case 'up': return '<Up>';
      case 'down': return '<Down>';
      case 'left': return '<Left>';
      case 'right': return '<Right>';
      case 'home': return '<Home>';
      case 'end': return '<End>';
      default:
        // One bare printable character stands for itself, so `<lt>`-style
        // names and every single letter stay usable in a mapping.
        if (lower.length === 1) {
          return lower;
        }
        return null;
    }
  }

  /**
   * Resolve one `<...>` name to the token the engine consumes, honouring the
   * |key-notation| modifier prefixes `C-`, `S-` and `A-`/`M-` in any order and
   * any combination (`<C-S-x>`, `<S-C-x>`, `<C-S-Left>`, ...). Returns null for
   * a name the engine cannot represent, so the caller keeps the raw text.
   */
  private normalizeKey(name: string): string | null {
    const parts = this.splitModifiers(name);
    if (!parts) {
      return null;
    }
    // Alt chords are not delivered by the host (src/vimTextPane.ts drops a
    // plain Alt press) and the engine has no table for them, so a mapping
    // written as <A-x> stays inert instead of firing on the bare 'x'.
    if (parts.alt) {
      return null;
    }
    const base = this.baseKeyToken(parts.rest);
    if (base === null) {
      return null;
    }
    if (parts.ctrl) {
      // Ctrl folds the case: <C-S-x> IS <C-x>, exactly as Vim reads them.
      return this.controlByte(base);
    }
    if (parts.shift) {
      return this.shiftToken(base);
    }
    return base;
  }

  /**
   * Split the modifier prefixes off one `<...>` name. Returns null when a
   * prefix is not one Vim defines, or when nothing is left to modify.
   */
  private splitModifiers(
    name: string
  ): { ctrl: boolean; shift: boolean; alt: boolean; rest: string } | null {
    let rest = name;
    let ctrl = false;
    let shift = false;
    let alt = false;
    while (rest.length >= 2 && rest.charAt(1) === '-') {
      const prefix = rest.charAt(0).toLowerCase();
      if (prefix === 'c') {
        ctrl = true;
      } else if (prefix === 's') {
        shift = true;
      } else if (prefix === 'a' || prefix === 'm') {
        alt = true;
      } else {
        // 't-' (terminal) and the other exotic prefixes are not supported.
        return null;
      }
      rest = rest.slice(2);
    }
    if (rest.length === 0) {
      return null;
    }
    return { ctrl: ctrl, shift: shift, alt: alt, rest: rest.toLowerCase() };
  }

  /** The byte a Ctrl chord produces, or null when `base` has no Ctrl form. */
  private controlByte(base: string): string | null {
    if (base.length === 1) {
      const c = base.toLowerCase();
      if (c >= 'a' && c <= 'z') {
        return String.fromCharCode(c.charCodeAt(0) - 96);
      }
      // Vim's own control characters that are typed with a Ctrl chord.
      switch (base) {
        case '[': return '\x1b';
        case '\\': return '\x1c';
        case ']': return '\x1d';
        case '^': return '\x1e';
        case '_': return '\x1f';
        case '?': return '\x7f';
        default: break;
      }
    }
    return null;
  }

  /**
   * The token a special key produces while Shift is held. A letter keeps Vim's
   * rule - <S-a> IS 'A' - so only the named keys need a token of their own.
   */
  private shiftToken(base: string): string | null {
    if (base.length === 1) {
      return base.toUpperCase();
    }
    if (base.charAt(0) === '<' && base.charAt(base.length - 1) === '>') {
      return '<S-' + base.slice(1, -1) + '>';
    }
    return null;
  }

  /**
   * The unshifted twin of a `<S-...>` token, or null when `ch` is not one. Used
   * as the fallback for a shifted key that has no mapping of its own.
   */
  private unshiftToken(ch: string): string | null {
    if (!ch.startsWith('<S-') || !ch.endsWith('>')) {
      return null;
    }
    return '<' + ch.slice(3, -1) + '>';
  }

  private feedOneKey(ch: string): void {
    // A `:s///c` run in progress owns the keyboard: y/n/a/q/l/<Esc> answer its
    // prompt and nothing else may see them (|:s_c|). This comes before the
    // mapping lookup so a vimrc cannot hijack the answer.
    if (this.confirm) {
      this.handleConfirmKey(ch);
      return;
    }

    if (
      this.mode === 'normal'
      && !this.hasPendingInput()
      && this.mapDepth < 20
      && this.mappings.has(ch)
    ) {
      const rhs = this.mappings.get(ch) as string;
      this.mapDepth += 1;
      try {
        this.feedKeys(rhs);
      } finally {
        this.mapDepth -= 1;
      }
      return;
    }
    if (this.mode === 'insert' || this.mode === 'replace') this.handleInsertKey(ch);
    else if (this.mode === 'cmdline') this.handleCmdlineKey(ch);
    else if (this.mode === 'visual' || this.mode === 'visual-line') this.handleVisualKey(ch);
    else this.handleNormalKey(ch);
  }

  // ======================================================================
  // State helpers
  // ======================================================================

  private changed(): void { this.onChange?.(this); }
  private lastLine(): number { return this.lines.length - 1; }
  private lineLen(line: number): number { return this.lines[line]?.length ?? 0; }

  private firstNonBlank(line: number): number {
    const s = this.lines[line] || '';
    let i = 0;
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    return i;
  }

  private setCursorNormal(line: number, col: number): void {
    line = Math.max(0, Math.min(line, this.lastLine()));
    this.cursor.line = line;
    const len = this.lineLen(line);
    if (len === 0) this.cursor.col = 0;
    else this.cursor.col = Math.max(0, Math.min(col, len - 1));
  }

  private setCursorInsert(line: number, col: number): void {
    line = Math.max(0, Math.min(line, this.lastLine()));
    this.cursor.line = line;
    const len = this.lineLen(line);
    this.cursor.col = Math.max(0, Math.min(col, len));
  }

  private initRegisters(): void {
    const set = (k: string) => this.registers.set(k, { text: '', linewise: false });
    ['"', '0', '-', '_', '+', '*'].forEach(set);
    for (let i = 1; i <= 9; i++) set(String(i));
    for (let c = 97; c <= 122; c++) set(String.fromCharCode(c));
    for (let c = 65; c <= 90; c++) set(String.fromCharCode(c));
  }

  private coerceOption(name: string, value: string | number | boolean): string | number | boolean {
    if (typeof value !== 'string') return value;
    if (value === '') { const cur = this.options[name]; return cur; }
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (/^-?\d+$/.test(value)) return parseInt(value, 10);
    return value;
  }

  // ======================================================================
  // Character classes and word helpers
  // ======================================================================

  private isBlankChar(ch: string | undefined): boolean {
    return ch === undefined || ch === '' || ch === ' ' || ch === '\t';
  }

  /** 0 = blank, 1 = keyword/word char, 2 = other punctuation. `big` => WORD rules. */
  private classOf(ch: string | undefined, big: boolean): 0 | 1 | 2 {
    if (this.isBlankChar(ch)) return 0;
    if (big) return 1;
    const c = ch as string;
    if (/[A-Za-z0-9_]/.test(c)) return 1;
    if (c.charCodeAt(0) > 127) return 1;
    return 2;
  }

  private nextWordStart(line: number, col: number, big: boolean): { line: number; col: number } | null {
    let l = line;
    let c = col;
    const s = this.lines[l] ?? '';
    if (s.length === 0) {
      if (l >= this.lastLine()) return null;
      return { line: l + 1, col: 0 };
    }
    const cur = this.classOf(s[c], big);
    if (cur !== 0) {
      while (c < s.length && this.classOf(s[c], big) === cur) c++;
    }
    while (c < s.length && this.classOf(s[c], big) === 0) c++;
    if (c < s.length) return { line: l, col: c };
    if (l >= this.lastLine()) return null;
    l += 1;
    const ns = this.lines[l];
    if (ns.length === 0) return { line: l, col: 0 };
    let k = 0;
    while (k < ns.length && this.classOf(ns[k], big) === 0) k++;
    return { line: l, col: k };
  }

  private prevWordStart(line: number, col: number, big: boolean): { line: number; col: number } | null {
    let l = line;
    let c = col;
    if (c === 0) {
      if (l === 0) return null;
      l -= 1;
      const ps = this.lines[l];
      if (ps.length === 0) return { line: l, col: 0 };
      c = ps.length - 1;
      while (c > 0 && this.classOf(ps[c], big) === 0) c--;
      const cur = this.classOf(ps[c], big);
      while (c > 0 && this.classOf(ps[c - 1], big) === cur) c--;
      return { line: l, col: c };
    }
    const s = this.lines[l];
    c -= 1;
    const cls0 = this.classOf(s[c], big);
    if (cls0 === 0) {
      while (c > 0 && this.classOf(s[c], big) === 0) c--;
      const cur = this.classOf(s[c], big);
      while (c > 0 && this.classOf(s[c - 1], big) === cur) c--;
      return { line: l, col: c };
    }
    while (c > 0 && this.classOf(s[c - 1], big) === cls0) c--;
    return { line: l, col: c };
  }

  private moveWordForward(count: number, big: boolean): MotionResult | null {
    let pos: { line: number; col: number } | null = { line: this.cursor.line, col: this.cursor.col };
    for (let i = 0; i < Math.max(1, count); i++) {
      pos = this.nextWordStart(pos.line, pos.col, big);
      if (!pos) return null;
    }
    return { line: pos.line, col: pos.col, kind: 'charwise', inclusive: false, jumped: true };
  }

  private moveWordBackward(count: number, big: boolean): MotionResult | null {
    let pos: { line: number; col: number } | null = { line: this.cursor.line, col: this.cursor.col };
    for (let i = 0; i < Math.max(1, count); i++) {
      pos = this.prevWordStart(pos.line, pos.col, big);
      if (!pos) return null;
    }
    return { line: pos.line, col: pos.col, kind: 'charwise', inclusive: false, jumped: true };
  }

  /** `e` / `E`: forward to the end of the [count]th word (inclusive). */
  private moveWordEnd(count: number, big: boolean): MotionResult | null {
    let l = this.cursor.line;
    let c = this.cursor.col;
    for (let n = 0; n < Math.max(1, count); n++) {
      let guard = 0;
      let found = false;
      while (!found) {
        if (++guard > 100000) return null;
        const s = this.lines[l];
        if (s.length === 0) {
          if (l >= this.lastLine()) return null;
          l += 1; c = 0; continue;
        }
        if (c + 1 < s.length) {
          c += 1;
        } else {
          if (l >= this.lastLine()) return null;
          l += 1; c = 0;
          const ns = this.lines[l];
          if (ns.length === 0) continue;
          while (c < ns.length && this.classOf(ns[c], big) === 0) c += 1;
          if (c >= ns.length) continue;
        }
        const curCls = this.classOf(this.lines[l][c], big);
        if (curCls === 0) continue;
        const nextCls = c + 1 < this.lines[l].length ? this.classOf(this.lines[l][c + 1], big) : 0;
        if (nextCls !== curCls) found = true;
      }
    }
    return { line: l, col: c, kind: 'charwise', inclusive: true, jumped: true };
  }

  /** `ge` / `gE`: backward to the end of the [count]th word (inclusive). */
  private moveWordEndBackward(count: number, big: boolean): MotionResult | null {
    let l = this.cursor.line;
    let c = this.cursor.col;
    for (let n = 0; n < Math.max(1, count); n++) {
      let guard = 0;
      let found = false;
      while (!found) {
        if (++guard > 100000) return null;
        if (c > 0) {
          c -= 1;
        } else {
          if (l === 0) return null;
          l -= 1;
          c = Math.max(0, this.lineLen(l) - 1);
        }
        const s = this.lines[l];
        if (s.length === 0) continue;
        const curCls = this.classOf(s[c], big);
        if (curCls === 0) continue;
        const prevCls = c > 0 ? this.classOf(s[c - 1], big) : 0;
        if (prevCls !== curCls) found = true;
      }
    }
    return { line: l, col: c, kind: 'charwise', inclusive: true, jumped: true };
  }

  // ======================================================================
  // Left-right / up-down / line motions
  // ======================================================================

  private moveHoriz(delta: number): MotionResult {
    const len = this.lineLen(this.cursor.line);
    const maxCol = len > 0 ? len - 1 : 0;
    const col = Math.max(0, Math.min(maxCol, this.cursor.col + delta));
    return { line: this.cursor.line, col, kind: 'charwise', inclusive: false, jumped: col !== this.cursor.col };
  }

  private moveVert(delta: number): MotionResult {
    const target = Math.max(0, Math.min(this.lastLine(), this.cursor.line + delta));
    const len = this.lineLen(target);
    const col = len === 0 ? 0 : Math.min(this.cursor.col, len - 1);
    return { line: target, col, kind: 'linewise', inclusive: true, jumped: target !== this.cursor.line };
  }

  private moveVertCharwise(delta: number): MotionResult {
    const target = Math.max(0, Math.min(this.lastLine(), this.cursor.line + delta));
    const len = this.lineLen(target);
    const col = len === 0 ? 0 : Math.min(this.cursor.col, len - 1);
    return { line: target, col, kind: 'charwise', inclusive: false, jumped: target !== this.cursor.line };
  }

  private moveEndOfLine(count: number): MotionResult {
    const n = Math.max(1, count);
    const target = Math.min(this.lastLine(), this.cursor.line + n - 1);
    const len = this.lineLen(target);
    return { line: target, col: Math.max(0, len - 1), kind: 'charwise', inclusive: true, jumped: true };
  }

  private moveGotoLast(count: number): MotionResult {
    const target = count > 0 ? Math.min(this.lastLine(), count - 1) : this.lastLine();
    const len = this.lineLen(target);
    const col = Math.min(this.firstNonBlank(target), Math.max(0, len - 1));
    return { line: target, col, kind: 'linewise', inclusive: true, jumped: true };
  }

  private moveGotoFirst(count: number): MotionResult {
    const target = count > 0 ? Math.min(this.lastLine(), count - 1) : 0;
    const len = this.lineLen(target);
    const col = Math.min(this.firstNonBlank(target), Math.max(0, len - 1));
    return { line: target, col, kind: 'linewise', inclusive: true, jumped: true };
  }

  /** `+`, `-`, `_`: N lines away, on the first non-blank (linewise). */
  private moveFirstNonBlankLine(delta: number): MotionResult {
    const target = Math.max(0, Math.min(this.lastLine(), this.cursor.line + delta));
    const len = this.lineLen(target);
    const col = Math.min(this.firstNonBlank(target), Math.max(0, len - 1));
    return { line: target, col, kind: 'linewise', inclusive: true, jumped: true };
  }

  /** `g_`: last non-blank of the line, [count]-1 lines downward (inclusive). */
  private moveLastNonBlank(count: number): MotionResult {
    const n = Math.max(1, count);
    const target = Math.min(this.lastLine(), this.cursor.line + n - 1);
    const s = this.lines[target];
    let c = s.length - 1;
    while (c > 0 && (s[c] === ' ' || s[c] === '\t')) c--;
    return { line: target, col: Math.max(0, c), kind: 'charwise', inclusive: true, jumped: true };
  }

  private movePage(count: number, down: boolean): MotionResult {
    const page = this.windowHeight();
    const delta = page * Math.max(1, count) * (down ? 1 : -1);
    return this.moveVert(delta);
  }

  /** Window height in lines ('lines' option, default 20 like a classic terminal). */
  private windowHeight(): number {
    const n = this.options.lines;
    return typeof n === 'number' && n > 0 ? Math.floor(n) : 20;
  }

  /**
   * Distance for CTRL-D / CTRL-U.
   *
   * Mirrors Vim's precedence: a [count] first SETS the 'scroll' option to that
   * value (so following presses keep it), otherwise the option's own value is
   * used, and when 'scroll' is unset the distance is half a screen - which is
   * why the option is not seeded in the defaults above.
   */
  private scrollSize(count: number): number {
    if (count > 0) {
      this.options.scroll = count;
      return count;
    }
    const opt = this.options.scroll;
    if (typeof opt === 'number' && opt > 0) return Math.floor(opt);
    return Math.max(1, Math.floor(this.windowHeight() / 2));
  }

  /**
   * Shift the current line right (delta > 0) or left (delta < 0) by
   * 'shiftwidth', the way insert-mode CTRL-T / CTRL-D do.
   *
   * Indentation is added as spaces when 'expandtab' is on and as a single tab
   * otherwise, and removal drops a leading tab before falling back to spaces -
   * matching what the same options do for '>>' and '<<'.
   */
  private shiftCurrentLine(delta: number): void {
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    const swRaw = this.options.shiftwidth;
    const sw = typeof swRaw === 'number' && swRaw > 0 ? Math.floor(swRaw) : 8;

    if (delta > 0) {
      const pad = this.options.expandtab === true ? ' '.repeat(sw) : '\t';
      this.lines[line] = pad + s;
      this.setCursorInsert(line, this.cursor.col + pad.length);
    } else {
      let removed = 0;
      if (s.startsWith('\t')) {
        removed = 1;
      } else {
        while (removed < sw && s[removed] === ' ') removed++;
      }
      if (removed > 0) {
        this.lines[line] = s.slice(removed);
        this.setCursorInsert(line, Math.max(0, this.cursor.col - removed));
      }
    }
    this.bufferModified = true;
    this.changed();
  }

  /**
   * Insert-mode CTRL-E / CTRL-Y: copy the character directly BELOW (down) or
   * ABOVE the cursor into the buffer. Does nothing at the buffer's edge, which
   * is what Vim does when there is no such line.
   */
  private copyAdjacentChar(down: boolean): void {
    const from = down ? this.cursor.line + 1 : this.cursor.line - 1;
    if (from < 0 || from > this.lastLine()) return;
    const src = this.lines[from] ?? '';
    if (src.length === 0) return;
    const ch = src.charAt(Math.min(this.cursor.col, src.length - 1));
    if (!ch) return;
    this.insertChar(ch);
    this.recordTypedKey(ch);
  }

  // ======================================================================
  // Character search: f F t T ; ,
  // ======================================================================

  private moveFindChar(ch: string, count: number, forward: boolean, till: boolean): MotionResult | null {
    const s = this.lines[this.cursor.line];
    let c = this.cursor.col;
    let remaining = Math.max(1, count);
    if (forward) {
      while (remaining > 0) {
        let found = -1;
        for (let i = c + 1; i < s.length; i++) {
          if (s[i] === ch) { found = i; break; }
        }
        if (found < 0) return null;
        c = found;
        remaining--;
      }
      if (till) c = Math.max(this.cursor.col, c - 1);
      return { line: this.cursor.line, col: c, kind: 'charwise', inclusive: true, jumped: true };
    }
    while (remaining > 0) {
      let found = -1;
      for (let i = c - 1; i >= 0; i--) {
        if (s[i] === ch) { found = i; break; }
      }
      if (found < 0) return null;
      c = found;
      remaining--;
    }
    if (till) c = Math.min(Math.max(0, s.length - 1), c + 1);
    return { line: this.cursor.line, col: c, kind: 'charwise', inclusive: false, jumped: true };
  }

  private repeatCharSearch(count: number, reverse: boolean): MotionResult | null {
    const last = this.lastCharSearch;
    if (!last) return null;
    const forward = reverse ? !last.forward : last.forward;
    return this.moveFindChar(last.ch, count, forward, last.till);
  }

  // ======================================================================
  // Paragraph / sentence / bracket motions
  // ======================================================================

  private moveParagraphForward(count: number): MotionResult | null {
    let l = this.cursor.line;
    for (let n = 0; n < Math.max(1, count); n++) {
      if (l >= this.lastLine()) return null;
      l += 1;
      while (l < this.lastLine() && this.lines[l].length !== 0) l += 1;
      if (this.lines[l].length !== 0) {
        // reached last line without finding a blank line
        if (l >= this.lastLine()) return null;
      }
    }
    return { line: l, col: 0, kind: 'charwise', inclusive: false, jumped: true };
  }

  private moveParagraphBackward(count: number): MotionResult | null {
    let l = this.cursor.line;
    for (let n = 0; n < Math.max(1, count); n++) {
      if (l <= 0) return null;
      l -= 1;
      while (l > 0 && this.lines[l].length !== 0) l -= 1;
    }
    return { line: l, col: 0, kind: 'charwise', inclusive: false, jumped: true };
  }

  private moveSentenceForward(count: number): MotionResult | null {
    let l = this.cursor.line;
    let c = this.cursor.col;
    for (let n = 0; n < Math.max(1, count); n++) {
      let moved = false;
      let guard = 0;
      while (!moved && l <= this.lastLine()) {
        if (++guard > 100000) return null;
        const s = this.lines[l];
        let i = l === this.cursor.line && n === 0 ? c + 1 : 0;
        while (i < s.length) {
          const ch = s[i];
          if (ch === '.' || ch === '!' || ch === '?') {
            let j = i + 1;
            while (j < s.length && ')]}\'\"'.indexOf(s[j]) >= 0) j += 1;
            const rest = s.slice(j);
            if (rest.length === 0 || /^[ \t]/.test(rest)) {
              let nl = l + 1;
              while (nl <= this.lastLine() && this.lines[nl].length === 0) nl += 1;
              if (nl > this.lastLine()) {
                l = this.lastLine();
                c = Math.max(0, this.lineLen(l) - 1);
              } else {
                l = nl;
                const t = this.lines[nl];
                let k = 0;
                while (k < t.length && (t[k] === ' ' || t[k] === '\t')) k += 1;
                c = k;
              }
              moved = true;
              break;
            }
            i = j;
            continue;
          }
          i += 1;
        }
        if (moved) break;
        if (l >= this.lastLine()) return null;
        l += 1;
        c = 0;
        if (this.lines[l].length === 0) {
          while (l <= this.lastLine() && this.lines[l].length === 0) l += 1;
          if (l > this.lastLine()) return null;
        }
      }
    }
    return { line: l, col: c, kind: 'charwise', inclusive: false, jumped: true };
  }

  private moveSentenceBackward(count: number): MotionResult | null {
    let l = this.cursor.line;
    let c = this.cursor.col;
    for (let n = 0; n < Math.max(1, count); n++) {
      let found = false;
      let guard = 0;
      while (!found) {
        if (++guard > 100000) return null;
        if (c > 0) c -= 1;
        else {
          if (l === 0) return null;
          l -= 1;
          c = Math.max(0, this.lineLen(l) - 1);
        }
        const s = this.lines[l];
        const ch = s[c];
        if (ch === '.' || ch === '!' || ch === '?') {
          let j = c + 1;
          while (j < s.length && ')]}\'\"'.indexOf(s[j]) >= 0) j += 1;
          const rest = s.slice(j);
          if (rest.length === 0 || /^[ \t]/.test(rest)) {
            let k = c;
            while (k > 0 && (s[k - 1] === ' ' || s[k - 1] === '\t')) k -= 1;
            c = k;
            found = true;
          }
        }
      }
    }
    return { line: l, col: c, kind: 'charwise', inclusive: false, jumped: true };
  }

  private matchBracket(): MotionResult | null {
    const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}', ')': '(', ']': '[', '}': '{' };
    const s = this.lines[this.cursor.line] ?? '';
    let c = this.cursor.col;
    while (c < s.length && !pairs[s[c]]) c += 1;
    if (c >= s.length) return null;
    const ch = s[c];
    const other = pairs[ch];
    const forward = ch === '(' || ch === '[' || ch === '{';
    const positions: { line: number; col: number; ch: string }[] = [];
    for (let l = 0; l <= this.lastLine(); l++) {
      const line = this.lines[l];
      for (let k = 0; k < line.length; k++) {
        if (pairs[line[k]]) positions.push({ line: l, col: k, ch: line[k] });
      }
    }
    let idx = -1;
    for (let i = 0; i < positions.length; i++) {
      if (positions[i].line === this.cursor.line && positions[i].col === c) { idx = i; break; }
    }
    if (idx < 0) return null;
    let depth = 0;
    if (forward) {
      for (let i = idx; i < positions.length; i++) {
        const p = positions[i];
        if (p.ch === ch) depth += 1;
        else if (p.ch === other) {
          depth -= 1;
          if (depth === 0) return { line: p.line, col: p.col, kind: 'charwise', inclusive: true, jumped: true };
        }
      }
    } else {
      for (let i = idx; i >= 0; i--) {
        const p = positions[i];
        if (p.ch === ch) depth += 1;
        else if (p.ch === other) {
          depth -= 1;
          if (depth === 0) return { line: p.line, col: p.col, kind: 'charwise', inclusive: true, jumped: true };
        }
      }
    }
    return null;
  }

  // ======================================================================
  // Text objects (|text-objects|)
  //
  // An object answers "which region does `iw` / `i(` / `at` cover?" and the
  // operator consumes the answer exactly as it would a motion. That is why a
  // text object is returned as a MotionResult with an EXPLICIT start: unlike a
  // motion it usually begins somewhere other than the cursor (`diw` with the
  // cursor mid-word starts at the beginning of the word, and `di(` starts just
  // after an opening parenthesis that may be several lines above).
  //
  // Every resolver returns null when the object does not exist - `di(` on a
  // line with no parentheses, an empty inner block `()`, a blank line for `il`.
  // Vim beeps in those cases; the caller cancels the pending operator instead,
  // which is the same refusal without the bell.
  // ======================================================================

  /** Next character position, crossing line boundaries. */
  private nextPos(line: number, col: number): { line: number; col: number } | null {
    if (col + 1 < this.lineLen(line)) return { line, col: col + 1 };
    if (line >= this.lastLine()) return null;
    return { line: line + 1, col: 0 };
  }

  /** Previous character position, crossing line boundaries. */
  private prevPos(line: number, col: number): { line: number; col: number } | null {
    if (col > 0) return { line, col: col - 1 };
    if (line <= 0) return null;
    return { line: line - 1, col: Math.max(0, this.lineLen(line - 1) - 1) };
  }

  /** Character at a position; an empty string beyond the end of a line. */
  private charAtPos(line: number, col: number): string {
    const s = this.lines[line];
    if (s === undefined || col < 0 || col >= s.length) return '';
    return s.charAt(col);
  }

  /** MotionResult covering [start, end], both ends inclusive. */
  private makeRegion(
    startLine: number, startCol: number, endLine: number, endCol: number
  ): MotionResult {
    return {
      line: endLine,
      col: endCol,
      kind: 'charwise',
      inclusive: true,
      jumped: true,
      startLine,
      startCol,
    };
  }

  /** MotionResult covering whole lines [startLine, endLine], linewise. */
  private makeLineRegion(startLine: number, endLine: number): MotionResult {
    return {
      line: endLine,
      col: Math.max(0, this.lineLen(endLine) - 1),
      kind: 'linewise',
      inclusive: true,
      jumped: true,
      startLine,
      startCol: 0,
    };
  }

  /**
   * Resolve a text object.
   *
   * `inner` is the `i` form (the contents, or just the white space); otherwise
   * the `a` form is wanted, which adds the surrounding white space or brackets
   * (|v_i| |v_a|). `ch` is the key that named the object.
   */
  private textObjectMotion(inner: boolean, ch: string, count: number): MotionResult | null {
    switch (ch) {
      case 'w': return this.wordObject(inner, false, count);
      case 'W': return this.wordObject(inner, true, count);
      case 's': return this.sentenceObject(inner, count);
      case 'p': return this.paragraphObject(inner, count);
      case 'l': return this.lineObject(inner);
      case 't': return this.tagObject(inner, count);
      case '(': case ')': case 'b': return this.blockObject(inner, '(', ')', count);
      case '[': case ']': return this.blockObject(inner, '[', ']', count);
      case '{': case '}': case 'B': return this.blockObject(inner, '{', '}', count);
      case '<': case '>': return this.blockObject(inner, '<', '>', count);
      case '"': case "'": case '`': return this.quoteObject(inner, ch);
      default: return null;
    }
  }

  /**
   * `iw` / `aw` / `iW` / `aW` (|iw| |aw| |iW| |aW|).
   *
   * A word is a run of keyword characters or a run of punctuation (|word|), a
   * WORD is a run of non-blanks (|WORD|). On white space the inner form is the
   * blank run itself and the `a` form takes the following word.
   */
  private wordObject(inner: boolean, big: boolean, count: number): MotionResult | null {
    const n = Math.max(1, count);
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    if (s.length === 0) return null;
    const clsAt = (c: number): 0 | 1 | 2 => this.classOf(s.charAt(c), big);

    let start = Math.min(this.cursor.col, s.length - 1);
    let end = start;
    const cls = clsAt(start);

    if (cls === 0) {
      while (start > 0 && clsAt(start - 1) === 0) start -= 1;
      while (end + 1 < s.length && clsAt(end + 1) === 0) end += 1;
      if (inner) return this.makeRegion(line, start, line, end);
      if (end + 1 < s.length) {
        end += 1;
        const wcls = clsAt(end);
        while (end + 1 < s.length && clsAt(end + 1) === wcls) end += 1;
      }
      return this.makeRegion(line, start, line, end);
    }

    while (start > 0 && clsAt(start - 1) === cls) start -= 1;
    while (end + 1 < s.length && clsAt(end + 1) === cls) end += 1;

    if (inner) {
      // [count] words: the blanks between them are counted too.
      for (let k = 1; k < n; k++) {
        let e = end;
        while (e + 1 < s.length && clsAt(e + 1) === 0) e += 1;
        if (e + 1 >= s.length) break;
        e += 1;
        const wcls = clsAt(e);
        while (e + 1 < s.length && clsAt(e + 1) === wcls) e += 1;
        end = e;
      }
      return this.makeRegion(line, start, line, end);
    }

    // `a word` takes the white space AFTER the word, or the white space BEFORE
    // it when there is none (|aw|).
    for (let k = 0; k < n; k++) {
      let e = end;
      while (e + 1 < s.length && clsAt(e + 1) === 0) e += 1;
      if (e > end) {
        end = e;
      } else {
        while (start > 0 && clsAt(start - 1) === 0) start -= 1;
        break;
      }
      let w = end;
      while (w + 1 < s.length && clsAt(w + 1) === 0) w += 1;
      if (w + 1 >= s.length) break;
      w += 1;
      const wcls = clsAt(w);
      while (w + 1 < s.length && clsAt(w + 1) === wcls) w += 1;
      end = w;
    }
    return this.makeRegion(line, start, line, end);
  }

  /** Does a sentence end at (line, col)? (|sentence|) */
  private isSentenceEnd(line: number, col: number): boolean {
    const s = this.lines[line] ?? '';
    const ch = s.charAt(col);
    if (ch !== '.' && ch !== '!' && ch !== '?') return false;
    let k = col + 1;
    while (k < s.length && ')]}\'"`'.indexOf(s.charAt(k)) >= 0) k += 1;
    if (k >= s.length) return true;
    return s.charAt(k) === ' ' || s.charAt(k) === '\t';
  }

  /** Position of the first sentence end at or after (line, col), or null. */
  private scanSentenceEnd(line: number, col: number): { line: number; col: number } | null {
    let l = line;
    let c = col;
    let guard = 0;
    let pad = false;
    while (l <= this.lastLine()) {
      if (++guard > 100000) return null;
      const s = this.lines[l] ?? '';
      if (s.length === 0) {
        // A blank line is a boundary in its own right.
        if (!pad) return { line: l, col: 0 };
        return { line: Math.max(0, l - 1), col: Math.max(0, this.lineLen(Math.max(0, l - 1)) - 1) };
      }
      while (c < s.length) {
        if (this.isSentenceEnd(l, c)) return { line: l, col: c };
        c += 1;
      }
      pad = true;
      l += 1;
      c = 0;
    }
    return { line: this.lastLine(), col: Math.max(0, this.lineLen(this.lastLine()) - 1) };
  }

  /** `is` / `as` (|is| |as|). */
  private sentenceObject(inner: boolean, count: number): MotionResult | null {
    const n = Math.max(1, count);
    let startL = this.cursor.line;
    let startC = this.cursor.col;

    // ---- back to the start of the sentence -----------------------------
    let l = startL;
    let c = startC;
    let guard = 0;
    while (true) {
      if (++guard > 100000) break;
      const p = this.prevPos(l, c);
      if (!p) { l = 0; c = 0; break; }
      if (this.lineLen(p.line) === 0) { l = p.line; c = 0; break; }
      if (this.isSentenceEnd(p.line, p.col)) {
        let nl = p.line;
        let nc = p.col + 1;
        const s = this.lines[nl] ?? '';
        while (nc < s.length && (s.charAt(nc) === ' ' || s.charAt(nc) === '\t')) nc += 1;
        if (nc >= s.length && nl < this.lastLine()) {
          nl += 1;
          nc = 0;
          const t = this.lines[nl] ?? '';
          while (nc < t.length && (t.charAt(nc) === ' ' || t.charAt(nc) === '\t')) nc += 1;
        }
        l = nl;
        c = nc;
        break;
      }
      l = p.line;
      c = p.col;
    }
    startL = l;
    startC = Math.min(c, Math.max(0, this.lineLen(l) - 1));

    // ---- forward to the end of the [count]th sentence ------------------
    let endL = startL;
    let endC = startC;
    for (let k = 0; k < n; k++) {
      const found = this.scanSentenceEnd(endL, endC);
      if (!found) break;
      endL = found.line;
      endC = found.col;
      if (k + 1 < n) {
        const p = this.nextPos(endL, endC);
        if (!p) break;
        endL = p.line;
        endC = p.col;
      }
    }

    if (inner) return this.makeRegion(startL, startC, endL, endC);

    // `as` takes the trailing white space as well.
    let e = this.nextPos(endL, endC);
    while (e && e.line === endL
      && (this.charAtPos(e.line, e.col) === ' ' || this.charAtPos(e.line, e.col) === '\t')) {
      endC = e.col;
      e = this.nextPos(endL, endC);
    }
    return this.makeRegion(startL, startC, endL, endC);
  }

  /** `ip` / `ap` (|ip| |ap|), always linewise. */
  private paragraphObject(inner: boolean, count: number): MotionResult | null {
    const n = Math.max(1, count);
    const blank = (l: number): boolean => /^[ \t]*$/.test(this.lines[l] ?? '');
    const at = this.cursor.line;

    // On a blank line the inner form is the blank run itself.
    if (blank(at)) {
      if (!inner) return null;
      let a = at;
      let b = at;
      while (a > 0 && blank(a - 1)) a -= 1;
      while (b < this.lastLine() && blank(b + 1)) b += 1;
      return this.makeLineRegion(a, b);
    }

    let a = at;
    while (a > 0 && !blank(a - 1)) a -= 1;
    let b = at;
    while (b < this.lastLine() && !blank(b + 1)) b += 1;

    // [count] paragraphs: keep going while another one follows.
    for (let k = 1; k < n; k++) {
      let j = b + 1;
      while (j <= this.lastLine() && blank(j)) j += 1;
      if (j > this.lastLine()) break;
      let e = j;
      while (e < this.lastLine() && !blank(e + 1)) e += 1;
      b = e;
    }

    if (inner) return this.makeLineRegion(a, b);

    // `ap` also takes the blank lines that follow the paragraph.
    let e = b + 1;
    if (e <= this.lastLine() && blank(e)) {
      while (e < this.lastLine() && blank(e + 1)) e += 1;
      b = e;
    }
    return this.makeLineRegion(a, b);
  }

  /** `il` / `al` (|il| |al|). */
  private lineObject(inner: boolean): MotionResult | null {
    const line = this.cursor.line;
    if (!inner) return this.makeLineRegion(0, this.lastLine());
    const s = this.lines[line] ?? '';
    if (/^[ \t]*$/.test(s)) return null;
    let start = 0;
    while (start < s.length && (s.charAt(start) === ' ' || s.charAt(start) === '\t')) start += 1;
    let end = s.length - 1;
    while (end > start && (s.charAt(end) === ' ' || s.charAt(end) === '\t')) end -= 1;
    return this.makeRegion(line, start, line, end);
  }

  /**
   * Matching bracket for the one at (line, col), or null.
   *
   * `open` is the character that opens in the scan direction, so a BACKWARD
   * scan from a closing bracket passes the pair the other way round. A
   * backslash-escaped bracket is ignored, the way |cpo-M| describes.
   */
  private matchBracketIndex(
    line: number, col: number, open: string, close: string, forward: boolean
  ): { line: number; col: number } | null {
    let depth = 0;
    let l = line;
    let c = col;
    let guard = 0;
    while (true) {
      if (++guard > 200000) return null;
      const ch = this.charAtPos(l, c);
      const escaped = c > 0 && (this.lines[l] ?? '').charAt(c - 1) === '\\';
      if (ch !== '' && !escaped) {
        if (ch === open) {
          depth += 1;
        } else if (ch === close) {
          depth -= 1;
          if (depth === 0 && (l !== line || c !== col)) return { line: l, col: c };
        }
      }
      const p = forward ? this.nextPos(l, c) : this.prevPos(l, c);
      if (!p) return null;
      l = p.line;
      c = p.col;
    }
  }

  /**
   * `i(` / `a(` and the other block objects (|v_i(| |v_a(| |v_iB| |v_ib| ...).
   *
   * The region is found the way Vim finds it: backwards to the [count]'th
   * unmatched opener, then forwards to its match. This is the object that `di(`
   * needs; the plain `%` motion (matchBracket) only works when the cursor is
   * already sitting on a bracket, which is why it cannot answer this question.
   */
  private blockObject(
    inner: boolean, openCh: string, closeCh: string, count: number
  ): MotionResult | null {
    const n = Math.max(1, count);
    let l = this.cursor.line;
    let c = this.cursor.col;
    let depth = 0;
    let found = 0;
    let openPos: { line: number; col: number } | null = null;
    let guard = 0;
    while (true) {
      if (++guard > 200000) return null;
      const ch = this.charAtPos(l, c);
      const escaped = c > 0 && (this.lines[l] ?? '').charAt(c - 1) === '\\';
      if (ch !== '' && !escaped) {
        if (ch === closeCh) {
          depth += 1;
        } else if (ch === openCh) {
          if (depth === 0) {
            found += 1;
            if (found === n) { openPos = { line: l, col: c }; break; }
          } else {
            depth -= 1;
          }
        }
      }
      const p = this.prevPos(l, c);
      if (!p) break;
      l = p.line;
      c = p.col;
    }
    if (!openPos) return null;

    const closePos = this.matchBracketIndex(openPos.line, openPos.col, openCh, closeCh, true);
    if (!closePos) return null;

    if (!inner) {
      return this.makeRegion(openPos.line, openPos.col, closePos.line, closePos.col);
    }

    // Inner form: the brackets themselves are excluded. An empty block ("()")
    // has no inner text, which Vim treats as an error.
    const first = this.nextPos(openPos.line, openPos.col);
    if (!first) return null;
    if (first.line === closePos.line && first.col >= closePos.col) return null;
    const last = this.prevPos(closePos.line, closePos.col);
    if (!last) return null;
    return this.makeRegion(first.line, first.col, last.line, last.col);
  }

  /** `i"` / `a"` and the other quoted strings (|v_iquote| |v_aquote|). */
  private quoteObject(inner: boolean, quote: string): MotionResult | null {
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    const escapedAt = (i: number): boolean => {
      let backslashes = 0;
      let k = i - 1;
      while (k >= 0 && s.charAt(k) === '\\') { backslashes += 1; k -= 1; }
      return backslashes % 2 === 1;
    };

    let open = -1;
    let close = -1;
    let k = 0;
    while (k < s.length) {
      if (s.charAt(k) !== quote || escapedAt(k)) { k += 1; continue; }
      let m = k + 1;
      while (m < s.length && (s.charAt(m) !== quote || escapedAt(m))) m += 1;
      if (m >= s.length) break;
      if (this.cursor.col >= k && this.cursor.col <= m) { open = k; close = m; break; }
      k = m + 1;
    }
    if (open < 0) return null;
    if (!inner) return this.makeRegion(line, open, line, close);
    if (close - open <= 1) return null;
    return this.makeRegion(line, open + 1, line, close - 1);
  }

  /** `it` / `at` (|v_it| |v_at|), the HTML/XML tag block. */
  private tagObject(inner: boolean, count: number): MotionResult | null {
    const n = Math.max(1, count);
    const text = this.lines.join('\n');
    const offsetOf = (line: number, col: number): number => {
      let off = 0;
      for (let i = 0; i < line; i++) off += (this.lines[i] ?? '').length + 1;
      return off + col;
    };
    const posOf = (off: number): { line: number; col: number } => {
      let rest = off;
      for (let i = 0; i < this.lines.length; i++) {
        const len = (this.lines[i] ?? '').length;
        if (rest <= len) return { line: i, col: rest };
        rest -= len + 1;
      }
      return { line: this.lastLine(), col: Math.max(0, this.lineLen(this.lastLine()) - 1) };
    };

    const at = offsetOf(this.cursor.line, this.cursor.col);
    const openRe = /<([A-Za-z][A-Za-z0-9_.:-]*)(?:\s[^<>]*)?>/g;
    const opens: { index: number; name: string }[] = [];
    let m: RegExpExecArray | null;
    while ((m = openRe.exec(text)) !== null) {
      if (m[0].endsWith('/>')) continue;
      opens.push({ index: m.index, name: m[1].toLowerCase() });
    }

    let chosen: { index: number; name: string } | null = null;
    let seen = 0;
    for (let i = opens.length - 1; i >= 0; i--) {
      if (opens[i].index > at) continue;
      seen += 1;
      if (seen === n) { chosen = opens[i]; break; }
    }
    if (!chosen) return null;

    const nameEsc = chosen.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tagRe = new RegExp('<(\\/?)' + nameEsc + '\\b[^<>]*?(\\/?)>', 'gi');
    tagRe.lastIndex = chosen.index;
    let depth = 0;
    let closeIndex = -1;
    let tm: RegExpExecArray | null;
    while ((tm = tagRe.exec(text)) !== null) {
      if (tm[2] === '/') continue;
      if (tm[1] !== '/') {
        depth += 1;
      } else {
        depth -= 1;
        if (depth === 0) { closeIndex = tm.index; break; }
      }
    }
    if (closeIndex < 0) return null;

    const openEnd = chosen.index + text.slice(chosen.index).indexOf('>');
    const closeEnd = closeIndex + text.slice(closeIndex).indexOf('>');
    if (openEnd < 0 || closeEnd < 0) return null;

    if (!inner) {
      const a = posOf(chosen.index);
      const b = posOf(closeEnd);
      return this.makeRegion(a.line, a.col, b.line, b.col);
    }
    if (closeEnd - 1 < openEnd + 1) return null;
    const a = posOf(openEnd + 1);
    const b = posOf(closeEnd - 1);
    return this.makeRegion(a.line, a.col, b.line, b.col);
  }

  // ======================================================================
  // Motion dispatch
  // ======================================================================

  /**
   * Resolve a cursor-key token into a motion.
   *
   * <Home> and <End> behave like '0' and '$' in normal mode: <End> lands on
   * the LAST character of the line, not one past it, because a normal-mode
   * cursor sits on a character. Insert mode has its own handling, where <End>
   * belongs one column further right.
   */
  private arrowToMotion(ch: string, count = 0): MotionResult | null {
    const n = Math.max(1, count);
    switch (ch) {
      case '<Left>': return this.moveHoriz(-n);
      case '<Right>': return this.moveHoriz(n);
      case '<Up>': return this.moveVert(-n);
      case '<Down>': return this.moveVert(n);
      case '<Home>':
        return { line: this.cursor.line, col: 0, kind: 'charwise', inclusive: false, jumped: true };
      case '<End>': {
        const len = this.lineLen(this.cursor.line);
        return {
          line: this.cursor.line,
          col: Math.max(0, len - 1),
          kind: 'charwise',
          inclusive: true,
          jumped: true
        };
      }
      default: return null;
    }
  }

  /** Resolve a single-key motion. `count` may be 0 when no count was typed. */
  private executeMotion(ch: string, count: number): MotionResult | null {
    const n = Math.max(1, count);
    switch (ch) {
      case 'h': case '\x08': case '\x7f': return this.moveHoriz(-n);
      case 'l': case ' ': return this.moveHoriz(n);
      case 'j': case '\n': return this.moveVert(n);
      case 'k': return this.moveVert(-n);
      case '\r': return this.moveFirstNonBlankLine(n);
      case '0': return { line: this.cursor.line, col: 0, kind: 'charwise', inclusive: false, jumped: true };
      case '^': {
        const col = Math.min(this.firstNonBlank(this.cursor.line), Math.max(0, this.lineLen(this.cursor.line) - 1));
        return { line: this.cursor.line, col, kind: 'charwise', inclusive: false, jumped: true };
      }
      case '$': return this.moveEndOfLine(n);
      case 'w': return this.moveWordForward(n, false);
      case 'W': return this.moveWordForward(n, true);
      case 'b': return this.moveWordBackward(n, false);
      case 'B': return this.moveWordBackward(n, true);
      case 'e': return this.moveWordEnd(n, false);
      case 'E': return this.moveWordEnd(n, true);
      case 'G': return this.moveGotoLast(count);
      case '_': return this.moveFirstNonBlankLine(Math.max(0, n - 1));
      case '+': return this.moveFirstNonBlankLine(n);
      case '-': return this.moveFirstNonBlankLine(-n);
      case '|': {
        const len = this.lineLen(this.cursor.line);
        const col = Math.max(0, Math.min(n - 1, Math.max(0, len - 1)));
        return { line: this.cursor.line, col, kind: 'charwise', inclusive: false, jumped: true };
      }
      case '{': return this.moveParagraphBackward(n);
      case '}': return this.moveParagraphForward(n);
      case '(': return this.moveSentenceBackward(n);
      case ')': return this.moveSentenceForward(n);
      case '%': return this.matchBracket();
      case ';': return this.repeatCharSearch(n, false);
      case ',': return this.repeatCharSearch(n, true);
      case '\x06': return this.movePage(n, true);
      case '\x02': return this.movePage(n, false);
      default: return null;
    }
  }

  /** Resolve a `g`-prefixed motion (gg, ge, gE, gj, gk, g_, g0, g^, g$). */
  private executeGMotion(ch: string, count: number): MotionResult | null {
    const n = Math.max(1, count);
    switch (ch) {
      case 'g': return this.moveGotoFirst(count);
      case 'e': return this.moveWordEndBackward(n, false);
      case 'E': return this.moveWordEndBackward(n, true);
      case 'j': return this.moveVertCharwise(n);
      case 'k': return this.moveVertCharwise(-n);
      case '_': return this.moveLastNonBlank(n);
      case '0': return { line: this.cursor.line, col: 0, kind: 'charwise', inclusive: false, jumped: true };
      case '^': {
        const col = Math.min(this.firstNonBlank(this.cursor.line), Math.max(0, this.lineLen(this.cursor.line) - 1));
        return { line: this.cursor.line, col, kind: 'charwise', inclusive: false, jumped: true };
      }
      case '$': {
        const target = Math.min(this.lastLine(), this.cursor.line + n - 1);
        const len = this.lineLen(target);
        return { line: target, col: Math.max(0, len - 1), kind: 'charwise', inclusive: true, jumped: true };
      }
      default: return null;
    }
  }

  // ======================================================================
  // Extra state used by normal-mode commands
  // ======================================================================

  private opCount = 0;
  private forceKind: 'charwise' | 'linewise' | null = null;
  private awaitingReplace: number | null = null;
  private inChange = false;
  private keySeq = '';
  private bufferModified = false;
  private replaying = false;
  private lastVisualLinewise = false;
  private mapDepth = 0;

  // ======================================================================
  // Registers
  // ======================================================================

  /**
   * THE UNNAMED REGISTER, SHARED BY EVERY PANE IN THE WINDOW.
   *
   * A `private registers` map makes each VimView an island: yanking a paragraph
   * in one vim tab and pressing `p` in another pasted NOTHING, because the second
   * engine had never heard of the first one's yank. That is not how Vim behaves
   * with `set clipboard=unnamed` - the unnamed register is the SYSTEM one, i.e.
   * process-wide - and it is not what a user with two files open side by side
   * expects either.
   *
   * So `"` - the register a bare `p` reads when no register is named - lives
   * here, in ONE slot for the whole process, instead of in each instance's map.
   * The scope is deliberately just that register:
   *
   *   - `0` (last yank), `1`-`9` (delete history), `-` (small delete) and the
   *     named `a`-`z` registers stay PER PANE, because they track that buffer's
   *     own edit history and sharing them would mix two files' undo trails.
   *   - `_` (black hole) is unaffected because it is never stored at all.
   *
   * This is also the slot the pane's Ctrl+C bridge writes to, which is what makes
   * `p` paste text that arrived from the OS clipboard (another application, or
   * another tab of this one) - see setUnnamedRegister() below.
   */
  private static sharedUnnamed: VimRegister = { text: '', linewise: false };

  /**
   * Put text in the SHARED unnamed register.
   *
   * The host's entry point for text that did not come from a yank: the vim pane
   * calls it with OS-clipboard text, so the Vim command that follows (`p`, or
   * CTRL-R " while inserting) finds it in the register it would have used anyway.
   * `linewise` decides whether that text pastes as whole lines or inline.
   */
  public setUnnamedRegister(text: string, linewise = false): void {
    VimView.sharedUnnamed = { text, linewise };
    // Keep the instance map in step so getRegisters() - which the host may read
    // for its own purposes - reports the same value the rest of this class uses.
    this.registers.set('"', { text, linewise });
  }

  /** A copy of the shared unnamed register, for a host that wants to mirror it. */
  public getUnnamedRegister(): VimRegister {
    return { text: VimView.sharedUnnamed.text, linewise: VimView.sharedUnnamed.linewise };
  }

  private getRegisterText(name: string | null): { text: string; linewise: boolean } {
    const key = name ?? '"';
    if (key === '_') return { text: '', linewise: false };
    // THE UNNAMED REGISTER IS THE SHARED ONE - see sharedUnnamed above. Reading
    // it from this instance's map instead is exactly the isolation bug that made
    // cross-pane yank/paste a no-op.
    if (key === '"') {
      return { text: VimView.sharedUnnamed.text, linewise: VimView.sharedUnnamed.linewise };
    }
    const direct = this.registers.get(key);
    if (direct) return { text: direct.text, linewise: direct.linewise };
    const lower = this.registers.get(key.toLowerCase());
    if (lower) return { text: lower.text, linewise: lower.linewise };
    return { text: '', linewise: false };
  }

  private writeRegister(name: string, text: string, linewise: boolean): void {
    if (name === '_' || name === '"') return;
    if (/[A-Z]/.test(name)) {
      const lower = name.toLowerCase();
      const cur = this.registers.get(lower) ?? { text: '', linewise };
      const sep = cur.text.length > 0 ? '\n' : '';
      this.registers.set(lower, {
        text: cur.text + sep + text,
        linewise: cur.linewise || linewise,
      });
      return;
    }
    this.registers.set(name, { text, linewise });
  }

  private storeYank(text: string, linewise: boolean, name?: string | null): void {
    if (name) this.writeRegister(name, text, linewise);
    this.registers.set('0', { text, linewise });
    if (name !== '_') {
      // INTO THE SHARED SLOT, not this instance's map: `"` is the one register
      // every pane in the window sees (see sharedUnnamed). Writing the local map
      // here as well used to be the point of the assignment; it is now redundant
      // AND harmful, because getRegisterText('"') ignores the local copy and a
      // stale entry there would disagree with the slot actually in use.
      this.setUnnamedRegister(text, linewise);
    }
  }

  private storeDelete(text: string, linewise: boolean, name?: string | null, smallDelete = false): void {
    if (name) this.writeRegister(name, text, linewise);
    if (name === '_') return;
    if (smallDelete && !linewise) {
      this.registers.set('-', { text, linewise });
    } else {
      for (let i = 9; i > 1; i--) {
        const prev = this.registers.get(String(i - 1)) ?? { text: '', linewise: false };
        this.registers.set(String(i), { text: prev.text, linewise: prev.linewise });
      }
      this.registers.set('1', { text, linewise });
    }
    // Shared, like the yank path above: a `dd` in one pane is what `p` in the
    // next pane pastes, which is the whole point of the cross-pane behaviour.
    this.setUnnamedRegister(text, linewise);
  }

  // ======================================================================
  // Region helpers
  // ======================================================================

  private regionText(a: Cursor, b: Cursor, linewise: boolean): string {
    if (linewise) return this.lines.slice(a.line, b.line + 1).join('\n');
    if (a.line === b.line) return (this.lines[a.line] ?? '').slice(a.col, b.col + 1);
    const parts: string[] = [(this.lines[a.line] ?? '').slice(a.col)];
    for (let l = a.line + 1; l < b.line; l++) parts.push(this.lines[l]);
    parts.push((this.lines[b.line] ?? '').slice(0, b.col + 1));
    return parts.join('\n');
  }

  private removeRegion(a: Cursor, b: Cursor, linewise: boolean): void {
    if (linewise) {
      this.lines.splice(a.line, b.line - a.line + 1);
      if (this.lines.length === 0) this.lines = [''];
      const line = Math.min(a.line, this.lastLine());
      this.setCursorNormal(line, this.firstNonBlank(line));
      return;
    }
    if (a.line === b.line) {
      const s = this.lines[a.line] ?? '';
      this.lines[a.line] = s.slice(0, a.col) + s.slice(b.col + 1);
      this.setCursorNormal(a.line, a.col);
      return;
    }
    const head = (this.lines[a.line] ?? '').slice(0, a.col);
    const tail = (this.lines[b.line] ?? '').slice(b.col + 1);
    this.lines.splice(a.line, b.line - a.line + 1, head + tail);
    this.setCursorNormal(a.line, a.col);
  }

  private insertRegion(a: Cursor, b: Cursor, linewise: boolean, text: string): void {
    this.removeRegion(a, b, linewise);
    if (linewise) {
      const newLines = text.split('\n');
      this.lines.splice(a.line, 0, ...newLines);
      const line = Math.min(a.line, this.lastLine());
      this.setCursorNormal(line, this.firstNonBlank(line));
      return;
    }
    const s = this.lines[a.line] ?? '';
    const col = Math.min(a.col, s.length);
    this.lines[a.line] = s.slice(0, col) + text + s.slice(col);
    this.setCursorNormal(a.line, col + Math.max(0, text.length - 1));
  }

  private swapCase(text: string): string {
    let out = '';
    for (const ch of text) {
      out += ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
    }
    return out;
  }

  // ======================================================================
  // Undo / redo
  // ======================================================================

  private snapshot(): Snapshot {
    return {
      lines: this.lines.slice(),
      cursor: { ...this.cursor },
      mode: this.mode,
      registers: new Map(this.registers),
    };
  }

  private restore(s: Snapshot): void {
    this.lines = s.lines.slice();
    this.cursor = { ...s.cursor };
    this.registers = new Map(s.registers);
    this.mode = 'normal';
    this.resetPending();
  }

  private pushUndo(): void {
    if (this.inChange) return;
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 1000) this.undoStack.shift();
    this.redoStack = [];
    this.inChange = true;
    this.bufferModified = true;
  }

  private undo(): void {
    const s = this.undoStack.pop();
    if (!s) return;
    this.redoStack.push(this.snapshot());
    this.restore(s);
    this.changed();
  }

  private redo(): void {
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(this.snapshot());
    this.restore(s);
    this.changed();
  }

  private resetPending(): void {
    this.count = 0;
    this.opCount = 0;
    this.pendingOperator = null;
    this.pendingPrefix = null;
    this.pendingCharSearch = null;
    this.pendingMark = null;
    this.pendingTextObject = null;
    this.awaitingRegister = false;
    this.pendingRegister = null;
    this.forceKind = null;
    this.awaitingReplace = null;
    this.inChange = false;
  }

  private takeCount(): number {
    const n = this.count > 0 ? this.count : 1;
    this.count = 0;
    return n;
  }

  private finalizeCommand(): void {
    if (this.mode !== 'normal' || this.hasPendingInput()) return;
    this.inChange = false;
    if (this.replaying) return;
    if (this.bufferModified && this.keySeq.length > 0) this.lastChange = this.keySeq;
    this.keySeq = '';
    this.bufferModified = false;
  }

  private cancelPending(): void {
    this.resetPending();
    this.finalizeCommand();
  }

  // ======================================================================
  // Operators
  // ======================================================================

  private startOperator(op: string): void {
    this.pendingOperator = op;
    this.opCount = this.takeCount();
    this.count = 0;
  }

  private shiftLines(from: number, to: number, dir: 1 | -1): void {
    const sw = typeof this.options.shiftwidth === 'number' ? (this.options.shiftwidth as number) : 8;
    const expandtab = this.options.expandtab === true;
    for (let l = from; l <= to && l <= this.lastLine(); l++) {
      const s = this.lines[l];
      if (dir > 0) {
        if (s.length === 0) continue;
        this.lines[l] = expandtab ? ' '.repeat(sw) + s : '\t' + s;
      } else {
        let removed = 0;
        let i = 0;
        while (i < s.length && removed < sw && (s[i] === ' ' || s[i] === '\t')) {
          removed += s[i] === '\t' ? sw - (removed % sw) : 1;
          i++;
        }
        this.lines[l] = s.slice(i);
      }
    }
  }

  private applyLinewiseOperator(op: string): void {
    const motionCount = this.count > 0 ? this.count : 1;
    const opCount = this.opCount > 0 ? this.opCount : 1;
    const total = Math.max(1, opCount * motionCount);
    const startLine = this.cursor.line;
    const endLine = Math.min(this.lastLine(), startLine + total - 1);
    const motion: MotionResult = {
      line: endLine,
      col: Math.max(0, this.lineLen(endLine) - 1),
      kind: 'linewise',
      inclusive: true,
      jumped: true,
    };
    this.pendingOperator = null;
    this.pendingPrefix = null;
    this.count = 0;
    this.applyOperator(op, motion);
  }

  private applyOperator(op: string, motion: MotionResult): void {
    this.pushUndo();
    // A text object reports where its region STARTS, because it rarely starts
    // at the cursor: `diw` with the cursor in the middle of a word begins at
    // the beginning of that word, and `di(` begins just inside a parenthesis
    // that may be lines above. An ordinary motion leaves these undefined, so
    // the region still starts where the cursor was when the operator was typed.
    const startPos: Cursor = motion.startLine !== undefined
      ? { line: motion.startLine, col: motion.startCol ?? 0 }
      : { ...this.cursor };
    const endPos: Cursor = { line: motion.line, col: motion.col };
    const forward = endPos.line > startPos.line
      || (endPos.line === startPos.line && endPos.col >= startPos.col);
    let kind: 'charwise' | 'linewise' = this.forceKind ?? motion.kind;
    const inclusive = motion.inclusive;
    let a: Cursor;
    let b: Cursor;

    if (kind === 'linewise') {
      a = forward ? { ...startPos } : { ...endPos };
      b = forward ? { ...endPos } : { ...startPos };
      a.col = 0;
      b.col = Math.max(0, this.lineLen(b.line) - 1);
    } else if (forward) {
      a = { ...startPos };
      b = { ...endPos };
      let endedAtBol = false;
      if (!inclusive) {
        if (b.col > 0) {
          b = { line: b.line, col: b.col - 1 };
        } else if (b.line > a.line) {
          b = { line: b.line - 1, col: Math.max(0, this.lineLen(b.line - 1) - 1) };
          endedAtBol = true;
        }
      }
      if (endedAtBol && b.line > a.line && a.col <= this.firstNonBlank(a.line)) {
        kind = 'linewise';
        a = { line: a.line, col: 0 };
        b = { line: b.line, col: Math.max(0, this.lineLen(b.line) - 1) };
      }
    } else {
      a = { ...endPos };
      b = { ...startPos };
      if (!inclusive) {
        if (b.col > 0) {
          b = { line: b.line, col: b.col - 1 };
        } else if (b.line > a.line) {
          b = { line: b.line - 1, col: Math.max(0, this.lineLen(b.line - 1) - 1) };
        }
      }
    }

    const linewise = kind === 'linewise';
    const text = this.regionText(a, b, linewise);
    const register = this.pendingRegister;
    this.pendingRegister = null;
    this.forceKind = null;

    switch (op) {
      case 'y':
        this.storeYank(text, linewise, register);
        this.setCursorNormal(a.line, a.col);
        break;
      case 'd':
        this.storeDelete(text, linewise, register);
        this.removeRegion(a, b, linewise);
        break;
      case 'c':
        this.storeDelete(text, linewise, register);
        this.removeRegion(a, b, linewise);
        if (linewise) {
          const at = Math.min(a.line, this.lines.length);
          this.lines.splice(at, 0, '');
          this.startInsertAt(at, 0);
        } else {
          this.startInsertAt(a.line, a.col);
        }
        break;
      case '>':
        this.shiftLines(a.line, b.line, 1);
        this.setCursorNormal(a.line, this.firstNonBlank(a.line));
        break;
      case '<':
        this.shiftLines(a.line, b.line, -1);
        this.setCursorNormal(a.line, this.firstNonBlank(a.line));
        break;
      case '=':
        this.setCursorNormal(a.line, a.col);
        break;
      case 'g~':
        this.insertRegion(a, b, linewise, this.swapCase(text));
        break;
      case 'gu':
        this.insertRegion(a, b, linewise, text.toLowerCase());
        break;
      case 'gU':
        this.insertRegion(a, b, linewise, text.toUpperCase());
        break;
      default:
        break;
    }

    this.opCount = 0;
    this.count = 0;
    this.finalizeCommand();
    this.changed();
  }

  private afterMotion(res: MotionResult): void {
    if (this.pendingOperator) {
      const op = this.pendingOperator;
      this.pendingOperator = null;
      this.pendingPrefix = null;
      this.applyOperator(op, res);
      return;
    }
    this.setCursorNormal(res.line, res.col);
    this.count = 0;
    this.finalizeCommand();
    this.changed();
  }

  // ======================================================================
  // Paste
  // ======================================================================

  private pasteText(after: boolean, count: number): void {
    const reg = this.getRegisterText(this.pendingRegister);
    this.pendingRegister = null;
    if (!reg.text) { this.finalizeCommand(); return; }
    this.pushUndo();
    const n = Math.max(1, count);

    if (reg.linewise) {
      const block = reg.text.split('\n');
      const out: string[] = [];
      for (let i = 0; i < n; i++) out.push(...block);
      const at = after ? this.cursor.line + 1 : this.cursor.line;
      this.lines.splice(at, 0, ...out);
      this.setCursorNormal(at, this.firstNonBlank(at));
    } else {
      const text = n > 1 ? new Array(n).fill(reg.text).join('') : reg.text;
      const col = after ? this.cursor.col + 1 : this.cursor.col;
      const line = this.cursor.line;
      const s = this.lines[line] ?? '';
      const at = Math.min(col, s.length);
      const parts = text.split('\n');
      if (parts.length === 1) {
        this.lines[line] = s.slice(0, at) + text + s.slice(at);
        this.setCursorNormal(line, at + Math.max(0, text.length - 1));
      } else {
        const head = s.slice(0, at);
        const tail = s.slice(at);
        const newLines = [head + parts[0], ...parts.slice(1, parts.length - 1), parts[parts.length - 1] + tail];
        this.lines.splice(line, 1, ...newLines);
        this.setCursorNormal(line, at);
      }
    }
    this.finalizeCommand();
    this.changed();
  }

  // ======================================================================
  // Simple edits
  // ======================================================================

  private deleteChars(count: number, forward: boolean): void {
    const n = Math.max(1, count);
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    this.pushUndo();
    if (forward) {
      if (s.length === 0 && line < this.lastLine()) {
        this.storeDelete('\n', false, this.pendingRegister, false);
        this.pendingRegister = null;
        this.lines.splice(line, 2, s + this.lines[line + 1]);
        this.setCursorNormal(line, 0);
      } else {
        const end = Math.min(s.length, this.cursor.col + n);
        const deleted = s.slice(this.cursor.col, end);
        this.storeDelete(deleted, false, this.pendingRegister, n === 1);
        this.pendingRegister = null;
        this.lines[line] = s.slice(0, this.cursor.col) + s.slice(end);
        this.setCursorNormal(line, this.cursor.col);
      }
    } else {
      const start = Math.max(0, this.cursor.col - n);
      const deleted = s.slice(start, this.cursor.col);
      this.storeDelete(deleted, false, this.pendingRegister, false);
      this.pendingRegister = null;
      this.lines[line] = s.slice(0, start) + s.slice(this.cursor.col);
      this.setCursorNormal(line, start);
    }
    this.finalizeCommand();
    this.changed();
  }

  private joinLines(count: number, withSpace: boolean): void {
    this.pushUndo();
    const n = Math.max(2, count);
    let joined = 0;
    while (joined < n - 1 && this.cursor.line < this.lastLine()) {
      const l = this.cursor.line;
      let cur = this.lines[l];
      let nxt = this.lines[l + 1];
      if (withSpace) {
        nxt = nxt.replace(/^[ \t]+/, '');
        if (cur.length > 0 && !/[ \t]$/.test(cur) && nxt.length > 0 && nxt[0] !== ')' && nxt[0] !== ']') {
          cur = cur + ' ';
        }
      }
      this.lines.splice(l, 2, cur + nxt);
      joined += 1;
    }
    this.setCursorNormal(this.cursor.line, this.firstNonBlank(this.cursor.line));
    this.finalizeCommand();
    this.changed();
  }

  private toggleCaseAt(count: number): void {
    this.pushUndo();
    let n = Math.max(1, count);
    const line = this.cursor.line;
    let s = this.lines[line] ?? '';
    let col = this.cursor.col;
    while (n > 0 && col < s.length) {
      const ch = s[col];
      const swapped = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
      s = s.slice(0, col) + swapped + s.slice(col + 1);
      n--;
      col++;
    }
    this.lines[line] = s;
    this.setCursorNormal(line, Math.max(0, Math.min(col, s.length - 1)));
    this.finalizeCommand();
    this.changed();
  }

  private doReplaceChar(ch: string): void {
    const n = Math.max(1, this.awaitingReplace ?? 1);
    this.awaitingReplace = null;
    if (ch === '\x1b') { this.finalizeCommand(); return; }
    let line = this.cursor.line;
    let s = this.lines[line] ?? '';
    if (ch === '\r' || ch === '\n') {
      this.pushUndo();
      const col = this.cursor.col;
      this.lines.splice(line, 1, s.slice(0, col), s.slice(col));
      this.setCursorNormal(line + 1, 0);
      this.finalizeCommand();
      this.changed();
      return;
    }
    if (s.length === 0) { this.finalizeCommand(); return; }
    this.pushUndo();
    const col = this.cursor.col;
    const end = Math.min(s.length, col + n);
    const repl = ch.repeat(Math.max(1, end - col));
    this.lines[line] = s.slice(0, col) + repl + s.slice(end);
    this.setCursorNormal(line, col + repl.length - 1);
    this.finalizeCommand();
    this.changed();
  }

  private adjustNumber(delta: number, count: number): void {
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    let start = -1;
    for (let i = this.cursor.col; i < s.length; i++) {
      if (s[i] >= '0' && s[i] <= '9') { start = i; break; }
    }
    if (start < 0) { this.finalizeCommand(); return; }
    let end = start;
    while (end < s.length && s[end] >= '0' && s[end] <= '9') end++;
    const negative = start > 0 && s[start - 1] === '-';
    const width = end - start;
    const value = parseInt(s.slice(start, end), 10) * (negative ? -1 : 1) + delta * Math.max(1, count);
    let text = Math.abs(value).toString();
    while (text.length < width) text = '0' + text;
    if (value < 0) text = '-' + text;
    const from = negative ? start - 1 : start;
    this.pushUndo();
    this.lines[line] = s.slice(0, from) + text + s.slice(end);
    this.setCursorNormal(line, from + Math.max(0, text.length - 1));
    this.finalizeCommand();
    this.changed();
  }

  // ======================================================================
  // Search
  // ======================================================================

  private doSearch(line: string, forward: boolean): void {
    const delim = forward ? '/' : '?';
    const parsed = this.parseSearchLine(line, delim);
    let pat = parsed.pattern;
    let fwd = forward;
    if (pat.length === 0) {
      // An empty pattern reuses the previous search, direction included.
      if (!this.lastSearch) {
        this.lastMessage = 'E35: No previous regular expression';
        this.changed();
        return;
      }
      pat = this.lastSearch.pattern;
      fwd = this.lastSearch.forward;
    }
    this.lastSearch = { pattern: pat, forward: fwd };
    // A NEW search revives the highlight: ':noh' only silences the paint until
    // the next search, which is exactly what Vim does.
    this.searchHighlightOff = false;
    this.searchFrom(pat, fwd, parsed.offset);
    this.changed();
  }

  /**
   * Split a typed search line into the pattern and its offset.
   *
   * The line as typed carries no leading delimiter (the mode already knows it),
   * but it DOES carry the closing one when an offset follows: typing
   * `/test/e` leaves `test/e` here, so the first unescaped delimiter separates
   * the pattern from |search-offset|.
   */
  private parseSearchLine(line: string, delim: string): { pattern: string; offset: string } {
    for (let i = 0; i < line.length; i++) {
      const ch = line.charAt(i);
      if (ch === '\\') { i += 1; continue; }
      if (ch === delim) return { pattern: line.slice(0, i), offset: line.slice(i + 1) };
    }
    return { pattern: line, offset: '' };
  }

  private repeatSearch(count: number, opposite: boolean): void {
    if (!this.lastSearch) { this.cancelPending(); return; }
    const forward = opposite ? !this.lastSearch.forward : this.lastSearch.forward;
    const n = Math.max(1, count);
    this.lastMessage = '';
    // n / N repeat the search, so they bring the highlight back as well.
    this.searchHighlightOff = false;
    for (let i = 0; i < n; i++) this.searchFrom(this.lastSearch.pattern, forward);
    this.cancelPending();
    this.changed();
  }

  /**
   * Search for the KEYWORD under the cursor - Vim's `*` (forward) and `#`
   * (backward), |star|.
   *
   * The keyword is the run of |'iskeyword'| characters the cursor sits on, and
   * the pattern is wrapped in the `\<` / `\>` word boundaries so `*` on "the"
   * does NOT stop inside "other" - which is the whole point of the command.
   *
   * `lastSearch` is set BEFORE searching, the same way doSearch() does it, so a
   * following n/N continues the KEYWORD search instead of whatever `/` last
   * used. A `[count]` repeats the search, matching |n|.
   *
   * The pattern is compiled by searchFrom() like any other, and the word itself
   * needs no escaping there: a keyword only ever holds [A-Za-z0-9_], none of
   * which is magic at any of Vim's magic levels.
   */
  private searchKeyword(forward: boolean, count: number): void {
    const line = this.cursor.line;
    const text = this.lines[line] || '';
    const isKeyword = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);

    let start = this.cursor.col;
    // The cursor may sit one past the last character in normal mode, and it may
    // sit on a blank or a punctuation mark: Vim answers both with E348 rather
    // than searching for nothing.
    if (start >= text.length || !isKeyword(text.charAt(start))) {
      this.lastMessage = 'E348: No string under cursor';
      this.cancelPending();
      this.changed();
      return;
    }

    while (start > 0 && isKeyword(text.charAt(start - 1))) {
      start -= 1;
    }
    let end = this.cursor.col;
    while (end < text.length && isKeyword(text.charAt(end))) {
      end += 1;
    }

    const word = text.slice(start, end);
    const pattern = '\\<' + word + '\\>';

    this.lastSearch = { pattern: pattern, forward: forward };
    // '*' / '#' are searches too, so they revive the highlight as well.
    this.searchHighlightOff = false;
    this.lastMessage = '';
    const n = Math.max(1, count);
    for (let i = 0; i < n; i++) {
      this.searchFrom(pattern, forward);
    }
    this.cancelPending();
    this.changed();
  }

  /**
   * Search for `pattern`, applying a |search-offset| when the match is found.
   *
   * 'wrapscan' decides whether the search continues from the other end. When
   * it is off the search stops at the edge of the buffer and says so, instead
   * of silently wrapping - that is the documented behaviour and it matters when
   * a user means "from here to the end of the file".
   */
  private searchFrom(pattern: string, forward: boolean, offset = ''): boolean {
    const re = compileVimRegExp(pattern, {
      ignorecase: this.options.ignorecase === true,
      smartcase: this.options.smartcase === true,
      previousSubstitute: this.lastSubstituteText
    });
    if (!re) {
      this.lastMessage = 'E486: Pattern not found: ' + pattern;
      return false;
    }

    const total = this.lines.length;
    const startLine = this.cursor.line;
    const wrap = this.options.wrapscan !== false;
    const limit = wrap ? total : (forward ? total - startLine : startLine + 1);

    for (let step = 0; step < limit; step++) {
      const l = wrap
        ? (forward
          ? (startLine + step) % total
          : ((startLine - step) % total + total) % total)
        : (forward ? startLine + step : startLine - step);
      if (l < 0 || l >= total) break;
      const s = this.lines[l] ?? '';
      const from = step === 0
        ? (forward ? Math.min(this.cursor.col + 1, s.length) : this.cursor.col - 1)
        : (forward ? 0 : s.length);
      const m = this.findMatchAt(re, s, from, forward);
      if (m) {
        this.applySearchOffset(l, m.index, m[0].length, offset);
        this.lastMessage = '';
        // Tell the host the search LANDED, so it can centre the screen on the
        // hit instead of only guaranteeing the cursor is barely on screen.
        this.searchJumped = true;
        return true;
      }
    }

    this.lastMessage = wrap
      ? 'E486: Pattern not found: ' + pattern
      : (forward ? 'E385: search hit BOTTOM without match' : 'E384: search hit TOP without match');
    return false;
  }

  /**
   * Move the cursor for a found match plus its offset.
   *
   * `[num]`, `+[num]` and `-[num]` are LINE offsets and land in column 1;
   * `e`, `s` and `b` are CHARACTER offsets counted from the end, the start or
   * (identically) the start of the match (|search-offset|).
   */
  private applySearchOffset(line: number, col: number, matchLen: number, offset: string): void {
    const spec = offset.trim();
    if (spec.length === 0) {
      this.setCursorNormal(line, col);
      return;
    }

    const first = spec.charAt(0);
    if (first === 'e' || first === 's' || first === 'b') {
      const body = spec.slice(1);
      let delta = 0;
      if (/^[+-]\d+$/.test(body)) delta = parseInt(body, 10);
      else if (/^[+-]$/.test(body)) delta = body === '+' ? 1 : -1;
      const base = first === 'e'
        ? col + Math.max(1, matchLen) - 1
        : col;
      this.setCursorNormal(line, base + delta);
      return;
    }

    let delta = 1;
    if (/^[+-]?\d+$/.test(spec)) delta = parseInt(spec, 10);
    else if (spec === '-') delta = -1;
    this.setCursorNormal(line + delta, 0);
  }

  /** First match at or after (or before) `from`, or null. */
  private findMatchAt(re: RegExp, s: string, from: number, forward: boolean): RegExpExecArray | null {
    const g = new RegExp(re.source, re.flags.indexOf('g') >= 0 ? re.flags : re.flags + 'g');
    let best: RegExpExecArray | null = null;
    let m: RegExpExecArray | null;
    while ((m = g.exec(s)) !== null) {
      if (m[0].length === 0) { g.lastIndex += 1; continue; }
      if (forward) {
        if (m.index >= from) return m;
      } else if (m.index <= from) {
        best = m;
      } else {
        break;
      }
    }
    return best;
  }

  // ======================================================================
  // Dot repeat
  // ======================================================================

  private repeatLastChange(): void {
    const keys = this.lastChange;
    this.resetPending();
    if (!keys) { this.keySeq = ''; this.bufferModified = false; return; }
    this.keySeq = '';
    this.bufferModified = false;
    this.replaying = true;
    try {
      if (this.mode !== 'normal') this.mode = 'normal';
      this.feedKeys(keys);
    } finally {
      this.replaying = false;
    }
    this.keySeq = '';
    this.bufferModified = false;
    this.changed();
  }

  // ======================================================================
  // Normal mode
  // ======================================================================

  private handleNormalKey(ch: string): void {
    if (!this.replaying) this.keySeq += ch;

    if (this.awaitingReplace !== null) { this.doReplaceChar(ch); return; }

    if (this.awaitingRegister) {
      this.awaitingRegister = false;
      if (/^[a-zA-Z0-9"+\-_*]$/.test(ch)) this.pendingRegister = ch;
      this.finalizeCommand();
      return;
    }

    if (this.pendingCharSearch) {
      const kind = this.pendingCharSearch;
      this.pendingCharSearch = null;
      const forward = kind === 'f' || kind === 't';
      const till = kind === 't' || kind === 'T';
      this.lastCharSearch = { ch, forward, till };
      const res = this.moveFindChar(ch, Math.max(1, this.count), forward, till);
      if (res) this.afterMotion(res);
      else this.cancelPending();
      return;
    }

    // A mark prefix (`m`, '`' or "'") consumes the next key as the register
    // letter, so the letter never reaches handleNormalCommand(): that is what
    // keeps `ma` from running the `a` append command. ESC (or any non-letter)
    // abandons the prefix, exactly as Vim does.
    if (this.pendingMark) {
      const kind = this.pendingMark;
      this.pendingMark = null;
      if (ch === '\x1b' || !/^[A-Za-z]$/.test(ch)) { this.cancelPending(); return; }

      if (kind === 'set') {
        this.marks.set(ch, this.cursor.line);
        this.markCols.set(ch, this.cursor.col);
        this.lastMessage = 'Mark ' + ch + ' set';
        this.changed();
        this.finalizeCommand();
        return;
      }

      const motion = this.markMotion(ch, kind);
      if (!motion) {
        this.lastMessage = 'E20: Mark not set';
        this.cancelPending();
        return;
      }

      // Remember where the jump started so a later mark can come back here.
      this.previousJumpLine = this.cursor.line;

      // An operator waiting for a motion (y'a, d`a, c'a) consumes the mark
      // exactly as it would consume w or G: this is what keeps the operator
      // from being cancelled and the letter from running as a command.
      if (this.pendingOperator) { this.afterMotion(motion); return; }

      this.cursor = { line: motion.line, col: motion.col };
      this.changed();
      return;
    }

    // A pending TEXT OBJECT owns the next key: `i` or `a` armed it in
    // handleOperatorPendingKey() and the key that follows names the object
    // (`di(`, `ciw`, `ya{`).
    //
    // This must come BEFORE the pendingOperator check, because the operator is
    // still armed - that ordering is the whole `di(` fix. Sending the object key
    // into handleOperatorPendingKey() instead is the bug that was reported: it
    // fell through to executeMotion(), which has no case for 'i' or 'a', so the
    // operator was cancelled and the '(' then ran as a standalone sentence
    // motion (the cursor jumped backwards and nothing was deleted).
    if (this.pendingTextObject) {
      const inner = this.pendingTextObject === 'i';

      // A digit between `i`/`a` and the object key counts the object itself, so
      // `d2i(` and `2di(` both mean "the enclosing block, twice" (|iw| shows the
      // count in the middle of the object).
      if (ch >= '0' && ch <= '9') {
        this.count = this.count * 10 + (ch.charCodeAt(0) - 48);
        return;
      }

      this.pendingTextObject = null;
      if (ch === '\x1b') { this.cancelPending(); return; }

      // The operator's count and the object's count MULTIPLY, exactly as `2d3w`
      // deletes six words (|motion-count-multiplied|).
      const total = Math.max(1, this.opCount) * Math.max(1, this.count);
      const res = this.textObjectMotion(inner, ch, total);
      if (res) this.afterMotion(res);
      else this.cancelPending();
      return;
    }

    if (this.pendingPrefix === 'g') { this.handleGPrefix(ch); return; }
    if (this.pendingOperator) { this.handleOperatorPendingKey(ch); return; }

    this.handleNormalCommand(ch);
  }

  /**
   * Express a MARK as a motion so an operator can consume it: y'a, d`a, c'a
   * and friends. Returns null when the mark was never set, which is what lets
   * the caller report E20 instead of silently cancelling the operator and
   * letting the mark letter run as a command (the old `y'a` -> insert bug).
   *
   * The quote form ('a) is LINEWISE in Vim; the backtick form (`a) is a
   * character-wise motion to the exact position, exclusive so `d`a` deletes up
   * to but not including the marked character.
   */
  private markMotion(letter: string, kind: 'jump' | 'jump-line'): MotionResult | null {
    const stored = this.marks.get(letter);
    if (stored == null) return null;
    const line = Math.max(0, Math.min(stored, this.lastLine()));

    if (kind === 'jump-line') {
      return {
        line,
        col: this.firstNonBlank(line),
        kind: 'linewise',
        inclusive: true,
        jumped: true,
      };
    }

    // Backtick: the exact column, clamped to the line (a line may have been
    // shortened since the mark was set).
    const want = this.markCols.get(letter) ?? 0;
    const col = Math.max(0, Math.min(want, Math.max(0, this.lineLen(line) - 1)));
    return { line, col, kind: 'charwise', inclusive: false, jumped: true };
  }

  private handleOperatorPendingKey(ch: string): void {
    const op = this.pendingOperator as string;

    // A cursor key is a motion here too, so `d<Down>` and `y<Right>` behave
    // like `dj` and `yl`.
    const arrow = this.arrowToMotion(ch, this.count);
    if (arrow) {
      this.afterMotion(arrow);
      return;
    }

    if (ch >= '0' && ch <= '9') {
      if (ch === '0' && this.count === 0) {
        const m = this.executeMotion('0', 0);
        if (m) this.afterMotion(m);
        else this.cancelPending();
        return;
      }
      this.count = this.count * 10 + (ch.charCodeAt(0) - 48);
      return;
    }

    if (op.length === 1 && ch === op) { this.applyLinewiseOperator(op); return; }
    if (op === 'g~' && (ch === '~' || ch === 'g')) { this.applyLinewiseOperator(op); return; }
    if (op === 'gu' && (ch === 'u' || ch === 'g')) { this.applyLinewiseOperator(op); return; }
    if (op === 'gU' && (ch === 'U' || ch === 'g')) { this.applyLinewiseOperator(op); return; }

    if (ch === '"') { this.awaitingRegister = true; return; }
    if (ch === 'g') { this.pendingPrefix = 'g'; return; }
    if (ch === 'v') { this.forceKind = 'charwise'; return; }
    if (ch === 'V') { this.forceKind = 'linewise'; return; }
    // Marks as MOTIONS. The operator stays armed and the mark letter is
    // consumed by the pendingMark branch of handleNormalKey, which turns the
    // mark into a MotionResult. Without this the operator was cancelled here
    // and the letter then ran as its own command, which is exactly why the
    // operator plus quote plus a sequence ended up in insert mode.
    if (ch === '\u0060') { this.pendingMark = 'jump'; return; }
    if (ch === "'") { this.pendingMark = 'jump-line'; return; }
    // A bare m is not an operator motion: Vim cancels the operator instead.
    if (ch === 'm') { this.cancelPending(); return; }

    // `i` and `a` introduce a TEXT OBJECT (|text-objects|), so `di(` deletes the
    // inner '(' ')' block and `ciw` changes the word under the cursor. The
    // operator stays armed and the object key is consumed by the pendingTextObject
    // branch of handleNormalKey(), which turns it into a region.
    //
    // This branch is what `di(` was missing: before it, `i` reached neither the
    // motion switch (no 'i' case) nor any other test, so executeMotion() returned
    // null, cancelPending() dropped the 'd', and the '(' then ran as a sentence
    // motion of its own - "delete inner block" silently moved the cursor.
    if (ch === 'i' || ch === 'a') { this.pendingTextObject = ch; return; }

    if (ch === 'f' || ch === 'F' || ch === 't' || ch === 'T') { this.pendingCharSearch = ch; return; }

    let res = this.executeMotion(ch, this.count);
    if (!res && (ch === 'e' || ch === 'E')) {
      // `cw` / `cW`: behave like `ce` / `cE` when the cursor is on a word char.
      res = this.moveWordEnd(Math.max(1, this.count), ch === 'E');
    }
    if (res) this.afterMotion(res);
    else this.cancelPending();
  }

  private handleGPrefix(ch: string): void {
    this.pendingPrefix = null;

    if (this.pendingOperator) {
      const motion = this.executeGMotion(ch, this.count);
      if (motion) this.afterMotion(motion);
      else this.cancelPending();
      return;
    }

    switch (ch) {
      case '~': this.startOperator('g~'); return;
      case 'u': this.startOperator('gu'); return;
      case 'U': this.startOperator('gU'); return;
      case 'J': this.joinLines(this.takeCount(), false); return;
      case 'I': this.startInsert('I', this.takeCount()); return;
      case 'i': this.startInsert('i', this.takeCount()); return;
      case 'p': this.pasteText(true, this.takeCount()); return;
      case 'P': this.pasteText(false, this.takeCount()); return;
      case 'v': this.startVisual(false); return;
      case 'r': this.awaitingReplace = this.takeCount(); return;
      default: {
        const motion = this.executeGMotion(ch, this.count);
        if (motion) this.afterMotion(motion);
        else this.cancelPending();
        return;
      }
    }
  }

  private handleNormalCommand(ch: string): void {
    if (ch >= '1' && ch <= '9') {
      this.count = this.count * 10 + (ch.charCodeAt(0) - 48);
      return;
    }
    if (ch === '0' && this.count > 0) {
      this.count = this.count * 10;
      return;
    }

    // Cursor keys are ordinary motions here: they honour a count and a pending
    // operator exactly like their h/j/k/l counterparts, so `d<Down>` deletes
    // the current and the next line.
    const arrow = this.arrowToMotion(ch, this.count);
    if (arrow) {
      this.afterMotion(arrow);
      return;
    }

    switch (ch) {
      case 'd': case 'c': case 'y': case '>': case '<': case '=':
        this.startOperator(ch);
        return;
      case 'g':
        this.pendingPrefix = 'g';
        return;
      case '"':
        this.awaitingRegister = true;
        return;
      case 'r':
        this.awaitingReplace = this.takeCount();
        return;

      // Marks. These arm a one-shot prefix that swallows the NEXT key as the
      // mark letter (see the pendingMark branch in handleNormalKey). Without
      // them a bare `m` fell through to the default case and was discarded,
      // so the following `a` ran the append command and entered insert mode.
      case 'm': this.pendingMark = 'set'; return;
      case '\u0060': this.pendingMark = 'jump'; return;
      case "'": this.pendingMark = 'jump-line'; return;

      case 'i': this.startInsert('i', this.takeCount()); return;
      case 'I': this.startInsert('I', this.takeCount()); return;
      case 'a': this.startInsert('a', this.takeCount()); return;
      case 'A': this.startInsert('A', this.takeCount()); return;
      case 'o': this.startInsert('o', this.takeCount()); return;
      case 'O': this.startInsert('O', this.takeCount()); return;
      case 'R': this.startReplace(this.takeCount()); return;

      case 'v': this.startVisual(false); return;
      case 'V': this.startVisual(true); return;

      case ':': this.enterCmdline(':', ''); return;
      case '/': this.enterCmdline('/', ''); return;
      case '?': this.enterCmdline('?', ''); return;

      case 'x': this.deleteChars(this.takeCount(), true); return;
      case 'X': this.deleteChars(this.takeCount(), false); return;

      case 'D': {
        const m: MotionResult = { line: this.cursor.line, col: Math.max(0, this.lineLen(this.cursor.line) - 1), kind: 'charwise', inclusive: true, jumped: true };
        this.applyOperator('d', m);
        return;
      }
      case 'C': {
        const m: MotionResult = { line: this.cursor.line, col: Math.max(0, this.lineLen(this.cursor.line) - 1), kind: 'charwise', inclusive: true, jumped: true };
        this.applyOperator('c', m);
        return;
      }
      case 'Y': {
        const m: MotionResult = { line: this.cursor.line, col: Math.max(0, this.lineLen(this.cursor.line) - 1), kind: 'linewise', inclusive: true, jumped: true };
        this.applyOperator('y', m);
        return;
      }
      case 's': {
        const n = this.takeCount();
        const line = this.cursor.line;
        const len = this.lineLen(line);
        const col = len > 0 ? Math.min(len - 1, this.cursor.col + n - 1) : 0;
        const motion: MotionResult = { line, col, kind: 'charwise', inclusive: true, jumped: true };
        this.applyOperator('c', motion);
        return;
      }
      case 'S':
        this.applyLinewiseOperator('c');
        return;

      case 'p': this.pasteText(true, this.takeCount()); return;
      case 'P': this.pasteText(false, this.takeCount()); return;
      case 'J': this.joinLines(this.takeCount(), true); return;
      case '~': this.toggleCaseAt(this.takeCount()); return;

      case 'u':
        this.undo();
        this.keySeq = '';
        this.bufferModified = false;
        return;
      case '\x12':
        this.redo();
        this.keySeq = '';
        this.bufferModified = false;
        return;
      case '.':
        this.repeatLastChange();
        return;
      // n / N repeat the last search [count] times (|n|).
      case 'n': {
        const n = this.takeCount();
        this.repeatSearch(n, false);
        return;
      }
      case 'N': {
        const n = this.takeCount();
        this.repeatSearch(n, true);
        return;
      }

      // '*' / '#' search for the KEYWORD under the cursor (|star|). They are
      // Shift+8 and Shift+3 on a US layout, so this is what makes Shift work
      // for them: the pane hands over the already-shifted character ('*' or
      // '#') and the engine simply had no case for either.
      //
      // The count repeats the search like n does, and lastSearch is set so a
      // later n/N continues the keyword search instead of the previous / one -
      // exactly Vim's behaviour.
      case '*':
      case '#': {
        const n = this.takeCount();
        this.searchKeyword(ch === '*', n);
        return;
      }
      case '\x01': this.adjustNumber(1, this.takeCount()); return;
      case '\x18': this.adjustNumber(-1, this.takeCount()); return;

      // ---- CTRL scroll chords (see scroll.txt) ----
      // CTRL-D / CTRL-U scroll half a screen; a [count] sets 'scroll' first, so
      // the distance sticks for the presses that follow (Vim's own rule).
      // CTRL-E / CTRL-Y move exactly one line. The viewport follows the cursor
      // because the pane scrolls to it, so a scroll is a cursor move here.
      case '\x04': {
        const n = this.scrollSize(this.count);
        this.count = 0;
        const m = this.moveVert(n);
        if (m) this.afterMotion(m);
        return;
      }
      case '\x15': {
        const n = this.scrollSize(this.count);
        this.count = 0;
        const m = this.moveVert(-n);
        if (m) this.afterMotion(m);
        return;
      }
      case '\x05': {
        const m = this.moveVert(1);
        this.count = 0;
        if (m) this.afterMotion(m);
        return;
      }
      case '\x19': {
        const m = this.moveVert(-1);
        this.count = 0;
        if (m) this.afterMotion(m);
        return;
      }
      // CTRL-L: redraw. There is no screen state to rebuild here, so this only
      // notifies the host that the surface should repaint.
      case '\x0c':
        this.changed();
        return;

      case 'h': case 'l': case 'j': case 'k': case 'w': case 'W': case 'b': case 'B':
      case 'e': case 'E': case 'G': case '_': case '+': case '-': case '|':
      case '{': case '}': case '(': case ')': case '%': case ';': case ',':
      case '0': case '^': case '$': case '\r': case '\n': case ' ':
      case '\x06': case '\x02': case '\x08': case '\x7f': {
        const motion = this.executeMotion(ch, this.count);
        if (motion) this.afterMotion(motion);
        else this.cancelPending();
        return;
      }

      case '\x1b':
        this.cancelPending();
        return;

      default:
        this.cancelPending();
        return;
    }
  }

  // ======================================================================
  // Insert / Replace mode
  // ======================================================================

  private insertRepeatCount = 0;
  private insertTypedKeys = '';
  private replaceBack: string[] = [];

  // ---- One-shot insert prefixes ----
  // CTRL-R, CTRL-V and CTRL-O each consume exactly ONE further keystroke, so
  // each needs its own flag: a pending CTRL-R must not swallow a following
  // CTRL-V, and closing the flags separately keeps that unambiguous.
  /** CTRL-R: the next key names a register whose text is inserted. */
  private insertPendingRegister = false;
  /** CTRL-V: the next key is inserted literally, whatever it is. */
  private insertPendingLiteral = false;
  /** CTRL-O: the next key runs ONE normal-mode command, then back to insert. */
  private insertPendingNormal = false;
  /**
   * CTRL-A in insert mode repeats the text typed the last time insert was left.
   * Vim calls it "insert previously inserted text"; the engine keeps it here so
   * it survives the mode change.
   */
  private lastInsertedText = '';

  public shouldQuit(): boolean { return this.quitRequested; }
  public clearQuit(): void { this.quitRequested = false; }
  public isModified(): boolean { return this.bufferModified; }
  public getStatusLine(): string {
    const reg = this.pendingRegister ? `"${this.pendingRegister} ` : '';
    const cnt = this.count > 0 ? String(this.count) : '';
    const op = this.pendingOperator ?? '';
    return `${reg}${cnt}${op}`.trim();
  }

  private startInsert(where: 'i' | 'a' | 'I' | 'A' | 'o' | 'O', count: number): void {
    this.pushUndo();
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    this.replaceBack = [];
    this.insertTypedKeys = '';
    this.insertRepeatCount = Math.max(1, count);
    const indentOf = (text: string): string => {
      const mm = /^[ \t]*/.exec(text);
      return this.options.autoindent === true && mm ? mm[0] : '';
    };
    switch (where) {
      case 'i': this.setCursorInsert(line, this.cursor.col); break;
      case 'a': this.setCursorInsert(line, Math.min(s.length, this.cursor.col + 1)); break;
      case 'I': this.setCursorInsert(line, this.firstNonBlank(line)); break;
      case 'A': this.setCursorInsert(line, s.length); break;
      case 'o': {
        const indent = indentOf(s);
        this.lines.splice(line + 1, 0, indent);
        this.setCursorInsert(line + 1, indent.length);
        break;
      }
      case 'O': {
        const indent = indentOf(s);
        this.lines.splice(line, 0, indent);
        this.setCursorInsert(line, indent.length);
        break;
      }
      default: break;
    }
    this.mode = 'insert';
    this.count = 0;
    this.changed();
  }

  private startInsertAt(line: number, col: number): void {
    this.setCursorInsert(line, col);
    this.replaceBack = [];
    this.insertTypedKeys = '';
    this.insertRepeatCount = 1;
    this.mode = 'insert';
    this.changed();
  }

  private startReplace(count: number): void {
    this.pushUndo();
    this.replaceBack = [];
    this.insertTypedKeys = '';
    this.insertRepeatCount = Math.max(1, count);
    this.mode = 'replace';
    this.count = 0;
    this.changed();
  }

  private leaveInsert(): void {
    const keys = this.insertTypedKeys;
    const repeat = this.insertRepeatCount;
    if (!this.replaying) this.keySeq += '\x1b';
    this.mode = 'normal';
    this.replaceBack = [];
    this.insertTypedKeys = '';
    this.insertRepeatCount = 0;
    this.setCursorNormal(this.cursor.line, Math.max(0, this.cursor.col - 1));
    this.inChange = false;
    this.finalizeCommand();
    if (repeat > 1 && keys.length > 0 && !this.replaying) {
      this.replaying = true;
      try {
        for (let i = 1; i < repeat; i++) {
          this.mode = 'insert';
          this.insertRepeatCount = 1;
          this.insertTypedKeys = '';
          this.setCursorInsert(this.cursor.line, this.cursor.col + 1);
          this.feedKeys(keys);
          this.feedOneKey('\x1b');
        }
      } finally {
        this.replaying = false;
      }
      this.setCursorNormal(this.cursor.line, Math.max(0, this.cursor.col - 1));
    }
    this.changed();
  }

  private handleInsertKey(ch: string): void {
    // ESC leaves insert mode, and - like Vim - cancels any prefix that was
    // waiting for its one keystroke.
    if (ch === '\x1b') {
      this.insertPendingLiteral = false;
      this.insertPendingRegister = false;
      this.insertPendingNormal = false;
      // Remember what was typed so insert-mode CTRL-A can replay it.
      if (this.insertTypedKeys.length > 0) this.lastInsertedText = this.insertTypedKeys;
      this.leaveInsert();
      return;
    }

    // ---- One-shot prefixes, checked BEFORE anything is inserted ----

    // CTRL-V: the next key goes in literally, whatever it is (including ESC or
    // a control character) - Vim's way of typing an untypable byte.
    if (this.insertPendingLiteral) {
      this.insertPendingLiteral = false;
      this.insertChar(ch);
      this.recordTypedKey(ch);
      return;
    }

    // CTRL-R: the next key names a register; its contents are inserted. A
    // linewise register or a multi-line yank becomes real line breaks.
    if (this.insertPendingRegister) {
      this.insertPendingRegister = false;
      if (/^[a-zA-Z0-9"+\-_*]$/.test(ch)) {
        const reg = this.getRegisterText(ch);
        if (reg.text.length > 0) {
          const parts = reg.text.split('\n');
          for (let i = 0; i < parts.length; i++) {
            if (i > 0) this.insertNewline();
            for (const c of parts[i]) this.insertChar(c);
          }
          this.recordTypedKey(reg.text);
        }
      }
      return;
    }

    // CTRL-O: run ONE normal-mode command, then come back to insert.
    if (this.insertPendingNormal) {
      this.insertPendingNormal = false;
      this.mode = 'normal';
      this.handleNormalKey(ch);
      // Only resume when that command left us in normal mode: a command that
      // itself enters insert (i, a, o, ...) or visual owns the mode now.
      if (this.mode === 'normal') {
        this.mode = 'insert';
        this.changed();
      }
      return;
    }

    if (ch === '\r' || ch === '\n') {
      this.insertNewline();
      this.recordTypedKey('\r');
      return;
    }
    const code = ch.charCodeAt(0);
    if (code === 8) { this.backspaceInsert(); this.recordTypedKey('\x08'); return; }
    if (code === 127) { this.deleteForwardInsert(); return; }

    // ---- cursor keys ----
    // In insert mode the caret may sit ONE PAST the last character, so <End>
    // belongs at line.length and moving up/down keeps the column instead of
    // snapping onto the last character the normal-mode motions would pick.
    if (ch.charAt(0) === '<' && ch.length > 2) {
      const line = this.cursor.line;
      const col = this.cursor.col;
      switch (ch) {
        case '<Left>':
          this.setCursorInsert(line, col - 1);
          this.changed();
          return;
        case '<Right>':
          this.setCursorInsert(line, col + 1);
          this.changed();
          return;
        case '<Up>':
          this.setCursorInsert(line - 1, col);
          this.changed();
          return;
        case '<Down>':
          this.setCursorInsert(line + 1, col);
          this.changed();
          return;
        case '<Home>':
          this.setCursorInsert(line, 0);
          this.changed();
          return;
        case '<End>':
          this.setCursorInsert(line, this.lineLen(line));
          this.changed();
          return;
        default:
          break;
      }
    }

    // ---- Control chords ----
    // CTRL-D / CTRL-T: dedent / indent the current line (C-indent behaviour).
    if (code === 4) { this.shiftCurrentLine(-1); return; }
    if (code === 20) { this.shiftCurrentLine(1); return; }
    // CTRL-E / CTRL-Y: copy the character below / above the cursor.
    if (code === 5) { this.copyAdjacentChar(true); return; }
    if (code === 25) { this.copyAdjacentChar(false); return; }
    // CTRL-A: repeat the text inserted by the previous insert session.
    if (code === 1) {
      if (this.lastInsertedText.length > 0) {
        for (const c of this.lastInsertedText) {
          if (c === '\n' || c === '\r') this.insertNewline();
          else this.insertChar(c);
        }
        this.recordTypedKey(this.lastInsertedText);
      }
      return;
    }
    // CTRL-R / CTRL-V / CTRL-O arm their one-shot prefix.
    if (code === 18) { this.insertPendingRegister = true; return; }
    if (code === 22) { this.insertPendingLiteral = true; return; }
    if (code === 15) { this.insertPendingNormal = true; return; }

    if (ch === '\t') {
      if (this.options.expandtab === true) {
        const ts = typeof this.options.tabstop === 'number' ? (this.options.tabstop as number) : 8;
        for (let i = 0; i < ts; i++) this.insertChar(' ');
      } else {
        this.insertChar('\t');
      }
      this.recordTypedKey('\t');
      return;
    }
    if (code === 23) { this.deleteWordBeforeInsert(); return; }
    if (code === 21) { this.deleteToLineStartInsert(); return; }
    this.insertChar(ch);
    this.recordTypedKey(ch);
  }

  private recordTypedKey(k: string): void {
    if (this.replaying) return;
    this.insertTypedKeys += k;
    this.keySeq += k;
  }

  private insertChar(ch: string): void {
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    const col = Math.min(this.cursor.col, s.length);
    if (this.mode === 'replace' && col < s.length) {
      this.replaceBack.push(s.charAt(col));
      this.lines[line] = s.slice(0, col) + ch + s.slice(col + 1);
    } else {
      this.lines[line] = s.slice(0, col) + ch + s.slice(col);
    }
    this.bufferModified = true;
    this.setCursorInsert(line, col + ch.length);
    this.changed();
  }

  private insertNewline(): void {
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    const col = Math.min(this.cursor.col, s.length);
    const before = s.slice(0, col);
    const after = s.slice(col);
    let indent = '';
    if (this.options.autoindent === true) {
      const mm = /^[ \t]*/.exec(before);
      indent = mm ? mm[0] : '';
    }
    this.lines.splice(line, 1, before, indent + after);
    this.bufferModified = true;
    this.replaceBack = [];
    this.setCursorInsert(line + 1, indent.length);
    this.changed();
  }

  private backspaceInsert(): void {
    const line = this.cursor.line;
    const col = this.cursor.col;
    if (this.mode === 'replace' && this.replaceBack.length > 0) {
      const orig = this.replaceBack.pop() as string;
      const s = this.lines[line] ?? '';
      const at = Math.max(0, col - 1);
      this.lines[line] = s.slice(0, at) + orig + s.slice(col);
      this.setCursorInsert(line, at);
      this.changed();
      return;
    }
    if (col > 0) {
      const s = this.lines[line] ?? '';
      this.lines[line] = s.slice(0, col - 1) + s.slice(col);
      this.setCursorInsert(line, col - 1);
    } else if (line > 0) {
      const prev = this.lines[line - 1] ?? '';
      const cur = this.lines[line] ?? '';
      this.lines.splice(line - 1, 2, prev + cur);
      this.setCursorInsert(line - 1, prev.length);
    }
    this.bufferModified = true;
    this.changed();
  }

  private deleteForwardInsert(): void {
    const line = this.cursor.line;
    const col = this.cursor.col;
    const s = this.lines[line] ?? '';
    if (col < s.length) {
      this.lines[line] = s.slice(0, col) + s.slice(col + 1);
    } else if (line < this.lastLine()) {
      const next = this.lines[line + 1] ?? '';
      this.lines.splice(line, 2, s + next);
    }
    this.bufferModified = true;
    this.changed();
  }

  private deleteWordBeforeInsert(): void {
    const line = this.cursor.line;
    let s = this.lines[line] ?? '';
    let col = this.cursor.col;
    if (col === 0) { this.backspaceInsert(); return; }
    let start = col;
    while (start > 0 && (s[start - 1] === ' ' || s[start - 1] === '\t')) start--;
    while (start > 0 && !(s[start - 1] === ' ' || s[start - 1] === '\t')) start--;
    s = s.slice(0, start) + s.slice(col);
    this.lines[line] = s;
    this.bufferModified = true;
    this.setCursorInsert(line, start);
    this.changed();
  }

  private deleteToLineStartInsert(): void {
    const line = this.cursor.line;
    const s = this.lines[line] ?? '';
    const col = this.cursor.col;
    if (col === 0) {
      if (line === 0) return;
      const prev = this.lines[line - 1] ?? '';
      this.lines.splice(line - 1, 2, prev + s);
      this.setCursorInsert(line - 1, prev.length);
    } else {
      this.lines[line] = s.slice(col);
      this.setCursorInsert(line, 0);
    }
    this.bufferModified = true;
    this.changed();
  }

  // ======================================================================
  // Visual mode
  // ======================================================================

  private visualAwaitingReplace = false;
  private lastVisualRange: { a: Cursor; b: Cursor; linewise: boolean } | null = null;

  private startVisual(linewise: boolean): void {
    this.visualStart = { ...this.cursor };
    this.mode = linewise ? 'visual-line' : 'visual';
    this.count = 0;
    this.changed();
  }

  private exitVisual(): void {
    if (this.visualStart) this.lastVisualRange = this.visualRegion();
    this.visualStart = null;
    this.mode = 'normal';
    this.count = 0;
  }

  private visualRegion(): { a: Cursor; b: Cursor; linewise: boolean } {
    const start = this.visualStart ?? this.cursor;
    const linewise = this.mode === 'visual-line';
    const startFirst = start.line < this.cursor.line
      || (start.line === this.cursor.line && start.col <= this.cursor.col);
    let a: Cursor = startFirst ? { ...start } : { ...this.cursor };
    let b: Cursor = startFirst ? { ...this.cursor } : { ...start };
    if (linewise) {
      a = { line: a.line, col: 0 };
      b = { line: b.line, col: Math.max(0, this.lineLen(b.line) - 1) };
    }
    return { a, b, linewise };
  }

  private clampCursor(line: number, col: number): void {
    const l = Math.max(0, Math.min(line, this.lastLine()));
    const len = this.lineLen(l);
    this.cursor = { line: l, col: Math.max(0, Math.min(col, Math.max(0, len - 1))) };
  }

  private applyVisualOperator(op: string): void {
    const sel = this.visualRegion();
    this.exitVisual();
    this.pushUndo();
    const text = this.regionText(sel.a, sel.b, sel.linewise);
    const register = this.pendingRegister;
    this.pendingRegister = null;
    switch (op) {
      case 'y':
        this.storeYank(text, sel.linewise, register);
        this.setCursorNormal(sel.a.line, sel.a.col);
        break;
      case 'd':
        this.storeDelete(text, sel.linewise, register);
        this.removeRegion(sel.a, sel.b, sel.linewise);
        break;
      case 'c':
        this.storeDelete(text, sel.linewise, register);
        this.removeRegion(sel.a, sel.b, sel.linewise);
        if (sel.linewise) {
          const at = Math.min(sel.a.line, this.lines.length);
          this.lines.splice(at, 0, '');
          this.startInsertAt(at, 0);
        } else {
          this.startInsertAt(sel.a.line, sel.a.col);
        }
        break;
      case '>':
        this.shiftLines(sel.a.line, sel.b.line, 1);
        this.setCursorNormal(sel.a.line, this.firstNonBlank(sel.a.line));
        break;
      case '<':
        this.shiftLines(sel.a.line, sel.b.line, -1);
        this.setCursorNormal(sel.a.line, this.firstNonBlank(sel.a.line));
        break;
      case '=':
        this.setCursorNormal(sel.a.line, sel.a.col);
        break;
      case '~':
        this.insertRegion(sel.a, sel.b, sel.linewise, this.swapCase(text));
        break;
      case 'U':
        this.insertRegion(sel.a, sel.b, sel.linewise, text.toUpperCase());
        break;
      case 'u':
        this.insertRegion(sel.a, sel.b, sel.linewise, text.toLowerCase());
        break;
      default:
        break;
    }
    if (this.mode !== 'insert') {
      this.inChange = false;
      this.finalizeCommand();
    }
    this.changed();
  }

  private applyVisualReplace(ch: string): void {
    const sel = this.visualRegion();
    this.exitVisual();
    if (ch === '\x1b') { this.finalizeCommand(); return; }
    this.pushUndo();
    const a = sel.a;
    const b = sel.b;
    if (sel.linewise) {
      for (let l = a.line; l <= b.line; l++) {
        const s = this.lines[l] ?? '';
        this.lines[l] = s.length > 0 ? ch.repeat(s.length) : ch;
      }
    } else if (a.line === b.line) {
      const s = this.lines[a.line] ?? '';
      this.lines[a.line] = s.slice(0, a.col) + ch.repeat(Math.max(1, b.col - a.col + 1)) + s.slice(b.col + 1);
    } else {
      for (let l = a.line; l <= b.line; l++) {
        const s = this.lines[l] ?? '';
        if (l === a.line) this.lines[l] = s.slice(0, a.col) + ch.repeat(Math.max(0, s.length - a.col));
        else if (l === b.line) this.lines[l] = ch.repeat(b.col + 1) + s.slice(b.col + 1);
        else this.lines[l] = s.length > 0 ? ch.repeat(s.length) : ch;
      }
    }
    this.setCursorNormal(a.line, a.col);
    this.inChange = false;
    this.finalizeCommand();
    this.changed();
  }

  private applyVisualPaste(): void {
    const reg = this.getRegisterText(this.pendingRegister);
    this.pendingRegister = null;
    const sel = this.visualRegion();
    this.exitVisual();
    if (!reg.text) { this.finalizeCommand(); return; }
    this.pushUndo();
    this.storeDelete(this.regionText(sel.a, sel.b, sel.linewise), sel.linewise, null);
    this.removeRegion(sel.a, sel.b, sel.linewise);
    const line = Math.min(sel.a.line, this.lastLine());
    if (reg.linewise) {
      this.lines.splice(line, 0, ...reg.text.split('\n'));
      this.setCursorNormal(line, this.firstNonBlank(line));
    } else {
      const s = this.lines[line] ?? '';
      const at = Math.min(sel.a.col, s.length);
      const parts = reg.text.split('\n');
      if (parts.length === 1) {
        this.lines[line] = s.slice(0, at) + reg.text + s.slice(at);
        this.setCursorNormal(line, at + Math.max(0, reg.text.length - 1));
      } else {
        const head = s.slice(0, at);
        const tail = s.slice(at);
        const newLines = [head + parts[0], ...parts.slice(1, parts.length - 1), parts[parts.length - 1] + tail];
        this.lines.splice(line, 1, ...newLines);
        this.setCursorNormal(line, at);
      }
    }
    this.inChange = false;
    this.finalizeCommand();
    this.changed();
  }

  private handleVisualKey(ch: string): void {
    if (!this.replaying) this.keySeq += ch;

    if (this.awaitingRegister) {
      this.awaitingRegister = false;
      if (/^[a-zA-Z0-9"+\-_*]$/.test(ch)) this.pendingRegister = ch;
      return;
    }
    if (this.pendingCharSearch) {
      const kind = this.pendingCharSearch;
      this.pendingCharSearch = null;
      const forward = kind === 'f' || kind === 't';
      const till = kind === 't' || kind === 'T';
      this.lastCharSearch = { ch, forward, till };
      const res = this.moveFindChar(ch, Math.max(1, this.count), forward, till);
      this.count = 0;
      if (res) { this.clampCursor(res.line, res.col); this.changed(); }
      return;
    }

    // A mark prefix in visual mode: the letter extends the selection to the
    // mark (`v'a`, `` v`a ``) or records one, exactly as in normal mode. The
    // letter is consumed here so it can never run as a visual command.
    if (this.pendingMark) {
      const kind = this.pendingMark;
      this.pendingMark = null;
      if (ch === '\x1b' || !/^[A-Za-z]$/.test(ch)) { this.cancelPending(); return; }

      if (kind === 'set') {
        this.marks.set(ch, this.cursor.line);
        this.markCols.set(ch, this.cursor.col);
        this.lastMessage = 'Mark ' + ch + ' set';
        this.changed();
        this.finalizeCommand();
        return;
      }

      const motion = this.markMotion(ch, kind);
      if (!motion) {
        this.lastMessage = 'E20: Mark not set';
        this.cancelPending();
        return;
      }
      this.clampCursor(motion.line, motion.col);
      this.changed();
      return;
    }

    if (this.visualAwaitingReplace) {
      this.visualAwaitingReplace = false;
      this.applyVisualReplace(ch);
      return;
    }
    // A pending TEXT OBJECT owns the next key, exactly as in Normal mode: `i`
    // or `a` armed it in the switch below and the key that follows names the
    // object (`vi(`, `vaw`, `vi{`, `vit`). The resolved object replaces the
    // selection instead of being swallowed by the default arm, which is what
    // used to happen: `vi(` leaked the '(' into moveSentenceBackward() and
    // stretched the selection a sentence backwards, so `vi(d` deleted the wrong
    // text rather than the contents of the parentheses.
    if (this.pendingTextObject) {
      const inner = this.pendingTextObject === 'i';

      // A digit between `i`/`a` and the object key counts the object.
      if (ch >= '0' && ch <= '9') {
        this.count = this.count * 10 + (ch.charCodeAt(0) - 48);
        return;
      }

      this.pendingTextObject = null;
      if (ch === '\x1b') { this.cancelPending(); return; }

      const res = this.textObjectMotion(inner, ch, Math.max(1, this.count));
      this.count = 0;
      if (!res) { this.changed(); return; }

      const startLine = res.startLine ?? this.cursor.line;
      const startCol = res.startCol ?? this.cursor.col;

      // An object makes the selection CHARWISE even from Visual-line mode
      // (|v_iw|), and when the selection has not been moved yet the object in
      // its entirety becomes the selection.
      const untouched = this.visualStart !== null
        && this.visualStart.line === this.cursor.line
        && this.visualStart.col === this.cursor.col;
      if (untouched) {
        this.mode = 'visual';
        this.visualStart = { line: startLine, col: startCol };
      }
      this.clampCursor(res.line, res.col);
      this.changed();
      return;
    }

    if (this.pendingPrefix === 'g') {
      this.pendingPrefix = null;
      this.handleVisualGPrefix(ch);
      return;
    }

    if (ch >= '1' && ch <= '9') {
      this.count = this.count * 10 + (ch.charCodeAt(0) - 48);
      return;
    }
    if (ch === '0' && this.count > 0) {
      this.count = this.count * 10;
      return;
    }

    switch (ch) {
      case '\x1b':
        this.exitVisual();
        this.inChange = false;
        this.finalizeCommand();
        this.changed();
        return;
      case 'v':
        this.mode = this.mode === 'visual' ? 'normal' : 'visual';
        if (this.mode === 'normal') { this.exitVisual(); this.finalizeCommand(); }
        this.count = 0;
        this.changed();
        return;
      case 'V':
        this.mode = this.mode === 'visual-line' ? 'normal' : 'visual-line';
        if (this.mode === 'normal') { this.exitVisual(); this.finalizeCommand(); }
        this.count = 0;
        this.changed();
        return;
      // `i` and `a` introduce a text object here too (|v_i| |v_a|), so `vi(`
      // selects the contents of the parentheses and `vaw` a whole word. The
      // object key that follows is consumed by the pendingTextObject branch
      // above, never by the default arm.
      case 'i': this.pendingTextObject = 'i'; this.count = 0; return;
      case 'a': this.pendingTextObject = 'a'; this.count = 0; return;
      case 'o': {
        if (this.visualStart) {
          const t: Cursor = { ...this.cursor };
          this.clampCursor(this.visualStart.line, this.visualStart.col);
          this.visualStart = t;
        }
        this.count = 0;
        this.changed();
        return;
      }
      // Marks work in visual mode too: the prefix swallows the next letter
      // (see the pendingMark branch above), so `v'a` extends the selection to
      // the mark and `ma` records one without leaving visual mode.
      case 'm': this.pendingMark = 'set'; return;
      case '\u0060': this.pendingMark = 'jump'; return;
      case "'": this.pendingMark = 'jump-line'; return;

      case 'd': case 'x': case 'X': case 'D':
        this.applyVisualOperator('d');
        return;
      case 'c': case 's': case 'C': case 'S': case 'R':
        this.applyVisualOperator('c');
        return;
      case 'y': case 'Y':
        this.applyVisualOperator('y');
        return;
      case '~': this.applyVisualOperator('~'); return;
      case 'U': this.applyVisualOperator('U'); return;
      case 'u': this.applyVisualOperator('u'); return;
      case '>': this.applyVisualOperator('>'); return;
      case '<': this.applyVisualOperator('<'); return;
      case '=': this.applyVisualOperator('='); return;
      case 'J': {
        const sel = this.visualRegion();
        this.exitVisual();
        this.setCursorNormal(sel.a.line, 0);
        this.joinLines(sel.b.line - sel.a.line + 1, true);
        return;
      }
      case 'p': case 'P':
        this.applyVisualPaste();
        return;
      case 'r':
        this.visualAwaitingReplace = true;
        return;
      case '"':
        this.awaitingRegister = true;
        return;
      case 'g':
        this.pendingPrefix = 'g';
        return;
      case 'f': case 'F': case 't': case 'T':
        this.pendingCharSearch = ch;
        return;
      case ':': {
        const sel = this.visualRegion();
        this.lastVisualRange = sel;
        this.exitVisual();
        this.enterCmdline(':', "'<,'>");
        return;
      }
      case '/':
        this.enterCmdline('/', '');
        return;
      case '?':
        this.enterCmdline('?', '');
        return;
      default: {
        // Cursor keys extend the selection, like their h/j/k/l counterparts.
        const motion = this.arrowToMotion(ch, this.count)
          ?? this.executeMotion(ch, this.count);
        this.count = 0;
        if (motion) { this.clampCursor(motion.line, motion.col); }
        this.changed();
        return;
      }
    }
  }

  private handleVisualGPrefix(ch: string): void {
    switch (ch) {
      case 'U': this.applyVisualOperator('U'); return;
      case 'u': this.applyVisualOperator('u'); return;
      case '~': this.applyVisualOperator('~'); return;
      case 'J': {
        const sel = this.visualRegion();
        this.exitVisual();
        this.setCursorNormal(sel.a.line, 0);
        this.joinLines(sel.b.line - sel.a.line + 1, false);
        return;
      }
      default: {
        const motion = this.executeGMotion(ch, this.count);
        this.count = 0;
        if (motion) { this.clampCursor(motion.line, motion.col); }
        this.changed();
        return;
      }
    }
  }

  // ======================================================================
  // Command line and Ex commands
  // ======================================================================

  private enterCmdline(type: ':' | '/' | '?', initial: string): void {
    this.count = 0;
    this.opCount = 0;
    this.pendingOperator = null;
    this.pendingPrefix = null;
    this.pendingCharSearch = null;
    this.pendingMark = null;
    this.pendingTextObject = null;
    this.awaitingRegister = false;
    this.pendingRegister = null;
    this.forceKind = null;
    this.awaitingReplace = null;
    this.inChange = false;
    this.cmdlineType = type;
    this.cmdline = initial;
    // The caret starts after any pre-filled text (":'<,'>" opens ready to
    // type the command), and a fresh line never inherits a history walk or a
    // half-armed CTRL-V / CTRL-R from the previous one.
    this.cmdlineCursor = initial.length;
    this.historyIndex = -1;
    this.historyStash = '';
    this.cmdlinePendingLiteral = false;
    this.cmdlinePendingRegister = false;
    this.mode = 'cmdline';
    this.changed();
  }

  private handleCmdlineKey(ch: string): void {
    // ---- leaving the command line ---------------------------------------
    if (ch === '\x1b') {
      this.resetCmdline();
      this.inChange = false;
      this.finalizeCommand();
      this.changed();
      return;
    }

    if (ch === '\r' || ch === '\n') {
      const line = this.cmdline;
      const type = this.cmdlineType;
      this.mode = 'normal';
      this.cmdline = '';
      this.cmdlineCursor = 0;
      this.historyIndex = -1;
      this.historyStash = '';
      this.cmdlinePendingLiteral = false;
      this.cmdlinePendingRegister = false;
      this.inChange = false;
      // Only lines that were actually typed are remembered; a command that
      // came from a mapping is not (|cmdline-history|).
      if (line.trim().length > 0) this.rememberHistory(type, line);
      if (type === ':') this.executeExCommand(line);
      else this.doSearch(line, type === '/');
      this.keySeq = '';
      this.bufferModified = false;
      this.changed();
      return;
    }

    // ---- one-shot prefixes ----------------------------------------------
    // CTRL-V: the next key goes in literally (|c_CTRL-V|).
    if (this.cmdlinePendingLiteral) {
      this.cmdlinePendingLiteral = false;
      this.cmdlineInsert(ch);
      this.changed();
      return;
    }
    // CTRL-R {register}: insert the register's text (|c_CTRL-R|).
    if (this.cmdlinePendingRegister) {
      this.cmdlinePendingRegister = false;
      const text = this.cmdlineRegisterText(ch);
      if (text.length > 0) this.cmdlineInsert(text);
      this.changed();
      return;
    }

    // ---- cursor motion ---------------------------------------------------
    // Arrow and <Home>/<End> arrive as key tokens, so they are matched before
    // anything looks at the first character.
    switch (ch) {
      case '<Left>':
        this.cmdlineCursor = Math.max(0, this.cmdlineCursor - 1);
        this.changed();
        return;
      case '<Right>':
        this.cmdlineCursor = Math.min(this.cmdline.length, this.cmdlineCursor + 1);
        this.changed();
        return;
      case '<Home>':
        this.cmdlineCursor = 0;
        this.changed();
        return;
      case '<End>':
        this.cmdlineCursor = this.cmdline.length;
        this.changed();
        return;
      case '<Up>':
        this.applyHistory(-1);
        this.changed();
        return;
      case '<Down>':
        this.applyHistory(1);
        this.changed();
        return;
      default:
        break;
    }

    const code = ch.charCodeAt(0);

    // CTRL-B / CTRL-E: beginning and end of the command line. CTRL-F is the
    // documented tcsh-style "cursor right" companion of CTRL-B.
    if (code === 2) { this.cmdlineCursor = 0; this.changed(); return; }
    if (code === 5) { this.cmdlineCursor = this.cmdline.length; this.changed(); return; }
    if (code === 6) {
      this.cmdlineCursor = Math.min(this.cmdline.length, this.cmdlineCursor + 1);
      this.changed();
      return;
    }

    // <BS> deletes the character BEFORE the cursor; <Del> the one UNDER it.
    if (code === 8) {
      if (this.cmdlineCursor > 0) this.cmdlineDeleteRange(this.cmdlineCursor - 1, this.cmdlineCursor);
      this.changed();
      return;
    }
    if (code === 127) {
      if (this.cmdlineCursor < this.cmdline.length) {
        this.cmdlineDeleteRange(this.cmdlineCursor, this.cmdlineCursor + 1);
      }
      this.changed();
      return;
    }

    // CTRL-U removes from the cursor back to the START of the line - not the
    // whole line, which the documentation calls the older behaviour.
    if (code === 21) {
      this.cmdlineDeleteRange(0, this.cmdlineCursor);
      this.changed();
      return;
    }

    // CTRL-W deletes the WORD before the cursor.
    if (code === 23) {
      this.cmdlineDeleteRange(this.cmdlineWordStart(), this.cmdlineCursor);
      this.changed();
      return;
    }

    // CTRL-V / CTRL-Q arm a literal insert; CTRL-R arms a register insert.
    if (code === 22 || code === 17) { this.cmdlinePendingLiteral = true; this.changed(); return; }
    if (code === 18) { this.cmdlinePendingRegister = true; this.changed(); return; }

    if (code >= 32 || ch === '\t') {
      this.cmdlineInsert(ch);
      this.changed();
    }
  }

  /** Insert text at the command-line caret and leave it after the text. */
  private cmdlineInsert(text: string): void {
    this.cmdline = this.cmdline.slice(0, this.cmdlineCursor) + text
      + this.cmdline.slice(this.cmdlineCursor);
    this.cmdlineCursor = Math.min(this.cmdline.length, this.cmdlineCursor + text.length);
  }

  /** Delete the [from, to) slice and leave the caret at `from`. */
  private cmdlineDeleteRange(from: number, to: number): void {
    const a = Math.max(0, Math.min(from, this.cmdline.length));
    const b = Math.max(a, Math.min(to, this.cmdline.length));
    this.cmdline = this.cmdline.slice(0, a) + this.cmdline.slice(b);
    this.cmdlineCursor = a;
    this.historyIndex = -1;
  }

  /**
   * Index where the WORD before the caret starts, for CTRL-W.
   *
   * Vim uses 'iskeyword' here; the engine has no such option, so a WORD is a
   * run of identifier characters (letters, digits, underscore, anything
   * non-ASCII) or a run of punctuation, with blanks skipped first - which is
   * what a command-line user expects for ":e src/foo.ts".
   */
  private cmdlineWordStart(): number {
    const s = this.cmdline;
    let i = this.cmdlineCursor;
    const isBlank = (c: string) => c === ' ' || c === '\t';
    const isKeyword = (c: string) => /[0-9A-Za-z_]/.test(c) || c.charCodeAt(0) > 127;
    while (i > 0 && isBlank(s.charAt(i - 1))) i -= 1;
    if (i === 0) return 0;
    const cls = isKeyword(s.charAt(i - 1));
    while (i > 0 && !isBlank(s.charAt(i - 1)) && isKeyword(s.charAt(i - 1)) === cls) i -= 1;
    return i;
  }

  /** The history table that belongs to the current command-line type. */
  private historyTable(type: ':' | '/' | '?'): string[] {
    return type === ':' ? this.cmdHistory : this.searchHistory;
  }

  /**
   * Record a submitted command line.
   *
   * A repeat of an older entry MOVES it to the end instead of storing it
   * twice, so walking the history cannot be polluted by the same command typed
   * over and over. The table is capped by the 'history' option.
   */
  private rememberHistory(type: ':' | '/' | '?', line: string): void {
    if (this.replaying) return;
    const table = this.historyTable(type);
    const at = table.indexOf(line);
    if (at >= 0) table.splice(at, 1);
    table.push(line);
    const rawCap = this.options.history;
    const cap = typeof rawCap === 'number' && rawCap > 0 ? Math.floor(rawCap) : 50;
    while (table.length > cap) table.shift();
  }

  /**
   * Step through the history table: -1 goes back in time, 1 forward.
   *
   * The line being typed is parked the first time <Up> is pressed and restored
   * when the walk passes the newest entry again, which is how Vim lets you
   * start a similar command from an old one.
   */
  private applyHistory(delta: number): void {
    const table = this.historyTable(this.cmdlineType);
    if (table.length === 0) return;
    if (this.historyIndex < 0) {
      this.historyStash = this.cmdline;
      this.historyIndex = table.length;
    }
    let next = this.historyIndex + delta;
    next = Math.max(0, Math.min(next, table.length));
    this.historyIndex = next;
    this.cmdline = next >= table.length ? this.historyStash : table[next];
    this.cmdlineCursor = this.cmdline.length;
  }

  /**
   * Text CTRL-R inserts for `name` (|c_CTRL-R|).
   *
   * Numbered and named registers come from the register store; the special
   * names map to the state the engine actually keeps: '/' is the last search
   * pattern, ':' the last command line and '.' the last inserted text.
   */
  private cmdlineRegisterText(name: string): string {
    if (name === '/') return this.lastSearch ? this.lastSearch.pattern : '';
    if (name === ':') return this.cmdHistory.length > 0 ? this.cmdHistory[this.cmdHistory.length - 1] : '';
    if (name === '.') return this.lastInsertedText;
    if (name === '=') return '';
    if (!/^[a-zA-Z0-9"+\-_*]$/.test(name)) return '';
    return this.getRegisterText(name).text.split('\n').join('\r');
  }

  /** Leave the command line, discarding the line and its pending prefixes. */
  private resetCmdline(): void {
    this.mode = 'normal';
    this.cmdline = '';
    this.cmdlineCursor = 0;
    this.historyIndex = -1;
    this.historyStash = '';
    this.cmdlinePendingLiteral = false;
    this.cmdlinePendingRegister = false;
  }

  /**
   * Line the last jump landed on, for the `''` mark.
   *
   * The engine has no jump list, so this is only ever written by the range
   * parser's own `;` handling; it starts at line 1, like Vim's does when the
   * mark is not in the current buffer.
   */
  private previousJumpLine = 0;

  /**
   * Resolve an Ex range into inclusive buffer lines (|cmdline-ranges|).
   *
   * Supported addresses: `{number}`, `.`, `$`, `%`, `*` (the last visual
   * area), `'a`-`'z` and `'<` / `'>` / `''`, plus `/pat/` and `?pat?` searched
   * forward and backward. Every address may be followed by `+N` / `-N` runs,
   * where a missing number counts as one and repeats accumulate. Addresses are
   * separated by ',' or ';'; a ';' moves the cursor before the next address is
   * interpreted, which is the whole difference between the two.
   */
  private resolveRange(spec: string): { from: number; to: number } {
    const text = spec.trim();
    const clamp = (n: number): number => Math.max(0, Math.min(n, this.lastLine()));

    if (text.length === 0) return { from: this.cursor.line, to: this.cursor.line };
    if (text === '%') return { from: 0, to: this.lastLine() };
    if (text === '*') {
      if (this.lastVisualRange) {
        return {
          from: clamp(Math.min(this.lastVisualRange.a.line, this.lastVisualRange.b.line)),
          to: clamp(Math.max(this.lastVisualRange.a.line, this.lastVisualRange.b.line))
        };
      }
      return { from: this.cursor.line, to: this.cursor.line };
    }

    // ---- split into addresses without breaking a /pattern/ -------------
    const texts: string[] = [];
    const seps: string[] = [];
    let cur = '';
    let i = 0;
    while (i < text.length) {
      const ch = text.charAt(i);
      if (ch === ',' || ch === ';') {
        texts.push(cur);
        seps.push(ch);
        cur = '';
        i += 1;
        continue;
      }
      if (ch === '/' || ch === '?') {
        let close = -1;
        for (let k = i + 1; k < text.length; k++) {
          const c = text.charAt(k);
          if (c === '\\') { k += 1; continue; }
          if (c === ch) { close = k; break; }
        }
        if (close < 0) { cur += text.slice(i); i = text.length; continue; }
        cur += text.slice(i, close + 1);
        i = close + 1;
        continue;
      }
      cur += ch;
      i += 1;
    }
    texts.push(cur);

    // ---- evaluate -------------------------------------------------------
    let from = this.cursor.line;
    let to = this.cursor.line;
    for (let k = 0; k < texts.length; k++) {
      const line = this.evaluateAddress(texts[k]);
      if (k === 0) {
        from = line;
        to = line;
      } else if (k === texts.length - 1 || texts.length === 2) {
        to = line;
      } else {
        // Too many comma-separated addresses: the leftmost ones are ignored,
        // so only the last two are kept (the docs -2,+,-2,. example).
        from = line;
        to = line;
      }
      // ';' sets the cursor before the NEXT address is interpreted.
      if (k < seps.length && seps[k] === ';') this.cursor.line = clamp(line);
    }

    if (from > to) { const t = from; from = to; to = t; }
    return { from: clamp(from), to: clamp(to) };
  }

  /** Resolve ONE range address, including any trailing offsets. */
  private evaluateAddress(raw: string): number {
    const clamp = (n: number): number => Math.max(0, Math.min(n, this.lastLine()));
    const s = raw.trim();
    if (s.length === 0) return this.cursor.line;

    let line = this.cursor.line;
    let j = 0;
    const ch = s.charAt(0);

    if (ch === '.') {
      line = this.cursor.line;
      j = 1;
    } else if (ch === '$') {
      line = this.lastLine();
      j = 1;
    } else if (ch === '*') {
      if (this.lastVisualRange) {
        line = Math.max(this.lastVisualRange.a.line, this.lastVisualRange.b.line);
      }
      j = 1;
    } else if (ch === "'") {
      const mark = s.charAt(1);
      j = 2;
      if (mark === '<') {
        line = this.lastVisualRange
          ? Math.min(this.lastVisualRange.a.line, this.lastVisualRange.b.line)
          : this.cursor.line;
      } else if (mark === '>') {
        line = this.lastVisualRange
          ? Math.max(this.lastVisualRange.a.line, this.lastVisualRange.b.line)
          : this.cursor.line;
      } else if (mark === "'") {
        line = this.previousJumpLine;
      } else {
        const stored = this.marks.get(mark);
        if (stored != null) line = stored;
      }
    } else if (ch === '/' || ch === '?') {
      let close = -1;
      for (let k = 1; k < s.length; k++) {
        const c = s.charAt(k);
        if (c === '\\') { k += 1; continue; }
        if (c === ch) { close = k; break; }
      }
      const pat = close < 0 ? s.slice(1) : s.slice(1, close);
      j = close < 0 ? s.length : close + 1;
      const found = this.findAddressLine(pat, ch === '/');
      if (found !== null) line = found;
    } else if (ch >= '0' && ch <= '9') {
      let digits = '';
      while (j < s.length && s.charAt(j) >= '0' && s.charAt(j) <= '9') {
        digits += s.charAt(j);
        j += 1;
      }
      line = parseInt(digits, 10) - 1;
    }
    // Otherwise there is no base, so the offsets start from the current line -
    // which is what ':.,.+2' and ':-1,+1' rely on.

    // ---- offsets: any run of +N / -N / ++ / -- -------------------------
    while (j < s.length) {
      const sign = s.charAt(j);
      if (sign !== '+' && sign !== '-') { j += 1; continue; }
      j += 1;
      let digits = '';
      while (j < s.length && s.charAt(j) >= '0' && s.charAt(j) <= '9') {
        digits += s.charAt(j);
        j += 1;
      }
      const amount = digits.length > 0 ? parseInt(digits, 10) : 1;
      line += sign === '+' ? amount : -amount;
    }

    return clamp(line);
  }

  /**
   * Line of the first match of a /pat/ or ?pat? address, or null.
   *
   * A pattern address never matches the CURRENT line (|:range-pattern|), and an
   * empty pattern means the last search.
   */
  private findAddressLine(pattern: string, forward: boolean): number | null {
    const pat = pattern.length > 0
      ? pattern
      : (this.lastSearch ? this.lastSearch.pattern : '');
    if (pat.length === 0) return null;
    const re = compileVimRegExp(pat, {
      ignorecase: this.options.ignorecase === true,
      smartcase: this.options.smartcase === true,
      previousSubstitute: this.lastSubstituteText
    });
    if (!re) return null;
    const total = this.lines.length;
    for (let step = 1; step <= total; step++) {
      const l = forward ? this.cursor.line + step : this.cursor.line - step;
      if (l < 0 || l >= total) break;
      if (this.findMatchAt(re, this.lines[l] ?? '', 0, true)) return l;
    }
    return null;
  }

  private gotoLine(n: number): void {
    const line = Math.max(0, Math.min(n, this.lastLine()));
    this.setCursorNormal(line, this.firstNonBlank(line));
    this.changed();
  }

  private writeBuffer(_path?: string): void {
    this.bufferModified = false;
    this.changed();
  }

  private editFile(path: string): void {
    if (!path) return;
    if (!this.fs) return;
    try {
      if (!this.fs.existsSync(path)) return;
      this.setText(this.fs.readFile(path, 'utf8'));
      this.bufferModified = false;
      this.changed();
    } catch { /* ignore unreadable file */ }
  }

  /**
   * Split a command body that BEGINS with a delimiter into pattern and rest.
   *
   * `:g/foo/d` and `:sort /bar/` both hand the parser a body whose first
   * character is the delimiter: everything up to the matching, unescaped
   * delimiter is the pattern and whatever follows it is the rest. Returns null
   * when the delimiter is one E146 forbids or no closing delimiter is present,
   * which the callers report as an error instead of guessing.
   */
  private splitDelimited(body: string): { pattern: string; rest: string } | null {
    const text = body.replace(/^[ \t]+/, '');
    if (text.length === 0) return null;
    const delim = text.charAt(0);
    // E146: not an alphanumeric, a backslash, a double quote or '|'.
    if (delim === '"' || /[A-Za-z0-9\\|]/.test(delim)) return null;

    let pattern = '';
    let i = 1;
    let closed = false;
    while (i < text.length) {
      const c = text.charAt(i);
      if (c === '\\' && i + 1 < text.length) {
        const nxt = text.charAt(i + 1);
        if (nxt === delim) { pattern += delim; i += 2; continue; }
        pattern += c + nxt;
        i += 2;
        continue;
      }
      if (c === delim) { closed = true; i += 1; break; }
      pattern += c;
      i += 1;
    }
    if (!closed) return null;
    return { pattern, rest: text.slice(i) };
  }

  /**
   * Split the argument of a `:substitute` command into its parts.
   *
   * `rest` is what follows the command name, so `:s/foo/bar/g 5` arrives as
   * `/foo/bar/g 5`. Three documented forms are recognised (|:substitute|):
   *
   *   `/pat/repl/flags [count]`  an explicit pattern
   *   ` g [count]`               flags only, repeating the previous pattern
   *   `{delim}pat`               replacement omitted, so the match is deleted
   *
   * `replacement` is null when the text does not give one - that means 'reuse
   * the previous substitute string' and must stay distinct from a genuinely
   * empty replacement, because `:s/foo/` really replaces with nothing.
   */
  private parseSubstitute(rest: string): {
    pattern: string;
    replacement: string | null;
    flags: string;
    count: number;
  } | null {
    if (rest.length === 0) return null;

    // Flags and count only: `:s g 5`.
    if (rest.charAt(0) === ' ' || rest.charAt(0) === '\t') {
      const tail = this.parseSubFlags(rest);
      if (tail.flags.length === 0 && tail.count === 0) return null;
      return { pattern: '', replacement: null, flags: tail.flags, count: tail.count };
    }

    const delim = rest.charAt(0);
    // E146: not an alphanumeric, a backslash, a double quote or '|'.
    if (/[A-Za-z0-9\\"|]/.test(delim)) return null;

    const parts: string[] = [];
    let cur = '';
    let i = 1;
    while (i < rest.length) {
      const c = rest.charAt(i);
      if (c === '\\' && i + 1 < rest.length) {
        const nxt = rest.charAt(i + 1);
        // A backslash only hides the delimiter itself; every other backslash
        // belongs to the pattern or replacement and is kept as typed, so group
        // parentheses, back references and the newline escape still reach the
        // pattern and replacement engines.
        if (nxt === delim) { cur += delim; i += 2; continue; }
        cur += c + nxt;
        i += 2;
        continue;
      }
      if (c === delim) {
        parts.push(cur);
        cur = '';
        i += 1;
        if (parts.length === 2) break;
        continue;
      }
      cur += c;
      i += 1;
    }
    if (parts.length < 2) parts.push(cur);

    const tail = this.parseSubFlags(rest.slice(i));
    return {
      pattern: parts[0],
      // One delimiter only means the replacement was omitted entirely.
      replacement: parts.length >= 2 ? parts[1] : null,
      flags: tail.flags,
      count: tail.count
    };
  }

  /**
   * Read the flag letters and the optional trailing [count] of a substitute.
   *
   * Only the letters of |:s_flags| are accepted; anything else stops the scan
   * so a typo is not silently swallowed as a flag.
   */
  private parseSubFlags(text: string): { flags: string; count: number } {
    let flags = '';
    let count = 0;
    let i = 0;
    while (i < text.length) {
      const c = text.charAt(i);
      if (c === ' ' || c === '\t') { i += 1; continue; }
      if ('&cgiInpelr#'.indexOf(c) >= 0) { flags += c; i += 1; continue; }
      if (c >= '0' && c <= '9') {
        let digits = '';
        while (i < text.length && text.charAt(i) >= '0' && text.charAt(i) <= '9') {
          digits += text.charAt(i);
          i += 1;
        }
        count = parseInt(digits, 10);
        continue;
      }
      break;
    }
    return { flags, count };
  }

  // The old expandReplacement helper lived here. It emitted '\r' as a literal
  // carriage return (so `:%s/$/\r/` never split a line) and knew nothing of
  // ~, \u \U \l \L or the nomagic inversions of & and ~; the module-level
  // expandVimReplacement() now expands replacements and returns one entry per
  // resulting line.

  /**
   * Run one `:substitute` command over a line range.
   *
   * This is the single entry point for every documented form - `:s/pat/repl/`,
   * `:s` with no arguments, `:&`, `:&&`, `:~`, `:sno` and `:sm` - with or
   * without a [count]. The flags of |:s_flags| decide what happens:
   *
   *   g   every occurrence on a line     i / I  force ignore-case on / off
   *   n   count only, never edit          e      no error when nothing matches
   *   c   confirm every match             p # l  print what was changed
   *   r   prefer the last SEARCH pattern  &      keep the previous flags
   *
   * `replacement === null` means "reuse the previous substitute string"; an
   * empty string is a genuine empty replacement and deletes the match.
   */
  private runSubstitute(
    pattern: string,
    replacement: string | null,
    flags: string,
    count: number,
    from: number,
    to: number
  ): void {
    // [&] keeps the previous flags and has to come first.
    let effFlags = flags;
    if (effFlags.charAt(0) === '&') {
      effFlags = (this.lastSubstitute ? this.lastSubstitute.flags : '') + effFlags.slice(1);
    }

    // ---- resolve the pattern -------------------------------------------
    let pat = pattern;
    if (pat.length === 0) {
      const preferSearch = effFlags.indexOf('r') >= 0;
      if (preferSearch && this.lastSearch) pat = this.lastSearch.pattern;
      else if (this.lastSubstitute) pat = this.lastSubstitute.pattern;
      else if (this.lastSearch) pat = this.lastSearch.pattern;
    }
    if (pat.length === 0) {
      this.lastMessage = 'E35: No previous regular expression';
      this.changed();
      return;
    }

    // ---- resolve the replacement ---------------------------------------
    const replacementText = replacement === null
      ? (this.lastSubstitute ? this.lastSubstitute.replacement : '')
      : replacement;

    const probe = compileVimRegExp(pat, {
      flags: effFlags,
      ignorecase: this.options.ignorecase === true,
      smartcase: this.options.smartcase === true,
      previousSubstitute: this.lastSubstituteText
    });
    if (!probe) {
      this.lastMessage = 'E54: Invalid pattern: ' + pat;
      this.changed();
      return;
    }

    // Remember it even when nothing matches, so `:&` can repeat the attempt.
    this.lastSubstitute = { pattern: pat, replacement: replacementText, flags: effFlags };

    // ---- range, with [count] extending it -------------------------------
    const start = Math.max(0, Math.min(from, this.lastLine()));
    let end = Math.max(start, Math.min(to, this.lastLine()));
    if (count > 0) end = Math.min(this.lastLine(), end + count - 1);

    // 'gdefault' makes [g] the default, so the flag then switches it OFF.
    const hasG = effFlags.indexOf('g') >= 0;
    const globalReplace = this.options.gdefault === true ? !hasG : hasG;

    // ---- [n]: report the count, change nothing --------------------------
    if (effFlags.indexOf('n') >= 0) {
      let matches = 0;
      let linesMatched = 0;
      for (let l = start; l <= end; l++) {
        const n = this.countMatches(probe, this.lines[l] ?? '');
        if (n > 0) { matches += n; linesMatched += 1; }
      }
      this.lastMessage = matches === 0
        ? 'E486: Pattern not found: ' + pat
        : matches + (matches === 1 ? ' match on ' : ' matches on ')
          + linesMatched + (linesMatched === 1 ? ' line' : ' lines');
      this.changed();
      return;
    }

    // ---- [c]: ask about every match -------------------------------------
    if (effFlags.indexOf('c') >= 0) {
      this.confirm = {
        pattern: pat,
        replacement: replacementText,
        flags: effFlags,
        globalReplace,
        endLine: end,
        line: start,
        from: 0,
        done: 0,
        applyRest: false
      };
      this.advanceConfirm();
      return;
    }

    // ---- plain run -------------------------------------------------------
    this.pushUndo();
    const rebuilt: string[] = [];
    let total = 0;
    let changedRow = start;
    for (let l = start; l <= end; l++) {
      const res = this.substituteLine(
        this.lines[l] ?? '', probe, replacementText, effFlags, globalReplace
      );
      if (res.count > 0) {
        total += res.count;
        changedRow = start + rebuilt.length;
      }
      for (const piece of res.pieces) rebuilt.push(piece);
    }

    if (total === 0) {
      // Nothing matched: drop the snapshot just taken so a no-op :s does not
      // leave an undo step behind.
      this.undoStack.pop();
      this.inChange = false;
      this.lastMessage = effFlags.indexOf('e') >= 0
        ? ''
        : 'E486: Pattern not found: ' + pat;
      this.changed();
      return;
    }

    this.lines.splice(start, end - start + 1, ...rebuilt);
    if (this.lines.length === 0) this.lines = [''];
    // `~` in a LATER command stands for this replacement, but it must not stand
    // for itself while this one is being expanded, hence the late assignment.
    this.lastSubstituteText = replacementText;

    const row = Math.min(changedRow, this.lastLine());
    this.setCursorNormal(row, this.firstNonBlank(row));
    this.inChange = false;
    this.finalizeCommand();

    const printed = this.describeLine(row, effFlags);
    this.lastMessage = printed.length > 0
      ? printed
      : total + (total === 1 ? ' substitution' : ' substitutions');
    this.changed();
  }

  /**
   * Apply a substitute to ONE line.
   *
   * The result is a list of lines rather than one string, because a replacement
   * containing a line break really splits the line (|sub-replace-special|).
   */
  private substituteLine(
    text: string,
    re: RegExp,
    replacement: string,
    flags: string,
    globalReplace: boolean
  ): { pieces: string[]; count: number } {
    const out: string[] = [];
    let current = '';
    let count = 0;
    let from = 0;

    while (from <= text.length) {
      const m = this.findSubMatch(re, text, from);
      if (!m) break;
      current += text.slice(from, m.index);
      const expanded = expandVimReplacement(
        replacement, m.text, m.groups, this.lastSubstituteText, flags
      );
      current += expanded[0];
      for (let k = 1; k < expanded.length; k++) {
        out.push(current);
        current = expanded[k];
      }
      count += 1;
      from = m.index + Math.max(1, m.text.length);
      if (!globalReplace) break;
    }

    current += text.slice(Math.min(from, text.length));
    out.push(current);
    return { pieces: out, count };
  }

  /** First match at or after `from`, with its capture groups as strings. */
  private findSubMatch(
    re: RegExp,
    text: string,
    from: number
  ): { index: number; text: string; groups: string[] } | null {
    const g = new RegExp(re.source, re.flags.indexOf('g') >= 0 ? re.flags : re.flags + 'g');
    g.lastIndex = Math.max(0, from);
    let m: RegExpExecArray | null;
    while ((m = g.exec(text)) !== null) {
      if (m[0].length === 0) { g.lastIndex += 1; continue; }
      const groups: string[] = [];
      for (let i = 1; i < m.length; i++) groups.push(m[i] ?? '');
      return { index: m.index, text: m[0], groups };
    }
    return null;
  }

  /** How many non-empty matches of `re` the text contains. */
  private countMatches(re: RegExp, text: string): number {
    let n = 0;
    let from = 0;
    while (from <= text.length) {
      const m = this.findSubMatch(re, text, from);
      if (!m) break;
      n += 1;
      from = m.index + Math.max(1, m.text.length);
    }
    return n;
  }

  /**
   * Format one line for the [p], [#] and [l] substitute flags (|ex-flags|).
   * Returns an empty string when none of them is present.
   */
  private describeLine(lineIndex: number, flags: string): string {
    const wantsPrint = flags.indexOf('p') >= 0
      || flags.indexOf('#') >= 0
      || flags.indexOf('l') >= 0;
    if (!wantsPrint) return '';

    const text = this.lines[lineIndex] ?? '';
    let shown = text;
    if (flags.indexOf('l') >= 0) {
      shown = '';
      for (const ch of text) {
        if (ch === '\t') shown += '^I';
        else if (ch === '\x1b') shown += '^[';
        else shown += ch;
      }
      shown += '$';
    }
    return flags.indexOf('#') >= 0 ? (lineIndex + 1) + '\t' + shown : shown;
  }

  // ---- `:s///c` confirm mode -------------------------------------------

  /** Compile the pattern of the substitute currently being confirmed. */
  private confirmRegExp(): RegExp | null {
    const st = this.confirm;
    if (!st) return null;
    return compileVimRegExp(st.pattern, {
      flags: st.flags,
      ignorecase: this.options.ignorecase === true,
      smartcase: this.options.smartcase === true,
      previousSubstitute: this.lastSubstituteText
    });
  }

  /**
   * Park the cursor on the next match of a confirm run and ask about it.
   *
   * When the range is exhausted the run finishes and reports how many
   * substitutions were made.
   */
  private advanceConfirm(): void {
    const st = this.confirm;
    if (!st) return;
    const re = this.confirmRegExp();
    if (!re) { this.finishConfirm(); return; }

    while (st.line <= st.endLine && st.line <= this.lastLine()) {
      const text = this.lines[st.line] ?? '';
      const m = this.findSubMatch(re, text, st.from);
      if (m) {
        this.setCursorNormal(st.line, m.index);
        this.lastMessage = 'replace with \'' + st.replacement + '\' (y/n/a/q/l)?';
        this.changed();
        return;
      }
      st.line += 1;
      st.from = 0;
    }
    this.finishConfirm();
  }

  /** Replace the match the confirm run is parked on. */
  private applyConfirmCurrent(): void {
    const st = this.confirm;
    if (!st) return;
    const re = this.confirmRegExp();
    if (!re) return;
    const text = this.lines[st.line] ?? '';
    const m = this.findSubMatch(re, text, st.from);
    if (!m) return;

    // The first real change opens the undo block for the whole run.
    if (st.done === 0) this.pushUndo();

    const expanded = expandVimReplacement(
      st.replacement, m.text, m.groups, this.lastSubstituteText, st.flags
    );
    const head = text.slice(0, m.index);
    const tail = text.slice(m.index + Math.max(1, m.text.length));
    const pieces: string[] = [head + expanded[0]];
    for (let k = 1; k < expanded.length; k++) pieces.push(expanded[k]);
    pieces[pieces.length - 1] += tail;

    this.lines.splice(st.line, 1, ...pieces);
    st.done += 1;
    this.bufferModified = true;

    // Resume after the replacement, in the LAST line it produced.
    st.endLine += pieces.length - 1;
    st.line = st.line + pieces.length - 1;
    st.from = pieces.length === 1
      ? head.length + expanded[0].length
      : expanded[expanded.length - 1].length;
    this.changed();
  }

  /** Leave the parked match alone and move on. */
  private skipConfirmCurrent(): void {
    const st = this.confirm;
    if (!st) return;
    const re = this.confirmRegExp();
    if (!re) return;
    const text = this.lines[st.line] ?? '';
    const m = this.findSubMatch(re, text, st.from);
    if (!m) return;
    st.from = m.index + Math.max(1, m.text.length);
    this.advanceConfirm();
  }

  /** Apply every remaining match without asking ([a] and [l]). */
  private confirmAutoRest(): void {
    const st = this.confirm;
    if (!st) return;
    let guard = 0;
    while (st.line <= st.endLine && guard < 100000) {
      guard += 1;
      const re = this.confirmRegExp();
      if (!re) break;
      const m = this.findSubMatch(re, this.lines[st.line] ?? '', st.from);
      if (!m) { st.line += 1; st.from = 0; continue; }
      const beforeLine = st.line;
      const beforeFrom = st.from;
      this.applyConfirmCurrent();
      // applyConfirmCurrent always leaves st.from past the match, so this is a
      // belt-and-braces guard against a zero-width match looping forever.
      if (st.line === beforeLine && st.from === beforeFrom) st.from += 1;
    }
    this.finishConfirm();
  }

  /**
   * Answer the confirm prompt.
   *
   * Keys per |:s_c|: y replace this one, n skip it, a replace this and all
   * remaining, l like a then quit, q or <Esc> stop. Anything else is swallowed
   * so a stray key cannot reach the buffer while the prompt is open.
   */
  private handleConfirmKey(ch: string): boolean {
    const st = this.confirm;
    if (!st) return false;
    const key = ch.charAt(0);

    if (key === '\x1b' || key === 'q') { this.finishConfirm(); return true; }
    if (key === 'y') { this.applyConfirmCurrent(); this.advanceConfirm(); return true; }
    if (key === 'n') { this.skipConfirmCurrent(); return true; }
    if (key === 'a' || key === 'l') {
      st.applyRest = true;
      this.applyConfirmCurrent();
      this.confirmAutoRest();
      return true;
    }
    return true;
  }

  /** Close a confirm run and report its result. */
  private finishConfirm(): void {
    const st = this.confirm;
    this.confirm = null;
    this.inChange = false;
    this.finalizeCommand();
    if (st) {
      this.lastSubstituteText = st.replacement;
      this.lastMessage = st.done + (st.done === 1 ? ' substitution' : ' substitutions');
    }
    this.changed();
  }

  private executeExCommand(raw: string): void {
    const input = raw.trim();
    if (input.length === 0) { this.inChange = false; return; }

    if (/^\d+$/.test(input)) { this.gotoLine(parseInt(input, 10) - 1); return; }
    if (input === '$') { this.gotoLine(this.lastLine()); return; }

    let rangeSpec = '';
    let rest = input;
    if (input.startsWith("'<,'>")) {
      rangeSpec = "'<,'>";
      rest = input.slice(5).replace(/^\s+/, '');
    } else if (input.charAt(0) === '%') {
      rangeSpec = '%';
      rest = input.slice(1).replace(/^\s+/, '');
    } else {
      let j = 0;
      while (j < input.length && /[0-9.$+\- ,]/.test(input.charAt(j))) j++;
      const cand = input.slice(0, j).replace(/\s+$/, '');
      if (cand.length > 0 && /[0-9.$]/.test(cand)) {
        rangeSpec = cand;
        rest = input.slice(cand.length).replace(/^\s+/, '');
      }
    }

    const range = this.resolveRange(rangeSpec);
    const cmd = rest;
    const lower = cmd.toLowerCase();

    if (lower === '' && (rangeSpec === '%' || rangeSpec.length > 0)) {
      this.gotoLine(range.to);
      return;
    }

    if (/^(wq!?|x|x!|xit|exit)$/.test(lower)) {
      this.writeBuffer();
      this.quitRequested = true;
      return;
    }
    if (/^(q|q!|quit|quit!|qa|qa!)$/.test(lower)) {
      this.quitRequested = true;
      return;
    }
    if (/^w!?(\s|$)/.test(lower) || lower === 'w' || lower === 'w!') {
      this.writeBuffer(cmd.replace(/^w!?\s*/, '').trim());
      return;
    }
    if (/^e!?(\s|$)/.test(lower) || lower === 'e' || lower === 'e!') {
      this.editFile(cmd.replace(/^e!?\s*/, '').trim());
      return;
    }
    if (lower === 'set') return;
    if (/^set\s+/.test(lower)) { this.applySetCommand(cmd.slice(3).trim()); return; }
    if (/^setlocal\s+/.test(lower)) { this.applySetCommand(cmd.slice(8).trim()); return; }
    if (/^noset\s+/.test(lower)) {
      const name = cmd.slice(6).trim();
      this.options[name] = false;
      this.changed();
      return;
    }
    // ':noh[lsearch]' - clear the search highlight WITHOUT changing the
    // 'hlsearch' option, and only until the next search (see the
    // searchHighlightOff note). This used to be a plain `return`, so the
    // command was accepted and did nothing at all: with every match painted
    // the user had no way to turn the paint off for one search.
    if (/^noh(lsearch)?$/.test(lower)) {
      this.searchHighlightOff = true;
      this.lastMessage = '';
      this.changed();
      return;
    }

    // ---- marks ---------------------------------------------------------
    // ':marks' must be claimed before ':mark', or "marks" would parse as the
    // mark command applied to the letter "s".
    if (/^marks$/.test(lower)) {
      const parts: string[] = [];
      this.marks.forEach((line, name) => parts.push(name + '  ' + (line + 1)));
      this.lastMessage = parts.length > 0 ? parts.join('\n') : 'No marks set';
      this.changed();
      return;
    }
    const markMatch = /^(?:mark|k)\s*([A-Za-z])$/.exec(cmd);
    if (markMatch) {
      const name = markMatch[1];
      // |E191|: only a lower-case letter names a mark in this buffer.
      if (!/[a-z]/.test(name)) {
        this.lastMessage = 'E191: Argument must be a letter';
      } else {
        this.marks.set(name, range.to);
        this.lastMessage = '';
      }
      this.changed();
      return;
    }

    // ---- :print, with the # and l ex-flags (|ex-flags|) ----------------
    const printMatch = /^p(?:rint)?([#l]{0,2})$/.exec(lower);
    if (printMatch) {
      const flags = printMatch[1].length > 0 ? printMatch[1] : 'p';
      const out: string[] = [];
      for (let l = range.from; l <= range.to; l++) out.push(this.describeLine(l, flags));
      this.lastMessage = out.join('\n');
      this.gotoLine(range.to);
      this.changed();
      return;
    }

    // ---- :global / :vglobal -------------------------------------------
    // [range]g/pattern/command runs the command on every matching line.
    // ':v' is ':g!' spelled out: the command runs on the lines that do NOT
    // match. The command is the REST OF THE LINE, so a '|' after it belongs to
    // the inner command (|cmdline-lines|).
    const gw = /^([A-Za-z]+)(!?)([\s\S]*)$/.exec(cmd);
    const gwName = gw ? gw[1].toLowerCase() : '';
    const gwBang = gw ? gw[2] : '';
    const gwRest = gw ? gw[3] : '';
    const gwIsG = gwName === 'g' || gwName === 'global';
    const gwIsV = gwName === 'v' || gwName === 'vglobal';
    if (gwIsG || gwIsV) {
      const split = this.splitDelimited(gwRest);
      if (!split) {
        this.lastMessage = 'E146: Cannot use this delimiter, or no pattern given';
        this.changed();
        return;
      }
      const pat = split.pattern.length > 0
        ? split.pattern
        : (this.lastSearch ? this.lastSearch.pattern : '');
      const gre = compileVimRegExp(pat, {
        ignorecase: this.options.ignorecase === true,
        smartcase: this.options.smartcase === true,
        previousSubstitute: this.lastSubstituteText
      });
      if (!gre) {
        this.lastMessage = 'E54: Invalid pattern: ' + pat;
        this.changed();
        return;
      }
      // ':v' inverts the test, ':g!' spells the same thing.
      const invert = gwIsV !== (gwBang === '!');
      const hits: number[] = [];
      for (let l = range.from; l <= range.to; l++) {
        const matched = this.findMatchAt(gre, this.lines[l] ?? '', 0, true) !== null;
        if (matched !== invert) hits.push(l);
      }

      const inner = split.rest.trim();
      if (inner.length === 0) {
        // Without a command, the matching lines are simply printed.
        const out: string[] = [];
        for (const l of hits) out.push(this.describeLine(l, 'p'));
        this.lastMessage = out.length > 0 ? out.join('\n') : 'Pattern not found: ' + pat;
        this.changed();
        return;
      }

      const beforeCursor = { ...this.cursor };
      let shift = 0;
      let ran = 0;
      for (const target of hits) {
        const idx = target + shift;
        if (idx < 0 || idx > this.lastLine()) continue;
        this.setCursorNormal(idx, 0);
        const heightBefore = this.lines.length;
        this.executeExCommand(inner);
        // A command that deleted or added lines shifts everything below it, so
        // the snapshot indices are corrected by the height difference.
        shift += this.lines.length - heightBefore;
        ran += 1;
      }
      if (ran === 0) {
        this.lastMessage = 'Pattern not found: ' + pat;
        this.cursor = beforeCursor;
      } else {
        this.lastMessage = '';
      }
      this.changed();
      return;
    }

    // ---- :sort ---------------------------------------------------------
    // [range]sort[!] [b][i][n][r][u] [/pattern/]
    // '!' reverses, 'n' sorts numerically, 'u' removes duplicate lines, 'i'
    // ignores case and a /pattern/ picks the text to compare.
    if (/^sor(?:t)?(?:!|[a-z]|\/|$)/.test(lower)) {
      let body = cmd.replace(/^sort?/i, '');
      const reverse = body.startsWith('!');
      if (reverse) body = body.slice(1);
      let numeric = false;
      let unique = false;
      let ignoreCase = false;
      while (body.length > 0 && /[binru]/.test(body.charAt(0))) {
        const c = body.charAt(0);
        if (c === 'n') numeric = true;
        else if (c === 'u') unique = true;
        else if (c === 'i') ignoreCase = true;
        body = body.slice(1);
      }
      body = body.trim();

      let keyRe: RegExp | null = null;
      if (body.length > 0) {
        const split = this.splitDelimited(body);
        if (split && split.pattern.length > 0) {
          keyRe = compileVimRegExp(split.pattern, { ignorecase: ignoreCase });
        }
      }
      const keyOf = (line: string): string => {
        if (!keyRe) return line;
        const m = this.findMatchAt(keyRe, line, 0, true);
        return m ? m[0] : '';
      };

      const block = this.lines.slice(range.from, range.to + 1);
      block.sort((a, b) => {
        let cmp: number;
        if (numeric) {
          const na = parseFloat(keyOf(a));
          const nb = parseFloat(keyOf(b));
          cmp = (Number.isFinite(na) ? na : 0) - (Number.isFinite(nb) ? nb : 0);
        } else {
          const ka = ignoreCase ? keyOf(a).toLowerCase() : keyOf(a);
          const kb = ignoreCase ? keyOf(b).toLowerCase() : keyOf(b);
          cmp = ka < kb ? -1 : (ka > kb ? 1 : 0);
        }
        return reverse ? -cmp : cmp;
      });

      let result = block;
      if (unique) {
        result = [];
        for (const line of block) {
          if (result.length === 0 || result[result.length - 1] !== line) result.push(line);
        }
      }

      this.pushUndo();
      this.lines.splice(range.from, range.to - range.from + 1, ...result);
      if (this.lines.length === 0) this.lines = [''];
      this.inChange = false;
      this.finalizeCommand();
      const firstRow = Math.min(range.from, this.lastLine());
      this.setCursorNormal(firstRow, this.firstNonBlank(firstRow));
      this.lastMessage = result.length + (result.length === 1 ? ' line sorted' : ' lines sorted');
      this.changed();
      return;
    }

    // ---- :move / :copy -------------------------------------------------
    // [range]m {address} puts the lines AFTER {address}; {address} 0 means the
    // very top of the buffer. [range]t {address} leaves the source in place.
    const moveMatch = /^(?:move|m|copy|co|t)(!?)(?:\s*([\s\S]*))?$/.exec(cmd);
    if (moveMatch) {
      const verb = cmd.replace(/\s*[\s\S]*$/, '').toLowerCase();
      const destText = (moveMatch[2] ?? '').trim();
      if (destText.length === 0) {
        this.lastMessage = 'E14: Invalid address';
        this.changed();
        return;
      }
      const dest = this.evaluateAddress(destText);
      const toTop = /^0$/.test(destText);
      const block = this.lines.slice(range.from, range.to + 1);
      if (block.length === 0) return;

      this.pushUndo();
      const isCopy = verb === 't' || verb === 'co' || verb === 'copy';
      let insertAt: number;

      if (isCopy) {
        insertAt = toTop ? 0 : dest + 1;
        insertAt = Math.max(0, Math.min(insertAt, this.lines.length));
        this.lines.splice(insertAt, 0, ...block);
      } else {
        this.lines.splice(range.from, block.length);
        insertAt = toTop ? 0 : dest + 1;
        // Removing the block first shifts a lower destination up by its size.
        if (!toTop && dest >= range.from) insertAt -= block.length;
        insertAt = Math.max(0, Math.min(insertAt, this.lines.length));
        this.lines.splice(insertAt, 0, ...block);
      }

      if (this.lines.length === 0) this.lines = [''];
      this.inChange = false;
      this.finalizeCommand();
      const row = Math.min(insertAt, this.lastLine());
      this.setCursorNormal(row, this.firstNonBlank(row));
      this.lastMessage = isCopy
        ? (block.length + (block.length === 1 ? ' line copied' : ' lines copied'))
        : (block.length + (block.length === 1 ? ' line moved' : ' lines moved'));
      this.changed();
      return;
    }

    if (/^normal\s+/.test(cmd)) {
      this.feedKeys(cmd.replace(/^normal\s+/, ''));
      return;
    }
    // ---- :substitute family -------------------------------------------
    // Every documented spelling is routed here (|:substitute|):
    //   :s :su :sub ... :substitute      an explicit pattern
    //   :sno[magic] / :sm[agic]          the same with a forced magic level
    //   :&   repeat the previous substitute, WITHOUT its flags
    //   :&&  the same, keeping its flags (the [&] flag does that)
    //   :~   last search pattern with the previous substitute string
    //   :sg / :sce / ...                 repeat with those flags
    // The abbreviations Vim reserves for other commands (:se = :set,
    // :sn = :snext, ...) are excluded first, so they cannot be mistaken for a
    // substitute (|:substitute-repeat|).
    const subWordMatch = /^[A-Za-z&~]+/.exec(cmd);
    const subWord = subWordMatch ? subWordMatch[0] : '';
    const subLower = subWord.toLowerCase();
    const subReserved = /^(se|scr|scriptnames|sig|sign|sil|silent|sn|snext|sp|split|sl|sleep|sre|srewind)$/.test(subLower);
    const isSubWord = !subReserved && subWord.length > 0 && (
      'substitute'.startsWith(subLower)
      || 'snomagic'.startsWith(subLower)
      || 'smagic'.startsWith(subLower)
      || subWord === '&' || subWord === '&&' || subWord === '~'
    );
    if (isSubWord) {
      // A repeat needs the previous substitute; without one it is an error.
      if ((subWord === '&' || subWord === '&&' || subWord === '~') && !this.lastSubstitute) {
        this.lastMessage = 'E33: No previous substitute regular expression';
        this.changed();
        return;
      }

      const tailText = cmd.slice(subWord.length);
      const tail = this.parseSubFlags(tailText);

      if (subWord === '&' || subWord === '&&' || subWord === '~') {
        // :~ takes its pattern from the last SEARCH instead of the last :s.
        const pat = subWord === '~'
          ? (this.lastSearch ? this.lastSearch.pattern : '')
          : '';
        // ':&&' keeps the old flags through the [&] marker; ':&' does not.
        const flags = subWord === '&&' ? '&' + tail.flags : tail.flags;
        this.runSubstitute(pat, null, flags, tail.count, range.from, range.to);
        return;
      }

      // :sno forces 'nomagic', :sm forces 'magic'.
      const magicSwitch = 'snomagic'.startsWith(subLower) && subLower.length > 1
        ? 'V'
        : ('smagic'.startsWith(subLower) && subLower.length > 1 ? 'v' : '');

      const parsed = this.parseSubstitute(tailText);
      if (parsed) {
        this.runSubstitute(
          parsed.pattern,
          parsed.replacement,
          magicSwitch + parsed.flags,
          parsed.count,
          range.from,
          range.to
        );
        return;
      }

      // Bare ':s' with nothing after it repeats the previous substitute with
      // the previous pattern, replacement and NO remembered flags.
      this.runSubstitute('', null, magicSwitch + tail.flags, tail.count, range.from, range.to);
      return;
    }
    if (/^d(elete)?$/.test(lower)) {
      this.pushUndo();
      const text = this.lines.slice(range.from, range.to + 1).join('\n');
      this.storeDelete(text, true, null);
      this.lines.splice(range.from, range.to - range.from + 1);
      if (this.lines.length === 0) this.lines = [''];
      const line = Math.min(range.from, this.lastLine());
      this.setCursorNormal(line, this.firstNonBlank(line));
      this.inChange = false;
      this.finalizeCommand();
      this.changed();
      return;
    }
    if (/^y(ank)?$/.test(lower)) {
      const text = this.lines.slice(range.from, range.to + 1).join('\n');
      this.storeYank(text, true, null);
      this.changed();
      return;
    }
    if (/^>+$/.test(cmd)) {
      this.pushUndo();
      this.shiftLines(range.from, range.to, 1);
      this.inChange = false;
      this.finalizeCommand();
      this.changed();
      return;
    }
    if (/^<+$/.test(cmd)) {
      this.pushUndo();
      this.shiftLines(range.from, range.to, -1);
      this.inChange = false;
      this.finalizeCommand();
      this.changed();
      return;
    }
    if (/^j(oin)?!?$/.test(lower)) {
      this.setCursorNormal(range.from, 0);
      this.joinLines(range.to - range.from + 1, !/!/.test(cmd));
      return;
    }
    if (/^\d+$/.test(cmd)) { this.gotoLine(parseInt(cmd, 10) - 1); return; }
    if (cmd === '$') { this.gotoLine(this.lastLine()); return; }
  }

  private applySetCommand(spec: string): void {
    const tokens = spec.split(/\s+/);
    for (const token of tokens) {
      if (!token) continue;
      if (token.indexOf('=') >= 0) {
        const eq = token.indexOf('=');
        const name = token.slice(0, eq);
        const raw = token.slice(eq + 1);
        this.options[name] = this.coerceOption(name, raw);
        continue;
      }
      if (token.startsWith('no') && token.length > 2) {
        this.options[token.slice(2)] = false;
        continue;
      }
      if (token.startsWith('inv') && token.length > 3) {
        const name = token.slice(3);
        this.options[name] = !(this.options[name] === true);
        continue;
      }
      if (token.endsWith('!')) {
        this.options[token.slice(0, -1)] = true;
        continue;
      }
      this.options[token] = true;
    }
    // Setting the option back on (':set hlsearch', ':set hlsearch!', ':set
    // invhlsearch' when it was off) revives the paint of the search already in
    // effect - the same rule setOption() applies.
    //
    // The test is on the SPEC, not on the resulting value: the option is true
    // by default, so a value test would make EVERY :set command - ':set
    // number' among them - quietly undo a ':noh'. Only a command that actually names 'hlsearch' may
    // bring the paint back. '\b' is what keeps 'nohlsearch' and 'invhlsearch'
    // out of this branch - in both, 'hlsearch' is preceded by a word character.
    if (this.options['hlsearch'] === true && /\bhlsearch\b/.test(spec)) {
      this.searchHighlightOff = false;
    }
    this.changed();
  }

  // ======================================================================
  // .vimrc loading
  // ======================================================================

  private quitRequested = false;
  private vimVariables = new Map<string, string>();

  public getMappings(): Map<string, string> { return new Map(this.mappings); }
  public getVimVariables(): Map<string, string> { return new Map(this.vimVariables); }
  public isQuitRequested(): boolean { return this.quitRequested; }

  private joinPath(dir: string, name: string): string {
    if (!dir) return name;
    let d = dir;
    while (d.length > 1) {
      const code = d.charCodeAt(d.length - 1);
      if (code === 47 || code === 92) d = d.slice(0, -1);
      else break;
    }
    if (d.length === 0) return name;
    return d + '/' + name;
  }

  private fileExists(path: string): boolean {
    if (!this.fs) return false;
    try { return this.fs.existsSync(path); } catch { return false; }
  }

  /**
   * Directories searched for a vimrc, in priority order:
   *   1. the OS user home - on Windows that is %USERPROFILE%
   *      (with %HOMEDRIVE%%HOMEPATH% as a fallback);
   *   2. the $HOME / %HOME% directory;
   *   3. the current working directory.
   */
  private vimrcDirectories(): string[] {
    const isWindows = /^win/i.test(this.platform) || !!this.env['USERPROFILE'];
    const profile = this.env['USERPROFILE'];
    const drive = this.env['HOMEDRIVE'];
    const homePath = this.env['HOMEPATH'];
    const home = this.env['HOME'];
    const dirs: string[] = [];

    if (isWindows) {
      if (profile) dirs.push(profile);
      if (drive && homePath) dirs.push(drive + homePath);
      if (home) dirs.push(home);
    } else {
      if (home) dirs.push(home);
      if (profile) dirs.push(profile);
    }

    try {
      if (typeof process !== 'undefined' && typeof process.cwd === 'function') {
        const cwd = process.cwd();
        if (cwd) dirs.push(cwd);
      }
    } catch { /* no cwd available */ }

    const seen = new Set<string>();
    const unique: string[] = [];
    for (const d of dirs) {
      if (!d) continue;
      const key = isWindows ? d.toLowerCase() : d;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(d);
    }
    return unique;
  }

  /** Return the first existing vimrc path, or null when none is found. */
  public locateVimrc(): string | null {
    const names = ['.vimrc', '_vimrc'];
    for (const dir of this.vimrcDirectories()) {
      for (const name of names) {
        const full = this.joinPath(dir, name);
        if (this.fileExists(full)) return full;
      }
    }
    return null;
  }

  /** Locate and apply the user's vimrc. Returns true when one was loaded. */
  public loadVimrc(): boolean {
    if (!this.fs) return false;
    const file = this.locateVimrc();
    if (!file) return false;
    try {
      this.applyVimrc(this.fs.readFile(file, 'utf8'));
      return true;
    } catch {
      return false;
    }
  }

  private stripVimrcComment(line: string): string {
    const trimmed = line.replace(/^[ \t]+/, '');
    if (trimmed.length === 0 || trimmed.charAt(0) === '"') return '';
    return line.replace(/\s+$/, '');
  }

  /** Expand <Leader>, <CR>, <Esc>, ... in a mapping side to raw keys. */
  private normalizeMappingString(s: string): string {
    let out = '';
    let i = 0;
    while (i < s.length) {
      const pair = this.readKeyToken(s, i);
      out += pair[0];
      i = pair[1];
    }
    return out;
  }

  /**
   * Apply a vimrc text. Only the following are honoured:
   *   - `set` / `setlocal` / `noset` option assignments
   *   - `let g:...` assignments (stored, never interpreted)
   *   - one-line `[nvxsoilc][nore]map` mappings (stored, best-effort expansion)
   * Everything else (functions, autocommands, plugins, conditionals) is
   * ignored so that an arbitrary vimrc cannot break the component.
   */
  public applyVimrc(text: string): void {
    const ignoredFirstWords = [
      'if', 'elseif', 'else', 'endif', 'while', 'endwhile', 'for', 'endfor',
      'try', 'catch', 'finally', 'endtry', 'function', 'endfunction',
      'augroup', 'autocmd', 'au', 'command', 'highlight', 'hi', 'syntax',
      'filetype', 'colorscheme', 'silent', 'execute', 'runtime', 'source',
      'call', 'finish', 'return', 'lua', 'python', 'python3', 'perl', 'ruby',
      'plugin', 'packadd', 'abbreviate', 'iabbrev', 'cabbrev', 'sign', 'menu',
    ];

    for (const raw of text.split(/\r?\n/)) {
      const line = this.stripVimrcComment(raw);
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;

      const firstWordMatch = /^([A-Za-z]+)/.exec(trimmed);
      const firstWord = firstWordMatch ? firstWordMatch[1].toLowerCase() : '';
      if (ignoredFirstWords.indexOf(firstWord) >= 0) continue;

      const setMatch = /^(setlocal|setglobal|nosetlocal|noset|set|se)(?:\s+(.*))?$/i.exec(trimmed);
      if (setMatch) {
        const body = (setMatch[2] ?? '').trim();
        if (body.length === 0) continue;
        const clean = body.replace(/[ \t]".*$/, '').trim();
        if (!clean) continue;
        if (/^noset/i.test(setMatch[1])) { this.options[clean] = false; continue; }
        this.applySetCommand(clean);
        continue;
      }

      const letMatch = /^let\s+([A-Za-z0-9_:.#]+)\s*=\s*(.*)$/i.exec(trimmed);
      if (letMatch) {
        const name = letMatch[1];
        const value = letMatch[2].replace(/^['"]/, '').replace(/['"]$/, '');
        this.vimVariables.set(name, value);
        continue;
      }
      if (/^let\s+/i.test(trimmed)) continue;

      const mapMatch = /^([nvxsoilc]?noremap|[nvxsoilc]?map)\s+(.+)$/i.exec(trimmed);
      if (mapMatch) {
        let rest = mapMatch[2].trim();
        rest = rest.replace(/^(<(?:silent|buffer|nowait|expr|unique|script|special)>\s*)+/i, '');
        rest = rest.replace(/\s+<(?:silent|buffer|nowait|expr|unique|script|special)>/ig, '');
        const sep = rest.search(/\s/);
        if (sep <= 0) continue;
        const lhsRaw = rest.slice(0, sep);
        const rhsRaw = rest.slice(sep + 1).trim();
        if (!lhsRaw || !rhsRaw) continue;
        const lhs = this.normalizeMappingString(lhsRaw);
        const rhs = this.normalizeMappingString(rhsRaw);
        if (lhs.length > 0 && rhs.length > 0) this.mappings.set(lhs, rhs);
        continue;
      }

      // Anything else is intentionally ignored.
    }
    this.changed();
  }
}

export default VimView;
