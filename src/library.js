/* library.js — installed models, Hugging Face discovery, background downloads (+ Ollama pulls). */
(() => {
  const LD = window.LD;
  const { $, esc, fmt, toast, state, providers, ICON } = LD;
  const dlg = $('#library'), bodyEl = $('#libBody'), tabsEl = $('#libTabs');
  const pill = $('#dlPill'), pillText = $('#dlText'), pillBar = $('#dlBar');

  let tab = 'installed';
  let hf = { q: '', results: null, loading: false, repo: null, files: null, filesLoading: false, error: '' };
  let raf = 0;
  const pullCtl = {};

  /* ------------------------------------------------------------- downloads */
  function allDownloads() {
    const d = (state.daemon.status.downloads || []).map((x) => Object.assign({ source: 'daemon' }, x));
    const p = state.pulls.map((x) => ({
      source: 'ollama', id: x.id, kind: 'ollama', name: x.name, state: x.state, received: x.completed || 0, total: x.total || 0,
      speed: 0, eta_secs: null, error: x.error, status: x.status, pct: x.pct
    }));
    return d.concat(p);
  }
  const active = (d) => d.state === 'downloading' || d.state === 'paused' || d.state === 'queued' || d.state === 'installing';
  const pct = (d) => (d.total ? Math.min(100, d.received / d.total * 100) : (d.pct != null ? d.pct : 0));

  function updatePill() {
    const list = allDownloads().filter(active);
    pill.hidden = !list.length;
    const cnt = $('#libDlCount');
    cnt.hidden = !list.length; cnt.textContent = list.length;
    if (!list.length) return;
    const total = list.reduce((a, d) => a + (d.total || 0), 0);
    const got = list.reduce((a, d) => a + (d.received || 0), 0);
    const p = total ? got / total * 100 : (list[0].pct || 0);
    pillBar.style.width = p.toFixed(1) + '%';
    pillText.textContent = list.length === 1 ? (list[0].kind === 'engine' ? 'Engine' : list[0].name.replace(/\.gguf$/i, '')) + ' · ' + Math.round(p) + '%' : list.length + ' downloads · ' + Math.round(p) + '%';
  }

  function scheduleRender() {
    updatePill();
    if (!dlg.open || raf) return;
    raf = requestAnimationFrame(() => { raf = 0; if (tab === 'downloads' || tab === 'installed') render(true); });
  }
  LD.on('downloads', scheduleRender);
  LD.on('daemon:status', scheduleRender);
  LD.on('models', () => { if (dlg.open && tab === 'installed') render(true); });
  LD.on('daemon:connection', () => { if (dlg.open) render(true); });
  LD.on('engine:install', async () => {
    try { await providers.daemon.installEngine(); toast('Downloading the inference engine (llama.cpp)…'); open('downloads'); }
    catch (e) { toast('Couldn’t start engine install: ' + e.message); }
  });
  pill.addEventListener('click', () => open('downloads'));

  /* ----------------------------------------------------------------- Ollama */
  async function startPull(name) {
    name = (name || '').trim();
    if (!name) { toast('Enter a model name to pull, e.g. llama3.2'); return; }
    if (state.pulls.some((p) => p.name === name && active(p))) { toast(name + ' is already downloading.'); return; }
    const p = { id: 'pull:' + name + ':' + Date.now(), name, state: 'downloading', pct: 0, status: 'Starting…' };
    state.pulls.unshift(p);
    const ctl = new AbortController(); pullCtl[p.id] = ctl;
    LD.emit('downloads');
    try {
      await providers.ollama.pull(name, (u) => { p.status = u.status; p.pct = u.pct != null ? u.pct : p.pct; p.completed = u.completed; p.total = u.total; LD.emit('downloads'); }, ctl.signal);
      p.state = 'done'; p.pct = 100;
      toast('Pulled ' + name);
      LD.emit('models:reload');
    } catch (e) {
      if (e.name === 'AbortError') p.state = 'cancelled';
      else { p.state = 'error'; p.error = e.message; toast('Pull failed: ' + e.message); }
    }
    delete pullCtl[p.id];
    LD.emit('downloads');
  }

  /* ---------------------------------------------------------------- render */
  function open(t) {
    if (t) tab = t;
    if (!dlg.open) dlg.showModal();
    render();
    if (tab === 'discover' && !hf.results && state.daemon.up) searchHf('');
  }
  function render(keepScroll) {
    const sc = bodyEl.parentElement.scrollTop;
    Array.from(tabsEl.querySelectorAll('button')).forEach((b) => b.setAttribute('aria-checked', String(b.dataset.tab === tab)));
    if (tab === 'installed') renderInstalled();
    else if (tab === 'discover') renderDiscover();
    else renderDownloads();
    if (keepScroll) bodyEl.parentElement.scrollTop = sc;
  }

  function renderInstalled() {
    const d = state.daemon;
    const eng = d.health && d.health.engine;
    let html = '';
    if (d.up) {
      html += '<div class="lib-card">' + (eng && eng.found
        ? '<div><b>Inference engine</b><small>llama.cpp ' + esc(eng.version || '') + (eng.backend ? ' · ' + esc(eng.backend) : '') + '</small></div><span class="badge ok">Ready</span>'
        : '<div><b>Inference engine not found</b><small>LLamaDesk needs llama.cpp to run models. It can download the right build for your computer.</small></div><button class="btn primary" id="libInstallEngine">Install engine</button>') + '</div>';
    } else {
      html += '<div class="lib-card"><div><b>LLamaDesk engine is offline</b><small>Check the address in Settings → Engines, or start <code>llamadesk-daemon serve</code>.</small></div><button class="btn" id="libRetry">Retry</button></div>';
    }
    const models = state.models;
    if (!models.length) {
      html += '<p class="dhint center">No models installed yet.</p><div class="center"><button class="btn primary" id="libGoDiscover">Find a model to download</button></div>';
    } else {
      html += '<div class="lib-list">' + models.map((m) => {
        const l = LD.loadedInfo(m);
        const badges = [m.vision ? '<span class="tag">' + ICON.eye + ' vision</span>' : '', m.thinking ? '<span class="tag">' + ICON.bulb + ' reasoning</span>' : '',
          m.source === 'ollama' ? '<span class="tag">Ollama</span>' : '', m.provider === 'ollama' ? '<span class="tag">Ollama</span>' : ''].filter(Boolean).join('');
        const sub = [m.params, m.quant, m.size ? fmt.gb(m.size) : ''].filter(Boolean).join(' · ');
        let actions = '';
        if (m.provider === 'daemon') {
          actions += l && (l.state === 'ready' || l.state === 'loading')
            ? '<button class="chip-btn" data-eject="' + esc(m.id) + '">' + ICON.eject + ' Eject</button>'
            : '<button class="chip-btn" data-load="' + esc(m.id) + '">Load</button>';
        }
        if (m.source !== 'ollama' || m.provider === 'ollama') actions += '<button class="icon-btn danger-h" data-del="' + esc(m.key) + '" title="Delete ' + esc(m.name) + '" aria-label="Delete ' + esc(m.name) + '">' + ICON.trash + '</button>';
        return '<div class="lib-row"><div class="lib-main"><div class="lib-name" title="' + esc(m.id) + '">' + esc(m.name) + (l && l.state === 'ready' ? ' <span class="dot ok" title="Loaded"></span>' : l && l.state === 'loading' ? ' <span class="dot busy" title="Loading"></span>' : '') + '</div><div class="lib-sub">' + esc(sub) + badges + '</div></div><div class="lib-actions">' + actions + '</div></div>';
      }).join('') + '</div>';
    }
    if (d.up && state.daemon.status.settings) {
      html += '<p class="dhint">Models folder: <code class="path">' + esc(state.daemon.status.settings.models_dir || '') + '</code></p>';
    }
    bodyEl.innerHTML = html;
    const q = (s) => bodyEl.querySelector(s);
    if (q('#libInstallEngine')) q('#libInstallEngine').onclick = () => LD.emit('engine:install');
    if (q('#libRetry')) q('#libRetry').onclick = () => LD.emit('daemon:retry');
    if (q('#libGoDiscover')) q('#libGoDiscover').onclick = () => open('discover');
    bodyEl.querySelectorAll('[data-load]').forEach((b) => (b.onclick = () => providers.daemon.load(b.dataset.load).then(() => toast('Loading model…')).catch((e) => toast(e.message))));
    bodyEl.querySelectorAll('[data-eject]').forEach((b) => (b.onclick = () => providers.daemon.unload(b.dataset.eject).catch((e) => toast(e.message))));
    bodyEl.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => deleteModel(b.dataset.del)));
  }

  async function deleteModel(key) {
    const m = LD.modelByKey(key); if (!m) return;
    if (!confirm('Delete "' + m.name + '"' + (m.size ? ' (' + fmt.gb(m.size) + ')' : '') + ' from your computer? This can’t be undone.')) return;
    try {
      if (m.provider === 'ollama') await providers.ollama.remove(m.id); else await providers.daemon.deleteModel(m.id);
      toast('Deleted ' + m.name);
      LD.emit('models:reload');
    } catch (e) { toast('Delete failed: ' + e.message); }
  }

  /* -------------------------------------------------------------- discover */
  async function searchHf(q) {
    hf.q = q; hf.loading = true; hf.error = ''; hf.repo = null; hf.files = null;
    if (tab === 'discover') renderDiscover();
    try { hf.results = (await providers.daemon.hfSearch(q)).results || []; }
    catch (e) { hf.error = e.message; hf.results = []; }
    hf.loading = false;
    if (tab === 'discover' && dlg.open) renderDiscover();
  }
  async function openRepo(repo) {
    if (hf.repo === repo) { hf.repo = null; hf.files = null; renderDiscover(); return; }
    hf.repo = repo; hf.files = null; hf.filesLoading = true; renderDiscover();
    try { hf.files = (await providers.daemon.hfFiles(repo)).files || []; }
    catch (e) { hf.error = e.message; hf.files = []; }
    hf.filesLoading = false;
    if (tab === 'discover') renderDiscover();
  }

  async function startDownload(spec) {
    try {
      await providers.daemon.startDownload(spec);
      toast('Download started. You can keep chatting while it runs.');
      open('downloads');
    } catch (e) { toast('Couldn’t start download: ' + e.message); }
  }

  function renderDiscover() {
    const up = state.daemon.up;
    let html = '';
    if (up) {
      html += '<form class="search-row" id="hfForm"><input type="search" id="hfQ" class="select" placeholder="Search Hugging Face for GGUF models (e.g. qwen, llama, gemma)" value="' + esc(hf.q) + '" autocomplete="off"><button class="btn" type="submit">Search</button></form>';
      if (hf.error) html += '<p class="dhint err">' + esc(hf.error) + '</p>';
      if (hf.loading) html += '<p class="dhint center">Searching…</p>';
      else if (hf.results) {
        html += '<div class="lib-list">' + (hf.results.length ? hf.results.map((r) => {
          const openIt = hf.repo === r.repo;
          let files = '';
          if (openIt) {
            files = hf.filesLoading ? '<div class="dhint center">Loading files…</div>'
              : (hf.files && hf.files.length ? '<div class="file-list">' + hf.files.map((f) =>
                '<div class="file-row"><div><b>' + esc(f.file) + '</b><small>' + (f.quant ? esc(f.quant) + ' · ' : '') + fmt.gb(f.size) + '</small></div><button class="chip-btn" data-dl-repo="' + esc(r.repo) + '" data-dl-file="' + esc(f.file) + '">' + ICON.download + ' Download</button></div>').join('') + '</div>'
                : '<div class="dhint center">No GGUF files found in this repository.</div>');
          }
          return '<div class="lib-row col"><button class="lib-head" data-repo="' + esc(r.repo) + '" aria-expanded="' + openIt + '"><div class="lib-main"><div class="lib-name">' + esc(r.repo) + '</div><div class="lib-sub">' +
            (r.downloads != null ? fmt.tokens(r.downloads) + ' downloads' : '') + (r.likes != null ? ' · ♥ ' + r.likes : '') + '</div></div><span class="chev' + (openIt ? ' open' : '') + '">' + ICON.chevron + '</span></button>' + files + '</div>';
        }).join('') : '<p class="dhint center">No results.</p>') + '</div>';
      }
      html += '<div class="field" style="margin-top:14px"><label>Download by link</label><form class="search-row" id="urlForm"><input type="text" id="urlIn" class="select" placeholder="owner/repo/file.gguf or a direct .gguf link" spellcheck="false" autocomplete="off"><button class="btn" type="submit">Download</button></form></div>';
    } else {
      html += '<p class="dhint">Start the LLamaDesk engine to download GGUF models.</p>';
    }
    html += '<div class="field" style="margin-top:14px"><label>Pull from Ollama</label><form class="search-row" id="pullForm"><input type="text" id="pullIn" class="select" placeholder="Model name, e.g. llama3.2" spellcheck="false" autocomplete="off"><button class="btn" type="submit">Pull</button></form><p class="dhint">Needs Ollama running at the address in Settings.</p></div>';
    bodyEl.innerHTML = html;
    const f = (id) => bodyEl.querySelector(id);
    if (f('#hfForm')) f('#hfForm').onsubmit = (e) => { e.preventDefault(); searchHf(f('#hfQ').value.trim()); };
    if (f('#urlForm')) f('#urlForm').onsubmit = (e) => {
      e.preventDefault();
      const v = f('#urlIn').value.trim(); if (!v) return;
      if (/^https?:\/\//i.test(v)) startDownload({ url: v });
      else {
        const m = /^([^/\s]+\/[^/\s]+)\/(.+\.gguf)$/i.exec(v);
        if (m) startDownload({ repo: m[1], file: m[2] }); else toast('Use owner/repo/file.gguf or a full link.');
      }
      f('#urlIn').value = '';
    };
    f('#pullForm').onsubmit = (e) => { e.preventDefault(); const v = f('#pullIn').value; f('#pullIn').value = ''; startPull(v); open('downloads'); };
    bodyEl.querySelectorAll('[data-repo]').forEach((b) => (b.onclick = () => openRepo(b.dataset.repo)));
    bodyEl.querySelectorAll('[data-dl-file]').forEach((b) => (b.onclick = () => startDownload({ repo: b.dataset.dlRepo, file: b.dataset.dlFile })));
  }

  /* ------------------------------------------------------------- downloads */
  function renderDownloads() {
    const list = allDownloads();
    if (!list.length) { bodyEl.innerHTML = '<p class="dhint center">No downloads yet. Downloads run in the background, so you can close this window and keep chatting.</p>'; return; }
    const finished = list.some((d) => !active(d));
    bodyEl.innerHTML = '<div class="lib-list">' + list.map((d) => {
      const p = pct(d);
      const isActive = active(d);
      let meta = '';
      if (d.state === 'done') meta = 'Done' + (d.total ? ' · ' + fmt.gb(d.total) : '');
      else if (d.state === 'error') meta = '<span class="err">' + esc(d.error || 'Failed') + '</span>';
      else if (d.state === 'cancelled') meta = 'Cancelled';
      else if (d.source === 'ollama') meta = esc(d.status || '') + (p ? ' · ' + Math.round(p) + '%' : '');
      else meta = (d.state === 'paused' ? 'Paused · ' : '') + fmt.bytes(d.received) + ' / ' + (d.total ? fmt.bytes(d.total) : '?') +
        (d.speed ? ' · ' + fmt.bytes(d.speed) + '/s' : '') + (d.eta_secs != null && d.speed ? ' · ' + fmt.dur(d.eta_secs) + ' left' : '');
      let actions = '';
      if (isActive && d.source === 'daemon') {
        actions += d.state === 'paused'
          ? '<button class="icon-btn" data-act="resume" data-id="' + esc(d.id) + '" title="Resume" aria-label="Resume">' + ICON.play + '</button>'
          : '<button class="icon-btn" data-act="pause" data-id="' + esc(d.id) + '" title="Pause" aria-label="Pause">' + ICON.pause + '</button>';
      }
      if (isActive) actions += '<button class="icon-btn" data-act="cancel" data-src="' + d.source + '" data-id="' + esc(d.id) + '" title="Cancel" aria-label="Cancel">' + ICON.x + '</button>';
      return '<div class="lib-row col"><div class="dl-top"><div class="lib-main"><div class="lib-name">' + (d.kind === 'engine' ? 'Inference engine (llama.cpp)' : esc(d.name)) + '</div><div class="lib-sub">' + meta + '</div></div><div class="lib-actions">' + actions + '</div></div>' +
        (isActive || d.state === 'done' ? '<div class="progress ' + (d.state === 'paused' ? 'paused' : d.state === 'done' ? 'done' : '') + '"><i style="width:' + p.toFixed(1) + '%"></i></div>' : '') + '</div>';
    }).join('') + '</div>' + (finished ? '<div class="center" style="margin-top:12px"><button class="btn" id="dlClear">Clear finished</button></div>' : '');
    bodyEl.querySelectorAll('[data-act]').forEach((b) => (b.onclick = async () => {
      const act = b.dataset.act, id = b.dataset.id;
      try {
        if (b.dataset.src === 'ollama') { if (pullCtl[id]) pullCtl[id].abort(); }
        else await providers.daemon.downloadAction(act, id);
      } catch (e) { toast(e.message); }
    }));
    const c = bodyEl.querySelector('#dlClear');
    if (c) c.onclick = async () => {
      state.pulls = state.pulls.filter(active);
      try { if (state.daemon.up) await providers.daemon.downloadAction('clear', ''); } catch (_) { /* ignore */ }
      state.daemon.status.downloads = (state.daemon.status.downloads || []).filter(active);
      LD.emit('downloads');
    };
  }

  tabsEl.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    tab = b.dataset.tab;
    if (tab === 'discover' && !hf.results && state.daemon.up) searchHf('');
    render();
  });
  $('#closeLibrary').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  $('#openLibrary').addEventListener('click', () => open('installed'));
  $('#openLibrary2').addEventListener('click', () => { $('#settings').close(); open('installed'); });

  LD.library = { open, startPull, updatePill };
})();
