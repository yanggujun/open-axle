/**
 * languages.ts - the ONE place that decides which Monaco language a file uses.
 *
 * This table used to exist twice: src/fileEditor.ts kept it for the Monaco
 * dialog and src/vimHighlight.ts kept a second, subtly different copy for the
 * vim pane. Two tables meant two conventions (dotted keys here, bare keys
 * there) and guaranteed drift - a file could be coloured in one surface and
 * plain in the other. They are merged here so both surfaces agree by
 * construction.
 *
 * Nothing in this module imports Monaco. It is a pure lookup, which keeps it
 * usable from a headless test and cheap for the renderer bundle; callers that
 * need to know whether a grammar is actually REGISTERED ask Monaco themselves
 * (see guessLanguageId in src/vimHighlight.ts).
 */

/**
 * Extension (lower-case, INCLUDING the leading dot) to Monaco language id.
 *
 * Extensions that carry no dedicated grammar map to 'plaintext' explicitly via
 * PLAIN_TEXT_EXTENSIONS below rather than being guessed at.
 */
export const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  // ---- JavaScript / TypeScript ----
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',

  // ---- data / markup ----
  '.json': 'json',
  '.jsonc': 'json',
  '.json5': 'json',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'html',
  '.htm': 'html',
  '.vue': 'html',
  '.svelte': 'html',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.mdx': 'markdown',

  // ---- languages ----
  '.py': 'python',
  '.pyw': 'python',
  '.java': 'java',
  '.go': 'go',
  '.rs': 'rust',
  '.rb': 'ruby',
  '.rake': 'ruby',
  '.php': 'php',
  '.cs': 'csharp',
  '.fs': 'fsharp',
  '.fsx': 'fsharp',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.swift': 'swift',
  '.scala': 'scala',
  '.dart': 'dart',
  '.groovy': 'groovy',
  '.gradle': 'groovy',
  '.lua': 'lua',
  '.r': 'r',
  '.pl': 'perl',
  '.pm': 'perl',
  '.coffee': 'coffee',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.proto': 'proto',
  '.tf': 'hcl',
  '.hcl': 'hcl',
  '.vb': 'vb',
  '.vbs': 'vb',
  '.cls': 'vb',
  '.cshtml': 'razor',
  '.razor': 'razor',
  '.m': 'objective-c',
  '.mm': 'objective-c',

  // ---- shells / scripts ----
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.ksh': 'shell',
  '.fish': 'shell',
  '.ps1': 'powershell',
  '.psm1': 'powershell',
  '.psd1': 'powershell',
  '.bat': 'bat',
  '.cmd': 'bat',

  // ---- config / data files ----
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.xml': 'xml',
  '.svg': 'xml',
  '.dtd': 'xml',
  '.xsd': 'xml',
  '.xsl': 'xml',
  '.xslt': 'xml',
  '.plist': 'xml',
  '.sql': 'sql',
  '.ini': 'ini',
  '.toml': 'ini',
  '.cfg': 'ini',
  '.conf': 'ini',
  '.properties': 'ini',

  // ---- C family ----
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.ino': 'cpp'
};

/**
 * Whole-file names that carry no useful extension.
 *
 * Compared against the BASENAME, lower-cased, so `Dockerfile`, `dockerfile`
 * and `path/to/Dockerfile` all resolve.
 */
export const NAME_LANGUAGE: Record<string, string> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  makefile: 'makefile',
  'cmakelists.txt': 'cmake'
};

/**
 * Pure-prose / log / delimiter-separated extensions: shown WITHOUT a grammar so
 * Monaco does not impose a misleading syntax highlighting.
 *
 * Kept dot-prefixed, like LANGUAGE_BY_EXTENSION, because extensionOf() returns
 * a dotted extension.
 */
export const PLAIN_TEXT_EXTENSIONS = new Set<string>([
  '.txt', '.text', '.log', '.csv', '.tsv', '.env', '.rst', '.nfo',
  '.list', '.diff', '.patch'
]);

/** Lower-cased extension of a file name, including the leading dot. */
export function extensionOf(fileName: string): string {
  const base = basenameOf(fileName);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

/** Lower-cased final path segment, with both separators understood. */
export function basenameOf(filePath: string): string {
  const text = filePath ?? '';
  let cut = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === '/' || ch === '\\') cut = i;
  }
  const base = cut >= 0 ? text.slice(cut + 1) : text;
  return base.toLowerCase();
}

/**
 * Monaco language id inferred from a file name, with 'plaintext' as the answer
 * of last resort.
 *
 * 'plaintext' - not '' - is the contract: this is the value handed straight to
 * monaco.editor.createModel(), which accepts 'plaintext' and shows the file
 * uncoloured. A surface that needs "do not highlight at all" (the vim pane)
 * maps this to '' at its own boundary; see guessLanguageId() in
 * src/vimHighlight.ts.
 *
 * Resolution order: whole-file names, then deliberately-plain extensions, then
 * the extension table, then 'plaintext'.
 */
export function monacoLanguageFor(fileName: string): string {
  const base = basenameOf(fileName);
  if (base.length === 0) return 'plaintext';

  const byName = NAME_LANGUAGE[base];
  if (byName !== undefined) return byName;

  const ext = extensionOf(base);
  if (!ext) return 'plaintext';
  if (PLAIN_TEXT_EXTENSIONS.has(ext)) return 'plaintext';
  return LANGUAGE_BY_EXTENSION[ext] || 'plaintext';
}
