/**
 * markdown.ts - ONE markdown-it configuration for the whole renderer.
 *
 * Two surfaces draw markdown today:
 *
 *     the chat log                 src/renderer.ts  (model messages)
 *     the view space markdown tab  src/viewSpace.ts (.md files opened by 'View')
 *
 * They must LOOK the same - a README previewed in the view space and the same
 * text pasted into the chat cannot disagree about tables, code fences or
 * links - so the markdown-it instance, its options and its custom renderer
 * rules live here once and both callers import this function.
 *
 * This is RENDERER code: it must not import src/common/common.ts (that module
 * pulls in fs and ssh2). markdown-it and highlight.js are bundled for the
 * renderer, so importing them here is safe from either surface.
 */

import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js';

/** Escape text so it can be embedded in an HTML attribute or code block. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Render markdown to HTML with the application's shared configuration.
 *
 * Options, deliberately identical on every surface:
 *   html    inline HTML in the source is passed through (README files rely on it)
 *   linkify bare URLs become links
 *   highlight  fenced code is highlighted with highlight.js when the language
 *              is known, and escaped into a plain <pre> otherwise
 *
 * Tables are wrapped in a horizontally scrollable box so a wide table scrolls
 * instead of overflowing a narrow chat column or view-space panel.
 */
export function renderMarkdownHtml(text: string): string {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    highlight: function (str: string, lang: string): string {
      // Fenced code is emitted as plain, class-only markup on purpose: the
      // global `pre` and `pre code.hljs / code.hljs / .hljs` rules in styles.css
      // style it -- exactly the rules the chat log uses -- and the view-space CSS
      // reuses those rules instead of shipping a second skin. No colours are
      // hardcoded here, so both surfaces stay in sync with styles.css.
      if (lang && hljs.getLanguage(lang)) {
        try {
          return '<pre><code class="hljs language-' + lang + '">' +
                hljs.highlight(str, { language: lang, ignoreIllegals: true }).value +
                '</code></pre>';
        } catch (err) {
          // A language module that throws must not break the whole document.
        }
      }
      // fallback: escape
      return '<pre class="hljs"><code>' + escapeHtml(str) + '</code></pre>';
    }
  });

  // Wrap rendered tables in a horizontally scrollable container so that wide
  // tables (too large for the available width) show a horizontal scroll bar
  // instead of overflowing the layout.
  md.renderer.rules.table_open = () =>
    '<div class="table-scroll" style="overflow-x:auto; max-width:100%;">\n' +
    '<table style="border-collapse: collapse; border: 1px solid #d0d7de;">\n';
  md.renderer.rules.table_close = () => '</table>\n</div>\n';

  // Add a border (and padding) to every header and data cell so that each
  // table cell is visually separated by a border line.
  md.renderer.rules.th_open = () =>
    '<th style="border: 1px solid #d0d7de; padding: 6px 13px;">';
  md.renderer.rules.td_open = () =>
    '<td style="border: 1px solid #d0d7de; padding: 6px 13px;">';

  const html = md.render(text) as string;

  // Strip the newline markdown-it writes BETWEEN block tags ('</p>\n<p>').
  // The chat log renders message bodies with `white-space: pre-wrap` so that a
  // newline TYPED in a message stays a line break; the side effect was that the
  // newlines in markdown-it's own output also became blank lines, which made
  // every gap between paragraphs -- and the space around every heading -- look
  // roughly twice as tall as intended. Splitting on <pre> blocks keeps code
  // intact: the newlines inside a fenced block ARE the code's line breaks and
  // must never be touched. Text nodes are safe by construction -- markdown-it
  // escapes them, so a literal '>' arrives as '&gt;' and can never form the
  // '>\n<' pattern matched here.
  return html
    .split(/(<pre[\s\S]*?<\/pre>)/g)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/>\n+</g, '><')))
    .join('');
}
