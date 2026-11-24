/**
 * A small Markdown renderer for the website's documentation pages (scripts/site-pages.mjs).
 *
 * It covers what docs/*.md and the READMEs use: ATX headings, paragraphs, nested ordered and
 * unordered lists (with task boxes), tables, fenced code, block quotes, horizontal rules,
 * reference definitions, and inline code, links, images, bold and italics. Raw HTML in the
 * Markdown is escaped, never passed through, so the pages stay within the site's strict CSP.
 *
 * Links and images go through the caller's `link(href)` / `image(src)` callbacks, which return
 * the URL to use, or null to show the text without a link.
 */

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens. */
export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** Plain text of inline Markdown (for anchors and the table of contents). */
export function plain(md) {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|\W)[*_]([^*_]+)[*_](?=\W|$)/g, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>])/g, '$1');
}

const LIST = /^( *)([-*+]|\d+[.)]) +(.*)$/;
const FENCE = /^( *)(`{3,})\s*([\w+-]*)\s*$/;
const HEADING = /^(#{1,6}) +(.*?) *#* *$/;
const HR = /^ {0,3}([-*_])( *\1){2,} *$/;
const REFDEF = /^ {0,3}\[([^\]]+)\]: *(\S+)/;
const TABLE_SEP = /^ *\|? *:?-{3,}:? *(\| *:?-{3,}:? *)*\|? *$/;

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let code = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '`') {
      code ^= 1;
      cur += ch;
    } else if (ch === '|' && !code) {
      cells.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

export function createRenderer({ link = (h) => h, image = (s) => s } = {}) {
  const refs = new Map();
  const ids = new Map();
  const headings = [];

  const uniqueId = (text) => {
    const base = slugify(text);
    const n = ids.get(base) ?? 0;
    ids.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };

  function inline(src) {
    // Code spans first: their contents are literal.
    const codes = [];
    let s = src.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _t, c) => {
      codes.push(`<code>${esc(c.trim() === '' ? c : c.replace(/^ (.*) $/, '$1'))}</code>`);
      return `\u0000${codes.length - 1}\u0000`;
    });
    // Backslash escapes.
    const escapes = [];
    s = s.replace(/\\([\\`*_{}[\]()#+\-.!|<>])/g, (_, c) => {
      escapes.push(esc(c));
      return `\u0001${escapes.length - 1}\u0001`;
    });
    s = esc(s);
    const anchor = (text, href) => {
      const url = link(href.replace(/&amp;/g, '&'));
      return url === null || url === undefined ? text : `<a href="${esc(url)}">${text}</a>`;
    };
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, src2) => {
      const url = image(src2.replace(/&amp;/g, '&'));
      return url === null || url === undefined
        ? alt
        : `<img src="${esc(url)}" alt="${alt}" loading="lazy" decoding="async" />`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => anchor(text, href));
    s = s.replace(/\[([^\]]+)\]\[([^\]]*)\]/g, (m, text, ref) => {
      const href = refs.get((ref || text).toLowerCase());
      return href ? anchor(text, href) : m;
    });
    s = s.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^\w*])\*([^*\s](?:[^*]*?[^*\s])?)\*(?![\w*])/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^\w])_([^_\s](?:[^_]*?[^_\s])?)_(?!\w)/g, '$1<em>$2</em>');
    s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => escapes[+i]);
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[+i]);
  }

  function blocks(lines, tight = false) {
    const out = [];
    let i = 0;
    const blank = (l) => l === undefined || /^\s*$/.test(l);
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) {
        i++;
        continue;
      }
      let m;
      if ((m = line.match(FENCE))) {
        const [, indent, ticks, lang] = m;
        const body = [];
        i++;
        while (i < lines.length && !new RegExp(`^ *${ticks}\\s*$`).test(lines[i])) {
          body.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i].trimStart());
          i++;
        }
        i++;
        const cls = lang ? ` class="language-${esc(lang)}"` : '';
        out.push(`<pre class="code"><code${cls}>${esc(body.join('\n'))}</code></pre>`);
        continue;
      }
      if ((m = line.match(HEADING))) {
        // One h1 per page: a later top-level heading becomes a section (h2).
        const level = m[1].length === 1 && headings.some((h) => h.level === 1) ? 2 : m[1].length;
        const text = m[2];
        const id = uniqueId(plain(text));
        headings.push({ level, id, text: plain(text) });
        out.push(`<h${level} id="${esc(id)}">${inline(text)}</h${level}>`);
        i++;
        continue;
      }
      if (HR.test(line)) {
        out.push('<hr />');
        i++;
        continue;
      }
      if ((m = line.match(REFDEF))) {
        i++;
        continue;
      }
      if (line.trimStart().startsWith('>')) {
        const body = [];
        while (i < lines.length && !blank(lines[i]) && lines[i].trimStart().startsWith('>')) {
          body.push(lines[i].trimStart().replace(/^> ?/, ''));
          i++;
        }
        out.push(`<blockquote>\n${blocks(body)}\n</blockquote>`);
        continue;
      }
      if (line.includes('|') && TABLE_SEP.test(lines[i + 1] ?? '') && lines[i + 1].includes('-')) {
        const head = splitRow(line);
        const align = splitRow(lines[i + 1]).map((c) =>
          c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : '',
        );
        i += 2;
        const rows = [];
        while (i < lines.length && !blank(lines[i]) && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
        const cell = (tag, c, k) => `<${tag}${align[k] ? ` class="a-${align[k]}"` : ''}>${inline(c)}</${tag}>`;
        out.push(
          '<div class="doc-table" tabindex="0"><table>\n<thead><tr>' +
            head.map((c, k) => cell('th', c, k)).join('') +
            '</tr></thead>\n<tbody>\n' +
            rows.map((r) => '<tr>' + head.map((_, k) => cell('td', r[k] ?? '', k)).join('') + '</tr>').join('\n') +
            '\n</tbody>\n</table></div>',
        );
        continue;
      }
      if ((m = line.match(LIST))) {
        const ordered = /\d/.test(m[2]);
        const base = m[1].length;
        const start = ordered ? parseInt(m[2], 10) : 1;
        const items = [];
        let loose = false;
        while (i < lines.length) {
          if (blank(lines[i])) {
            // Blank lines between two items of the same list: the list goes on (and is loose).
            let j = i;
            while (j < lines.length && blank(lines[j])) j++;
            const nm = lines[j]?.match(LIST);
            if (!nm || nm[1].length !== base || /\d/.test(nm[2]) !== ordered) break;
            loose = true;
            i = j;
          }
          const lm = lines[i].match(LIST);
          if (!lm || lm[1].length !== base || /\d/.test(lm[2]) !== ordered) break;
          const contentIndent = base + lm[2].length + 1;
          const body = [lm[3]];
          i++;
          let sawBlank = false;
          while (i < lines.length) {
            const l = lines[i];
            if (blank(l)) {
              // A blank line continues the item only if indented content follows.
              let j = i + 1;
              while (j < lines.length && blank(lines[j])) j++;
              const next = lines[j];
              if (next !== undefined && next.length - next.trimStart().length >= contentIndent) {
                sawBlank = true;
                body.push('');
                i++;
                continue;
              }
              break;
            }
            const indent = l.length - l.trimStart().length;
            if (indent >= contentIndent) body.push(l.slice(contentIndent));
            else if (indent > base && LIST.test(l)) body.push(l.slice(Math.min(indent, contentIndent)));
            else if (!LIST.test(l) && !HEADING.test(l) && !FENCE.test(l) && indent > base) body.push(l.trimStart());
            else if (
              !LIST.test(l) &&
              !HEADING.test(l) &&
              !FENCE.test(l) &&
              !sawBlank &&
              indent === 0 &&
              !l.includes('|')
            )
              body.push(l); // lazy continuation of the item's paragraph
            else break;
            i++;
          }
          if (sawBlank) loose = true;
          // A blank line between items makes the list loose.
          if (blank(lines[i]) && lines[i + 1]?.match(LIST)?.[1].length === base) loose = true;
          items.push(body);
        }
        const tag = ordered ? 'ol' : 'ul';
        const startAttr = ordered && start !== 1 ? ` start="${start}"` : '';
        const lis = items.map((body) => {
          let task = '';
          const t = body[0].match(/^\[([ xX])\] +(.*)$/);
          if (t) {
            task = `<input type="checkbox" disabled${t[1] === ' ' ? '' : ' checked'} /> `;
            body[0] = t[2];
          }
          return `<li${task ? ' class="task"' : ''}>${task}${blocks(body, !loose)}</li>`;
        });
        out.push(`<${tag}${startAttr}>\n${lis.join('\n')}\n</${tag}>`);
        continue;
      }
      // Paragraph: until a blank line or the start of another block.
      const para = [];
      while (
        i < lines.length &&
        !blank(lines[i]) &&
        !(para.length && (HEADING.test(lines[i]) || FENCE.test(lines[i]) || LIST.test(lines[i]) || HR.test(lines[i])))
      )
        para.push(lines[i++].trim());
      const html = inline(para.join('\n'));
      out.push(tight ? html : `<p>${html}</p>`);
    }
    return out.join('\n');
  }

  return {
    render(md) {
      const lines = md.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
      for (const l of lines) {
        const m = l.match(REFDEF);
        if (m) refs.set(m[1].toLowerCase(), m[2]);
      }
      return { html: blocks(lines), headings };
    },
  };
}
