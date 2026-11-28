/*
 * render.js — Markdown + LaTeX (KaTeX) renderer for LLamaDesk.
 *
 *  - Pure string pipeline: renderMarkdown(src) -> HTML (testable in Node).
 *  - createStreamer(container): incremental DOM renderer for streaming replies.
 *    Only blocks whose source changed are re-rendered, so math renders live while
 *    tokens arrive without flicker or O(n^2) KaTeX work.
 *  - splitThink(raw): separates <think>…</think> reasoning from the answer.
 *
 * Math support: $…$, $$…$$, \(…\), \[…\], bare \begin{align}…\end{align},
 * ```latex / ```math fences. Currency such as "$5 and $10" is NOT treated as math
 * (pandoc rules). Multi-line environments (aligned, cases, matrices) render as one
 * equation. Code (fenced or inline) is always protected from math parsing.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LDRender = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------------------------------------------------------- helpers */
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ESC[c]);
  const getKatex = () => (typeof globalThis !== 'undefined' && globalThis.katex) || null;

  const MATH_ENVS = new Set([
    'equation', 'equation*', 'align', 'align*', 'aligned', 'alignat', 'alignat*', 'gather', 'gather*',
    'gathered', 'multline', 'multline*', 'eqnarray', 'eqnarray*', 'split', 'cases', 'array',
    'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix', 'CD', 'flalign', 'flalign*'
  ]);

  // Handy shorthands models like to use; KaTeX has no built-in for these.
  const BASE_MACROS = {
    '\\R': '\\mathbb{R}', '\\N': '\\mathbb{N}', '\\Z': '\\mathbb{Z}', '\\Q': '\\mathbb{Q}', '\\C': '\\mathbb{C}',
    '\\abs': '\\left|#1\\right|', '\\norm': '\\left\\|#1\\right\\|', '\\floor': '\\left\\lfloor #1\\right\\rfloor',
    '\\ceil': '\\left\\lceil #1\\right\\rceil', '\\argmax': '\\operatorname*{arg\\,max}', '\\argmin': '\\operatorname*{arg\\,min}',
    '\\bm': '\\boldsymbol{#1}', '\\mathscr': '\\mathcal{#1}', '\\dd': '\\mathrm{d}', '\\Tr': '\\operatorname{Tr}',
    '\\ce': '\\mathrm{#1}'
  };

  /* ------------------------------------------------------------------- math */
  const mathCache = new Map();
  const MATH_CACHE_MAX = 1500;

  function renderMath(tex, display) {
    tex = String(tex).trim();
    const key = (display ? 'D' : 'I') + tex;
    if (mathCache.has(key)) return mathCache.get(key);
    const k = getKatex();
    let html;
    if (!k) {
      html = '<code class="math-fallback">' + esc(display ? '$$' + tex + '$$' : '$' + tex + '$') + '</code>';
    } else {
      try {
        html = k.renderToString(tex, {
          displayMode: !!display, throwOnError: true, strict: 'ignore', trust: false,
          output: 'htmlAndMathml', macros: Object.assign({}, BASE_MACROS), maxExpand: 1000
        });
      } catch (e) {
        html = '<span class="math-error" title="' + esc(e && e.message ? e.message : 'Invalid LaTeX') + '"><code>' + esc(tex) + '</code></span>';
      }
    }
    html = display
      ? '<div class="math-block" data-tex="' + esc(tex) + '" title="Click to copy LaTeX">' + html + '</div>'
      : '<span class="math-inline" data-tex="' + esc(tex) + '">' + html + '</span>';
    if (mathCache.size >= MATH_CACHE_MAX) mathCache.delete(mathCache.keys().next().value);
    mathCache.set(key, html);
    return html;
  }
  // $$…$$ or \[…\] embedded in running text: still display style, but as a block-level span (valid inside <p>)
  const renderInlineDisplay = (tex) => renderMath(tex, true).replace(/^<div /, '<span ').replace(/<\/div>$/, '</span>');

  /* ----------------------------------------------------------------- inline */
  const PUNCT = '\\`*_{}[]()#+-.!$|~<>"\'&/:;,=?@^%';

  function safeUrl(u) {
    const s = u.replace(/&amp;/g, '&').trim();
    return /^(https?:\/\/|mailto:)/i.test(s) ? esc(s) : null;
  }

  function inline(src) {
    const stash = [];
    const put = (html) => { stash.push(html); return '\uE000' + (stash.length - 1) + '\uE001'; };
    let out = '';
    let i = 0;
    const n = src.length;

    while (i < n) {
      const ch = src[i];

      if (ch === '\\') {
        const nx = src[i + 1];
        if (nx === '(') {
          const j = src.indexOf('\\)', i + 2);
          if (j > i + 2) { out += put(renderMath(src.slice(i + 2, j), false)); i = j + 2; continue; }
          out += '\\('; i += 2; continue;            // unterminated (still streaming): keep literal
        }
        if (nx === '[') {
          const j = src.indexOf('\\]', i + 2);
          if (j > i + 2) { out += put(renderInlineDisplay(src.slice(i + 2, j))); i = j + 2; continue; }
          out += '\\['; i += 2; continue;
        }
        if (nx !== undefined && PUNCT.indexOf(nx) >= 0) { out += put(esc(nx)); i += 2; continue; }
        out += '\\'; i++; continue;                  // lone backslash (e.g. stray \frac outside math)
      }

      if (ch === '`') {
        let run = 1;
        while (src[i + run] === '`') run++;
        const fence = '`'.repeat(run);
        let j = src.indexOf(fence, i + run);
        while (j >= 0 && src[j + run] === '`') j = src.indexOf(fence, j + run + 1);
        if (j > i + run) {
          let code = src.slice(i + run, j).replace(/\n/g, ' ');
          if (code.length > 2 && code[0] === ' ' && code[code.length - 1] === ' ') code = code.slice(1, -1);
          out += put('<code>' + esc(code) + '</code>');
          i = j + run; continue;
        }
        out += fence; i += run; continue;
      }

      if (ch === '$') {
        if (src[i + 1] === '$') {                    // $$ … $$ inside running text
          const j = src.indexOf('$$', i + 2);
          if (j > i + 2) { out += put(renderInlineDisplay(src.slice(i + 2, j))); i = j + 2; continue; }
          out += '$$'; i += 2; continue;
        }
        const next = src[i + 1];
        if (next !== undefined && !/\s/.test(next)) {
          let j = i + 1, found = -1;
          while (j < n) {
            j = src.indexOf('$', j);
            if (j < 0) break;
            if (src[j - 1] === '\\') { j++; continue; }
            const body = src.slice(i + 1, j);
            if (body.indexOf('\n') >= 0) break;
            if (/\s/.test(src[j - 1]) || /[0-9]/.test(src[j + 1] || '')) { j++; continue; }   // pandoc rule
            if (/(^|[^\\])\$/.test(body)) break;                                                // stray $ inside
            found = j; break;
          }
          if (found > i + 1) { out += put(renderMath(src.slice(i + 1, found), false)); i = found + 1; continue; }
        }
        out += '$'; i++; continue;
      }

      out += ch; i++;
    }

    let t = esc(out);

    // ![alt](url) — never auto-fetch remote images (privacy); show as a link instead
    t = t.replace(/!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*?&quot;)?\)/g, (m, alt, url) => {
      const href = safeUrl(url);
      return href ? put('<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + (alt || 'image') + '</a>') : alt;
    });
    // [label](url)
    t = t.replace(/\[([^\]\n]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*?&quot;)?\)/g, (m, label, url) => {
      const href = safeUrl(url);
      return href ? put('<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + '</a>') : label;
    });
    // bare URLs / <url>
    t = t.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (m, u) => put('<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + u + '</a>'));
    t = t.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, (m, pre, u) =>
      pre + put('<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>'));

    // emphasis (no look-behind: older WebKitGTK builds)
    t = t.replace(/\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/(^|[^_\w])__([^\s_](?:[^_\n]*?[^\s_])?)__(?![_\w])/g, '$1<strong>$2</strong>')
      .replace(/(^|[^_\w])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![_\w])/g, '$1<em>$2</em>')
      .replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, '<del>$1</del>');

    t = t.replace(/\n/g, '<br>');
    for (let d = 0; d < 6 && t.indexOf('\uE000') >= 0; d++) {
      t = t.replace(/\uE000(\d+)\uE001/g, (m, idx) => stash[+idx]);
    }
    return t;
  }

  /* ------------------------------------------------------------------ blocks */
  const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)(.*)$/;
  const LIST_RE = /^( *)([-*+]|\d{1,9}[.)])( +)(\S.*|)$/;
  const HR_RE = /^ {0,3}([-*_])( *\1){2,} *$/;
  const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
  const MATH_LANGS = /^(latex|tex|math|katex)$/;

  function splitRow(line) {
    // split a table row on unescaped pipes that are not inside `code` or $math$
    let s = line.trim();
    if (s[0] === '|') s = s.slice(1);
    if (s.length && s[s.length - 1] === '|' && s[s.length - 2] !== '\\') s = s.slice(0, -1);
    const cells = []; let cur = ''; let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '\\' && i + 1 < s.length) { cur += (s[i + 1] === '|') ? '|' : c + s[i + 1]; i += 2; continue; }
      if (c === '`') {
        const j = s.indexOf('`', i + 1);
        if (j > 0) { cur += s.slice(i, j + 1); i = j + 1; continue; }
      }
      if (c === '$' && s[i + 1] !== undefined && !/\s/.test(s[i + 1])) {
        let j = i + 1;
        while ((j = s.indexOf('$', j)) >= 0 && s[j - 1] === '\\') j++;
        if (j > i + 1 && !/\s/.test(s[j - 1]) && !/[0-9]/.test(s[j + 1] || '')) { cur += s.slice(i, j + 1); i = j + 1; continue; }
      }
      if (c === '|') { cells.push(cur.trim()); cur = ''; i++; continue; }
      cur += c; i++;
    }
    cells.push(cur.trim());
    return cells;
  }
  const isSepRow = (l) => l.indexOf('|') >= 0 && l.indexOf('-') >= 0 && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l);
  const looksLikeRow = (l) => l.indexOf('|') >= 0;

  function startsBlock(line, next) {
    if (FENCE_OPEN.test(line)) return true;
    if (HEADING_RE.test(line) || HR_RE.test(line)) return true;
    if (/^ {0,3}>/.test(line)) return true;
    const t = line.trim();
    if (t.startsWith('$$') || t.startsWith('\\[')) return true;
    const be = /^\\begin\{([a-zA-Z*]+)\}/.exec(t);
    if (be && MATH_ENVS.has(be[1])) return true;
    if (LIST_RE.test(line)) return true;
    if (looksLikeRow(line) && next !== undefined && isSepRow(next) && splitRow(line).length === splitRow(next).length) return true;
    return false;
  }

  function parseBlocks(lines, opts) {
    const final = !!(opts && opts.final);
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      const start = i;
      let m;

      // fenced code
      if ((m = FENCE_OPEN.exec(line))) {
        const fence = m[1], fch = fence[0], flen = fence.length;
        const body = [];
        let j = i + 1, closed = false;
        while (j < lines.length) {
          const c = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]);
          if (c && c[1][0] === fch && c[1].length >= flen) { closed = true; break; }
          body.push(lines[j]); j++;
        }
        i = closed ? j + 1 : j;
        const lang = (m[2] || '').toLowerCase();
        const raw = lines.slice(start, i).join('\n');
        if (MATH_LANGS.test(lang)) out.push({ t: 'math', tex: body.join('\n'), closed, raw });
        else out.push({ t: 'code', lang, code: body.join('\n'), closed, raw });
        continue;
      }

      const tl = line.trim();

      // display math: $$ … $$
      if (tl.startsWith('$$')) {
        const rest = tl.slice(2);
        const k = rest.indexOf('$$');
        if (k >= 0) {
          if (!rest.slice(k + 2).trim() && k > 0) { out.push({ t: 'math', tex: rest.slice(0, k), closed: true, raw: line }); i++; continue; }
        } else {
          const body = [rest];
          let j = i + 1, closed = false, trailing = '';
          while (j < lines.length) {
            const k2 = lines[j].indexOf('$$');
            if (k2 >= 0) { body.push(lines[j].slice(0, k2)); trailing = lines[j].slice(k2 + 2).trim(); closed = true; break; }
            body.push(lines[j]); j++;
          }
          if (closed) {
            out.push({ t: 'math', tex: body.join('\n'), closed: true, raw: lines.slice(start, j + 1).join('\n') });
            if (trailing) { lines = lines.slice(); lines[j] = trailing; i = j; } else i = j + 1;
            continue;
          }
          if (!final) { out.push({ t: 'math', tex: body.join('\n'), closed: false, raw: lines.slice(start).join('\n') }); i = lines.length; continue; }
        }
      }

      // display math: \[ … \]
      if (tl.startsWith('\\[')) {
        const rest = tl.slice(2);
        const k = rest.indexOf('\\]');
        if (k >= 0) {
          if (!rest.slice(k + 2).trim()) { out.push({ t: 'math', tex: rest.slice(0, k), closed: true, raw: line }); i++; continue; }
        } else {
          const body = [rest];
          let j = i + 1, closed = false;
          while (j < lines.length) {
            const k2 = lines[j].indexOf('\\]');
            if (k2 >= 0) { body.push(lines[j].slice(0, k2)); closed = true; break; }
            body.push(lines[j]); j++;
          }
          if (closed) { out.push({ t: 'math', tex: body.join('\n'), closed: true, raw: lines.slice(start, j + 1).join('\n') }); i = j + 1; continue; }
          if (!final) { out.push({ t: 'math', tex: body.join('\n'), closed: false, raw: lines.slice(start).join('\n') }); i = lines.length; continue; }
        }
      }

      // bare LaTeX environment without $$ (models do this a lot)
      if ((m = /^\\begin\{([a-zA-Z*]+)\}/.exec(tl)) && MATH_ENVS.has(m[1])) {
        const endTag = '\\end{' + m[1] + '}';
        let j = i, closed = false;
        const body = [];
        while (j < lines.length) {
          body.push(lines[j]);
          if (lines[j].indexOf(endTag) >= 0) { closed = true; break; }
          j++;
        }
        if (closed) { out.push({ t: 'math', tex: body.join('\n'), closed: true, raw: body.join('\n') }); i = j + 1; continue; }
        if (!final) { out.push({ t: 'math', tex: body.join('\n'), closed: false, raw: lines.slice(start).join('\n') }); i = lines.length; continue; }
      }

      // heading / hr
      if ((m = HEADING_RE.exec(line))) { out.push({ t: 'h', level: m[1].length, text: m[2], raw: line }); i++; continue; }
      if (HR_RE.test(line)) { out.push({ t: 'hr', raw: line }); i++; continue; }

      // blockquote
      if (/^ {0,3}>/.test(line)) {
        const inner = [];
        let j = i;
        while (j < lines.length && /^ {0,3}>/.test(lines[j])) { inner.push(lines[j].replace(/^ {0,3}> ?/, '')); j++; }
        out.push({ t: 'quote', blocks: parseBlocks(inner, opts), raw: lines.slice(i, j).join('\n') });
        i = j; continue;
      }

      // table
      if (looksLikeRow(line) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
        const head = splitRow(line), sep = splitRow(lines[i + 1]);
        if (head.length === sep.length) {
          const aligns = sep.map((s) => (/^:-+:$/.test(s) ? 'center' : /-:$/.test(s) ? 'right' : /^:-/.test(s) ? 'left' : ''));
          const rows = [];
          let j = i + 2;
          while (j < lines.length && lines[j].trim() && looksLikeRow(lines[j])) { rows.push(splitRow(lines[j])); j++; }
          out.push({ t: 'table', head, aligns, rows, raw: lines.slice(i, j).join('\n') });
          i = j; continue;
        }
      }

      // list
      if ((m = LIST_RE.exec(line)) && !HR_RE.test(line)) {
        const res = parseList(lines, i, opts);
        out.push(res.token); i = res.next; continue;
      }

      // paragraph
      const para = [line];
      let j = i + 1;
      while (j < lines.length && lines[j].trim() && !startsBlock(lines[j], lines[j + 1])) { para.push(lines[j]); j++; }
      out.push({ t: 'p', text: para.join('\n'), raw: para.join('\n') });
      i = j;
    }
    return out;
  }

  function parseList(lines, i, opts) {
    const first = LIST_RE.exec(lines[i]);
    const baseIndent = first[1].length;
    const ordered = /\d/.test(first[2][0]);
    const start = ordered ? parseInt(first[2], 10) : 1;
    const items = [];
    let loose = false;
    let j = i;

    while (j < lines.length) {
      const m = LIST_RE.exec(lines[j]);
      if (!m || HR_RE.test(lines[j]) || m[1].length >= baseIndent + 2 || m[1].length < baseIndent && items.length) break;
      if (/\d/.test(m[2][0]) !== ordered) break;
      const spaces = m[3].length > 4 ? 1 : m[3].length;
      const contentCol = m[1].length + m[2].length + spaces;
      const itemLines = [(m[3].length > 4 ? ' '.repeat(m[3].length - 1) : '') + m[4]];
      j++;
      let sawBlank = false;
      while (j < lines.length) {
        const l = lines[j];
        if (!l.trim()) {
          // blank: continues the item only if the next non-blank line is indented under it
          let k = j + 1;
          while (k < lines.length && !lines[k].trim()) k++;
          if (k >= lines.length) { j = k; break; }
          const ind = lines[k].match(/^ */)[0].length;
          if (ind >= baseIndent + 2) { for (let b = j; b < k; b++) itemLines.push(''); j = k; sawBlank = true; continue; }
          const sib = LIST_RE.exec(lines[k]);
          if (sib && sib[1].length < baseIndent + 2 && /\d/.test(sib[2][0]) === ordered && !HR_RE.test(lines[k])) loose = true;
          j = k;
          break;
        }
        const ind = l.match(/^ */)[0].length;
        if (ind >= baseIndent + 2) { itemLines.push(l.slice(Math.min(ind, contentCol))); j++; continue; }
        const sibling = LIST_RE.exec(l);
        if (sibling && !HR_RE.test(l)) break;                       // next sibling / dedented item
        if (!sawBlank && !startsBlock(l, lines[j + 1])) { itemLines.push(l.trim()); j++; continue; } // lazy continuation
        break;
      }
      items.push({ lines: itemLines });
      if (j < lines.length && lines[j] !== undefined) {
        const nm = LIST_RE.exec(lines[j]);
        if (!nm || nm[1].length >= baseIndent + 2 || HR_RE.test(lines[j]) || /\d/.test(nm[2][0]) !== ordered) break;
      }
    }

    const outItems = items.map((it) => {
      let blocks = parseBlocks(it.lines, opts);
      let checked = null;
      if (blocks.length && blocks[0].t === 'p') {
        const tm = /^\[( |x|X)\]\s+/.exec(blocks[0].text);
        if (tm) { checked = tm[1] !== ' '; blocks[0] = { t: 'p', text: blocks[0].text.slice(tm[0].length), raw: blocks[0].raw }; }
      }
      return { blocks, checked };
    });
    return {
      token: { t: 'list', ordered, start, loose, items: outItems, raw: lines.slice(i, j).join('\n') },
      next: j
    };
  }

  /* ----------------------------------------------------------------- render */
  function renderCode(tk) {
    const lang = tk.lang || '';
    if (lang === 'mermaid' && tk.closed) {
      return '<div class="mermaid-wrap"><pre class="mermaid" data-src="' + esc(tk.code) + '">' + esc(tk.code) + '</pre></div>';
    }
    const cls = lang ? ' class="language-' + esc(lang) + '"' : '';
    return '<div class="code"><div class="code-head"><span>' + esc(lang || 'text') +
      '</span><button type="button" data-copy>Copy</button></div><pre><code' + cls + '>' + esc(tk.code) + '</code></pre></div>';
  }

  function renderBlocks(tokens) {
    return tokens.map((tk) => renderToken(tk)).join('');
  }

  function renderToken(tk) {
    switch (tk.t) {
      case 'code': return renderCode(tk);
      case 'math':
        if (!tk.closed) return '<div class="math-pending"><code>' + esc(tk.tex) + '</code></div>';
        return renderMath(tk.tex, true);
      case 'h': return '<h' + tk.level + '>' + inline(tk.text) + '</h' + tk.level + '>';
      case 'hr': return '<hr>';
      case 'quote': return '<blockquote>' + renderBlocks(tk.blocks) + '</blockquote>';
      case 'table': {
        const al = (i) => (tk.aligns[i] ? ' style="text-align:' + tk.aligns[i] + '"' : '');
        const cell = (tag) => (c, i) => '<' + tag + al(i) + '>' + inline(c) + '</' + tag + '>';
        return '<div class="tbl"><table><thead><tr>' + tk.head.map(cell('th')).join('') + '</tr></thead><tbody>' +
          tk.rows.map((r) => {
            const padded = tk.head.map((_, i) => r[i] === undefined ? '' : r[i]);
            return '<tr>' + padded.map(cell('td')).join('') + '</tr>';
          }).join('') + '</tbody></table></div>';
      }
      case 'list': {
        const tag = tk.ordered ? 'ol' : 'ul';
        const startAttr = tk.ordered && tk.start !== 1 ? ' start="' + tk.start + '"' : '';
        const hasTask = tk.items.some((it) => it.checked !== null);
        const loose = tk.loose || tk.items.some((it) => it.blocks.filter((b) => b.t === 'p').length > 1);
        return '<' + tag + startAttr + (hasTask ? ' class="task-list"' : '') + '>' + tk.items.map((it) => {
          const box = it.checked === null ? '' : '<input type="checkbox" disabled' + (it.checked ? ' checked' : '') + '> ';
          const body = it.blocks.map((b, bi) => {
            if (b.t !== 'p') return renderToken(b);
            const txt = (bi === 0 ? box : '') + inline(b.text);
            return loose ? '<p>' + txt + '</p>' : txt;
          }).join('');
          return '<li' + (it.checked !== null ? ' class="task"' : '') + '>' + body + '</li>';
        }).join('') + '</' + tag + '>';
      }
      default: return '<p>' + inline(tk.text) + '</p>';
    }
  }

  function normalize(src) {
    return String(src || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
  }

  function renderMarkdown(src, opts) {
    const lines = normalize(src).split('\n');
    return renderBlocks(parseBlocks(lines, { final: !opts || opts.final !== false }));
  }

  /* -------------------------------------------------------------- reasoning */
  function stripPartialTag(s) {
    // while streaming, hide a dangling "<thi" / "</thin" so it never flashes in the answer
    for (const tag of ['</think>', '<think>']) {
      for (let len = tag.length - 1; len >= 1; len--) {
        if (s.endsWith(tag.slice(0, len))) return s.slice(0, s.length - len);
      }
    }
    return s;
  }

  function splitThink(raw, streaming) {
    raw = String(raw || '');
    if (raw.indexOf('think>') < 0) return { thinking: '', content: streaming ? stripPartialTag(raw) : raw, open: false };
    let thinking = '', content = '', open = false;
    // Some templates start inside <think> already, so only a closing tag shows up.
    const firstOpen = raw.indexOf('<think>'), firstClose = raw.indexOf('</think>');
    let i = 0;
    if (firstClose >= 0 && (firstOpen < 0 || firstClose < firstOpen)) {
      thinking += raw.slice(0, firstClose);
      i = firstClose + 8;
    }
    for (;;) {
      const o = raw.indexOf('<think>', i);
      if (o < 0) { content += raw.slice(i); break; }
      content += raw.slice(i, o);
      const c = raw.indexOf('</think>', o + 7);
      if (c < 0) { thinking += raw.slice(o + 7); open = true; break; }
      thinking += (thinking ? '\n\n' : '') + raw.slice(o + 7, c);
      i = c + 8;
    }
    if (streaming) { if (open) thinking = stripPartialTag(thinking); else content = stripPartialTag(content); }
    return { thinking: thinking.trim(), content: content.replace(/^\s+/, ''), open };
  }

  /* --------------------------------------------------------------- streamer */
  function htmlToEl(html) {
    const t = document.createElement('template');
    t.innerHTML = html;
    return t.content.firstElementChild || document.createElement('span');
  }

  function postProcess(el, tk, hooks) {
    if (tk.t !== 'code' || !tk.closed || !tk.lang) return;
    if (tk.lang === 'mermaid') { if (hooks && hooks.onMermaid) hooks.onMermaid(el); return; }
    const h = typeof hljs !== 'undefined' ? hljs : null;
    const codeEl = el.querySelector('pre code');
    if (h && codeEl && h.getLanguage(tk.lang)) { try { h.highlightElement(codeEl); } catch (_) { /* ignore */ } }
  }

  function createStreamer(container, hooks) {
    let prev = [];
    return {
      update(src, final) {
        const tokens = parseBlocks(normalize(src).split('\n'), { final: !!final });
        for (let i = 0; i < tokens.length; i++) {
          const tk = tokens[i];
          const key = tk.raw + (tk.closed === false ? '\u0000open' + (final ? 'F' : '') : '');
          if (prev[i] && prev[i].key === key) continue;
          const el = htmlToEl(renderToken(tk));
          if (prev[i]) container.replaceChild(el, prev[i].el); else container.appendChild(el);
          postProcess(el, tk, hooks);          // after insertion: Mermaid needs an attached, laid-out node
          prev[i] = { key, el };
        }
        while (prev.length > tokens.length) container.removeChild(prev.pop().el);
        return container.lastElementChild;
      },
      reset() { container.textContent = ''; prev = []; }
    };
  }

  return { renderMarkdown, renderMath, inline, parseBlocks, splitThink, createStreamer, esc, normalize, MATH_ENVS };
});
