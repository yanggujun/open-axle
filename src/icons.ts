/**
 * icons.ts - per-file-type inline SVG icons for the right-dock Files tab.
 *
 * The Files tab (src/filesTab.ts) used to paint ONE shared emoji glyph for
 * every file, so every extension looked the same and rendering depended on an
 * OS emoji font that the panel's font stack never names ('Segoe UI', Tahoma,
 * Geneva, Verdana, sans-serif) - on some systems that glyph painted as a blank
 * square. This module replaces it with small inline SVG documents (a 16x16
 * viewBox) resolved per file NAME first and per EXTENSION second, in the same
 * spirit as VS Code's Seti icon theme.
 *
 * Two rendering styles are used, chosen per file kind:
 *
 *  - SOURCE-CODE files render as BARE LETTERS (labelIcon): no sheet, and the
 *    letterforms are painted in the app accent blue (#4fc3f7) so code files
 *    read as one distinct group beside the sheet-based format icons. Changing
 *    that single hex value retints every code icon at once.
 *  - DATA / DOCUMENT / BINARY formats render on a coloured document sheet with
 *    a folded corner plus a small schematic mark (sheet + MARK_*), where a
 *    shape reads faster at 16px than any abbreviation would.
 *
 * Everything is a plain string: no asset files, no network requests, no new
 * dependencies, and no CSP concerns (an inline <svg> issues no request).
 */

/** Build a tinted document sheet with an optional identifying mark. */
function sheet(color: string, mark = ''): string {
  return (
    '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">' +
    '<path d="M4.5 1h5.2L13 4.3v10.2a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 14.5V2.5A1.5 1.5 0 0 1 4.5 1Z" fill="' +
    color +
    '"/>' +
    '<path d="M9.7 1 13 4.3h-2.3a1 1 0 0 1-1-1Z" fill="#ffffff" fill-opacity="0.35"/>' +
    mark +
    '</svg>'
  );
}

/**
 * Render a short language label (initials such as 'TS', 'JS', 'C++') as a
 * COMPLETE, bare SVG document - no sheet, no folded corner, no fill colour.
 * Source-code files are identified by their letters alone.
 *
 * The letters are filled with the app accent blue #4fc3f7 - the same accent
 * used by .files-card-header and the focus ring in workingDir.css - so code
 * files read as visually distinct from the sheet-based format icons. A single
 * hex edit here retints every code icon at once.
 *
 * preserveAspectRatio="none" is required: the viewBox is square (16x16) while
 * workingDir.css sizes the icon box as 20x18, so without it the glyph area
 * would letterbox down to 18x18 and leave gaps at the sides.
 *
 * textLength/lengthAdjust stretch every label across the full icon width, and
 * the per-length font-size tiers keep the capitals nearly as tall as the box.
 */
function labelIcon(text: string): string {
  const n = text.length;
  // Sizes are deliberately BELOW the 16-unit viewBox height so the capitals
  // occupy roughly two thirds of the box and read at the same visual weight as
  // the document-sheet icons, instead of overflowing it.
  const size = n <= 1 ? 12 : n === 2 ? 11 : n === 3 ? 9.6 : 8.3;
  const textLength = n <= 1 ? '7' : n === 2 ? '11.5' : '11.8';
  // Sit the letterforms on the SAME baseline as the file name so their bottoms
  // line up with the text. Measured against workingDir.css:
  //   .files-item      -> line-height 18px, font-size 15px, align-items center
  //   .files-item-icon -> height 16px (so this 16-unit viewBox = 1px per unit)
  // A 15px Segoe UI run has ~19.95px of content area, so its half-leading in an
  // 18px line box is about -0.97px and the name's baseline lands ~15.2px from
  // the row top. The 16px icon box is centred in that 18px row, i.e. inset 1px,
  // so the baseline is ~14.2px from the icon's top edge. With 1 unit = 1px that
  // is y = 14.2. One FIXED value (never derived from font size) keeps every
  // label - J, PY, TS, CSS, SCSS - ending on the same line as the name.
  const baseline = '13.2';
  return (
    '<svg viewBox="0 0 16 16" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">' +
    '<text x="8" y="' + baseline + '" text-anchor="middle" font-family="sans-serif" font-weight="700"' +
    ' font-size="' +
    size +
    '" textLength="' +
    textLength +
    '" lengthAdjust="spacingAndGlyphs" fill="#4fc3f7">' +
    text +
    '</text>' +
    '</svg>'
  );
}

/* ---- identifying marks drawn inside the sheet (white, translucent) ---- */

const MARK_LINES =
  '<rect x="4.9" y="6.5" width="6.2" height="1.15" rx="0.575" fill="#ffffff" opacity="0.9"/>' +
  '<rect x="4.9" y="8.9" width="6.2" height="1.15" rx="0.575" fill="#ffffff" opacity="0.7"/>' +
  '<rect x="4.9" y="11.3" width="3.9" height="1.15" rx="0.575" fill="#ffffff" opacity="0.5"/>';

const MARK_BRACES =
  '<path d="M7.2 6.4c-0.75 0-1.05 0.4-1.05 1.1v0.5c0 0.5-0.3 0.8-0.8 0.85v0.15c0.5 0.05 0.8 0.35 0.8 0.85v0.5c0 0.7 0.3 1.1 1.05 1.1" fill="none" stroke="#ffffff" stroke-width="1.15" stroke-linecap="round" opacity="0.95"/>' +
  '<path d="M8.8 6.4c0.75 0 1.05 0.4 1.05 1.1v0.5c0 0.5 0.3 0.8 0.8 0.85v0.15c-0.5 0.05-0.8 0.35-0.8 0.85v0.5c0 0.7-0.3 1.1-1.05 1.1" fill="none" stroke="#ffffff" stroke-width="1.15" stroke-linecap="round" opacity="0.95"/>';


const MARK_DOWN =
  '<path d="M8 6.3v5.4M8 11.7 5.9 9.6M8 11.7 10.1 9.6" fill="none" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" opacity="0.95"/>';

const MARK_IMAGE =
  '<circle cx="10.4" cy="7.3" r="1" fill="#ffffff" opacity="0.95"/>' +
  '<path d="M4.9 12.7 7.2 9.6l1.7 1.8 1.4-1.6 1.6 2.9Z" fill="#ffffff" opacity="0.85"/>';

const MARK_LOCK =
  '<rect x="6" y="8.3" width="4" height="3.3" rx="0.8" fill="#ffffff" opacity="0.95"/>' +
  '<path d="M6.9 8.3V7.4a1.1 1.1 0 0 1 2.2 0v0.9" fill="none" stroke="#ffffff" stroke-width="1.1" opacity="0.85"/>';

const MARK_ARCHIVE =
  '<rect x="7.1" y="5.5" width="1.8" height="7" rx="0.5" fill="#ffffff" opacity="0.9"/>' +
  '<rect x="7.35" y="6.2" width="1.3" height="0.8" fill="#000000" opacity="0.22"/>' +
  '<rect x="7.35" y="8" width="1.3" height="0.8" fill="#000000" opacity="0.22"/>' +
  '<rect x="7.35" y="9.8" width="1.3" height="0.8" fill="#000000" opacity="0.22"/>';

const MARK_DB =
  '<ellipse cx="8" cy="7.2" rx="2.7" ry="1.15" fill="#ffffff" opacity="0.95"/>' +
  '<path d="M5.3 7.2v3.7c0 0.63 1.21 1.15 2.7 1.15s2.7-0.52 2.7-1.15V7.2" fill="none" stroke="#ffffff" stroke-width="1.1" opacity="0.85"/>';

const MARK_TERMINAL =
  '<path d="M5.7 7.2 7.5 9 5.7 10.8" fill="none" stroke="#ffffff" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" opacity="0.95"/>' +
  '<path d="M8.8 11h2.3" fill="none" stroke="#ffffff" stroke-width="1.2" stroke-linecap="round" opacity="0.95"/>';

const MARK_BOOKMARK =
  '<path d="M6.3 6.2h3.4v6.6L8 11.3l-1.7 1.5Z" fill="#ffffff" opacity="0.95"/>';

/* ---- one icon per language family (fixed, VS Code-like tints) ---- */

/* ---- source-code languages: bare letterforms, no sheet, no tint ---- */

const TS_ICON = labelIcon('TS');
const JS_ICON = labelIcon('JS');
const CSS_ICON = labelIcon('#');
const SCSS_ICON = labelIcon('#');
const SASS_ICON = labelIcon('#');
const HTML_ICON = labelIcon('<>');
const VUE_ICON = labelIcon('V');
const PY_ICON = labelIcon('PY');

/* ---- compiled / system languages: bare letterforms, no sheet, no tint ---- */

const JAVA_ICON = labelIcon('J');
const C_ICON = labelIcon('C');
const CPP_ICON = labelIcon('C++');
const CS_ICON = labelIcon('C#');
const GO_ICON = labelIcon('GO');
const RS_ICON = labelIcon('RS');
const RB_ICON = labelIcon('RB');
const PHP_ICON = labelIcon('P');
const KT_ICON = labelIcon('KT');
const SWIFT_ICON = labelIcon('SW');
const SCALA_ICON = labelIcon('SCL');
const LUA_ICON = labelIcon('LUA');
const R_ICON = labelIcon('R');
const DART_ICON = labelIcon('DART');

/* ---- data / document formats: schematic marks read better than letters ---- */

const JSON_ICON = sheet('#b5b53a', MARK_BRACES);
const NPM_ICON = sheet('#cb3837', MARK_BRACES);
const MD_ICON = sheet('#5c9fd6', MARK_DOWN);
const SQL_ICON = sheet('#e08a3c', MARK_DB);
const SH_ICON = sheet('#6ab04c', MARK_TERMINAL);
const YAML_ICON = sheet('#c1453f', MARK_LINES);
const CONF_ICON = sheet('#8a9199', MARK_LINES);
const ENV_ICON = sheet('#c9a227', MARK_LOCK);
const XML_ICON = sheet('#e07a3a', MARK_LINES);
const CSV_ICON = sheet('#5aa469', MARK_LINES);
const LOG_ICON = sheet('#9e9e9e', MARK_LINES);
const TXT_ICON = sheet('#9aa5b1', MARK_LINES);
const IMG_ICON = sheet('#a074c4', MARK_IMAGE);
const PDF_ICON = sheet('#e2504a', MARK_BOOKMARK);
const ZIP_ICON = sheet('#a8a8a8', MARK_ARCHIVE);
const LOCK_ICON = sheet('#8d8d8d', MARK_LOCK);
const KEY_ICON = sheet('#d4a72c', MARK_LOCK);
const BIN_ICON = sheet('#7a828c', MARK_LINES);
const DOC_ICON = sheet('#4a7fc1', MARK_LINES);
const XLS_ICON = sheet('#4a9c5f', MARK_LINES);
const PPT_ICON = sheet('#d2693c', MARK_LINES);
const GIT_ICON = sheet('#f05033', MARK_LINES);
const DOCKER_ICON = sheet('#2496ed', MARK_LINES);
const LICENSE_ICON = sheet('#b8b32c', MARK_LINES);


/** Fallback for files whose type is unknown (or that have no extension). */
export const DEFAULT_FILE_ICON = sheet('#8a9199', MARK_LINES);

/** The folder glyph (takes no per-entry variation). */
export const FOLDER_ICON_SVG =
  '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">' +
  '<path d="M1.6 3.3A1.3 1.3 0 0 1 2.9 2h3l1.6 1.8h5.6A1.3 1.3 0 0 1 14.4 5.1v8a1.3 1.3 0 0 1-1.3 1.3H2.9a1.3 1.3 0 0 1-1.3-1.3Z" fill="#dcb67a"/>' +
  '<path d="M1.6 6.2h12.8v6.9a1.3 1.3 0 0 1-1.3 1.3H2.9a1.3 1.3 0 0 1-1.3-1.3Z" fill="#ffffff" fill-opacity="0.18"/>' +
  '</svg>';

/**
 * Exact-name overrides. Keys are LOWERCASE file names. Checked before any
 * extension logic, which is what makes dotfiles work: '.gitignore' and '.env'
 * have a leading dot but no real extension, so they must never fall through to
 * the generic document icon when a known name matches.
 */
const NAME_ICONS: Record<string, string> = {
  'package.json': NPM_ICON,
  'package-lock.json': LOCK_ICON,
  'npm-shrinkwrap.json': LOCK_ICON,
  'yarn.lock': LOCK_ICON,
  'pnpm-lock.yaml': LOCK_ICON,
  'bun.lockb': LOCK_ICON,
  'cargo.lock': LOCK_ICON,
  'gemfile.lock': LOCK_ICON,
  'poetry.lock': LOCK_ICON,
  'composer.lock': LOCK_ICON,
  'tsconfig.json': TS_ICON,
  'jsconfig.json': TS_ICON,
  '.axle': JSON_ICON,
  '.gitignore': GIT_ICON,
  '.gitattributes': GIT_ICON,
  '.gitmodules': GIT_ICON,
  '.gitkeep': GIT_ICON,
  '.dockerignore': DOCKER_ICON,
  'dockerfile': DOCKER_ICON,
  'docker-compose.yml': DOCKER_ICON,
  'docker-compose.yaml': DOCKER_ICON,
  '.env': ENV_ICON,
  '.env.local': ENV_ICON,
  '.env.development': ENV_ICON,
  '.env.production': ENV_ICON,
  '.env.example': ENV_ICON,
  '.npmrc': CONF_ICON,
  '.nvmrc': CONF_ICON,
  '.editorconfig': CONF_ICON,
  '.prettierrc': CONF_ICON,
  '.prettierignore': CONF_ICON,
  '.eslintrc': CONF_ICON,
  '.eslintignore': CONF_ICON,
  '.babelrc': CONF_ICON,
  'license': LICENSE_ICON,
  'licence': LICENSE_ICON,
  'copying': LICENSE_ICON,
  'notice': LICENSE_ICON,
  'authors': LICENSE_ICON,
  'readme.md': MD_ICON,
  'readme': MD_ICON,
  'readme.txt': MD_ICON,
  'makefile': SH_ICON,
  'cmakelists.txt': SH_ICON,
  'procfile': CONF_ICON,
};

/** Compound suffixes checked before the final extension (longest first). */
const COMPOUND_SUFFIXES = [
  'tar.gz',
  'tar.bz2',
  'tar.xz',
  'd.ts',
  'd.mts',
  'd.cts',
  'min.js',
  'min.css',
  'module.css',
];

const COMPOUND_ICONS: Record<string, string> = {
  'tar.gz': ZIP_ICON,
  'tar.bz2': ZIP_ICON,
  'tar.xz': ZIP_ICON,
  'd.ts': TS_ICON,
  'd.mts': TS_ICON,
  'd.cts': TS_ICON,
  'min.js': JS_ICON,
  'min.css': CSS_ICON,
  'module.css': CSS_ICON,
};

/** Extension -> icon. Keys are LOWERCASE and carry no leading dot. */
const EXT_ICONS: Record<string, string> = {
  ts: TS_ICON,
  tsx: TS_ICON,
  mts: TS_ICON,
  cts: TS_ICON,
  js: JS_ICON,
  jsx: JS_ICON,
  mjs: JS_ICON,
  cjs: JS_ICON,
  json: JSON_ICON,
  jsonc: JSON_ICON,
  json5: JSON_ICON,
  md: MD_ICON,
  mdx: MD_ICON,
  markdown: MD_ICON,
  rst: MD_ICON,
  css: CSS_ICON,
  less: CSS_ICON,
  scss: SCSS_ICON,
  sass: SASS_ICON,
  styl: SCSS_ICON,
  html: HTML_ICON,
  htm: HTML_ICON,
  svelte: HTML_ICON,
  vue: VUE_ICON,
  py: PY_ICON,
  pyi: PY_ICON,
  ipynb: PY_ICON,
  sql: SQL_ICON,
  sh: SH_ICON,
  bash: SH_ICON,
  zsh: SH_ICON,
  fish: SH_ICON,
  ps1: SH_ICON,
  bat: SH_ICON,
  cmd: SH_ICON,
  yml: YAML_ICON,
  yaml: YAML_ICON,
  toml: CONF_ICON,
  ini: CONF_ICON,
  conf: CONF_ICON,
  cfg: CONF_ICON,
  properties: CONF_ICON,
  env: ENV_ICON,
  xml: XML_ICON,
  xsd: XML_ICON,
  xsl: XML_ICON,
  csv: CSV_ICON,
  tsv: CSV_ICON,
  log: LOG_ICON,
  txt: TXT_ICON,
  text: TXT_ICON,
  png: IMG_ICON,
  jpg: IMG_ICON,
  jpeg: IMG_ICON,
  gif: IMG_ICON,
  webp: IMG_ICON,
  bmp: IMG_ICON,
  ico: IMG_ICON,
  svg: IMG_ICON,
  avif: IMG_ICON,
  tiff: IMG_ICON,
  pdf: PDF_ICON,
  zip: ZIP_ICON,
  tar: ZIP_ICON,
  tgz: ZIP_ICON,
  gz: ZIP_ICON,
  bz2: ZIP_ICON,
  xz: ZIP_ICON,
  rar: ZIP_ICON,
  '7z': ZIP_ICON,
  lock: LOCK_ICON,
  pem: KEY_ICON,
  key: KEY_ICON,
  crt: KEY_ICON,
  cer: KEY_ICON,
  p12: KEY_ICON,
  pfx: KEY_ICON,
  wasm: BIN_ICON,
  so: BIN_ICON,
  dll: BIN_ICON,
  exe: BIN_ICON,
  o: BIN_ICON,
  bin: BIN_ICON,
  class: BIN_ICON,
  doc: DOC_ICON,
  docx: DOC_ICON,
  rtf: DOC_ICON,
  odt: DOC_ICON,
  xls: XLS_ICON,
  xlsx: XLS_ICON,
  ods: XLS_ICON,
  ppt: PPT_ICON,
  pptx: PPT_ICON,
  odp: PPT_ICON,
  java: JAVA_ICON,
  kt: KT_ICON,
  kts: KT_ICON,
  cs: CS_ICON,
  go: GO_ICON,
  rs: RS_ICON,
  rb: RB_ICON,
  php: PHP_ICON,
  c: C_ICON,
  h: C_ICON,
  hh: C_ICON,
  cpp: CPP_ICON,
  cc: CPP_ICON,
  cxx: CPP_ICON,
  hpp: CPP_ICON,
  hxx: CPP_ICON,
  swift: SWIFT_ICON,
  scala: SCALA_ICON,
  lua: LUA_ICON,
  r: R_ICON,
  dart: DART_ICON,
};

/**
 * Resolve the inline SVG icon for one directory entry.
 *
 * Order: folder -> exact file NAME (lowercased) -> compound suffix
 * ('.tar.gz', '.d.ts', ...) -> last extension -> generic document icon. The
 * leading-dot guard (dot > 0) keeps '.gitignore'-style names from being read as
 * 'the extension is gitignore' when they miss the exact-name table.
 */
export function getFileIcon(name: string, isFolder: boolean): string {
  if (isFolder) return FOLDER_ICON_SVG;

  const lower = (name || '').toLowerCase();
  if (!lower) return DEFAULT_FILE_ICON;

  const byName = NAME_ICONS[lower];
  if (byName) return byName;

  for (const suffix of COMPOUND_SUFFIXES) {
    if (lower.endsWith('.' + suffix)) {
      const hit = COMPOUND_ICONS[suffix];
      if (hit) return hit;
    }
  }

  const dot = lower.lastIndexOf('.');
  if (dot > 0) {
    const byExt = EXT_ICONS[lower.slice(dot + 1)];
    if (byExt) return byExt;
  }

  return DEFAULT_FILE_ICON;
}

/* ---- shared UI glyphs: chat controls, tool row, scroll buttons ---- */

/** Up arrow of the floating 'jump to an earlier user message' button. */
export const UP_ARROW_SVG =
  '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" focusable="false">' +
  '<path d="M12 4.6 L12 19.4" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" fill="none"/>' +
  '<path d="M5.2 11.2 L12 4.6 L18.8 11.2" stroke="currentColor" stroke-width="2.4" ' +
  'stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
  '</svg>';

/** Down arrow of the second floating jump button (the mirror of UP_ARROW_SVG). */
export const DOWN_ARROW_SVG =
  '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" focusable="false">' +
  '<path d="M12 4.6 L12 19.4" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" fill="none"/>' +
  '<path d="M5.2 12.8 L12 19.4 L18.8 12.8" stroke="currentColor" stroke-width="2.4" ' +
  'stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
  '</svg>';

/** Double up chevron: the chat input's tool-bar toggle. */
export const DOUBLE_UP_ARROW_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M6 13 L12 7 L18 13"/>' +
  '<path d="M6 18 L12 12 L18 18"/>' +
  '</svg>';

/** Paper-plane glyph of the Send button. */
export const SEND_ARROW_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M4 12 L20 4 L14 20 L11.5 13.5 Z"/>' +
  '<path d="M11.5 13.5 L20 4"/>' +
  '</svg>';

/** Filled square glyph of the Stop state of the Send button. */
export const STOP_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" ' +
  'fill="currentColor" stroke="none">' +
  '<rect x="7" y="7" width="10" height="10" rx="1.5"/>' +
  '</svg>';

/** 'Get Skills' tool button glyph (an open book). */
export const ICON_SKILLS =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M4 5.5 A1.5 1.5 0 0 1 5.5 4 H11 v16 H5.5 A1.5 1.5 0 0 1 4 18.5 Z"/>' +
  '<path d="M20 5.5 A1.5 1.5 0 0 0 18.5 4 H13 v16 h5.5 A1.5 1.5 0 0 0 20 18.5 Z"/>' +
  '</svg>';

/** 'Reload' tool button glyph (a circular arrow). */
export const ICON_RELOAD =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M20 12 A8 8 0 1 1 17.4 6.2"/>' +
  '<path d="M20 4 V9 H15"/>' +
  '</svg>';

/**
 * 'Settings' tab-bar button glyph (a gear). Sized 18x18 to match the app icon
 * it sits beside in the model tab bar; inherits the button colour through
 * currentColor so hover/active states come for free.
 */
export const ICON_SETTINGS =
  '<svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false" fill="currentColor">' +
  '<path fill-rule="evenodd" d="M9.405 1.05c-.413-1.4-2.397-1.4-2.81 0l-.1.34a1.464 1.464 0 0 1-2.105.872l-.31-.17c-1.283-.698-2.686.705-1.987 1.987l.169.311c.446.82.023 1.841-.872 2.105l-.34.1c-1.4.413-1.4 2.397 0 2.81l.34.1a1.464 1.464 0 0 1 .872 2.105l-.17.31c-.698 1.283.705 2.686 1.987 1.987l.311-.169a1.464 1.464 0 0 1 2.105.872l.1.34c.413 1.4 2.397 1.4 2.81 0l.1-.34a1.464 1.464 0 0 1 2.105-.872l.31.17c1.283.698 2.686-.705 1.987-1.987l-.169-.311a1.464 1.464 0 0 1 .872-2.105l.34-.1c1.4-.413 1.4-2.397 0-2.81l-.34-.1a1.464 1.464 0 0 1-.872-2.105l.17-.31c.698-1.283-.705-2.686-1.987-1.987l-.311.169a1.464 1.464 0 0 1-2.105-.872l-.1-.34zM8 10.93a2.929 2.929 0 1 1 0-5.86 2.929 2.929 0 0 1 0 5.858z"/>' +
  '</svg>';

/** 'Clear' tool button glyph (a broom: the button sweeps the log away). */
export const ICON_CLEAR =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M21 3 L12.3 11.7"/>' +
  '<path d="M9.6 9.6 L14.4 14.4"/>' +
  '<path d="M10.2 10.2 L13.8 13.8 L8 22 L2 16 Z"/>' +
  '<path d="M10.9 10.9 L3.2 17.2"/>' +
  '<path d="M12 12 L5 19"/>' +
  '<path d="M13.1 13.1 L6.8 20.8"/>' +
  '</svg>';

/**
 * 'Collapse all conversations' tool button glyph: a double chevron pointing UP
 * above a base line, i.e. every turn folds up toward the top of the log (see
 * buildWorkspace in src/renderer.ts). The button is collapse-only: it folds
 * every expanded turn and leaves already-folded ones alone.
 */
export const ICON_COLLAPSE_ALL =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M4 19.5 H20"/>' +
  '<path d="M6.5 13.5 L12 8 L17.5 13.5"/>' +
  '<path d="M6.5 9 L12 3.5 L17.5 9"/>' +
  '</svg>';

/** Double chevron pointing down: 'jump to the first message'. */
export const SCROLL_FIRST_ARROW_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"' +
  ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4 13 L8 9 L12 13"/>' +
  '<path d="M4 8 L8 4 L12 8"/>' +
  '</svg>';

/** Double chevron pointing up: 'jump to the last message'. */
export const SCROLL_LAST_ARROW_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"' +
  ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4 3 L8 7 L12 3"/>' +
  '<path d="M4 8 L8 12 L12 8"/>' +
  '</svg>';

/** Two outward corner brackets: 'maximize the whole-file diff'. */
export const MAXIMIZE_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"' +
  ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M9.5 6.5 L13.5 2.5"/>' +
  '<path d="M9.5 2.5 H13.5 V6.5"/>' +
  '<path d="M6.5 9.5 L2.5 13.5"/>' +
  '<path d="M2.5 9.5 V13.5 H6.5"/>' +
  '</svg>';

/** Two inward corner brackets: 'restore the dialog to its normal size'. */
export const RESTORE_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"' +
  ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M13.5 2.5 L9.5 6.5"/>' +
  '<path d="M9.5 2.5 V6.5 H13.5"/>' +
  '<path d="M2.5 13.5 L6.5 9.5"/>' +
  '<path d="M2.5 9.5 V13.5 H6.5"/>' +
  '</svg>';

/* ---- maximize / restore, as PATH DATA ---- */

/**
 * Corner brackets pointing OUTWARD: 'maximize the dialog'.
 *
 * Exported as path data rather than as a finished `<svg>` string because the
 * dialogs that use it build the element themselves (src/fileEditor.ts and
 * src/vimTextPane.ts each mount a 14x14, 1.5px-stroke mark to sit beside the
 * 28x28 close button). String markup and hand-built elements drift: the vim
 * dialog once drew a DIFFERENT glyph from MAXIMIZE_SVG while claiming to be
 * the same control, so both now read these arrays and cannot disagree.
 */
export const MAXIMIZE_PATHS: readonly string[] = [
  'M2.5 6V2.5H6',
  'M10 2.5h3.5V6',
  'M13.5 10v3.5H10',
  'M6 13.5H2.5V10'
];

/** Corner brackets pointing INWARD: 'restore the dialog to its normal size'. */
export const RESTORE_PATHS: readonly string[] = [
  'M5.5 5.5h8v8h-8z',
  'M10.5 10.5v3h-8v-8h3'
];

/** Clock face with a reversing arrow: 'show the branch history'. */
export const HISTORY_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"' +
  ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4.6 3.3 A5.4 5.4 0 1 1 2.7 6.9"/>' +
  '<path d="M2.7 3.5 V6.9 H6.1"/>' +
  '<path d="M8 4.9 V8 L10.3 9.4"/>' +
  '</svg>';

/* ---- fold / expand chevrons ---- */

/** Chevron of a fold control whose section is EXPANDED (click folds it). */
export const CHEVRON_DOWN_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
  '<path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** Chevron of a fold control whose section is COLLAPSED (click unfolds it). */
export const CHEVRON_RIGHT_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
  '<path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** Chevron pointing up: the mirror of CHEVRON_DOWN_SVG ('previous'). */
export const CHEVRON_UP_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
  '<path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.6" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** Double chevron up: the 'collapse all' state. */
export const CHEVRON_ALL_UP_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
  '<path d="M4 7l4-4 4 4M4 12l4-4 4 4" fill="none" stroke="currentColor" ' +
  'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** Double chevron down: the 'expand all' state. */
export const CHEVRON_ALL_DOWN_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
  '<path d="M4 4l4 4 4-4M4 9l4 4 4-4" fill="none" stroke="currentColor" ' +
  'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/* ---- panel glyphs ---- */

/**
 * The Vim logo drawn on the vim pane header: the serif 'V', white with a dark
 * outline and a subtle vertical gradient - the only part of the full logo that
 * stays legible at the 20px the header renders it at.
 */
export const VIM_LOGO_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"',
  ' role="presentation" focusable="false" aria-hidden="true">',
  '<defs><linearGradient id="view-space-vim-white" x1="0" y1="0" x2="0" y2="1">',
  '<stop offset="0" stop-color="#ffffff"/>',
  '<stop offset="1" stop-color="#d6d6d6"/>',
  '</linearGradient></defs>',
  '<text x="16" y="26.4" text-anchor="middle"',
  ' font-family="Georgia, \'Times New Roman\', Times, serif"',
  ' font-weight="700" font-size="27"',
  ' fill="url(#view-space-vim-white)" stroke="#111111" stroke-width="1.15"',
  ' paint-order="stroke" stroke-linejoin="round">V</text>',
  '</svg>'
].join('');

/** 'Show whole log' button glyph: a document with text lines. */
export const LOG_WHOLE_BTN_SVG =
  '<svg class="log-whole-btn-icon" viewBox="0 0 16 16" width="16" height="16" ' +
  'aria-hidden="true" focusable="false">' +
  '<path d="M4 1.75h5L12.25 5v9.25H4z" fill="none" stroke="currentColor" ' +
  'stroke-width="1.2" stroke-linejoin="round"/>' +
  '<path d="M9 1.75V5h3.25" fill="none" stroke="currentColor" ' +
  'stroke-width="1.2" stroke-linejoin="round"/>' +
  '<path d="M6 8h4M6 10h4M6 12h2.5" stroke="currentColor" stroke-width="1.2" ' +
  'stroke-linecap="round"/>' +
  '</svg>';

/** Attachment tool button glyph: a paperclip. */
export const ATTACHMENT_CLIP_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M20.4 11.6 L12.3 19.7 A5 5 0 0 1 5.2 12.6 L13.9 3.9 A3.4 3.4 0 0 1 18.7 8.7 L10.4 17 A1.8 1.8 0 0 1 7.8 14.4 L15.6 6.6"/>' +
  '</svg>';

/** Previous-response button glyph: a reply arrow ('continue from an earlier response'). */
export const PREV_RESP_ARROW_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<polyline points="9 14 4 9 9 4"/>' +
  '<path d="M4 9h9.5a5.5 5.5 0 0 1 0 11H12"/>' +
  '</svg>';

/** Token-usage tool button glyph: an odometer (dial with a needle). */
export const ODOMETER_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" ' +
  'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M4.2 17.5a8.5 8.5 0 1 1 15.6 0"/>' +
  '<path d="M12 13.5 15.8 9"/>' +
  '<circle cx="12" cy="13.5" r="1.4"/>' +
  '<path d="M5.6 20.6h12.8"/>' +
  '</svg>';

/**
 * 'Plus' glyph: add a new tab.
 *
 * The ONE copy of the '+' both tab strips draw - the model tab bar's
 * #add-tab-btn and the view space's command-line add button. It keeps the
 * `menu-icon` class because that is what sizes it inside `.tab-button.add-tab`
 * (16x16 box, 2.4 stroke, see src/styles.css).
 */
export const PLUS_ICON_SVG =
  '<svg class="menu-icon" viewBox="0 0 24 24" width="14" height="14" ' +
  'aria-hidden="true" focusable="false" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M12 5v14"/>' +
  '<path d="M5 12h14"/>' +
  '</svg>';

/* ============================================================
   Files-tab action button glyphs
   ------------------------------------------------------------
   These are SVG PATH FRAGMENTS, not complete <svg> documents: the files
   tab's makeActionButton() helper (src/filesTab.ts) wraps each one in the
   shared 16x16 inline-SVG shell (18px box, 1.4 stroke, round caps/joins),
   so all path-row buttons stay visually identical. Keeping them here means
   the markup lives in one place while the shell stays in the view.
   ============================================================ */

/** New File button: a page with a '+' in its corner. */
export const FILE_NEW_ICON_PATH =
  '<path d="M9 1.6H4.3a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h7.4a1 1 0 0 0 1-1V5.6z"/>' +
  '<path d="M9 1.6v4h3.7"/>' +
  '<path d="M8 8.2v3.4M6.3 9.9h3.4"/>';

/** New Folder button: a folder with a '+' inside. */
export const FILE_NEW_FOLDER_ICON_PATH =
  '<path d="M1.6 12.7V3.9a1 1 0 0 1 1-1h3.1l1.4 1.8h6.3a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1H2.6a1 1 0 0 1-1-1z"/>' +
  '<path d="M8 7.3v3.2M6.4 8.9h3.2"/>';

/** Copy button: two overlapping pages. */
export const FILE_COPY_ICON_PATH =
  '<path d="M5.7 1.6h4.1l2.5 2.5v7.3a1 1 0 0 1-1 1H5.7a1 1 0 0 1-1-1V2.6a1 1 0 0 1 1-1z"/>' +
  '<path d="M9.8 1.6v2.7h2.5"/>' +
  '<path d="M3.1 4.7v9.1a1 1 0 0 0 1 1h5.9"/>';

/** Paste button: a clipboard (clip tab plus the board beneath it). */
export const FILE_PASTE_ICON_PATH =
  '<path d="M6.1 1.6h3.8v2.2H6.1z"/>' +
  '<path d="M3.9 3.2H3.1a1 1 0 0 0-1 1v9.2a1 1 0 0 0 1 1h9.8a1 1 0 0 0 1-1V4.2a1 1 0 0 0-1-1h-.8"/>';

/** Rename button: a pencil, the classic rename affordance. */
export const FILE_RENAME_ICON_PATH =
  '<path d="M10.6 2.2l3.2 3.2-8.1 8.1-3.9.7.7-3.9z"/>' +
  '<path d="M9.2 3.6l3.2 3.2"/>';

/** Git view button: a branch, two dots on a fork. */
export const FILE_GIT_VIEW_ICON_PATH =
  '<path d="M5.2 3.4v9.2"/>' +
  '<path d="M10.8 5.6v2.2a2.2 2.2 0 0 1-2.2 2.2H5.2"/>' +
  '<circle cx="5.2" cy="2.6" r="1.5"/>' +
  '<circle cx="10.8" cy="3.9" r="1.5"/>' +
  '<circle cx="5.2" cy="13.4" r="1.5"/>';

/** Delete button: a bin with a lid. */
export const FILE_DELETE_ICON_PATH =
  '<path d="M2.4 4.3h11.2"/>' +
  '<path d="M5.3 4.3V2.9a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1v1.4"/>' +
  '<path d="M3.9 4.3l.7 9a1 1 0 0 0 1 1h4.9a1 1 0 0 0 1-1l.7-9"/>';

/**
 * More-actions ('\u2026') button: three filled dots.
 *
 * Drawn instead of a text ellipsis because the character sat noticeably
 * smaller and lower than its neighbours; the radius matches the 1.4 stroke
 * weight of the line icons so the row reads as one set.
 */
export const FILE_MORE_ACTIONS_ICON_PATH =
  '<circle cx="3.2" cy="8" r="1.35" fill="currentColor" stroke="none"/>' +
  '<circle cx="8" cy="8" r="1.35" fill="currentColor" stroke="none"/>' +
  '<circle cx="12.8" cy="8" r="1.35" fill="currentColor" stroke="none"/>';

/**
 * Double DOWN chevron: the Files card's More-actions button ('open the toolbar
 * under this row').
 *
 * The SAME geometry as CHEVRON_ALL_DOWN_SVG above - the double down arrow the
 * conversation list already uses for 'expand all' - but written as path
 * FRAGMENTS so makeActionButton() can wrap it in the row's shared 16x16 shell
 * (18px box, 1.4 stroke). CHEVRON_ALL_DOWN_SVG is a finished 12px <svg> with a
 * 1.6 stroke, so it cannot be dropped into that shell without drawing a
 * different-weight mark beside the other row icons.
 *
 * The glyph points DOWN because the button opens a bar that drops down beneath
 * the path row.
 */
export const FILE_DOUBLE_DOWN_ICON_PATH =
  '<path d="M4 4l4 4 4-4"/>' +
  '<path d="M4 9l4 4 4-4"/>';

/* ---- shared row action glyphs ---- */

/**
 * 'View' glyph: an open eye with its pupil.
 *
 * Kept HERE rather than in the views because two places draw it - the Files
 * tab's highlighted-row action strip and the git view's changed-file row - and
 * the two must stay identical. Callers feed the paths to their local
 * buildIcon() helper, which owns the 16x16 viewBox and the 1.5 currentColor
 * stroke, so only the outline lives here.
 */
export const VIEW_ICON_PATHS = [
  'M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4S1.5 8 1.5 8z',
  'M9.8 8a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0z'
];

/* ============================================================
   App icon
   ------------------------------------------------------------
   The Open-Axle app icon (Dunhuang ornament), copied VERBATIM from
   resources/app-icon.svg and kept here as markup so the tab bar's <img> can
   build a data: URL from it. That is what makes the icon render without ANY
   filesystem lookup - from source (npm start), from a packaged asar, and from
   an npm install alike, since none of those three agree on where a relative
   'resources/app-icon.svg' would resolve.

   resources/app-icon.svg is NOT superseded by this constant: it remains the
   build input that scripts/make-icons.js rasterises into
   resources/app-icon.png plus the platform .ico/.icns assets wired through
   forge.config.ts. Keep the two in step when the artwork changes.

   The artwork is an 800x800 viewBox document with radial/linear gradients and
   two filters. It is loaded through a data: URL inside an <img>, so the ids it
   defines (#background, #center, #petal, #flower, ...) stay scoped to that
   image document and cannot collide with the main page.
   ============================================================ */

/**
 * The app icon markup, verbatim from resources/app-icon.svg.
 *
 * Concatenated in the same single-quoted style as the rest of this module
 * (attribute quotes are doubles inside JS singles), so the copy stays diffable
 * against the source file.
 */
export const APP_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800" role="img" aria-labelledby="title desc">' +
  '<title id="title">Open-axle Title Image</title>' +
  '<desc id="desc">Dunhuang Ornament</desc>' +
  '<defs>' +
  '<radialGradient id="background" cx="50%" cy="42%" r="68%">' +
  '<stop offset="0" stop-color="#6f4750"/>' +
  '<stop offset="0.62" stop-color="#3b202c"/>' +
  '<stop offset="1" stop-color="#190e18"/>' +
  '</radialGradient>' +
  '<radialGradient id="center" cx="42%" cy="36%" r="70%">' +
  '<stop offset="0" stop-color="#73555a"/>' +
  '<stop offset="1" stop-color="#3f3035"/>' +
  '</radialGradient>' +
  '<linearGradient id="petal" x1="0" y1="0" x2="0" y2="1">' +
  '<stop offset="0" stop-color="#f1c9b0"/>' +
  '<stop offset="1" stop-color="#d8967d"/>' +
  '</linearGradient>' +
  '<linearGradient id="purplePetal" x1="0" y1="0" x2="0" y2="1">' +
  '<stop offset="0" stop-color="#6d2878"/>' +
  '<stop offset="1" stop-color="#32133f"/>' +
  '</linearGradient>' +
  '<filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">' +
  '<feDropShadow dx="0" dy="12" stdDeviation="16" flood-color="#160811" flood-opacity="0.55"/>' +
  '</filter>' +
  '<filter id="softGlow" x="-30%" y="-30%" width="160%" height="160%">' +
  '<feGaussianBlur stdDeviation="4" result="blur"/>' +
  '<feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>' +
  '</filter>' +
  '<path id="centerPetal" d="M400 195 C432 199 457 229 455 267 C452 310 426 340 400 357 C374 340 348 310 345 267 C343 229 368 199 400 195Z"/>' +
  '<g id="flower">' +
  '<g fill="url(#purplePetal)" stroke="#e3aa9c" stroke-width="5" stroke-linejoin="round">' +
  '<path d="M0-60 C20-58 31-38 24-19 C17-2 7 7 0 15 C-7 7-17-2-24-19 C-31-38-20-58 0-60Z"/>' +
  '<path d="M0-60 C20-58 31-38 24-19 C17-2 7 7 0 15 C-7 7-17-2-24-19 C-31-38-20-58 0-60Z" transform="rotate(60)"/>' +
  '<path d="M0-60 C20-58 31-38 24-19 C17-2 7 7 0 15 C-7 7-17-2-24-19 C-31-38-20-58 0-60Z" transform="rotate(120)"/>' +
  '<path d="M0-60 C20-58 31-38 24-19 C17-2 7 7 0 15 C-7 7-17-2-24-19 C-31-38-20-58 0-60Z" transform="rotate(180)"/>' +
  '<path d="M0-60 C20-58 31-38 24-19 C17-2 7 7 0 15 C-7 7-17-2-24-19 C-31-38-20-58 0-60Z" transform="rotate(240)"/>' +
  '<path d="M0-60 C20-58 31-38 24-19 C17-2 7 7 0 15 C-7 7-17-2-24-19 C-31-38-20-58 0-60Z" transform="rotate(300)"/>' +
  '</g>' +
  '<circle r="25" fill="#28141e" stroke="#f0c3a7" stroke-width="5"/>' +
  '<path d="M-14 2 C-11-19 11-19 14 2 C8-4 4 6 0 13 C-4 6-8-4-14 2Z" fill="none" stroke="#f4d2b9" stroke-width="4" stroke-linecap="round"/>' +
  '<circle r="7" fill="#d59a6f"/>' +
  '</g>' +
  '<g id="ornament" fill="none" stroke="#efbda8" stroke-width="6" stroke-linecap="round">' +
  '<path d="M0 0 C20-27 54-22 53 5 C52 25 29 32 15 18 C5 8 14-7 27-3"/>' +
  '<path d="M17 22 C48 29 54 57 35 71"/>' +
  '<path d="M9 15 C-6 30-5 47 8 57"/>' +
  '</g>' +
  '</defs>' +
  '<rect width="800" height="800" rx="176" fill="#252526"/>' +
  '<circle cx="400" cy="400" r="354" fill="url(#background)" filter="url(#shadow)"/>' +
  '<circle cx="400" cy="400" r="346" fill="none" stroke="#7d2b2d" stroke-width="10"/>' +
  '<circle cx="400" cy="400" r="331" fill="none" stroke="#e6b8a1" stroke-width="8"/>' +
  '<circle cx="400" cy="400" r="317" fill="none" stroke="#281424" stroke-width="16"/>' +
  '<circle cx="400" cy="400" r="302" fill="none" stroke="#6c2877" stroke-width="8"/>' +
  '<circle cx="400" cy="400" r="286" fill="#54343d" stroke="#d89d8c" stroke-width="7"/>' +
  '<g opacity="0.95">' +
  '<g transform="translate(400 400) rotate(0) translate(0 -232)"><use href="#flower" transform="scale(.72)"/></g>' +
  '<g transform="translate(400 400) rotate(45) translate(0 -232)"><use href="#flower" transform="scale(.72)"/></g>' +
  '<g transform="translate(400 400) rotate(90) translate(0 -232)"><use href="#flower" transform="scale(.72)"/></g>' +
  '<g transform="translate(400 400) rotate(135) translate(0 -232)"><use href="#flower" transform="scale(.72)"/></g>' +
  '<g transform="translate(400 400) rotate(180) translate(0 -232)"><use href="#flower" transform="scale(.72)"/></g>' +
  '<g transform="translate(400 400) rotate(225) translate(0 -232)"><use href="#flower" transform="scale(.72)"/></g>' +
  '<g transform="translate(400 400) rotate(270) translate(0 -232)"><use href="#flower" transform="scale(.72)"/></g>' +
  '<g transform="translate(400 400) rotate(315) translate(0 -232)"><use href="#flower" transform="scale(.72)"/></g>' +
  '</g>' +
  '<g opacity="0.9">' +
  '<g transform="translate(400 400) rotate(22.5) translate(0 -245) rotate(-50)"><use href="#ornament" transform="scale(.7)"/></g>' +
  '<g transform="translate(400 400) rotate(67.5) translate(0 -245) rotate(-50)"><use href="#ornament" transform="scale(.7)"/></g>' +
  '<g transform="translate(400 400) rotate(112.5) translate(0 -245) rotate(-50)"><use href="#ornament" transform="scale(.7)"/></g>' +
  '<g transform="translate(400 400) rotate(157.5) translate(0 -245) rotate(-50)"><use href="#ornament" transform="scale(.7)"/></g>' +
  '<g transform="translate(400 400) rotate(202.5) translate(0 -245) rotate(-50)"><use href="#ornament" transform="scale(.7)"/></g>' +
  '<g transform="translate(400 400) rotate(247.5) translate(0 -245) rotate(-50)"><use href="#ornament" transform="scale(.7)"/></g>' +
  '<g transform="translate(400 400) rotate(292.5) translate(0 -245) rotate(-50)"><use href="#ornament" transform="scale(.7)"/></g>' +
  '<g transform="translate(400 400) rotate(337.5) translate(0 -245) rotate(-50)"><use href="#ornament" transform="scale(.7)"/></g>' +
  '</g>' +
  '<circle cx="400" cy="400" r="174" fill="#3d292f" stroke="#dfa58f" stroke-width="11"/>' +
  '<circle cx="400" cy="400" r="153" fill="#7a4a48" stroke="#24151d" stroke-width="7"/>' +
  '<g fill="url(#petal)" stroke="#6f292b" stroke-width="6" stroke-linejoin="round">' +
  '<use href="#centerPetal"/>' +
  '<use href="#centerPetal" transform="rotate(45 400 400)"/>' +
  '<use href="#centerPetal" transform="rotate(90 400 400)"/>' +
  '<use href="#centerPetal" transform="rotate(135 400 400)"/>' +
  '<use href="#centerPetal" transform="rotate(180 400 400)"/>' +
  '<use href="#centerPetal" transform="rotate(225 400 400)"/>' +
  '<use href="#centerPetal" transform="rotate(270 400 400)"/>' +
  '<use href="#centerPetal" transform="rotate(315 400 400)"/>' +
  '</g>' +
  '<circle cx="400" cy="400" r="89" fill="url(#center)" stroke="#5b3b40" stroke-width="9"/>' +
  '<circle cx="378" cy="374" r="30" fill="#ffffff" opacity="0.06" filter="url(#softGlow)"/>' +
  '<circle cx="400" cy="400" r="365" fill="none" stroke="#4b2022" stroke-width="5"/>' +
  '</svg>';

/**
 * Build a `data:` URL for {@link APP_ICON_SVG}, ready to assign to an
 * `HTMLImageElement.src`.
 *
 * The markup is URI-ENCODED rather than base64: no encoder is needed, the
 * payload stays readable in devtools, and every browser accepts a UTF-8 SVG
 * data URL. Because the bytes travel inside the document, the icon needs no
 * protocol or path handling in the renderer at all.
 */
export function appIconDataUrl(): string {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(APP_ICON_SVG);
}
