/*
 * files.js — attachment pipeline. Everything is async and cancellable, and reports progress,
 * so large PDFs / scanned documents / Word files never freeze the UI:
 *   - DOCX text extraction runs in a Web Worker
 *   - PDF parsing runs in pdf.js's worker; pages are processed one at a time with UI yields
 *   - OCR only runs on pages that have no text layer, reusing a single Tesseract worker
 *   - images are decoded with createImageBitmap and encoded with canvas.toBlob (off-thread)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.LDFiles = factory(root);
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const LIMITS = {
    pdfBytes: 40 * 1024 * 1024, pdfPages: 25, pdfChars: 100000, pdfMinPageChars: 20,
    docxBytes: 20 * 1024 * 1024, docxChars: 200000, textBytes: 1024 * 1024, imageMax: 1280
  };
  const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|yaml|yml|xml|html|htm|css|js|mjs|cjs|ts|tsx|jsx|py|sh|bash|zsh|c|cpp|h|hpp|java|go|rs|sql|log|ini|toml|cfg|conf|env|rtf|tex|bib|rst|org)$/i;

  const abortErr = () => { const e = new Error('Cancelled'); e.name = 'AbortError'; return e; };
  const check = (signal) => { if (signal && signal.aborted) throw abortErr(); };
  const yieldUI = () => new Promise((r) => setTimeout(r, 0));
  const lower = (f) => (f.name || '').toLowerCase();

  const isPdf = (f) => f.type === 'application/pdf' || lower(f).endsWith('.pdf');
  const isDocx = (f) => lower(f).endsWith('.docx') || f.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const isImage = (f) => (f.type || '').startsWith('image/');

  /* ------------------------------------------------------------------ images */
  function blobToDataURL(blob) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error('Could not read image data'));
      r.readAsDataURL(blob);
    });
  }
  async function processImage(file, o) {
    check(o.signal);
    const max = LIMITS.imageMax;
    let bmp = null, w, h, drawable;
    if (root.createImageBitmap) {
      try { bmp = await root.createImageBitmap(file); } catch (_) { bmp = null; }
    }
    if (bmp) { w = bmp.width; h = bmp.height; drawable = bmp; }
    else {
      const url = URL.createObjectURL(file);
      try {
        drawable = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('Could not read ' + (file.name || 'image'))); im.src = url; });
        w = drawable.width; h = drawable.height;
      } finally { URL.revokeObjectURL(url); }
    }
    const s = Math.min(1, max / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
    const c = document.createElement('canvas'); c.width = cw; c.height = ch;
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, cw, ch); x.drawImage(drawable, 0, 0, cw, ch);
    if (bmp && bmp.close) bmp.close();
    check(o.signal);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
    const data = blob ? await blobToDataURL(blob) : c.toDataURL('image/jpeg', 0.9);
    return { kind: 'image', name: file.name || 'image', b64: data.split(',')[1], preview: data };
  }

  /* -------------------------------------------------------------------- docx */
  function docxInWorker(buf, signal) {
    return new Promise((resolve, reject) => {
      let w;
      try { w = new Worker('workers/docx.worker.js'); } catch (e) { return reject(e); }
      const done = (fn) => (v) => { w.terminate(); if (signal) signal.removeEventListener('abort', onAbort); fn(v); };
      const onAbort = () => done(reject)(abortErr());
      if (signal) signal.addEventListener('abort', onAbort);
      w.onmessage = (e) => (e.data.ok ? done(resolve)(e.data.text) : done(reject)(new Error(e.data.error)));
      w.onerror = (e) => done(reject)(new Error(e.message || 'Word worker failed'));
      w.postMessage({ buf }, [buf]);
    });
  }
  async function processDocx(file, o) {
    if (file.size > LIMITS.docxBytes) throw new Error(file.name + ' is over 20 MB. Use a smaller document or an excerpt.');
    o.progress('Reading Word document…');
    const buf = await file.arrayBuffer();
    check(o.signal);
    let text;
    try { text = await docxInWorker(buf.slice(0), o.signal); }
    catch (e) {
      if (e.name === 'AbortError') throw e;
      if (typeof mammoth === 'undefined') throw new Error('Word (.docx) support not loaded. Check vendor/mammoth.min.js.');
      await yieldUI();
      text = (await mammoth.extractRawText({ arrayBuffer: buf })).value || '';   // fallback: main thread
    }
    text = text.replace(/\r\n/g, '\n').trim();
    if (!text) throw new Error('No text could be extracted from ' + file.name + '.');
    if (text.length > LIMITS.docxChars) text = text.slice(0, LIMITS.docxChars) + '\n\n[… truncated]';
    return { kind: 'text', name: file.name || 'document.docx', text, meta: { method: 'docx' } };
  }

  /* --------------------------------------------------------------------- PDF */
  function pdfLib() {
    const lib = root.pdfjsLib || root['pdfjs-dist/build/pdf'];
    if (!lib) throw new Error('PDF engine not loaded. Check vendor/pdf.min.js.');
    if (lib.GlobalWorkerOptions && !lib.GlobalWorkerOptions.workerSrc) lib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
    return lib;
  }

  function pageText(content) {
    // keep line structure: pdf.js flags end-of-line items; fall back to Y-position jumps
    let out = '', lastY = null;
    for (const it of content.items) {
      if (!it || typeof it.str !== 'string') continue;
      const y = it.transform ? it.transform[5] : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > (it.height || 10) * 0.6 && !out.endsWith('\n')) out += '\n';
      out += it.str;
      if (it.hasEOL) out += '\n'; else if (it.str && !/\s$/.test(it.str)) out += ' ';
      if (y !== null) lastY = y;
    }
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  let ocrWorker = null, ocrTimer = null;
  async function getOcr() {
    if (!root.Tesseract || !root.Tesseract.createWorker) throw new Error('OCR engine not loaded. Check vendor/tesseract.min.js.');
    clearTimeout(ocrTimer);
    if (!ocrWorker) ocrWorker = await root.Tesseract.createWorker('eng', 1, { logger: () => {} });
    return ocrWorker;
  }
  function releaseOcrSoon() {
    clearTimeout(ocrTimer);
    ocrTimer = setTimeout(() => { if (ocrWorker) { try { ocrWorker.terminate(); } catch (_) { /* ignore */ } ocrWorker = null; } }, 60000);
  }
  function killOcr() {
    clearTimeout(ocrTimer);
    if (ocrWorker) { try { ocrWorker.terminate(); } catch (_) { /* ignore */ } ocrWorker = null; }
  }

  async function processPdf(file, o) {
    if (file.size > LIMITS.pdfBytes) throw new Error(file.name + ' is over 40 MB. Use a smaller PDF or an excerpt.');
    const lib = pdfLib();
    o.progress('Opening PDF…');
    const buf = await file.arrayBuffer();
    check(o.signal);
    const task = lib.getDocument({ data: buf });
    const pdf = await task.promise;
    try {
      const total = pdf.numPages, n = Math.min(total, LIMITS.pdfPages);
      const texts = new Array(n).fill('');
      const needOcr = [];
      for (let i = 1; i <= n; i++) {
        check(o.signal);
        o.progress('Reading PDF page ' + i + ' / ' + n, i / n * 0.5);
        const page = await pdf.getPage(i);
        texts[i - 1] = pageText(await page.getTextContent());
        if (texts[i - 1].length < LIMITS.pdfMinPageChars) needOcr.push(i);
        page.cleanup();
        if (i % 3 === 0) await yieldUI();
      }
      let method = 'text';
      if (needOcr.length) {
        method = needOcr.length === n ? 'ocr' : 'mixed';
        let worker = null;
        try {
          o.progress('Starting OCR (first use may download language data)…', 0.5);
          worker = await getOcr();
          for (let k = 0; k < needOcr.length; k++) {
            check(o.signal);
            const pno = needOcr[k];
            o.progress('OCR page ' + (k + 1) + ' / ' + needOcr.length, 0.5 + 0.5 * (k / needOcr.length));
            const page = await pdf.getPage(pno);
            const vp = page.getViewport({ scale: 1.75 });
            const canvas = document.createElement('canvas');
            canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
            await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
            await yieldUI();
            check(o.signal);
            const r = await worker.recognize(canvas);
            texts[pno - 1] = ((r && r.data && r.data.text) || '').trim();
            canvas.width = 0; canvas.height = 0; page.cleanup();
          }
        } catch (e) {
          if (e.name === 'AbortError') killOcr();
          throw e;
        } finally { if (worker) releaseOcrSoon(); }
      }
      let text = texts.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
      if (text.length < 3) throw new Error('No text could be extracted from ' + file.name + '.');
      if (text.length > LIMITS.pdfChars) text = text.slice(0, LIMITS.pdfChars) + '\n\n[…truncated for length]';
      return { kind: 'text', name: file.name || 'document.pdf', text, meta: { method, pages: n, totalPages: total, ocrPages: needOcr.length } };
    } finally {
      try { await pdf.destroy(); } catch (_) { /* ignore */ }
    }
  }

  /* -------------------------------------------------------------- plain text */
  async function readPlainText(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.length) return '';
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes);
    const sample = bytes.subarray(0, Math.min(4096, bytes.length));
    let nulls = 0;
    for (let i = 0; i < sample.length; i++) if (sample[i] === 0) nulls++;
    if (nulls > sample.length * 0.1) { try { return new TextDecoder('utf-16le').decode(bytes); } catch (_) { /* fall through */ } }
    return new TextDecoder('utf-8').decode(bytes).replace(/\u0000/g, '');
  }
  async function processText(file) {
    const name = file.name || 'file.txt';
    if (file.size > LIMITS.textBytes) throw new Error(name + ' is over 1 MB. Attach a smaller file or an excerpt.');
    const text = await readPlainText(file);
    if (!text.trim()) throw new Error(name + ' is empty or could not be read as text.');
    const sample = text.slice(0, 2000);
    const bad = (sample.match(/\uFFFD/g) || []).length;
    if (!TEXT_EXT.test(name) && bad > sample.length * 0.05) throw new Error(name + ' isn’t plain text. For Word use .docx; for PDFs attach the .pdf file.');
    return { kind: 'text', name, text, meta: { method: 'text' } };
  }

  /**
   * Processes one file. opts: { signal, onProgress(label, fraction|undefined) }
   * Resolves { kind:'image'|'text', name, ... }.
   */
  async function process(file, opts) {
    const o = {
      signal: opts && opts.signal,
      progress: (label, frac) => { if (opts && opts.onProgress) opts.onProgress(label, frac); }
    };
    if (isImage(file)) return processImage(file, o);
    if (isPdf(file)) return processPdf(file, o);
    if (isDocx(file)) return processDocx(file, o);
    return processText(file);
  }

  return { process, LIMITS, isPdf, isDocx, isImage, pageText, killOcr };
});
