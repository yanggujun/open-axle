/**
 * gitignore.ts -- a small, dependency-free .gitignore engine.
 *
 * The view-space path box walks a project tree on every keystroke, so it has
 * to honour the project's .gitignore files: without it, generated output
 * (node_modules/, dist/, .webpack/, build/ ...) buries the source files the
 * box exists to open.
 *
 * The rules implemented here follow gitignore(5):
 *
 *   - a blank line matches nothing, '#' starts a comment (both unless escaped)
 *   - '!' inverts the pattern, re-including a previously ignored path
 *   - a trailing '/' makes the pattern directory-only
 *   - a slash ANYWHERE else anchors the pattern to the .gitignore's own
 *     directory; a pattern without a slash matches at any depth below it
 *   - '*' and '?' never cross a '/', '**' does: a leading double-star plus a
 *     slash matches at any depth, a trailing double-star matches everything
 *     below, and a double-star between two slashes matches zero or more
 *     directories
 *   - character classes '[a-z]' / '[!a-z]' are supported
 *   - the LAST matching pattern wins, and nested .gitignore files apply to
 *     their own directory and below, on top of the ones above them
 *
 * Which .gitignore files are READ is narrower than git itself: the ROOT working
 * directory's file always applies, and a SECONDARY directory's file only applies
 * when that directory is a git repository of its own (it carries a '.git'
 * entry). Nothing deeper is probed. That keeps a multi-project workspace honest
 * - each project's own .gitignore is honoured - while a plain, non-repository
 * sub-directory can never hide files from the search.
 *
 * Deciding that a DIRECTORY is ignored is what prunes its whole subtree, so a
 * walker that asks about every entry - and stops descending into an ignored
 * directory - reproduces git's behaviour, including the fact that a '!'
 * re-include cannot reach into an ignored parent directory.
 */

import * as fs from 'fs';
import * as path from 'path';

/** One compiled pattern from a .gitignore file. */
export interface IgnoreRule {
  /** Absolute directory the pattern is relative to (the .gitignore's folder). */
  baseDir: string;
  /** True when the pattern is tied to baseDir (it contains a slash). */
  anchored: boolean;
  /** True for a trailing-slash pattern, which only matches directories. */
  dirOnly: boolean;
  /** True for a '!' pattern, which re-includes a previously ignored path. */
  negated: boolean;
  /** Anchored matcher evaluated against a posix-style path (or a basename). */
  regex: RegExp;
}

/** Escape one character so it is literal inside a RegExp source. */
function escapeRegexChar(ch: string): string {
  return '^$.*+?()[]{}|/\\'.indexOf(ch) !== -1 ? '\\' + ch : ch;
}

/**
 * Translate one gitignore glob into an anchored RegExp source.
 *
 * '*' and '?' stop at a '/', '**' does not; the double-star forms (a
 * leading one followed by a slash, a trailing one, and one between two
 * slashes) collapse into the usual directory-wildcard shapes.
 */
function globToSource(pattern: string): string {
  let src = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern.charAt(i);
    if (ch === '\\') {
      const next = pattern.charAt(i + 1);
      if (next) {
        src += escapeRegexChar(next);
        i += 2;
      } else {
        src += '\\\\';
        i++;
      }
      continue;
    }
    if (ch === '*') {
      if (pattern.charAt(i + 1) === '*') {
        const after = pattern.charAt(i + 2);
        if (after === '/') {
          // '**/' -- zero or more directories.
          src += '(?:[^/]+/)*';
          i += 3;
          continue;
        }
        if (after === undefined) {
          // A trailing '**' -- everything below.
          src += '.*';
          i += 2;
          continue;
        }
        // '**x' is not a directory wildcard: behaves like '*'.
        src += '[^/]*';
        i += 2;
        continue;
      }
      src += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      src += '[^/]';
      i++;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let body = '';
      let negated = false;
      if (pattern.charAt(j) === '!' || pattern.charAt(j) === '^') {
        negated = true;
        j++;
      }
      let closed = false;
      while (j < pattern.length) {
        const c = pattern.charAt(j);
        if (c === ']') {
          closed = true;
          j++;
          break;
        }
        if (c === '\\' && j + 1 < pattern.length) {
          body += '\\' + pattern.charAt(j + 1);
          j += 2;
          continue;
        }
        body += c === '[' ? '\\[' : c === ']' ? '\\]' : c;
        j++;
      }
      if (!closed) {
        src += '\\[';
        i++;
        continue;
      }
      // A negated class must not swallow a '/', matching git's component rule.
      src += '[' + (negated ? '^/' : '') + body + ']';
      i = j;
      continue;
    }
    src += escapeRegexChar(ch);
    i++;
  }
  return src;
}

/** Compile one gitignore pattern (already stripped of its leading '!'). */
function compilePattern(pattern: string, baseDir: string, negated: boolean): IgnoreRule | null {
  let text = pattern;
  let dirOnly = false;
  if (text.length > 0 && text.charAt(text.length - 1) === '/') {
    dirOnly = true;
    text = text.slice(0, text.length - 1);
  }
  if (!text) {
    return null;
  }
  let anchored = false;
  if (text.charAt(0) === '/') {
    anchored = true;
    text = text.slice(1);
  }
  if (!text) {
    return null;
  }
  if (text.indexOf('/') !== -1) {
    anchored = true;
  }
  let regex: RegExp;
  try {
    regex = new RegExp('^(?:' + globToSource(text) + ')$');
  } catch {
    // A malformed class must never break a search: skip the pattern.
    return null;
  }
  return { baseDir: baseDir, anchored: anchored, dirOnly: dirOnly, negated: negated, regex: regex };
}

/** Remove trailing whitespace, honouring a backslash escape. */
function trimTrailingSpace(line: string): string {
  let end = line.length;
  while (end > 0) {
    const ch = line.charAt(end - 1);
    if (ch !== ' ' && ch !== '\t') {
      break;
    }
    // Count the preceding backslashes: an odd number escapes the blank.
    let slashes = 0;
    let k = end - 2;
    while (k >= 0 && line.charAt(k) === '\\') {
      slashes++;
      k--;
    }
    if (slashes % 2 === 1) {
      break;
    }
    end--;
  }
  return line.slice(0, end);
}

/** Parse the text of one .gitignore file rooted at baseDir. */
export function parseIgnoreFile(content: string, baseDir: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = trimTrailingSpace(lines[i]);
    if (!line) {
      continue;
    }
    // An escaped '#' or '!' is literal text, not a comment / negation marker.
    let negated = false;
    if (line.charAt(0) === '\\' && (line.charAt(1) === '#' || line.charAt(1) === '!')) {
      line = line.slice(1);
    } else if (line.charAt(0) === '#') {
      continue;
    } else if (line.charAt(0) === '!') {
      negated = true;
      line = line.slice(1);
    }
    const rule = compilePattern(line, baseDir, negated);
    if (rule) {
      rules.push(rule);
    }
  }
  return rules;
}

/** True when target is base itself or lives under it. */
function isWithin(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  if (rel === '') {
    return true;
  }
  if (rel === '..' || rel.indexOf('..' + path.sep) === 0) {
    return false;
  }
  return !path.isAbsolute(rel);
}

/** True when a relative path is plain: non-empty and not escaping its base. */
function isPlainRelative(rel: string): boolean {
  if (!rel || rel === '..') {
    return false;
  }
  if (rel.indexOf('..' + path.sep) === 0 || rel.indexOf('../') === 0) {
    return false;
  }
  return !path.isAbsolute(rel) && rel.indexOf('/') !== 0 && rel.indexOf('\\') !== 0;
}

/** Normalize a posix-style path: backslashes to '/', no trailing slash. */
function normalizePosix(p: string): string {
  const text = (p || '').replace(/\\/g, '/');
  if (text === '/') {
    return '/';
  }
  return text.replace(/\/+$/, '');
}

/** posix-style path of target relative to base, or null when outside it. */
function relativePosix(baseDir: string, targetPath: string): string | null {
  const rel = path.relative(baseDir, targetPath);
  if (!isPlainRelative(rel)) {
    return null;
  }
  return rel.split(path.sep).join('/');
}

/** Posix-style path of target relative to a posix base, or null when outside it. */
function relativePosixPath(baseDir: string, targetPath: string): string | null {
  const base = normalizePosix(baseDir);
  const target = normalizePosix(targetPath);
  if (!target || target === base) {
    return null;
  }
  if (base !== '' && base !== '/') {
    if (target.indexOf(base + '/') !== 0) {
      return null;
    }
    return target.slice(base.length + 1);
  }
  if (base === '/') {
    if (target.charAt(0) !== '/') {
      return null;
    }
    return target.slice(1);
  }
  return isPlainRelative(target) ? target : null;
}

/** Match one rule against an already relative posix path. */
function ruleMatchesRel(rule: IgnoreRule, rel: string, isDirectory: boolean): boolean {
  if (rule.dirOnly && !isDirectory) {
    return false;
  }
  if (rule.anchored) {
    return rule.regex.test(rel);
  }
  const slash = rel.lastIndexOf('/');
  const base = slash === -1 ? rel : rel.slice(slash + 1);
  return rule.regex.test(base);
}

/**
 * True when a relative path has a '.git' component.
 *
 * git never tracks its own metadata directory, so a search must never offer a
 * file inside it either: '.git/config', '.git/objects/...' and so on. The check
 * is a HARD exclusion - it is applied before the .gitignore rules are consulted,
 * so no '!' negation can bring a .git path back, and it is what lets the walker
 * prune the whole directory instead of descending into it (the repository of a
 * real project can hold tens of thousands of objects). Both the local filter
 * and the content filter (remote listings) use it, so the two agree.
 */
function hasGitComponent(relPosix: string): boolean {
  if (!relPosix) {
    return false;
  }
  const parts = relPosix.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '.git') {
      return true;
    }
  }
  return false;
}

/** True when one rule matches a filesystem path. */
function ruleMatches(rule: IgnoreRule, target: string, isDirectory: boolean): boolean {
  const rel = relativePosix(rule.baseDir, target);
  if (rel === null) {
    return false;
  }
  return ruleMatchesRel(rule, rel, isDirectory);
}

/**
 * Walk up from startDir looking for the directory that owns a '.git' entry
 * (a directory, or the file a worktree/submodule uses).
 *
 * Returns null when the path is not inside a repository.
 */
export function findGitRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) {
        return dir;
      }
    } catch {
      // An unreadable directory is not a repository marker.
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/** A ready-to-use ignore predicate for one search. */
export interface GitIgnoreFilter {
  /** Directory the ignore chain is rooted at (the repo root, or search root). */
  readonly rootDir: string;
  /** True when a .gitignore file contributed to this filter. */
  hasRules(): boolean;
  /** True when the path is excluded by a .gitignore rule. */
  isIgnored(targetPath: string, isDirectory: boolean): boolean;
}

/**
 * Build an ignore predicate for a search rooted at startDir.
 *
 * .gitignore files are read lazily and cached per directory.  The chain starts
 * at the enclosing git repository (so a search pointed at a subdirectory still
 * honours the root .gitignore) and falls back to startDir when the path is not
 * inside a repository.
 */
export function createGitIgnoreFilter(startDir: string): GitIgnoreFilter {
  const resolvedStart = path.resolve(startDir);
  const rootDir = findGitRoot(resolvedStart) || resolvedStart;

  const fileCache = new Map<string, IgnoreRule[]>();
  const chainCache = new Map<string, IgnoreRule[]>();

  const loadDir = (dir: string): IgnoreRule[] => {
    const cached = fileCache.get(dir);
    if (cached) {
      return cached;
    }
    let rules: IgnoreRule[] = [];
    try {
      const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
      rules = parseIgnoreFile(content, dir);
    } catch {
      rules = [];
    }
    fileCache.set(dir, rules);
    return rules;
  };

  /**
   * Whether a directory's .gitignore contributes to this search.
   *
   * Only two places are trusted:
   *
   *  - the ROOT working directory (the enclosing repository's root, or the
   *    search root itself when it is not inside a repository), and
   *  - its SECONDARY directories that are git repositories themselves - the
   *    same immediate-child '.git' probe gitView.ts uses to list sub-projects.
   *
   * A workspace holding several projects therefore honours each project's own
   * .gitignore without honouring the .gitignore of a plain, non-repository
   * sub-directory; deeper .gitignore files are ignored (only the secondary
   * level is probed). The search root keeps contributing as well, so pointing
   * the search at a sub-directory still honours the working directory's file.
   */
  const contributesRules = (dir: string): boolean => {
    if (dir === rootDir || dir === resolvedStart) {
      return true;
    }
    if (path.dirname(dir) !== rootDir) {
      return false;
    }
    try {
      return fs.existsSync(path.join(dir, '.git'));
    } catch {
      return false;
    }
  };

  // Rules in effect for entries DIRECTLY inside dir: the contributing
  // .gitignore files from rootDir down to dir, outermost first, so the last
  // match is the innermost.
  const rulesForDir = (dir: string): IgnoreRule[] => {
    const cached = chainCache.get(dir);
    if (cached) {
      return cached;
    }
    if (!isWithin(rootDir, dir)) {
      const empty: IgnoreRule[] = [];
      chainCache.set(dir, empty);
      return empty;
    }
    // Collect the ancestor chain from dir up to rootDir, then apply outermost
    // first so an inner rule wins over an outer one.
    const chain: string[] = [];
    let current = dir;
    while (true) {
      chain.push(current);
      if (current === rootDir) {
        break;
      }
      const parent = path.dirname(current);
      if (parent === current || !isWithin(rootDir, parent)) {
        break;
      }
      current = parent;
    }
    chain.reverse();

    const rules: IgnoreRule[] = [];
    for (let i = 0; i < chain.length; i++) {
      const candidate = chain[i];
      if (!contributesRules(candidate)) {
        continue;
      }
      const own = loadDir(candidate);
      for (let j = 0; j < own.length; j++) {
        rules.push(own[j]);
      }
    }
    chainCache.set(dir, rules);
    return rules;
  };

  return {
    rootDir: rootDir,
    hasRules: (): boolean => rulesForDir(resolvedStart).length > 0,
    isIgnored: (targetPath: string, isDirectory: boolean): boolean => {
      const target = path.resolve(targetPath);
      const dir = path.dirname(target);
      if (!isWithin(rootDir, dir)) {
        return false;
      }
      // .git is never part of a search: excluded before the rules, so no '!'
      // pattern can re-include it and the walker prunes the whole directory.
      const relToRoot = relativePosix(rootDir, target);
      if (relToRoot !== null && hasGitComponent(relToRoot)) {
        return true;
      }
      const rules = rulesForDir(dir);
      let ignored = false;
      for (let i = 0; i < rules.length; i++) {
        const rule = rules[i];
        if (ruleMatches(rule, target, isDirectory)) {
          ignored = !rule.negated;
        }
      }
      return ignored;
    },
  };
}

/** One .gitignore file's text, identified by its posix directory. */
export interface GitIgnoreSource {
  /** Posix directory the file lives in (absolute, no trailing slash). */
  dir: string;
  /** The file's text. */
  content: string;
}

/**
 * Build an ignore predicate from .gitignore TEXT instead of the filesystem.
 *
 * The remote file search cannot call createGitIgnoreFilter: the .gitignore
 * files it must honour live on another host. It reads the text over SSH and
 * hands the contents here, so the very same rule engine decides what to keep -
 * the local and the remote search therefore agree on every pattern.
 *
 * `rootDir` is the search root the listing is relative to (a posix path) and
 * `sources` holds the collected files. A source only contributes to the paths
 * BELOW it, which is what makes the rule chain work: the root's .gitignore
 * covers the whole search, while a secondary repository's .gitignore only
 * covers that repository's own subtree.
 */
export function createContentGitIgnoreFilter(
  rootDir: string,
  sources: GitIgnoreSource[]
): GitIgnoreFilter {
  const base = normalizePosix(rootDir);
  const compiled: { baseDir: string; rules: IgnoreRule[] }[] = [];
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    if (!source || !source.content) {
      continue;
    }
    const dir = normalizePosix(source.dir);
    const rules = parseIgnoreFile(source.content, dir);
    if (rules.length > 0) {
      compiled.push({ baseDir: dir, rules: rules });
    }
  }
  // Shallowest first, so a deeper file's rule is evaluated AFTER (and wins
  // over) the outer one - the precedence .gitignore nesting relies on.
  compiled.sort((a, b) => a.baseDir.length - b.baseDir.length);

  const chainFor = (target: string): { baseDir: string; rules: IgnoreRule[] }[] => {
    const chain: { baseDir: string; rules: IgnoreRule[] }[] = [];
    for (let i = 0; i < compiled.length; i++) {
      const entry = compiled[i];
      if (relativePosixPath(entry.baseDir, target) !== null) {
        chain.push(entry);
      }
    }
    return chain;
  };

  // Evaluate the rule chain for one posix path against every .gitignore file
  // that sits above it. Kept separate from isIgnored so the ancestor walk can
  // reuse it.
  const evaluate = (target: string, isDirectory: boolean): boolean => {
    // .git is never part of a search (see hasGitComponent): a hard exclusion,
    // so a remote listing drops it even with no .gitignore in sight.
    const relToRoot = relativePosixPath(base, target);
    if (relToRoot !== null && hasGitComponent(relToRoot)) {
      return true;
    }
    const chain = chainFor(target);
    let ignored = false;
    for (let i = 0; i < chain.length; i++) {
      const entry = chain[i];
      const rel = relativePosixPath(entry.baseDir, target);
      if (rel === null) {
        continue;
      }
      for (let j = 0; j < entry.rules.length; j++) {
        if (ruleMatchesRel(entry.rules[j], rel, isDirectory)) {
          ignored = !entry.rules[j].negated;
        }
      }
    }
    return ignored;
  };

  return {
    rootDir: base,
    hasRules: (): boolean => compiled.length > 0,
    isIgnored: (targetPath: string, isDirectory: boolean): boolean => {
      const target = normalizePosix(targetPath);
      if (!target) {
        return false;
      }
      // The remote listing is a flat list of FILES - `find` never reports a
      // directory - so a rule naming one ('node_modules/', 'dist/') could never
      // be matched by the entry itself. git prunes such a directory and never
      // walks into it, so every ancestor between the search root and the entry
      // is tested FIRST, as a directory. An ignored ancestor is a HARD
      // exclusion, which is exactly git's behaviour: a '!' cannot re-include
      // something inside an excluded directory.
      const relToRoot = relativePosixPath(base, target);
      if (relToRoot !== null) {
        const parts = relToRoot.split('/');
        for (let i = 1; i < parts.length; i++) {
          const prefix = parts.slice(0, i).join('/');
          const ancestor = base === '/' ? '/' + prefix : base + '/' + prefix;
          if (evaluate(ancestor, true)) {
            return true;
          }
        }
      }
      return evaluate(target, isDirectory);
    },
  };
}
