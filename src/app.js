(() => {
  const LD = window.LD;
  const { $, $$, esc, store, toast, fmt, ICON, state, providers } = LD;
  const R = window.LDRender;

  const els = {
    main: $('#main'), panesEl: $('#panes'), status: $('#status'), system: $('#system'), temp: $('#temp'), tval: $('#tval'),
    base: $('#base'), daemonBase: $('#daemonBase'), llamaPath: $('#llamaPath'), llamaPathHint: $('#llamaPathHint'), refresh: $('#refresh'), input: $('#input'),
    send: $('#send'), attach: $('#attach'), file: $('#file'), pending: $('#pending'), composer: $('#composer'),
    list: $('#list'), q: $('#q'), banner: $('#banner'), dlg: $('#settings'), seg: $('#themeSeg'),
    mic: $('#mic'), thinkBtn: $('#thinkBtn'), topMeta: $('#topMeta'), tempBadge: $('#tempBadge'),
    splitBtn: $('#splitBtn'), splitHint: $('#splitHint'), exportBtn: $('#exportBtn'), exportMenu: $('#exportMenu'),
    devBtn: $('#devBtn'), loadChip: $('#loadChip'), modelDd: $('#modelDd'),
    idleSel: $('#idleSel'), warmup: $('#warmup'), maxLoaded: $('#maxLoaded'), devMode: $('#devMode'),
    checkUpdate: $('#checkUpdate'), appVersion: $('#appVersion'), updateStatus: $('#updateStatus'),
    updateDlg: $('#updateDlg'), updateDlgText: $('#updateDlgText'), updateDlgNotes: $('#updateDlgNotes'),
    installUpdate: $('#installUpdate'), laterUpdate: $('#laterUpdate'), updateProgress: $('#updateProgress')
  };

  const CONTEXT_WARN_CHARS = 24000;   // fallback when the real context size is unknown
  const CONTEXT_SUMMARIZE_KEEP = 4;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  Object.assign(state, {
    convs: [], cur: null, pending: [], queue: [],
    thinkEnabled: store.get('think', '1') !== '0',
    connecting: true
  });

  /* ================================================================ persistence */
  const serMsg = (m) => {
    const o = {
      role: m.role, content: m.content || '', files: m.files || [],
      imageCount: m.imageCount || (m.images ? m.images.length : 0)
    };
    if (m.thinking) o.thinking = String(m.thinking).slice(0, 20000);
    if (m.model) o.model = m.model;
    if (m.stats) o.stats = m.stats;
    if (m.thinkMs) o.thinkMs = m.thinkMs;
    return o;
  };
  const serConv = (c) => ({
    id: c.id, title: c.title, updated: c.updated, pinned: !!c.pinned,
    modelKey: c.modelKey, modelName: c.modelName,
    attachments: Array.isArray(c.attachments) ? c.attachments.map((a) => ({ name: a.name, text: a.text })) : [],
    messages: c.messages.map(serMsg),
    b: c.b ? { modelKey: c.b.modelKey, modelName: c.b.modelName, messages: c.b.messages.map(serMsg) } : undefined
  });
  function persist() {
    const data = state.convs.filter((c) => !c.temporary).map(serConv);
    if (!store.set('convs', JSON.stringify(data))) toast('Couldn’t save chat history. Browser storage may be full or disabled.');
  }
  try {
    state.convs = JSON.parse(store.get('convs', '[]')).map((c) => {
      const attachments = Array.isArray(c.attachments) ? c.attachments.slice() : [];
      (c.messages || []).forEach((m) => (m.files || []).forEach((f) => {
        if (f && f.name && typeof f.text === 'string' && !attachments.some((a) => a.name === f.name)) attachments.push({ name: f.name, text: f.text });
      }));
      return Object.assign({}, c, { temporary: false, pinned: !!c.pinned, attachments });
    });
  } catch { state.convs = []; }

  /* ============================================================== settings init */
  els.base.value = store.get('base', 'http://localhost:11434');
  els.daemonBase.value = store.get('daemonBase', 'http://127.0.0.1:11500');
  els.system.value = store.get('system', '');
  els.temp.value = store.get('temp', '0.7'); els.tval.textContent = els.temp.value;
  els.devMode.checked = state.dev;
  els.idleSel.value = store.get('idle', '600');

  function applyTheme(t) {
    if (t === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
    const link = document.getElementById('hljs-theme');
    if (link) {
      const dark = t === 'dark' || (t === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      link.href = dark ? 'highlight-dark.css' : 'highlight-light.css';
    }
    mermaidReady = false;
  }
  function setTheme(t, save = true) {
    applyTheme(t);
    els.seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === t)));
    if (save) store.set('theme', t);
  }
  let mermaidReady = false;
  setTheme(store.get('theme', 'dark'), false);
  if (store.get('side', '') === 'collapsed') document.body.classList.add('side-collapsed');

  /* ===================================================================== mermaid */
  function ensureMermaid(forceLight) {
    if (typeof mermaid === 'undefined') return false;
    if (mermaidReady && !forceLight) return true;
    try {
      const dark = !forceLight && (document.documentElement.getAttribute('data-theme') === 'dark' ||
        (!document.documentElement.getAttribute('data-theme') && window.matchMedia('(prefers-color-scheme: dark)').matches));
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default', fontFamily: 'inherit', suppressErrorRendering: true });
      mermaidReady = !forceLight;
      return true;
    } catch (_) { return false; }
  }
  /** Renders a <pre class="mermaid">; falls back to showing the source if the diagram is invalid. */
  LD.renderMermaid = async (pre, forPrint) => {
    if (!pre || pre.dataset.done) return;
    if (!ensureMermaid(forPrint)) return;
    try {
      await mermaid.run({ nodes: [pre], suppressErrors: false });
      pre.dataset.done = '1';
    } catch (_) {
      const src = pre.dataset.src || pre.textContent;
      const wrap = pre.closest('.mermaid-wrap') || pre;
      wrap.outerHTML = '<div class="code"><div class="code-head"><span>mermaid (couldn’t render)</span><button type="button" data-copy>Copy</button></div><pre><code>' + esc(src) + '</code></pre></div>';
    }
    if (forPrint) mermaidReady = false;
  };
  const streamHooks = { onMermaid: (el) => LD.renderMermaid(el.querySelector('pre.mermaid')) };

  /* ======================================================================= panes */
  const panes = [];
  function makePane(id) {
    const root = document.createElement('section');
    root.className = 'pane'; root.dataset.pane = id;
    root.innerHTML = '<header class="pane-head"><span class="pane-tag">' + id.toUpperCase() + '</span><div class="dd down pane-dd"></div><span class="pane-stat"></span></header>' +
      '<div class="pane-scroll"><div class="pane-thread"></div><div class="pane-empty"></div></div>';
    const pane = {
      id, root, thread: root.querySelector('.pane-thread'), scroll: root.querySelector('.pane-scroll'),
      stat: root.querySelector('.pane-stat'), emptyEl: root.querySelector('.pane-empty'), dd: root.querySelector('.pane-dd'),
      modelKey: '', busy: false, abort: null, nearBottom: true,
      model() { return LD.modelByKey(this.modelKey); }
    };
    pane.scroll.addEventListener('scroll', () => { pane.nearBottom = pane.scroll.scrollHeight - pane.scroll.scrollTop - pane.scroll.clientHeight < 140; });
    pane.thread.addEventListener('click', (e) => {
      const cp = e.target.closest('[data-copy]');
      if (cp) {
        const code = cp.closest('.code').querySelector('code');
        navigator.clipboard.writeText(code.textContent).then(
          () => { cp.textContent = 'Copied'; setTimeout(() => (cp.textContent = 'Copy'), 1400); },
          () => toast('Copy failed. Select the text and copy it manually.'));
        return;
      }
      const math = e.target.closest('.math-block, .math-inline');
      if (math && math.dataset.tex && !String(window.getSelection()).trim()) {
        navigator.clipboard.writeText(math.dataset.tex).then(() => toast('LaTeX copied'), () => toast('Copy failed'));
        return;
      }
      const editBtn = e.target.closest('[data-edit-msg]');
      if (editBtn) {
        const row = editBtn.closest('.msg.user');
        const idx = row ? parseInt(row.dataset.msgIndex, 10) : NaN;
        if (!isNaN(idx)) startEditUserMessage(pane, idx);
      }
    });
    root.hidden = id === 'b';
    els.panesEl.appendChild(root);
    panes.push(pane);
    return pane;
  }
  const paneA = makePane('a'), paneB = makePane('b');
  const activePanes = () => (state.split ? [paneA, paneB] : [paneA]);
  const anyBusy = () => panes.some((p) => p.busy);
  const msgsOf = (p) => {
    if (!state.cur) return [];
    if (p.id === 'a') return state.cur.messages;
    return state.cur.b ? state.cur.b.messages : [];
  };
  function setMsgsOf(p, arr) {
    if (p.id === 'a') state.cur.messages = arr;
    else { state.cur.b = state.cur.b || { messages: [] }; state.cur.b.messages = arr; }
  }

  /* ================================================================ model picker */
  const pickers = [];
  let openPicker = null;
  function makePicker(host, pane, down) {
    host.classList.add('dd'); if (down) host.classList.add('down');
    host.innerHTML = '<button type="button" class="dd-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Choose model"><span class="dd-state"></span><span class="dd-label">Select model</span>' + ICON.chevron + '</button><div class="dd-menu" role="listbox" aria-label="Models"></div>';
    const btn = host.querySelector('.dd-btn'), menu = host.querySelector('.dd-menu'), label = host.querySelector('.dd-label'), dot = host.querySelector('.dd-state');
    const close = (focus) => { host.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); if (openPicker === api) openPicker = null; if (focus) btn.focus(); };
    const open = () => {
      if (openPicker && openPicker !== api) openPicker.close();
      host.classList.add('open'); btn.setAttribute('aria-expanded', 'true'); openPicker = api;
      const sel = menu.querySelector('[aria-selected="true"]') || menu.querySelector('.dd-item');
      if (sel) { sel.focus({ preventScroll: true }); sel.scrollIntoView({ block: 'nearest' }); }
    };
    const api = {
      close,
      render() {
        const cur = pane.model();
        label.textContent = cur ? cur.name : (state.models.length ? 'Select model' : 'No model');
        const l = LD.loadedInfo(cur);
        dot.className = 'dd-state' + (l && l.state === 'ready' ? ' ok' : l && l.state === 'loading' ? ' busy' : '');
        menu.innerHTML = '';
        if (!state.models.length) { const n = document.createElement('div'); n.className = 'dd-note'; n.textContent = 'No models available'; menu.appendChild(n); return; }
        let lastProv = '';
        state.models.forEach((m) => {
          if (m.provider !== lastProv) {
            lastProv = m.provider;
            const h = document.createElement('div'); h.className = 'dd-group'; h.textContent = providers[m.provider].label; menu.appendChild(h);
          }
          const ml = LD.loadedInfo(m);
          const it = document.createElement('button'); it.type = 'button'; it.className = 'dd-item';
          it.setAttribute('role', 'option'); it.setAttribute('aria-selected', String(m.key === pane.modelKey)); it.dataset.key = m.key;
          const txt = document.createElement('span'); txt.className = 'txt';
          const nm = document.createElement('span'); nm.className = 'name';
          nm.innerHTML = (ml && ml.state === 'ready' ? '<i class="dot ok" title="Loaded in memory"></i>' : ml && ml.state === 'loading' ? '<i class="dot busy"></i>' : '') + esc(m.name);
          txt.appendChild(nm);
          const sub = [m.params, m.quant, m.size ? (m.size / 1e9).toFixed(1) + ' GB' : '', m.vision ? 'vision' : '', m.thinking ? 'reasoning' : ''].filter(Boolean).join(' \u00b7 ');
          if (sub) { const sp = document.createElement('span'); sp.className = 'sub'; sp.textContent = sub; txt.appendChild(sp); }
          const tick = document.createElement('span'); tick.className = 'tick'; tick.innerHTML = ICON.check;
          it.append(txt, tick); menu.appendChild(it);
        });
      }
    };
    btn.addEventListener('click', (e) => { e.stopPropagation(); host.classList.contains('open') ? close() : open(); });
    btn.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); } });
    menu.addEventListener('click', (e) => {
      const it = e.target.closest('.dd-item'); if (!it) return;
      selectModel(pane, it.dataset.key); close(true);
    });
    menu.addEventListener('keydown', (e) => {
      const items = Array.from(menu.querySelectorAll('.dd-item')); if (!items.length) return;
      const i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
      else if (e.key === 'Home') { e.preventDefault(); items[0].focus(); }
      else if (e.key === 'End') { e.preventDefault(); items[items.length - 1].focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); close(true); }
      else if (e.key === 'Tab') close();
    });
    pickers.push(api);
    return api;
  }
  document.addEventListener('click', (e) => { if (openPicker && !e.target.closest('.dd')) openPicker.close(); });
  makePicker(els.modelDd, paneA, false);
  makePicker(paneA.dd, paneA, true);
  makePicker(paneB.dd, paneB, true);
  const renderPickers = () => pickers.forEach((p) => p.render());

  function selectModel(pane, key) {
    pane.modelKey = key; pane.userSet = true;
    store.set(pane.id === 'a' ? 'model' : 'modelB', key);
    if (state.cur && !state.cur.temporary) { if (pane.id === 'a') state.cur.modelKey = key; else if (state.cur.b) state.cur.b.modelKey = key; }
    renderPickers(); ensureCaps(pane.model()); onModelChanged();
  }

  /* ---------- capabilities (vision / thinking) ---------- */
  async function ensureCaps(m) {
    if (!m || m.provider !== 'ollama' || m.caps) { updateThinkBtn(); return; }
    m.caps = await providers.ollama.capabilities(m.id);
    updateThinkBtn();
  }
  const capsOf = (m) => (!m ? {} : m.provider === 'daemon' ? { vision: m.vision, thinking: m.thinking } : (m.caps || {}));
  function updateThinkBtn() {
    const show = activePanes().some((p) => capsOf(p.model()).thinking);
    els.thinkBtn.hidden = !show;
    if (!show) return;
    const on = state.thinkEnabled;
    els.thinkBtn.classList.toggle('active', on);
    els.thinkBtn.innerHTML = on ? ICON.thinkOn : ICON.thinkOff;
    els.thinkBtn.title = on ? 'Thinking on (click to disable)' : 'Thinking off (click to enable)';
    els.thinkBtn.setAttribute('aria-label', els.thinkBtn.title);
    els.thinkBtn.setAttribute('aria-pressed', String(on));
  }
  els.thinkBtn.addEventListener('click', () => { state.thinkEnabled = !state.thinkEnabled; store.set('think', state.thinkEnabled ? '1' : '0'); updateThinkBtn(); });

  function onModelChanged() {
    LD.dev.setModel(paneA.model());
    updateLoadChip(); updateContextBanner(); updateThinkBtn();
  }

  /* ============================================================= connectivity */
  let sub = null, refreshing = null, loadedSig = '';
  const seenDone = new Set();
  const waitRecs = new Set();

  function setStatus(kind, text, title) {
    els.status.className = 'status ' + kind;
    els.status.querySelector('span').textContent = text;
    els.status.title = title || text;
  }
  function updateStatus() {
    const d = state.daemon.up, o = state.ollama.up;
    const dn = state.models.filter((m) => m.provider === 'daemon').length, on = state.models.filter((m) => m.provider === 'ollama').length;
    const plural = (n) => n + (n === 1 ? ' model' : ' models');
    const detail = (d ? 'LLamaDesk engine: ' + plural(dn) : 'LLamaDesk engine: offline') + ' · ' + (o ? 'Ollama: ' + plural(on) : 'Ollama: not running');
    if (state.connecting && !d && !o) setStatus('', 'Connecting…');
    else if (d) setStatus('ok', 'Engine · ' + plural(dn + on), detail);
    else if (o) setStatus('ok', 'Ollama · ' + plural(on), detail);
    else setStatus('bad', 'Engine offline', detail);
  }

  function showBanner(kind, text, buttons, style) {
    els.banner.hidden = false; els.banner.dataset.kind = kind; els.banner.dataset.style = style || '';
    els.banner.textContent = text;
    (buttons || []).forEach((b) => {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'banner-btn'; btn.textContent = b.label; btn.onclick = b.onClick;
      els.banner.appendChild(btn);
    });
  }
  function hideBanner() { els.banner.hidden = true; delete els.banner.dataset.kind; els.banner.textContent = ''; }

  function ctxTokensFor(m) {
    if (!m) return null;
    if (m.provider === 'daemon') {
      const l = LD.loadedInfo(m);
      return (l && l.settings && l.settings.ctx_size) || (m.settings && m.settings.ctx_size) || null;
    }
    const a = LD.dev.ollamaAdvanced(); return (a && a.ctx) || null;
  }

  function updateBanner() {
    const d = state.daemon, o = state.ollama;
    if (state.connecting && !d.up && !o.up) { hideBanner(); return; }
    const ollamaModels = state.models.filter((m) => m.provider === 'ollama').length;
    if (!d.up && !o.up) {
      showBanner('conn', 'No engine is running. ' + (LD.isTauri() ? 'The LLamaDesk engine didn’t start.' : 'Start it with “llamadesk-daemon serve”, or start Ollama.') + (d.proc && d.proc.error ? ' (' + d.proc.error + ')' : ''), [{ label: 'Retry', onClick: () => connect() }], 'warn');
      return;
    }
    if (d.up && d.health && d.health.engine && !d.health.engine.found && !ollamaModels) {
      showBanner('conn', 'LLamaDesk needs the llama.cpp engine to run models.', [{ label: 'Install engine', onClick: () => LD.emit('engine:install') }], 'warn');
      return;
    }
    if (!state.models.length) {
      showBanner('conn', 'No models yet. Download one to get started.', [{ label: 'Find a model', onClick: () => LD.library.open('discover') }], 'info');
      return;
    }
    // long-conversation warning
    if (state.cur && state.cur.messages.length) {
      const chars = approxContextChars(state.cur);
      const ctx = ctxTokensFor(paneA.model());
      const warn = ctx ? chars / 3.6 > ctx * 0.8 : chars >= CONTEXT_WARN_CHARS;
      if (warn) {
        showBanner('context', 'This chat is getting long (~' + fmt.tokens(Math.round(chars / 3.6)) + ' tokens' + (ctx ? ' of ' + fmt.tokens(ctx) : '') + '). Older messages (and documents) may be dropped by the model.',
          [{ label: 'Summarize older messages', onClick: () => summarizeOlderMessages() }], 'warn');
        return;
      }
    }
    hideBanner();
  }
  const updateContextBanner = updateBanner;

  function updateLoadChip() {
    const m = paneA.model(), l = LD.loadedInfo(m), chip = els.loadChip;
    if (l && l.state === 'loading') { chip.hidden = false; chip.className = 'load-chip busy'; chip.textContent = 'Loading ' + m.name + '…'; }
    else if (l && l.state === 'ready' && state.dev) { chip.hidden = false; chip.className = 'load-chip ok'; chip.textContent = 'Loaded' + (l.idle_secs_left != null ? ' · unloads in ' + fmt.dur(l.idle_secs_left) : ''); }
    else if (l && l.state === 'error') { chip.hidden = false; chip.className = 'load-chip bad'; chip.textContent = 'Load failed'; chip.title = l.error || ''; }
    else chip.hidden = true;
    updateWaits();
  }
  function updateWaits() {
    waitRecs.forEach((rec) => {
      const l = LD.loadedInfo(rec.model);
      rec.el.wait.textContent = rec.model && rec.model.provider === 'daemon' && (!l || l.state !== 'ready')
        ? (l && l.state === 'error' ? '' : 'Loading ' + rec.model.name + '…') : '';
    });
  }

  async function refreshModels() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const [d, o] = await Promise.allSettled([
        state.daemon.up ? providers.daemon.listModels() : Promise.reject(new Error('offline')),
        providers.ollama.listModels()
      ]);
      state.ollama.up = o.status === 'fulfilled';
      const dm = d.status === 'fulfilled' ? d.value.models : [];
      const om = o.status === 'fulfilled' ? o.value.models : [];
      const caps = {}; state.models.forEach((m) => { if (m.caps) caps[m.key] = m.caps; });
      state.models = dm.concat(om);
      state.models.forEach((m) => { if (caps[m.key]) m.caps = caps[m.key]; });
      reconcilePaneModels();
      renderPickers(); updateStatus(); updateBanner(); onModelChanged();
      LD.emit('models');
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  function reconcilePaneModels() {
    const stored = (k) => {
      const v = store.get(k, '');
      return v && v.indexOf('::') < 0 ? 'ollama::' + v : v;       // migrate pre-0.2 plain Ollama names
    };
    const pick = (avoid) => {
      const cand = state.models.filter((m) => m.key !== avoid);
      const loaded = cand.find((m) => { const l = LD.loadedInfo(m); return l && l.state === 'ready'; });
      return (loaded || cand.find((m) => m.provider === 'daemon') || cand[0] || {}).key || '';
    };
    // Panes the user hasn't explicitly set this session are re-evaluated whenever providers come online,
    // so a saved choice returns as soon as its provider is back (Ollama often answers before the engine).
    const choose = (pane, storeKey, avoid) => {
      if (pane.userSet && !LD.modelByKey(pane.modelKey)) pane.userSet = false;
      if (pane.userSet) return;
      const s = stored(storeKey);
      pane.modelKey = LD.modelByKey(s) && s !== avoid ? s : pick(avoid);
    };
    choose(paneA, 'model', '');
    choose(paneB, 'modelB', paneA.modelKey);
    activePanes().forEach((p) => ensureCaps(p.model()));
  }

  function syncLoadedFlags() {
    const sig = (state.daemon.status.loaded || []).map((l) => l.id + ':' + l.state).join('|');
    const changed = sig !== loadedSig;
    loadedSig = sig;
    state.models.forEach((m) => {
      if (m.provider !== 'daemon') return;
      const l = LD.loadedInfo(m);
      m.loaded = !!l && l.state === 'ready'; m.state = l ? l.state : 'unloaded';
    });
    return changed;
  }

  function onDaemonEvent(ev, j) {
    if (ev === 'status') {
      const settings = j.settings || state.daemon.status.settings;
      state.daemon.status = Object.assign({ loaded: [], downloads: [] }, j, { settings });
      const changed = syncLoadedFlags();
      if (changed) renderPickers();
      updateLoadChip();
      LD.emit('daemon:status');
      LD.emit('downloads');
      if (changed) LD.emit('models');
      syncPerfFields();
    } else if (ev === 'download') {
      const list = state.daemon.status.downloads = state.daemon.status.downloads || [];
      const i = list.findIndex((x) => x.id === j.id);
      if (i >= 0) list[i] = j; else list.unshift(j);
      if (j.state === 'done' && !seenDone.has(j.id)) {
        seenDone.add(j.id);
        toast(j.kind === 'engine' ? 'Inference engine installed.' : 'Downloaded ' + j.name);
        if (j.kind === 'engine') providers.daemon.health().then((h) => { state.daemon.health = h; updateBanner(); LD.emit('daemon:connection'); }).catch(() => {});
        refreshModels();
      }
      if (j.state === 'error') toast('Download failed: ' + (j.error || j.name));
      LD.emit('downloads');
    } else if (ev === 'log') {
      LD.emit('daemon:log', j);
    }
  }

  async function initDaemon() {
    try {
      const d = providers.daemon;
      const [health, hardware, settings, status] = await Promise.all([d.health(), d.hardware().catch(() => null), d.getSettings().catch(() => null), d.status().catch(() => null)]);
      state.daemon.health = health; state.daemon.hardware = hardware;
      state.daemon.status = Object.assign({ loaded: [], downloads: [] }, status || {}, { settings: settings || (status && status.settings) || null });
    } catch (e) { console.warn('daemon init failed', e); }
    state.connecting = false;
    await refreshModels();
    syncPerfFields();
    LD.emit('daemon:connection');
    LD.emit('downloads');
  }

  function onDaemonConn(s) {
    if (s === 'open') { state.daemon.up = true; initDaemon(); return; }
    const wasUp = state.daemon.up;
    state.daemon.up = false;
    if (wasUp) {
      state.daemon.status = Object.assign({}, state.daemon.status, { loaded: [] });
      syncLoadedFlags(); updateStatus(); refreshModels(); LD.emit('daemon:connection');
    }
  }

  async function connect() {
    state.connecting = true; updateStatus(); updateBanner();
    if (LD.isTauri()) {
      try { state.daemon.proc = await LD.invoke('start_daemon', { base: providers.daemon.base }); }
      catch (e) { state.daemon.proc = { error: String(e && e.message || e) }; }
    }
    if (sub) sub.close();
    sub = providers.daemon.subscribe(onDaemonEvent, onDaemonConn);
    refreshModels();
    // Give the desktop app time to spawn the daemon; elsewhere a refused connection is final almost immediately.
    const grace = LD.isTauri() && !(state.daemon.proc && state.daemon.proc.error) ? 9000 : 2500;
    setTimeout(() => { if (state.connecting) { state.connecting = false; updateStatus(); updateBanner(); } }, grace);
  }
  LD.on('daemon:retry', connect);
  LD.on('models:reload', refreshModels);
  let lastFocus = 0;
  window.addEventListener('focus', () => { if (Date.now() - lastFocus > 8000) { lastFocus = Date.now(); refreshModels(); } });

  /* ============================================================ performance fields */
  function syncPerfFields() {
    const s = state.daemon.status.settings;
    if (!s) return;
    const act = document.activeElement;
    if (act !== els.idleSel) els.idleSel.value = String(s.idle_timeout_secs != null ? s.idle_timeout_secs : 600);
    if (!Array.from(els.idleSel.options).some((o) => o.value === els.idleSel.value)) {
      const o = document.createElement('option'); o.value = els.idleSel.value; o.textContent = Math.round(els.idleSel.value / 60) + ' minutes'; els.idleSel.appendChild(o); els.idleSel.value = o.value;
    }
    store.set('idle', String(s.idle_timeout_secs != null ? s.idle_timeout_secs : 600));
    if (act !== els.warmup) els.warmup.checked = s.warmup !== false;
    if (act !== els.maxLoaded) els.maxLoaded.value = String(s.max_loaded_models || 2);
    if (act !== els.llamaPath) els.llamaPath.value = s.llama_server_path || '';
    const eng = state.daemon.health && state.daemon.health.engine;
    els.llamaPathHint.textContent = eng && eng.found
      ? 'In use: ' + eng.path + (eng.backend ? ' (' + eng.backend + ')' : '')
      : 'Use your own llama.cpp build (for example one compiled for your GPU).';
  }
  async function putDaemonSettings(patch) {
    try {
      state.daemon.status.settings = await providers.daemon.putSettings(patch);
    } catch (e) { toast('Couldn’t save: ' + e.message); }
  }
  els.idleSel.addEventListener('change', () => { store.set('idle', els.idleSel.value); if (state.daemon.up) putDaemonSettings({ idle_timeout_secs: Number(els.idleSel.value) }); });
  els.warmup.addEventListener('change', () => putDaemonSettings({ warmup: els.warmup.checked }));
  els.llamaPath.addEventListener('change', async () => {
    if (!state.daemon.up) { toast('Start the LLamaDesk engine first.'); return; }
    await putDaemonSettings({ llama_server_path: els.llamaPath.value.trim() || null });
    try {
      const info = await providers.daemon.api('/api/engine', { query: { refresh: '1' } });   // re-detects and waits for the result
      state.daemon.health = Object.assign({}, state.daemon.health, { engine: info });
      toast(info.found ? 'Using llama.cpp at ' + info.path : 'No llama-server found there. Check the path.');
      syncPerfFields(); updateBanner(); LD.emit('daemon:connection');
    } catch (e) { toast('Couldn’t check that location: ' + e.message); }
  });
  els.maxLoaded.addEventListener('change', () => putDaemonSettings({ max_loaded_models: Number(els.maxLoaded.value) }));

  /* ================================================================ attachments */
  let pid = 0, procChain = Promise.resolve();
  const readyItems = () => state.pending.filter((a) => a.status === 'ready');

  function addFiles(list) {
    for (const f of Array.from(list)) {
      const item = { id: ++pid, name: f.name || 'file', status: 'processing', label: 'Queued…', frac: 0, ctl: new AbortController() };
      state.pending.push(item);
      procChain = procChain.then(() => runItem(item, f));
    }
    renderPending();
  }
  async function runItem(item, file) {
    if (item.ctl.signal.aborted) return;
    try {
      const r = await window.LDFiles.process(file, {
        signal: item.ctl.signal,
        onProgress: (label, frac) => { item.label = label; item.frac = frac == null ? item.frac : frac; paintChipProgress(item); }
      });
      Object.assign(item, r, { status: 'ready' });
      if (r.meta && r.meta.method !== 'text' && r.kind === 'text') {
        const m = r.meta;
        toast('Extracted text from ' + r.name + (m.ocrPages ? ' (OCR on ' + m.ocrPages + (m.ocrPages === 1 ? ' page' : ' pages') + ')' : '') + (m.totalPages > m.pages ? ', first ' + m.pages + ' pages' : '') + '.');
      }
    } catch (e) {
      const i = state.pending.indexOf(item); if (i >= 0) state.pending.splice(i, 1);
      if (e.name !== 'AbortError') toast(e.message || String(e));
    }
    renderPending();
  }
  function paintChipProgress(item) {
    const chip = els.pending.querySelector('[data-pid="' + item.id + '"]'); if (!chip) return;
    const bar = chip.querySelector('.chip-prog i'), lab = chip.querySelector('small');
    if (bar) bar.style.width = Math.round((item.frac || 0) * 100) + '%';
    if (lab) lab.textContent = item.label;
  }
  function renderPending() {
    els.pending.innerHTML = '';
    state.pending.forEach((a) => {
      const chip = document.createElement('div');
      chip.className = 'chip' + (a.kind === 'text' || a.status === 'processing' ? ' file' : '') + (a.status === 'processing' ? ' proc' : '');
      chip.dataset.pid = a.id;
      if (a.status === 'processing') {
        chip.innerHTML = '<span class="chip-info"><span class="chip-name"></span><span class="chip-prog"><i style="width:' + Math.round((a.frac || 0) * 100) + '%"></i></span><small></small></span>';
        chip.querySelector('.chip-name').textContent = a.name; chip.querySelector('small').textContent = a.label;
      } else if (a.kind === 'image') { const im = document.createElement('img'); im.src = a.preview; im.alt = a.name; chip.appendChild(im); }
      else chip.appendChild(document.createTextNode(a.name));
      const x = document.createElement('button');
      x.type = 'button'; x.className = 'x'; x.textContent = '×'; x.setAttribute('aria-label', (a.status === 'processing' ? 'Cancel ' : 'Remove ') + a.name);
      x.onclick = () => { if (a.ctl && a.status === 'processing') a.ctl.abort(); const i = state.pending.indexOf(a); if (i >= 0) state.pending.splice(i, 1); renderPending(); };
      chip.appendChild(x); els.pending.appendChild(chip);
    });
    updateSend();
  }

  /* ====================================================== speech-to-text (Whisper) */
  let sttListening = false;
  function setMicUI(mode) {
    if (!els.mic) return;
    els.mic.classList.toggle('recording', mode === 'recording');
    els.mic.classList.toggle('processing', mode === 'processing');
    els.mic.innerHTML = mode === 'recording' ? ICON.micOff : ICON.mic;
    els.mic.title = mode === 'recording' ? 'Stop & transcribe' : mode === 'processing' ? 'Transcribing…' : 'Voice input';
    els.mic.setAttribute('aria-label', els.mic.title);
    sttListening = mode === 'recording';
  }
  function stopSttIfListening() {
    if (!sttListening) return;
    const core = window.__TAURI__ && window.__TAURI__.core;
    if (core) { setMicUI('processing'); core.invoke('plugin:stt|stop_listening').catch(() => setMicUI('idle')); }
  }
  async function initStt() {
    const T = window.__TAURI__;
    if (!T || !T.core || !T.event) { els.mic.hidden = true; return; }
    const { invoke } = T.core, { listen } = T.event;
    els.mic.hidden = false; els.mic.innerHTML = ICON.mic;
    async function ensureModel() {
      try { const avail = await invoke('plugin:stt|is_available'); if (avail === true || (avail && avail.available)) return true; } catch (_) { /* install below */ }
      toast('Downloading voice model (one-time)…');
      await invoke('plugin:stt|install_model', { id: 'base' });
      toast('Voice model ready.');
      return true;
    }
    async function toggleMic() {
      try {
        if (sttListening) { setMicUI('processing'); await invoke('plugin:stt|stop_listening'); return; }
        try {
          const perm = await invoke('plugin:stt|check_permission');
          const ok = perm === 'granted' || (perm && perm.microphone === 'granted');
          if (!ok) {
            const r = await invoke('plugin:stt|request_permission');
            if (!(r === 'granted' || (r && r.microphone === 'granted'))) { toast('Microphone permission is required for voice input.'); return; }
          }
        } catch (_) { /* some builds don't expose permission helpers */ }
        await ensureModel();
        setMicUI('recording');
        await invoke('plugin:stt|start_listening', { config: { language: navigator.language || 'en' } });
      } catch (e) {
        setMicUI('idle');
        const msg = (e && e.message) ? e.message : String(e);
        toast(/ModelNotInstalled|not installed/i.test(msg) ? 'Voice model missing. Press the mic again to download it.' : 'Voice input error: ' + msg);
      }
    }
    els.mic.addEventListener('click', toggleMic);
    await listen('stt://result', (event) => {
      const text = ((event.payload || {}).transcript || '').trim();
      if (!text) return;
      const cur = els.input.value;
      els.input.value = cur && !/\s$/.test(cur) ? cur + ' ' + text : cur + text;
      autoGrow(); updateSend(); setMicUI('idle');
    });
    await listen('plugin:stt:stateChange', (event) => {
      const s = (event.payload && event.payload.state) || event.payload;
      setMicUI(s === 'listening' ? 'recording' : s === 'processing' ? 'processing' : 'idle');
    });
    await listen('stt://error', (event) => {
      setMicUI('idle'); const err = event.payload || {};
      if (err.code === 'NO_SPEECH') toast('No speech detected.'); else if (err.code !== 'ABORTED') toast(err.message || 'Speech recognition error');
    });
    await listen('plugin:stt:error', (event) => { setMicUI('idle'); const err = event.payload || {}; if (err.code !== 'ABORTED') toast(err.message || 'Speech recognition error'); });
    await listen('stt://download-progress', (event) => { const p = event.payload || {}; if (typeof p.progress === 'number') toast('Downloading model… ' + Math.round(p.progress) + '%'); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sttListening) toggleMic(); });
  }
  initStt();

  /* ================================================================ conversations */
  function updateTopMeta() {
    const show = !!(state.cur && state.cur.temporary);
    els.topMeta.hidden = !show; els.tempBadge.hidden = !show;
  }
  function updatePaneEmpty() {
    panes.forEach((p) => {
      const m = p.model();
      p.emptyEl.textContent = state.split && !msgsOf(p).length ? 'Replies from ' + (m ? m.name : 'this model') + ' will appear here.' : '';
    });
  }
  function setMode() {
    els.main.classList.toggle('empty', !state.split && msgsOf(paneA).length === 0);
    els.main.classList.toggle('is-split', state.split);
    updateTopMeta(); updatePaneEmpty();
  }
  function makeConv(opts) {
    return {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      title: opts.temporary ? 'Temporary chat' : 'New chat', messages: [], updated: Date.now(),
      temporary: !!opts.temporary, pinned: false, attachments: []
    };
  }
  function ensureConv() {
    if (state.cur) return;
    state.cur = makeConv({ temporary: false });
    state.convs.unshift(state.cur);
  }
  function togglePin(id) {
    const c = state.convs.find((x) => x.id === id);
    if (!c || c.temporary) return;
    c.pinned = !c.pinned; c.updated = Date.now(); persist(); renderSidebar();
  }
  function renderSidebar() {
    const q = els.q.value.trim().toLowerCase();
    els.list.innerHTML = '';
    const items = state.convs
      .filter((c) => (c.messages.length || c.temporary) && (!q || c.title.toLowerCase().includes(q) || (c.temporary && 'temporary'.includes(q))))
      .sort((a, b) => (!!a.pinned !== !!b.pinned ? (a.pinned ? -1 : 1) : b.updated - a.updated));
    if (!items.length) {
      const n = document.createElement('div'); n.className = 'list-note';
      n.textContent = q ? 'No matching chats' : 'Your chats will appear here'; els.list.appendChild(n); return;
    }
    items.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'conv' + (state.cur && state.cur.id === c.id ? ' active' : '') + (c.temporary ? ' temp' : '') + (c.pinned ? ' pinned' : '') + (c.b ? ' cmp' : '');
      row.dataset.id = c.id;
      const b = document.createElement('button');
      b.className = 'conv-main'; b.textContent = c.title;
      b.title = c.temporary ? c.title + ' (temporary — not saved)' : (c.pinned ? c.title + ' (pinned)' : c.title);
      const pin = document.createElement('button');
      pin.className = 'conv-pin' + (c.pinned ? ' on' : ''); pin.innerHTML = c.pinned ? ICON.pinFilled : ICON.pin;
      pin.setAttribute('aria-label', c.pinned ? 'Unpin chat' : 'Pin chat'); pin.title = c.pinned ? 'Unpin' : 'Pin'; pin.dataset.pin = '1';
      if (c.temporary) pin.hidden = true;
      const ren = document.createElement('button');
      ren.className = 'conv-ren'; ren.innerHTML = ICON.pencil; ren.setAttribute('aria-label', 'Rename chat: ' + c.title); ren.title = 'Rename'; ren.dataset.ren = '1';
      const d = document.createElement('button');
      d.className = 'conv-del'; d.textContent = '×'; d.setAttribute('aria-label', 'Delete chat: ' + c.title); d.dataset.del = '1';
      row.append(b, pin, ren, d); els.list.appendChild(row);
    });
  }
  function stopIfBusy() { panes.forEach((p) => { if (p.busy && p.abort) p.abort.abort(); }); }
  function clearThreads() { panes.forEach((p) => { p.thread.innerHTML = ''; p.stat.textContent = ''; }); waitRecs.clear(); }
  function newChat() {
    stopIfBusy();
    state.queue = []; state.cur = null; state.pending.forEach((a) => a.ctl && a.ctl.abort()); state.pending = []; renderPending();
    clearThreads(); setMode(); renderSidebar(); closeDrawer(); els.input.focus(); updateBanner();
  }
  function newTempChat() {
    stopIfBusy();
    state.queue = []; state.cur = makeConv({ temporary: true }); state.convs.unshift(state.cur);
    state.pending = []; renderPending(); clearThreads(); setMode(); renderSidebar(); closeDrawer(); els.input.focus(); updateBanner();
    toast('Temporary chat — not saved to history.');
  }
  function openConv(id) {
    const c = state.convs.find((x) => x.id === id); if (!c) return;
    stopIfBusy();
    state.queue = []; state.cur = c;
    if (!Array.isArray(c.attachments)) c.attachments = [];
    if (c.modelKey && LD.modelByKey(c.modelKey)) { paneA.modelKey = c.modelKey; paneA.userSet = true; }
    if (c.b && c.b.modelKey && LD.modelByKey(c.b.modelKey)) { paneB.modelKey = c.b.modelKey; paneB.userSet = true; }
    setSplit(!!c.b, { keepData: true });
    renderThread(paneA); renderThread(paneB);
    renderPickers(); setMode(); renderSidebar(); closeDrawer(); onModelChanged();
  }
  function deleteConv(id) {
    state.convs = state.convs.filter((c) => c.id !== id);
    if (state.cur && state.cur.id === id) newChat();
    persist(); renderSidebar();
  }
  function renameConv(id, title) {
    const c = state.convs.find((x) => x.id === id); if (!c) return;
    const t = (title || '').trim();
    if (!t || t === c.title) { renderSidebar(); return; }
    c.title = t.length > 80 ? t.slice(0, 80).trim() : t; c.updated = Date.now(); persist(); renderSidebar();
  }
  function startRename(id) {
    const row = els.list.querySelector('.conv[data-id="' + id + '"]');
    if (!row || row.querySelector('.conv-edit')) return;
    const c = state.convs.find((x) => x.id === id); if (!c) return;
    const main = row.querySelector('.conv-main'), ren = row.querySelector('.conv-ren'), del = row.querySelector('.conv-del');
    if (main) main.hidden = true; if (ren) ren.hidden = true; if (del) del.hidden = true;
    const input = document.createElement('input');
    input.className = 'conv-edit'; input.type = 'text'; input.value = c.title; input.maxLength = 80; input.setAttribute('aria-label', 'Rename chat');
    row.insertBefore(input, ren || del || null); input.focus(); input.select();
    let done = false;
    const finish = (save) => { if (done) return; done = true; if (save) renameConv(id, input.value); else renderSidebar(); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
    input.addEventListener('blur', () => finish(true));
  }

  /* ---------- split view ---------- */
  function setSplit(on, opts) {
    on = !!on;
    if (!on && state.split && state.cur && state.cur.b && !(opts && opts.keepData)) {
      if (state.cur.b.messages.some((m) => m.role === 'assistant') && !confirm('Close split view? The replies in pane B won’t be kept in this chat.')) return false;
    }
    const was = state.split;
    state.split = on;
    LD.state.split = on;
    document.body.classList.toggle('split', on);
    els.panesEl.classList.toggle('split', on);
    paneB.root.hidden = !on;
    els.splitHint.hidden = !on;
    els.splitBtn.setAttribute('aria-pressed', String(on));
    if (on && !was && state.cur && !state.cur.b && !(opts && opts.keepData)) {
      state.cur.b = { modelKey: paneB.modelKey, modelName: (paneB.model() || {}).name, messages: state.cur.messages.map((m) => Object.assign({}, m)) };
      renderThread(paneB);
    }
    if (!on && state.cur && !(opts && opts.keepData)) { delete state.cur.b; paneB.thread.innerHTML = ''; }
    if (!on && !(opts && opts.keepData)) paneB.thread.innerHTML = '';
    if (on && !paneB.modelKey) reconcilePaneModels();
    renderPickers(); setMode(); updateThinkBtn(); updateBanner();
    if (!(opts && opts.keepData)) persist();
    return true;
  }

  /* ============================================================== thread rendering */
  function addUserEl(pane, m, msgIndex) {
    const w = document.createElement('div'); w.className = 'msg user'; w.dataset.msgIndex = String(msgIndex);
    const b = document.createElement('div'); b.className = 'bubble';
    const previews = m.previews || [], files = m.files || [];
    const missing = Math.max(0, (m.imageCount || 0) - previews.length);
    if (previews.length || files.length || missing) {
      const row = document.createElement('div'); row.className = 'attach-row';
      previews.forEach((p) => { const im = document.createElement('img'); im.src = p; im.alt = 'Attached image'; row.appendChild(im); });
      files.forEach((f) => { const c = document.createElement('span'); c.className = 'file-chip'; c.textContent = f.name; row.appendChild(c); });
      if (missing) { const c = document.createElement('span'); c.className = 'file-chip'; c.textContent = missing + (missing > 1 ? ' images' : ' image') + ' (not saved)'; row.appendChild(c); }
      b.appendChild(row);
    }
    if (m.content) b.appendChild(document.createTextNode(m.content));
    const actions = document.createElement('div'); actions.className = 'user-actions';
    const editBtn = document.createElement('button');
    editBtn.type = 'button'; editBtn.className = 'icon-btn'; editBtn.innerHTML = ICON.pencil; editBtn.title = 'Edit message';
    editBtn.setAttribute('aria-label', 'Edit message'); editBtn.dataset.editMsg = '1';
    actions.appendChild(editBtn);
    w.append(b, actions); pane.thread.appendChild(w);
  }

  function startEditUserMessage(pane, msgIndex) {
    if (pane.busy || !state.cur) return;
    const ms = msgsOf(pane);
    if (msgIndex < 0 || msgIndex >= ms.length || ms[msgIndex].role !== 'user') return;
    const m = ms[msgIndex];
    const row = pane.thread.querySelector('.msg.user[data-msg-index="' + msgIndex + '"]');
    if (!row || row.querySelector('.msg-edit-wrap')) return;
    row.innerHTML = '';
    const wrap = document.createElement('div'); wrap.className = 'msg-edit-wrap';
    const ta = document.createElement('textarea'); ta.value = m.content || ''; ta.setAttribute('aria-label', 'Edit message');
    const actions = document.createElement('div'); actions.className = 'msg-edit-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn'; cancel.textContent = 'Cancel';
    const save = document.createElement('button'); save.type = 'button'; save.className = 'btn'; save.textContent = 'Save & regenerate';
    actions.append(cancel, save); wrap.append(ta, actions); row.appendChild(wrap);
    ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    cancel.onclick = () => renderThread(pane);
    save.onclick = () => {
      const text = ta.value.trim();
      if (!text && !(m.files && m.files.length) && !m.imageCount) { toast('Message cannot be empty.'); return; }
      m.content = text;
      setMsgsOf(pane, ms.slice(0, msgIndex + 1));
      state.cur.updated = Date.now(); persist(); renderThread(pane); setMode(); renderSidebar();
      pane.nearBottom = true; generate(pane);
    };
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cancel.click(); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save.click(); }
    });
  }

  function addAssistantEl(pane, rec) {
    const w = document.createElement('div'); w.className = 'msg assistant';
    const b = document.createElement('div'); b.className = 'bubble';
    const wait = document.createElement('div'); wait.className = 'wait';
    const answer = document.createElement('div'); answer.className = 'answer';
    b.append(wait, answer);
    const actions = document.createElement('div'); actions.className = 'actions';
    const meta = document.createElement('span'); meta.className = 'meta';
    w.append(b, actions); pane.thread.appendChild(w);
    rec.raw = rec.raw || ''; rec.reasoning = rec.reasoning || '';
    rec.el = { root: w, bubble: b, wait, answer, actions, meta, think: null, thinkSummary: null };
    rec.answerStreamer = R.createStreamer(answer, streamHooks);
    rec.pane = pane;
  }
  function ensureThink(rec) {
    if (rec.el.think) return;
    const d = document.createElement('details'); d.className = 'think'; d.open = rec.thinkOpen !== false;
    const s = document.createElement('summary'); s.textContent = 'Thinking…';
    const body = document.createElement('div'); body.className = 'think-body';
    d.append(s, body); rec.el.bubble.insertBefore(d, rec.el.answer);
    s.addEventListener('click', () => { rec.userToggled = true; });
    rec.el.think = d; rec.el.thinkSummary = s; rec.thinkStreamer = R.createStreamer(body, streamHooks);
  }

  function paint(pane, rec, final) {
    const parts = R.splitThink(rec.raw, !final);
    const thinking = [rec.reasoning, parts.thinking].filter(Boolean).join('\n\n');
    rec.thinking = thinking; rec.content = parts.content;
    if (thinking) {
      ensureThink(rec);
      if (!rec.thinkStart) rec.thinkStart = Date.now();
      rec.thinkStreamer.update(thinking, final);
      const answering = !!parts.content || final;
      if (answering && !rec.thinkEnd) {
        rec.thinkEnd = Date.now();
        if (!rec.thinkMs && !rec.restored) rec.thinkMs = rec.thinkEnd - rec.thinkStart;
        if (!rec.userToggled && !final) rec.el.think.open = false;
      }
      rec.el.thinkSummary.textContent = answering ? (rec.thinkMs ? (rec.thinkMs < 1500 ? 'Thought briefly' : 'Thought for ' + fmt.dur(rec.thinkMs / 1000)) : 'Reasoning') : 'Thinking…';
    }
    const last = rec.answerStreamer.update(parts.content, final);
    if (thinking || parts.content) { rec.el.wait.textContent = ''; waitRecs.delete(rec); }
    const tail = !final ? (last && /^(P|H[1-6])$/.test(last.tagName) ? last : rec.el.answer) : null;
    if (rec.tail && rec.tail !== tail) rec.tail.classList.remove('cursor');
    if (tail) tail.classList.add('cursor');
    rec.tail = tail;
    if (pane.nearBottom) pane.scroll.scrollTop = pane.scroll.scrollHeight;
  }
  function schedulePaint(pane, rec) {
    if (rec.raf) return;
    rec.raf = requestAnimationFrame(() => { rec.raf = 0; paint(pane, rec, false); });
  }

  function finishAssistant(pane, rec) {
    const a = rec.el.actions; a.innerHTML = '';
    if (rec.content) {
      const c = document.createElement('button'); c.className = 'icon-btn'; c.innerHTML = ICON.copy; c.title = 'Copy'; c.setAttribute('aria-label', 'Copy reply');
      // Copies the Markdown/LaTeX source (not the rendered DOM, which would duplicate every equation as MathML text).
      c.onclick = () => navigator.clipboard.writeText(rec.content).then(
        () => { c.innerHTML = ICON.check; setTimeout(() => (c.innerHTML = ICON.copy), 1400); }, () => toast('Copy failed.'));
      a.appendChild(c);
    }
    const cont = document.createElement('button'); cont.className = 'icon-btn continue-btn'; cont.innerHTML = ICON.continue; cont.title = 'Continue generating'; cont.setAttribute('aria-label', 'Continue generating');
    cont.onclick = () => continueGenerating(pane); a.appendChild(cont);
    const r = document.createElement('button'); r.className = 'icon-btn regen'; r.innerHTML = ICON.regen; r.title = 'Regenerate'; r.setAttribute('aria-label', 'Regenerate reply');
    r.onclick = () => regenerate(pane); a.appendChild(r);
    a.appendChild(rec.el.meta);
    updateRegen(pane);
  }
  function updateRegen(pane) {
    const all = pane.thread.querySelectorAll('.regen'); all.forEach((b, i) => { b.hidden = i !== all.length - 1; });
    const conts = pane.thread.querySelectorAll('.continue-btn'); conts.forEach((b, i) => { b.hidden = i !== conts.length - 1; });
  }
  function renderThread(pane) {
    pane.thread.innerHTML = '';
    msgsOf(pane).forEach((m, i) => {
      if (m.role === 'user') addUserEl(pane, m, i);
      else {
        const rec = { raw: m.content, reasoning: m.thinking || '', thinkOpen: false, thinkMs: m.thinkMs, restored: true };
        addAssistantEl(pane, rec); paint(pane, rec, true); finishAssistant(pane, rec);
        const st = fmt.stats(m.stats); if (st) rec.el.meta.textContent = (m.model ? m.model + ' · ' : '') + st; else if (m.model) rec.el.meta.textContent = m.model;
      }
    });
    pane.nearBottom = true; pane.scroll.scrollTop = pane.scroll.scrollHeight;
  }

  /* ================================================================== sending */
  function toApi(m) {
    // Document text lives once in the system block (conv.attachments), so later turns still see it.
    // Inlining it here as well would double the context cost of every attachment.
    let content = m.content || '';
    if (m.files && m.files.length) content += (content ? '\n\n' : '') + m.files.map((f) => '[Attached file: ' + f.name + ']').join('\n');
    const o = { role: m.role, content };
    if (m.images && m.images.length) o.images = m.images;
    return o;
  }
  function mergeChatAttachments(files) {
    if (!state.cur || !files || !files.length) return;
    if (!Array.isArray(state.cur.attachments)) state.cur.attachments = [];
    files.forEach((f) => {
      if (!f || !f.name || typeof f.text !== 'string') return;
      const i = state.cur.attachments.findIndex((a) => a.name === f.name);
      if (i >= 0) state.cur.attachments[i] = { name: f.name, text: f.text }; else state.cur.attachments.push({ name: f.name, text: f.text });
    });
  }
  function approxContextChars(conv) {
    let n = (els.system.value || '').length;
    if (conv && conv.attachments) conv.attachments.forEach((a) => { n += (a.name || '').length + (a.text || '').length + 20; });
    ((conv && conv.messages) || []).forEach((m) => { n += (m.content || '').length; });
    return n;
  }
  /** One combined system message: several system messages break many chat templates (Gemma, Mistral…). */
  function buildPayload(conv, msgs) {
    const sys = els.system.value.trim();
    let doc = '';
    if (conv.attachments && conv.attachments.length) {
      doc = 'The following document(s) are attached to this conversation. Refer to them when relevant:\n\n' +
        conv.attachments.map((a) => 'File: ' + a.name + '\n```\n' + a.text + '\n```').join('\n\n');
    }
    const payload = [];
    const system = [sys, doc].filter(Boolean).join('\n\n');
    if (system) payload.push({ role: 'system', content: system });
    msgs.forEach((m) => payload.push(toApi(m)));
    return payload;
  }
  const withoutSystem = (payload) => {
    if (!payload.length || payload[0].role !== 'system') return payload;
    const rest = payload.slice(1), sys = payload[0].content;
    const i = rest.findIndex((m) => m.role === 'user');
    if (i >= 0) rest[i] = Object.assign({}, rest[i], { content: sys + '\n\n' + rest[i].content });
    return rest;
  };

  function updateSend() {
    const queued = state.queue.length;
    const processing = state.pending.some((a) => a.status === 'processing');
    const hasDraft = !!(els.input.value.trim() || readyItems().length);
    const busy = anyBusy();
    if (busy && hasDraft) { els.send.innerHTML = ICON.up; els.send.setAttribute('aria-label', 'Queue message'); els.send.title = 'Queue message (sends after the current reply)'; }
    else if (busy) { els.send.innerHTML = ICON.stop; els.send.setAttribute('aria-label', 'Stop generating'); els.send.title = queued ? queued + ' queued · click to stop' : 'Stop'; }
    else { els.send.innerHTML = ICON.up; els.send.setAttribute('aria-label', 'Send message'); els.send.title = processing ? 'Still reading your attachments…' : 'Send'; }
    els.send.disabled = !busy && (!hasDraft || processing);
    if (busy && processing && hasDraft) els.send.disabled = true;
  }

  function enqueueOrSend() {
    stopSttIfListening();
    const text = els.input.value.trim();
    const ready = readyItems();
    if (!text && !ready.length) return;
    if (state.pending.some((a) => a.status === 'processing')) { toast('Still reading your attachments…'); return; }
    const targets = activePanes();
    if (targets.some((p) => !p.model())) { toast(state.split ? 'Pick a model for both panes first.' : 'No model selected. Check the engine connection in Settings.'); return; }
    const imgs = ready.filter((a) => a.kind === 'image');
    targets.forEach((p) => { const m = p.model(); if (imgs.length && capsOf(m).vision === false) toast(m.name + ' can’t read images. Try a vision model like gemma3, llava or llama3.2-vision.'); });
    const item = {
      text, images: imgs.map((a) => a.b64), previews: imgs.map((a) => a.preview), imageCount: imgs.length,
      files: ready.filter((a) => a.kind === 'text').map((a) => ({ name: a.name, text: a.text }))
    };
    els.input.value = ''; autoGrow(); state.pending = []; renderPending();
    if (anyBusy()) { state.queue.push(item); updateSend(); toast('Queued (' + state.queue.length + ') — will send after the current reply.'); return; }
    deliverMessage(item);
  }

  function deliverMessage(item) {
    ensureConv();
    const conv = state.cur;
    const targets = activePanes();
    if (state.split && !conv.b) conv.b = { messages: [] };
    conv.modelKey = paneA.modelKey; conv.modelName = (paneA.model() || {}).name;
    if (conv.b) { conv.b.modelKey = paneB.modelKey; conv.b.modelName = (paneB.model() || {}).name; }
    mergeChatAttachments(item.files);
    if (!conv.messages.length) {
      const t = item.text || (item.files[0] && item.files[0].name) || (conv.temporary ? 'Temporary chat' : 'Image chat');
      conv.title = t.length > 48 ? t.slice(0, 48).trim() + '…' : t;
    }
    targets.forEach((p) => {
      const um = { role: 'user', content: item.text, images: item.images || [], previews: item.previews || [], imageCount: item.imageCount || 0, files: item.files || [] };
      const arr = msgsOf(p); arr.push(um);
      addUserEl(p, um, arr.length - 1); p.nearBottom = true;
    });
    conv.updated = Date.now(); persist(); setMode(); renderSidebar();
    targets.forEach((p) => generate(p));
  }

  function drainQueue() {
    if (anyBusy() || !state.queue.length) return;
    const next = state.queue.shift(); updateSend(); deliverMessage(next);
  }
  function send() {
    if (anyBusy()) {
      if (els.input.value.trim() || readyItems().length) enqueueOrSend(); else stopIfBusy();
      return;
    }
    enqueueOrSend();
  }

  function regenerate(pane) {
    if (pane.busy || !state.cur) return;
    const ms = msgsOf(pane);
    if (ms.length && ms[ms.length - 1].role === 'assistant') ms.pop();
    const items = pane.thread.querySelectorAll('.msg.assistant');
    if (items.length) items[items.length - 1].remove();
    pane.nearBottom = true; generate(pane);
  }
  function continueGenerating(pane) {
    if (pane.busy || !state.cur) return;
    const ms = msgsOf(pane);
    if (!ms.length || ms[ms.length - 1].role !== 'assistant') return;
    const user = { role: 'user', content: 'Continue.', files: [], imageCount: 0 };
    ms.push(user); state.cur.updated = Date.now(); persist();
    addUserEl(pane, user, ms.length - 1); pane.nearBottom = true; generate(pane);
  }

  function thinkParam(model) {
    return capsOf(model).thinking ? state.thinkEnabled : undefined;
  }

  async function generate(pane) {
    const conv = state.cur, model = pane.model();
    if (!conv || !model) { toast('No model selected.'); return; }
    const provider = providers[model.provider];
    const msgs = msgsOf(pane);
    const rec = { raw: '', reasoning: '', model };
    addAssistantEl(pane, rec); waitRecs.add(rec); updateWaits(); paint(pane, rec, false);
    pane.scroll.scrollTop = pane.scroll.scrollHeight;
    let payload = buildPayload(conv, msgs);

    pane.busy = true; pane.abort = new AbortController(); updateSend(); updateBanner();
    let result = null, error = null;
    const idle = Number(store.get('idle', '600'));
    const req = () => ({
      model: model.id, messages: payload, temperature: parseFloat(els.temp.value) || 0.7, think: thinkParam(model), signal: pane.abort.signal,
      advanced: model.provider === 'ollama' ? LD.dev.ollamaAdvanced() : undefined,
      keepAliveSecs: model.provider === 'ollama' ? (idle === 0 ? -1 : idle) : undefined,
      onDelta: (d) => { rec.raw = d.content; rec.reasoning = d.reasoning; schedulePaint(pane, rec); }
    });
    try {
      try { result = await provider.stream(req()); }
      catch (e) {
        if (e.name !== 'AbortError' && /system role|roles must alternate|system.*not supported/i.test(e.message || '') && payload[0] && payload[0].role === 'system') {
          payload = withoutSystem(payload); rec.raw = ''; rec.reasoning = '';
          result = await provider.stream(req());
        } else throw e;
      }
      rec.raw = result.content; rec.reasoning = result.reasoning;
    } catch (e) {
      if (e.name === 'AbortError') rec.aborted = true; else error = e;
    }
    cancelAnimationFrame(rec.raf); rec.raf = 0; waitRecs.delete(rec);
    paint(pane, rec, true);
    if (rec.aborted) rec.el.meta.textContent = 'Stopped';
    if (error) {
      const p = document.createElement('div'); p.className = 'err';
      p.textContent = 'Error: ' + error.message + (error instanceof TypeError ? ' (lost connection to ' + provider.label + ')' : '');
      rec.el.bubble.appendChild(p);
    }
    const stats = result && result.stats;
    if (stats) {
      rec.el.meta.textContent = fmt.stats(stats);
      pane.stat.textContent = (stats.tps ? stats.tps.toFixed(1) + ' tok/s' : '') + (stats.ttftMs ? ' · first token ' + (stats.ttftMs / 1000).toFixed(1) + 's' : '');
    }
    if (rec.content) {
      msgs.push({ role: 'assistant', content: rec.content, thinking: rec.thinking || undefined, thinkMs: rec.thinkMs, model: model.name,
        stats: stats ? { tps: stats.tps ? +stats.tps.toFixed(1) : null, totalMs: Math.round(stats.totalMs), completionTokens: stats.completionTokens } : undefined });
    }
    conv.updated = Date.now(); persist(); renderSidebar();
    finishAssistant(pane, rec);
    pane.busy = false; pane.abort = null; updateSend(); updateBanner();
    drainQueue();
  }

  async function summarizeOlderMessages() {
    if (anyBusy() || !state.cur) return;
    const conv = state.cur, ms = conv.messages, model = paneA.model();
    if (ms.length <= CONTEXT_SUMMARIZE_KEEP + 2) { toast('Not enough messages to summarize yet.'); return; }
    if (!model) { toast('No model selected.'); return; }
    const keep = ms.slice(-CONTEXT_SUMMARIZE_KEEP), older = ms.slice(0, -CONTEXT_SUMMARIZE_KEEP);
    toast('Summarizing older messages…');
    paneA.busy = true; paneA.abort = new AbortController(); updateSend();
    const transcript = older.map((m) => {
      let t = (m.role === 'user' ? 'User: ' : 'Assistant: ') + (m.content || '');
      if (m.files && m.files.length) t += '\n[files: ' + m.files.map((f) => f.name).join(', ') + ']';
      return t;
    }).join('\n\n');
    try {
      const summary = await providers[model.provider].complete({
        model: model.id, signal: paneA.abort.signal, temperature: 0.3,
        messages: [
          { role: 'system', content: 'Summarize the following conversation concisely. Preserve key facts, decisions, file names, and any important details the user may refer to later. Write in plain prose, no preamble.' },
          { role: 'user', content: transcript }
        ]
      });
      if (!summary.trim()) throw new Error('Empty summary');
      conv.messages = [
        { role: 'user', content: '[Earlier conversation summary]\n' + summary.trim(), files: [], imageCount: 0 },
        { role: 'assistant', content: 'Understood. I have the summary of our earlier discussion and will use it as context.' },
        ...keep
      ];
      conv.updated = Date.now(); persist(); renderThread(paneA); setMode(); renderSidebar(); updateBanner(); toast('Older messages summarized.');
    } catch (e) { if (e.name !== 'AbortError') toast('Summarize failed: ' + e.message); }
    finally { paneA.busy = false; paneA.abort = null; updateSend(); drainQueue(); }
  }

  /* ===================================================================== wiring */
  function autoGrow() { els.input.style.height = 'auto'; els.input.style.height = Math.min(els.input.scrollHeight, 240) + 'px'; updateSend(); }
  els.input.addEventListener('input', autoGrow);
  els.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  els.send.addEventListener('click', send);
  els.attach.addEventListener('click', () => els.file.click());
  els.file.addEventListener('change', () => { addFiles(els.file.files); els.file.value = ''; });
  els.input.addEventListener('paste', (e) => {
    const files = Array.from((e.clipboardData && e.clipboardData.files) || []);
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  let dc = 0;
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dc++; els.composer.classList.add('drag'); });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; dc = Math.max(0, dc - 1); if (!dc) els.composer.classList.remove('drag'); });
  window.addEventListener('drop', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dc = 0; els.composer.classList.remove('drag'); addFiles(e.dataTransfer.files); });

  $('#chips').addEventListener('click', (e) => {
    const b = e.target.closest('.pill'); if (!b) return;
    if (b.dataset.act === 'attach') els.file.click();
    else { els.input.value = b.dataset.text; autoGrow(); els.input.focus(); els.input.setSelectionRange(els.input.value.length, els.input.value.length); }
  });

  els.list.addEventListener('click', (e) => {
    const row = e.target.closest('.conv'); if (!row) return;
    if (e.target.closest('[data-del]')) { deleteConv(row.dataset.id); return; }
    if (e.target.closest('[data-ren]')) { startRename(row.dataset.id); return; }
    if (e.target.closest('[data-pin]')) { togglePin(row.dataset.id); return; }
    if (state.cur && state.cur.id === row.dataset.id) return;   // already open: don't re-render (keeps dblclick-to-rename working)
    openConv(row.dataset.id);
  });
  els.list.addEventListener('dblclick', (e) => {
    const main = e.target.closest('.conv-main'); if (!main) return;
    const row = main.closest('.conv'); if (row) startRename(row.dataset.id);
  });
  els.q.addEventListener('input', renderSidebar);
  $('#newChat').addEventListener('click', newChat);
  $('#newChatTop').addEventListener('click', newChat);
  $('#newTempChat').addEventListener('click', newTempChat);

  const mobile = () => window.matchMedia('(max-width: 800px)').matches;
  function closeDrawer() { document.body.classList.remove('menu-open'); }
  $('#toggleSide').addEventListener('click', () => {
    if (mobile()) document.body.classList.toggle('menu-open');
    else { const c = document.body.classList.toggle('side-collapsed'); store.set('side', c ? 'collapsed' : 'open'); }
  });
  $('#scrim').addEventListener('click', closeDrawer);

  /* ---- split view / export / developer mode ---- */
  els.splitBtn.addEventListener('click', () => setSplit(!state.split));

  const closeExport = () => { els.exportMenu.hidden = true; els.exportBtn.setAttribute('aria-expanded', 'false'); };
  els.exportBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = els.exportMenu.hidden;
    els.exportMenu.hidden = !open; els.exportBtn.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#exportWrap')) closeExport(); });
  els.exportMenu.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-export]'); if (!b) return;
    closeExport();
    const conv = state.cur;
    if (!conv || !conv.messages.length) { toast('Nothing to export yet. Send a message first.'); return; }
    if (anyBusy()) { toast('Wait for the reply to finish, or stop it, before exporting.'); return; }
    conv.modelName = conv.modelName || (paneA.model() || {}).name;
    if (conv.b) conv.b.modelName = conv.b.modelName || (paneB.model() || {}).name;
    try { await (b.dataset.export === 'md' ? LD.exporter.exportMarkdown(conv) : LD.exporter.exportPdf(conv)); }
    catch (err) { toast('Export failed: ' + (err.message || err)); }
  });
  els.devBtn.addEventListener('click', () => LD.dev.toggle());
  els.devMode.addEventListener('change', () => {
    LD.dev.setEnabled(els.devMode.checked);
    updateLoadChip();
    if (els.devMode.checked) toast('Developer mode on. Use the sliders button in the top bar for advanced settings.');
  });

  /* ---- settings dialog ---- */
  $('#openSettings').addEventListener('click', () => { syncPerfFields(); els.dlg.showModal(); });
  $('#closeSettings').addEventListener('click', () => els.dlg.close());
  els.dlg.addEventListener('click', (e) => { if (e.target === els.dlg) els.dlg.close(); });
  els.system.addEventListener('input', () => { store.set('system', els.system.value); });
  els.temp.addEventListener('input', () => { els.tval.textContent = els.temp.value; store.set('temp', els.temp.value); });
  els.base.addEventListener('change', () => { store.set('base', els.base.value); providers.ollama.setConfig({ base: els.base.value }); refreshModels(); });
  els.daemonBase.addEventListener('change', () => {
    store.set('daemonBase', els.daemonBase.value);
    providers.daemon.setConfig({ base: els.daemonBase.value, apiKey: store.get('apiKey', '') });
    connect();
  });
  els.seg.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTheme(b.dataset.v); });
  els.refresh.addEventListener('click', () => { connect(); });
  $('#wipe').addEventListener('click', () => {
    if (!confirm('Delete all saved chats? This can’t be undone.')) return;
    state.convs = state.convs.filter((c) => c.temporary);
    persist(); newChat(); els.dlg.close();
  });

  /* ============================================================ export / import JSON */
  async function exportChats() {
    const chats = state.convs.filter((c) => !c.temporary && c.messages && c.messages.length).map(serConv);
    if (!chats.length) { toast('No chats to export.'); return; }
    const payload = { version: 2, exportedAt: new Date().toISOString(), app: 'llamadesk', chats };
    await LD.exporter.saveFile('llamadesk-chats-' + new Date().toISOString().slice(0, 10) + '.json', 'application/json', JSON.stringify(payload, null, 2));
  }
  function normalizeMsgs(messages) {
    return (Array.isArray(messages) ? messages : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof (m.content || '') === 'string')
      .map((m) => {
        const o = {
          role: m.role, content: String(m.content || ''),
          files: Array.isArray(m.files) ? m.files.filter((f) => f && typeof f.name === 'string' && typeof f.text === 'string') : [],
          imageCount: typeof m.imageCount === 'number' ? m.imageCount : 0
        };
        if (typeof m.thinking === 'string') o.thinking = m.thinking;
        if (typeof m.model === 'string') o.model = m.model;
        if (m.stats && typeof m.stats === 'object') o.stats = m.stats;
        if (typeof m.thinkMs === 'number') o.thinkMs = m.thinkMs;
        return o;
      });
  }
  function normalizeImportedChat(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const cleanMsgs = normalizeMsgs(raw.messages);
    if (!cleanMsgs.length) return null;
    const id = (typeof raw.id === 'string' && raw.id) ? raw.id : (Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    let title = (typeof raw.title === 'string' && raw.title.trim()) ? raw.title.trim() : 'Imported chat';
    if (title.length > 80) title = title.slice(0, 80).trim();
    const attachments = Array.isArray(raw.attachments)
      ? raw.attachments.filter((a) => a && typeof a.name === 'string' && typeof a.text === 'string').map((a) => ({ name: a.name, text: a.text })) : [];
    if (!attachments.length) cleanMsgs.forEach((m) => (m.files || []).forEach((f) => { if (!attachments.some((a) => a.name === f.name)) attachments.push({ name: f.name, text: f.text }); }));
    const conv = { id, title, updated: typeof raw.updated === 'number' ? raw.updated : Date.now(), temporary: false, pinned: !!raw.pinned, attachments, messages: cleanMsgs };
    if (typeof raw.modelName === 'string') conv.modelName = raw.modelName;
    if (raw.b && Array.isArray(raw.b.messages)) conv.b = { modelKey: raw.b.modelKey, modelName: raw.b.modelName, messages: normalizeMsgs(raw.b.messages) };
    return conv;
  }
  function doImport(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        let list = [];
        if (Array.isArray(data)) list = data;
        else if (data && typeof data === 'object' && Array.isArray(data.chats)) list = data.chats;
        else throw new Error('Invalid file format. Expected a LLamaDesk export JSON.');
        const imported = list.map(normalizeImportedChat).filter(Boolean);
        if (!imported.length) throw new Error('No valid chats found in the file.');
        if (!confirm('Found ' + imported.length + (imported.length === 1 ? ' chat' : ' chats') + '.\n\nOK = Merge with your existing chats\nCancel = Abort import')) return;
        let replaced = false;
        if (state.convs.some((c) => c.messages && c.messages.length)) {
          replaced = confirm('Also replace all existing chats?\n\nOK = Replace everything with the imported chats\nCancel = Keep existing chats and add the imported ones');
        }
        if (replaced) state.convs = imported;
        else {
          const ids = new Set(state.convs.map((c) => c.id));
          for (const c of imported) { if (ids.has(c.id)) c.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8); ids.add(c.id); state.convs.push(c); }
        }
        persist(); state.cur = null; newChat(); renderSidebar(); els.dlg.close();
        toast((replaced ? 'Replaced with ' : 'Imported ') + imported.length + (imported.length === 1 ? ' chat.' : ' chats.'));
      } catch (e) { toast(e.message || 'Could not import file.'); }
    };
    reader.onerror = () => toast('Could not read the selected file.');
    reader.readAsText(file);
  }
  $('#exportChats').addEventListener('click', exportChats);
  $('#importChats').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', () => {
    const f = $('#importFile').files && $('#importFile').files[0];
    $('#importFile').value = '';
    if (f) doImport(f);
  });

  /* ======================================================== auto-updater (GitHub) */
  let pendingUpdate = null;
  async function getAppVersion() {
    try {
      if (window.__TAURI__ && window.__TAURI__.app && window.__TAURI__.app.getVersion) return await window.__TAURI__.app.getVersion();
      if (window.__TAURI__ && window.__TAURI__.core) {
        return await window.__TAURI__.core.invoke('plugin:app|version').catch(() => null) || await window.__TAURI__.core.invoke('get_version').catch(() => null);
      }
    } catch (_) { /* ignore */ }
    return null;
  }
  async function checkForUpdate(opts) {
    const silent = !!(opts && opts.silent);
    if (!LD.isTauri()) {
      if (!silent && els.updateStatus) els.updateStatus.textContent = 'Updates are only available in the desktop app.';
      if (!silent) toast('Open the desktop app to check for updates.');
      return null;
    }
    if (els.updateStatus && !silent) els.updateStatus.textContent = 'Checking for updates…';
    els.checkUpdate.disabled = true;
    try {
      const inv = window.__TAURI__.core.invoke;
      const update = (window.__TAURI__.updater && typeof window.__TAURI__.updater.check === 'function') ? await window.__TAURI__.updater.check() : await inv('plugin:updater|check');
      if (!update) {
        els.updateStatus.textContent = 'You are on the latest version.';
        if (!silent) toast('You are on the latest version.');
        return null;
      }
      pendingUpdate = update;
      const ver = update.version || (update.rawJson && update.rawJson.version) || 'new version';
      const notes = update.body || update.notes || '';
      els.updateStatus.textContent = 'Update ' + ver + ' available.';
      els.updateDlgText.textContent = 'Version ' + ver + ' is available. Download and install now? The app will restart after installing.';
      els.updateDlgNotes.hidden = !notes; els.updateDlgNotes.textContent = notes;
      els.updateProgress.hidden = true; els.installUpdate.disabled = false; els.installUpdate.textContent = 'Download & install';
      if (typeof els.updateDlg.showModal === 'function') els.updateDlg.showModal();
      else if (!silent) toast('Update ' + ver + ' available. Open Settings to install.');
      return update;
    } catch (e) {
      els.updateStatus.textContent = 'Could not check for updates.';
      if (!silent) toast('Update check failed: ' + ((e && e.message) ? e.message : String(e)));
      return null;
    } finally { els.checkUpdate.disabled = false; }
  }
  async function installPendingUpdate() {
    if (!pendingUpdate || !LD.isTauri()) return;
    const inv = window.__TAURI__.core.invoke;
    els.installUpdate.disabled = true; els.installUpdate.textContent = 'Installing…';
    els.updateProgress.hidden = false; els.updateProgress.textContent = 'Downloading update…';
    try {
      if (typeof pendingUpdate.downloadAndInstall === 'function') {
        let total = 0, got = 0;
        await pendingUpdate.downloadAndInstall((event) => {
          const e = event || {};
          if (e.event === 'Started') { total = (e.data && e.data.contentLength) || 0; els.updateProgress.textContent = 'Download started…'; }
          else if (e.event === 'Progress') { got += (e.data && e.data.chunkLength) || 0; els.updateProgress.textContent = total ? 'Downloading… ' + Math.min(99, Math.round(got / total * 100)) + '%' : 'Downloading…'; }
          else if (e.event === 'Finished') els.updateProgress.textContent = 'Installing…';
        });
      } else await inv('plugin:updater|download_and_install');
      els.updateProgress.textContent = 'Restarting…';
      if (window.__TAURI__.process && typeof window.__TAURI__.process.relaunch === 'function') await window.__TAURI__.process.relaunch();
      else await inv('plugin:process|restart');
    } catch (e) {
      els.updateProgress.textContent = 'Update failed.';
      toast('Update failed: ' + ((e && e.message) ? e.message : String(e)));
      els.installUpdate.disabled = false; els.installUpdate.textContent = 'Download & install';
    }
  }
  els.checkUpdate.addEventListener('click', () => checkForUpdate({ silent: false }));
  els.installUpdate.addEventListener('click', installPendingUpdate);
  els.laterUpdate.addEventListener('click', () => els.updateDlg.close());
  $('#closeUpdateDlg').addEventListener('click', () => els.updateDlg.close());
  els.updateDlg.addEventListener('click', (e) => { if (e.target === els.updateDlg) els.updateDlg.close(); });
  (async () => {
    const v = await getAppVersion();
    els.appVersion.textContent = v ? 'v' + v : '';
    if (LD.isTauri()) setTimeout(() => checkForUpdate({ silent: true }), 4000);
    else els.updateStatus.textContent = 'Updates are only available in the desktop app.';
  })();

  /* ========================================================================= boot */
  LD.dev.setEnabled(state.dev);
  setMode(); renderSidebar(); renderPickers(); updateSend(); updateStatus();
  connect();

  // Test/debug hook (harmless in production): lets automated tests drive the app.
  LD.app = { panes, send, setSplit, newChat, refreshModels, generate, activePanes };
})();
