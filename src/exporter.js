/* exporter.js — export a chat as Markdown or PDF. */
(() => {
  const { esc, toast } = window.LD;

  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const stampTime = (d) => stamp(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  const safeName = (t) => (String(t || 'chat').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'chat');

  /** Chat sections: [{label, model, messages}] — one for a normal chat, two for a split-view comparison. */
  function sections(conv) {
    const out = [{ label: conv.b ? 'A' : '', model: conv.modelName || '', messages: conv.messages || [] }];
    if (conv.b && conv.b.messages && conv.b.messages.length) out.push({ label: 'B', model: conv.b.modelName || '', messages: conv.b.messages });
    return out;
  }
  const attachNote = (m) => {
    const bits = (m.files || []).map((f) => f.name);
    if (m.imageCount) bits.push(m.imageCount + (m.imageCount > 1 ? ' images' : ' image'));
    return bits.length ? bits.join(', ') : '';
  };
  const statsOf = (m) => (m.stats ? window.LD.fmt.stats(m.stats) : '');

  /* ------------------------------------------------------------- markdown */
  function toMarkdown(conv) {
    const now = new Date();
    const secs = sections(conv);
    let md = '# ' + (conv.title || 'Chat') + '\n\n';
    md += '*Exported from LLamaDesk · ' + stampTime(now) + '*\n\n';
    secs.forEach((s, si) => {
      if (secs.length > 1) md += '## ' + s.label + (s.model ? ' — ' + s.model : '') + '\n\n';
      const h = secs.length > 1 ? '###' : '##';
      s.messages.forEach((m) => {
        if (m.role === 'user') {
          md += h + ' You\n\n' + (m.content || '') + '\n\n';
          const a = attachNote(m);
          if (a) md += '*Attached: ' + a + '*\n\n';
        } else {
          const model = m.model || s.model;
          const st = statsOf(m);
          md += h + ' Assistant' + (model ? ' · ' + model : '') + (st ? ' · ' + st : '') + '\n\n';
          if (m.thinking) md += '<details>\n<summary>Reasoning</summary>\n\n' + m.thinking + '\n\n</details>\n\n';
          md += (m.content || '') + '\n\n';
        }
      });
      if (si < secs.length - 1) md += '---\n\n';
    });
    return md.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  }

  /* ----------------------------------------------------------------- save */
  function toBase64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(bin);
  }
  /** Saves via the native dialog in the desktop app, otherwise via a download link. Returns true if saved. */
  async function saveFile(filename, mime, data) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    if (window.LD.isTauri()) {
      try {
        const path = await window.LD.invoke('save_file', { filename, dataB64: toBase64(bytes) });
        if (path) { toast('Saved to ' + path); return true; }
        return false;                      // user cancelled the dialog
      } catch (e) { console.warn('native save failed, falling back', e); }
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('Exported ' + filename);
    return true;
  }

  async function exportMarkdown(conv) {
    if (!conv || !conv.messages.length) { toast('Nothing to export yet.'); return; }
    await saveFile(safeName(conv.title) + '.md', 'text/markdown', toMarkdown(conv));
  }

  /* ------------------------------------------------------------------ PDF */
  async function buildPrintRoot(conv) {
    const R = window.LDRender;
    const root = document.createElement('div');
    root.className = 'print-doc';
    const secs = sections(conv);
    root.innerHTML = '<h1 class="print-title">' + esc(conv.title || 'Chat') + '</h1><div class="print-meta">Exported from LLamaDesk · ' + esc(stampTime(new Date())) + '</div>';
    secs.forEach((s) => {
      if (secs.length > 1) {
        const h = document.createElement('h2'); h.className = 'print-section';
        h.textContent = s.label + (s.model ? ' — ' + s.model : '');
        root.appendChild(h);
      }
      s.messages.forEach((m) => {
        const box = document.createElement('div');
        box.className = 'pmsg ' + m.role;
        const model = m.model || s.model;
        const st = statsOf(m);
        const label = m.role === 'user' ? 'You' : 'Assistant' + (model ? ' · ' + model : '') + (st ? ' · ' + st : '');
        const a = m.role === 'user' ? attachNote(m) : '';
        box.innerHTML = '<div class="plabel">' + esc(label) + '</div><div class="pbody">' + R.renderMarkdown(m.content || '') + '</div>' +
          (a ? '<div class="pattach">Attached: ' + esc(a) + '</div>' : '');
        root.appendChild(box);
      });
    });
    if (window.hljs) {
      root.querySelectorAll('.code pre code[class*="language-"]').forEach((el) => {
        const lang = (el.className.match(/language-([\w+-]+)/) || [])[1];
        if (lang && window.hljs.getLanguage(lang)) { try { window.hljs.highlightElement(el); } catch (_) { /* ignore */ } }
      });
    }
    const nodes = Array.from(root.querySelectorAll('pre.mermaid'));
    if (nodes.length && window.LD.renderMermaid) {
      await Promise.all(nodes.map((n) => window.LD.renderMermaid(n, true)));
    }
    return root;
  }

  async function exportPdf(conv) {
    if (!conv || !conv.messages.length) { toast('Nothing to export yet.'); return; }
    const host = document.getElementById('printRoot');
    host.textContent = '';
    host.appendChild(await buildPrintRoot(conv));
    const prevTitle = document.title;
    document.title = safeName(conv.title);          // becomes the default PDF file name in print dialogs
    // Paper is white: use the light code theme regardless of the app theme.
    const hl = document.getElementById('hljs-theme');
    const prevHl = hl && hl.getAttribute('href');
    if (hl && prevHl && prevHl.indexOf('light') < 0) {
      await new Promise((res) => { hl.onload = res; hl.onerror = res; setTimeout(res, 700); hl.setAttribute('href', 'highlight-light.css'); });
    }
    document.body.classList.add('printing');
    const cleanup = () => {
      document.body.classList.remove('printing');
      document.title = prevTitle;
      host.textContent = '';
      if (hl && prevHl) hl.setAttribute('href', prevHl);
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch (_) { /* ignore */ }
    toast('Choose “Save as PDF” in the print dialog.');
    setTimeout(() => window.print(), 60);
  }

  window.LD.exporter = { toMarkdown, exportMarkdown, exportPdf, buildPrintRoot, saveFile, safeName };
})();
