/* dev.js — Advanced settings drawer (Developer mode). */
(() => {
  const LD = window.LD;
  const { $, esc, fmt, toast, state, providers, store, ICON } = LD;
  const drawer = $('#devDrawer'), body = $('#devBody'), tabs = $('#devTabs'), title = $('#devModelName');

  const CTX_STEPS = [512, 1024, 2048, 4096, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072, 262144, 524288, 1048576];
  const BATCHES = [64, 128, 256, 512, 1024, 2048, 4096, 8192];
  const KV_TYPES = [['f16', 'f16 (full quality)'], ['q8_0', 'q8_0 (½ memory)'], ['q5_1', 'q5_1'], ['q5_0', 'q5_0'], ['q4_1', 'q4_1'], ['q4_0', 'q4_0 (¼ memory)']];
  const FULL_PRECISION = (t) => t === 'f16' || t === 'f32' || t === 'bf16';

  let tab = 'tune';
  let model = null;               // currently inspected model object (pane A's model)
  let draft = null;               // working LoadSettings
  let saved = null;               // JSON of last applied settings, to detect changes
  let est = null;
  let estTimer = 0, estSeq = 0;
  let logLines = [];
  let ollamaAdv = (() => { try { return JSON.parse(store.get('ollamaAdv', '{}')); } catch { return {}; } })();

  const isOpen = () => !drawer.hidden;
  const isDaemonModel = () => !!model && model.provider === 'daemon';

  /* ------------------------------------------------------------ open/close */
  function open() {
    drawer.hidden = false;
    document.body.classList.add('drawer-open');
    $('#devBtn').setAttribute('aria-pressed', 'true');
    render();
    if (state.daemon.up) refreshLogs();
  }
  function close() {
    drawer.hidden = true;
    document.body.classList.remove('drawer-open');
    $('#devBtn').setAttribute('aria-pressed', 'false');
  }
  function toggle() { isOpen() ? close() : open(); }

  function setModel(m) {
    const changed = !model || !m || model.key !== m.key;
    model = m || null;
    if (changed) { draft = null; est = null; }
    if (isOpen()) render();
  }

  /* ------------------------------------------------------------------ draft */
  function ensureDraft() {
    if (draft || !isDaemonModel()) return;
    const base = Object.assign({}, state.daemon.status.settings && state.daemon.status.settings.default_settings);
    draft = Object.assign({
      n_gpu_layers: -1, ctx_size: 8192, batch_size: 2048, ubatch_size: 512, flash_attn: 'auto',
      cache_type_k: 'f16', cache_type_v: 'f16', parallel: 2, threads: 0, mlock: false, no_mmap: false, extra_args: ''
    }, base, model.settings || {});
    saved = JSON.stringify(draft);
  }
  const dirty = () => JSON.stringify(draft) !== saved;

  function scheduleEstimate() {
    clearTimeout(estTimer);
    estTimer = setTimeout(async () => {
      if (!isDaemonModel() || !draft) return;
      const seq = ++estSeq;
      try {
        const r = await providers.daemon.estimate(model.id, draft);
        if (seq !== estSeq) return;
        est = r; paintMeter();
      } catch (e) { if (seq === estSeq) { est = null; paintMeter(e.message); } }
    }, 140);
  }

  /* ---------------------------------------------------------------- render */
  function render() {
    $$tabs().forEach((b) => b.setAttribute('aria-checked', String(b.dataset.tab === tab)));
    title.textContent = model ? model.name : 'No model selected';
    if (tab === 'tune') return renderTune();
    if (tab === 'server') return renderServer();
    return renderLogs();
  }
  const $$tabs = () => Array.from(tabs.querySelectorAll('button'));

  function note(html) { return '<p class="dhint">' + html + '</p>'; }

  function renderTune() {
    if (!model) { body.innerHTML = note('Pick a model in the message box to tune how it runs.'); return; }
    if (!isDaemonModel()) return renderOllamaTune();
    if (!state.daemon.up) { body.innerHTML = note('The LLamaDesk engine isn’t running, so there is nothing to tune yet. Open Settings → Engines to check its address.'); return; }
    ensureDraft();
    const L = model.blocks || 0;
    const ctxMax = model.ctxMax || 131072;
    body.innerHTML = `
      <section class="dsec">
        <div class="dsec-row"><div class="dsec-title">Model</div><div class="dstate" id="dState"></div></div>
        <div class="dsec-meta">${esc([model.params, model.quant, model.size ? fmt.gb(model.size) : '', model.arch].filter(Boolean).join(' · '))}</div>
      </section>

      <section class="dsec">
        <div class="dsec-row"><div class="dsec-title">GPU offload <span class="flag">-ngl</span></div>
          <button type="button" class="chip-btn" id="nglAuto">Auto</button></div>
        <input type="range" id="ngl" min="0" max="${L}" step="1" aria-label="GPU layers">
        <div class="dval" id="nglLabel"></div>
        <div class="meter" id="meter"><div class="meter-bar"><i id="meterFill"></i><b id="meterFree"></b></div><div class="meter-text" id="meterText">Estimating…</div></div>
        <p class="dhint" id="meterHint"></p>
      </section>

      <section class="dsec">
        <div class="dsec-row"><div class="dsec-title">Context length <span class="flag">-c</span></div><div class="dval" id="ctxLabel"></div></div>
        <input type="range" id="ctx" min="0" max="${ctxSteps(ctxMax).length - 1}" step="1" aria-label="Context length">
        <p class="dhint">Per chat, in tokens. This model supports up to ${fmt.tokens(ctxMax)}. Larger values use more memory.</p>
      </section>

      <section class="dsec">
        <div class="dsec-title">Batching <span class="flag">-b / -ub</span></div>
        <div class="dgrid2">
          <label class="dfield">Batch size<select id="batch" class="select">${BATCHES.map((b) => `<option value="${b}">${b}</option>`).join('')}</select></label>
          <label class="dfield">Micro-batch<select id="ubatch" class="select">${BATCHES.filter((b) => b <= 2048).map((b) => `<option value="${b}">${b}</option>`).join('')}</select></label>
        </div>
        <p class="dhint">Larger batches process long prompts faster but use more VRAM. Micro-batch can’t exceed batch size.</p>
      </section>

      <section class="dsec">
        <div class="dsec-title">Flash attention <span class="flag">-fa</span></div>
        <div class="seg" id="fa" role="radiogroup" aria-label="Flash attention">
          <button type="button" role="radio" data-v="auto">Auto</button><button type="button" role="radio" data-v="on">On</button><button type="button" role="radio" data-v="off">Off</button>
        </div>
        <p class="dhint" id="faHint">Faster and lighter on memory on supported GPUs. Required for a quantized V cache.</p>
      </section>

      <section class="dsec">
        <div class="dsec-title">KV cache quantization <span class="flag">-ctk / -ctv</span></div>
        <div class="dgrid2">
          <label class="dfield">Keys (K)<select id="ctk" class="select">${KV_TYPES.map((t) => `<option value="${t[0]}">${t[1]}</option>`).join('')}</select></label>
          <label class="dfield">Values (V)<select id="ctv" class="select">${KV_TYPES.map((t) => `<option value="${t[0]}">${t[1]}</option>`).join('')}</select></label>
        </div>
        <p class="dhint" id="kvHint">Shrinks the memory used by the conversation so you can fit a longer context or more GPU layers.</p>
      </section>

      <section class="dsec">
        <div class="dsec-row"><div class="dsec-title">Parallel chats <span class="flag">-np</span></div>
          <div class="stepper"><button type="button" id="parMinus" aria-label="Fewer">−</button><span id="parVal"></span><button type="button" id="parPlus" aria-label="More">+</button></div></div>
        <p class="dhint">Continuous batching lets this many chats generate at once without waiting for each other. Each one gets the full context length.</p>
      </section>

      <details class="dsec more">
        <summary>More options</summary>
        <label class="dfield">CPU threads <span class="flag">-t</span><input type="number" id="threads" class="select" min="0" max="256" placeholder="0 = automatic"></label>
        <label class="check"><input type="checkbox" id="mlock"> Keep model in RAM (mlock)</label>
        <label class="check"><input type="checkbox" id="nommap"> Load fully instead of memory-mapping (no-mmap)</label>
        <label class="dfield">Extra llama-server arguments<input type="text" id="extra" class="select" spellcheck="false" placeholder="e.g. --n-cpu-moe 12 --rope-scaling yarn"></label>
      </details>

      <div class="dactions">
        <button type="button" class="btn primary" id="applyBtn">Apply &amp; reload</button>
        <button type="button" class="btn" id="resetBtn">Reset to auto</button>
      </div>
      ${note('Settings are saved per model. Changing them reloads the model; running chats finish first.')}
    `;
    bindTune();
    syncControls();
    paintState();
    scheduleEstimate();
  }

  function ctxSteps(max) {
    const s = CTX_STEPS.filter((v) => v < max);
    s.push(max);
    return s;
  }

  function syncControls() {
    const L = model.blocks || 0;
    const steps = ctxSteps(model.ctxMax || 131072);
    const ngl = $('#ngl');
    const auto = draft.n_gpu_layers < 0;
    $('#nglAuto').classList.toggle('on', auto);
    ngl.value = auto ? (est ? est.suggested_ngl : L) : Math.min(draft.n_gpu_layers, L);
    let ci = steps.findIndex((v) => v >= draft.ctx_size);
    if (ci < 0) ci = steps.length - 1;
    $('#ctx').value = ci;
    $('#batch').value = String(draft.batch_size);
    $('#ubatch').value = String(Math.min(draft.ubatch_size, draft.batch_size));
    LD.$$('#fa button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === draft.flash_attn)));
    $('#ctk').value = draft.cache_type_k; $('#ctv').value = draft.cache_type_v;
    $('#parVal').textContent = draft.parallel;
    $('#threads').value = draft.threads || '';
    $('#mlock').checked = !!draft.mlock; $('#nommap').checked = !!draft.no_mmap;
    $('#extra').value = draft.extra_args || '';
    paintLabels();
  }

  function paintLabels() {
    if (!$('#nglLabel')) return;
    const L = model.blocks || 0;
    const steps = ctxSteps(model.ctxMax || 131072);
    const auto = draft.n_gpu_layers < 0;
    const n = auto ? (est ? est.suggested_ngl : L) : Math.min(draft.n_gpu_layers, L);
    $('#nglLabel').textContent = (n >= L && L ? 'All ' + L + ' layers on GPU' : n === 0 ? 'CPU only (no GPU layers)' : n + ' of ' + L + ' layers on GPU') + (auto ? ' · automatic' : '');
    const ci = Number($('#ctx').value);
    $('#ctxLabel').textContent = fmt.tokens(steps[ci] || draft.ctx_size) + ' tokens';
    const total = (steps[ci] || draft.ctx_size) * draft.parallel;
    $('#parVal').textContent = draft.parallel;
    $('#kvHint').textContent = est
      ? 'Conversation memory: ' + fmt.gb(est.kv_bytes_total) + ' for ' + fmt.tokens(total) + ' tokens in total. Shrinks the cache so you can fit more context or GPU layers.'
      : 'Shrinks the memory used by the conversation so you can fit a longer context or more GPU layers.';
    $('#faHint').textContent = !FULL_PRECISION(draft.cache_type_v)
      ? 'A quantized V cache needs flash attention, so it is turned on automatically.'
      : 'Faster and lighter on memory on supported GPUs. Required for a quantized V cache.';
  }

  function paintMeter(err) {
    const fill = $('#meterFill'); if (!fill) return;
    const text = $('#meterText'), hint = $('#meterHint'), marker = $('#meterFree');
    if (err || !est) { text.textContent = err ? 'Couldn’t estimate: ' + err : 'Estimating…'; fill.style.width = '0'; return; }
    const hasGpu = est.vram_total > 0;
    paintLabels();
    $('#ngl').value = draft.n_gpu_layers < 0 ? est.suggested_ngl : Math.min(draft.n_gpu_layers, model.blocks || 0);
    $('#nglLabel').textContent = (est.applied_ngl >= est.total_layers ? 'All ' + est.total_layers + ' layers on GPU' : est.applied_ngl === 0 ? 'CPU only (no GPU layers)' : est.applied_ngl + ' of ' + est.total_layers + ' layers on GPU') + (draft.n_gpu_layers < 0 ? ' · automatic' : '');
    const hw = state.daemon.hardware, ramFree = hw && hw.ram && hw.ram.available;
    const ramWarn = ramFree && est.est_ram_bytes > ramFree
      ? 'This needs ≈ ' + fmt.gb(est.est_ram_bytes) + ' of RAM but only ' + fmt.gb(ramFree) + ' is free, so it will swap or fail to load. Lower the context or parallel chats, or quantize the KV cache.' : '';
    if (!hasGpu) {
      fill.style.width = '0'; marker.style.left = '100%';
      text.textContent = 'No GPU detected — runs on the CPU · needs ≈ ' + fmt.gb(est.est_ram_bytes) + ' RAM';
      hint.textContent = ramWarn;
      hint.className = 'dhint' + (ramWarn ? ' err' : '');
      return;
    }
    const pct = Math.min(100, est.est_vram_bytes / est.vram_total * 100);
    fill.style.width = pct + '%';
    marker.style.left = Math.min(100, est.vram_free / est.vram_total * 100) + '%';
    const ratio = est.est_vram_bytes / est.vram_free;
    fill.className = ratio > 1 ? 'bad' : ratio > 0.85 ? 'warn' : 'ok';
    text.textContent = '≈ ' + fmt.gb(est.est_vram_bytes) + ' VRAM of ' + fmt.gb(est.vram_free) + ' free · ' + fmt.gb(est.est_ram_bytes) + ' RAM';
    hint.className = 'dhint' + (ratio > 1 || ramWarn ? ' err' : '');
    hint.textContent = ramWarn ? ramWarn : ratio > 1
      ? 'This won’t fit in free VRAM. Lower the GPU layers or context, or quantize the KV cache.'
      : draft.n_gpu_layers < 0 ? 'Suggested from your free VRAM (' + fmt.gb(est.vram_free) + '). Pick “Auto” to let LLamaDesk re-check every time the model loads.'
        : est.suggested_ngl > est.applied_ngl ? 'Your GPU could hold ' + est.suggested_ngl + ' layers with these settings.' : '';
  }

  function paintState() {
    const el = $('#dState'); if (!el || !isDaemonModel()) return;
    const l = LD.loadedInfo(model);
    const loading = l && l.state === 'loading';
    const ready = l && l.state === 'ready';
    const err = l && l.state === 'error';
    el.innerHTML = '<span class="badge ' + (ready ? 'ok' : loading ? 'busy' : err ? 'bad' : '') + '">' +
      (ready ? 'Loaded' : loading ? 'Loading…' : err ? 'Failed' : 'Not loaded') + '</span> ' +
      (ready || loading
        ? '<button type="button" class="chip-btn" id="ejectBtn">' + ICON.eject + ' Eject</button>'
        : '<button type="button" class="chip-btn" id="loadBtn">Load now</button>');
    const ej = $('#ejectBtn'), ld = $('#loadBtn');
    if (ej) ej.onclick = () => providers.daemon.unload(model.id).catch((e) => toast(e.message));
    if (ld) ld.onclick = () => providers.daemon.load(model.id).catch((e) => toast(e.message));
    const ap = $('#applyBtn');
    if (ap) {
      ap.disabled = loading;
      ap.textContent = loading ? 'Loading…' : dirty() || !ready ? (ready ? 'Apply & reload' : 'Apply & load') : 'Reload model';
    }
    if (err && l.error) { const h = $('#meterHint'); if (h) h.textContent = 'Last load failed: ' + l.error; }
  }

  /* --------------------------------------------------------------- bindings */
  function bindTune() {
    const upd = () => { paintLabels(); paintState(); scheduleEstimate(); };
    $('#nglAuto').onclick = () => { draft.n_gpu_layers = -1; $('#nglAuto').classList.add('on'); upd(); };
    $('#ngl').oninput = (e) => { draft.n_gpu_layers = Number(e.target.value); $('#nglAuto').classList.remove('on'); upd(); };
    $('#ctx').oninput = (e) => { draft.ctx_size = ctxSteps(model.ctxMax || 131072)[Number(e.target.value)]; upd(); };
    $('#batch').onchange = (e) => {
      draft.batch_size = Number(e.target.value);
      if (draft.ubatch_size > draft.batch_size) { draft.ubatch_size = draft.batch_size; $('#ubatch').value = String(draft.ubatch_size); }
      upd();
    };
    $('#ubatch').onchange = (e) => {
      draft.ubatch_size = Number(e.target.value);
      if (draft.ubatch_size > draft.batch_size) { draft.batch_size = draft.ubatch_size; $('#batch').value = String(draft.batch_size); }
      upd();
    };
    LD.$$('#fa button').forEach((b) => (b.onclick = () => {
      draft.flash_attn = b.dataset.v;
      if (draft.flash_attn === 'off' && !FULL_PRECISION(draft.cache_type_v)) { draft.cache_type_v = 'f16'; $('#ctv').value = 'f16'; toast('V cache set to f16: quantized V needs flash attention.'); }
      LD.$$('#fa button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      upd();
    }));
    $('#ctk').onchange = (e) => { draft.cache_type_k = e.target.value; upd(); };
    $('#ctv').onchange = (e) => {
      draft.cache_type_v = e.target.value;
      if (!FULL_PRECISION(draft.cache_type_v) && draft.flash_attn === 'off') {
        draft.flash_attn = 'on'; LD.$$('#fa button').forEach((x) => x.setAttribute('aria-checked', String(x.dataset.v === 'on')));
      }
      upd();
    };
    $('#parMinus').onclick = () => { draft.parallel = Math.max(1, draft.parallel - 1); upd(); };
    $('#parPlus').onclick = () => { draft.parallel = Math.min(8, draft.parallel + 1); upd(); };
    $('#threads').oninput = (e) => { draft.threads = Math.max(0, parseInt(e.target.value, 10) || 0); paintState(); };
    $('#mlock').onchange = (e) => { draft.mlock = e.target.checked; paintState(); };
    $('#nommap').onchange = (e) => { draft.no_mmap = e.target.checked; paintState(); };
    $('#extra').oninput = (e) => { draft.extra_args = e.target.value; paintState(); };
    $('#resetBtn').onclick = () => {
      draft = Object.assign({}, state.daemon.status.settings && state.daemon.status.settings.default_settings, {
        n_gpu_layers: -1, ctx_size: 8192, batch_size: 2048, ubatch_size: 512, flash_attn: 'auto', cache_type_k: 'f16', cache_type_v: 'f16', parallel: 2, threads: 0, mlock: false, no_mmap: false, extra_args: ''
      });
      syncControls(); paintState(); scheduleEstimate();
    };
    $('#applyBtn').onclick = async () => {
      $('#applyBtn').disabled = true;
      try {
        await providers.daemon.load(model.id, draft, true);
        saved = JSON.stringify(draft);
        if (model.settings) model.settings = Object.assign({}, draft);
        toast('Loading ' + model.name + ' with your settings…');
      } catch (e) { toast('Couldn’t load: ' + e.message); }
      paintState();
    };
  }

  /* ------------------------------------------------------------ Ollama tune */
  function renderOllamaTune() {
    const a = ollamaAdv;
    body.innerHTML = `
      ${note('<b>' + esc(model.name) + '</b> runs on Ollama. Ollama manages loading itself; these options are sent with each request.')}
      <section class="dsec">
        <div class="dsec-row"><div class="dsec-title">Context length <span class="flag">num_ctx</span></div><div class="dval" id="octxLabel"></div></div>
        <input type="range" id="octx" min="0" max="${CTX_STEPS.length - 1}" step="1">
      </section>
      <section class="dsec">
        <div class="dsec-row"><div class="dsec-title">GPU layers <span class="flag">num_gpu</span></div><button type="button" class="chip-btn" id="ongAuto">Auto</button></div>
        <input type="range" id="ong" min="0" max="99" step="1"><div class="dval" id="ongLabel"></div>
      </section>
      <section class="dsec">
        <div class="dsec-title">Batch size <span class="flag">num_batch</span></div>
        <select id="obatch" class="select"><option value="">Default</option>${BATCHES.map((b) => `<option value="${b}">${b}</option>`).join('')}</select>
      </section>
      ${note('Flash attention and KV cache quantization are set when starting Ollama (<code>OLLAMA_FLASH_ATTENTION=1</code>, <code>OLLAMA_KV_CACHE_TYPE=q8_0</code>). Switch to a LLamaDesk engine model to tune them here.')}
      <div class="dactions"><button type="button" class="btn" id="oreset">Reset</button></div>`;
    const paint = () => {
      $('#octxLabel').textContent = a.ctx ? fmt.tokens(a.ctx) + ' tokens' : 'Ollama default';
      $('#octx').value = a.ctx ? Math.max(0, CTX_STEPS.indexOf(a.ctx)) : 4;
      const auto = a.ngl == null;
      $('#ongAuto').classList.toggle('on', auto);
      $('#ong').value = auto ? 99 : a.ngl;
      $('#ongLabel').textContent = auto ? 'Automatic' : a.ngl + ' layers';
      $('#obatch').value = a.batch ? String(a.batch) : '';
    };
    const save = () => { store.set('ollamaAdv', JSON.stringify(a)); paint(); };
    $('#octx').oninput = (e) => { a.ctx = CTX_STEPS[Number(e.target.value)]; save(); };
    $('#ong').oninput = (e) => { a.ngl = Number(e.target.value); save(); };
    $('#ongAuto').onclick = () => { delete a.ngl; save(); };
    $('#obatch').onchange = (e) => { if (e.target.value) a.batch = Number(e.target.value); else delete a.batch; save(); };
    $('#oreset').onclick = () => { Object.keys(a).forEach((k) => delete a[k]); save(); };
    paint();
  }

  /* ------------------------------------------------------------ Server tab */
  function copyBtn(text, label) {
    return '<button type="button" class="chip-btn" data-copy-text="' + esc(text) + '">' + ICON.copy + ' ' + (label || 'Copy') + '</button>';
  }
  function renderServer() {
    const d = state.daemon, h = d.health, hw = d.hardware;
    if (!d.up) { body.innerHTML = note('The LLamaDesk engine isn’t reachable at <code>' + esc(providers.daemon.base) + '</code>. Start it from the app, or run <code>llamadesk-daemon serve</code>.'); return; }
    const base = providers.daemon.openaiBase();
    const curl = 'curl ' + base + '/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -d \'{"model":"' + (model && model.provider === 'daemon' ? model.id : 'MODEL') + '","messages":[{"role":"user","content":"Hello"}]}\'';
    const eng = h && h.engine;
    const gpus = hw && hw.gpus && hw.gpus.length ? hw.gpus.map((g) => {
      const used = g.vram_total - g.vram_free;
      return '<div class="hw-row"><div><b>' + esc(g.name) + '</b><small>' + esc(g.backend || '') + '</small></div><div class="hw-bar"><i style="width:' + (g.vram_total ? used / g.vram_total * 100 : 0) + '%"></i></div><small>' + fmt.gb(used) + ' / ' + fmt.gb(g.vram_total) + ' VRAM used</small></div>';
    }).join('') : '<div class="dsec-meta">No GPU detected — models run on the CPU.</div>';
    const loaded = (d.status.loaded || []).map((l) =>
      '<div class="loaded-row"><div><b>' + esc(l.id.split('/').pop()) + '</b><small>' + esc(l.state) + (l.applied_ngl != null ? ' · ' + l.applied_ngl + ' GPU layers' : '') + (l.active_requests ? ' · ' + l.active_requests + ' active' : '') +
      (l.idle_secs_left != null ? ' · unloads in ' + fmt.dur(l.idle_secs_left) : '') + '</small></div><button type="button" class="chip-btn" data-eject="' + esc(l.id) + '">' + ICON.eject + ' Eject</button></div>').join('') || '<div class="dsec-meta">Nothing loaded. Models load on your first message.</div>';
    body.innerHTML = `
      <section class="dsec">
        <div class="dsec-title">OpenAI-compatible API</div>
        <div class="endpoint"><code>${esc(base)}</code>${copyBtn(base)}</div>
        <pre class="snippet">${esc(curl)}</pre>${copyBtn(curl, 'Copy example')}
        <p class="dhint">Works with any tool that supports a custom OpenAI base URL (Continue, Open WebUI, LangChain…). Use any API key unless you set one below.</p>
        <label class="dfield">API key <span class="opt">(optional)</span><input type="password" id="apiKey" class="select" placeholder="No key required" autocomplete="off" value="${esc(store.get('apiKey', ''))}"></label>
      </section>
      <section class="dsec">
        <div class="dsec-title">Loaded models</div>${loaded}
      </section>
      <section class="dsec">
        <div class="dsec-title">Engine</div>
        <div class="dsec-meta">${eng && eng.found ? 'llama.cpp ' + esc(eng.version || '') + (eng.backend ? ' · ' + esc(eng.backend) : '') + '<br><code class="path">' + esc(eng.path || '') + '</code>' : 'llama.cpp not found. <button type="button" class="chip-btn" id="installEngine">' + ICON.download + ' Install automatically</button>'}</div>
      </section>
      <section class="dsec">
        <div class="dsec-title">Hardware</div>
        <div class="dsec-meta">${hw ? esc(hw.cpu.name) + ' · ' + hw.cpu.physical_cores + ' cores · ' + fmt.gb(hw.ram.total) + ' RAM (' + fmt.gb(hw.ram.available) + ' free)' : ''}</div>
        ${gpus}
      </section>`;
    body.querySelectorAll('[data-copy-text]').forEach((b) => (b.onclick = () => navigator.clipboard.writeText(b.dataset.copyText).then(() => toast('Copied'), () => toast('Copy failed'))));
    body.querySelectorAll('[data-eject]').forEach((b) => (b.onclick = () => providers.daemon.unload(b.dataset.eject).catch((e) => toast(e.message))));
    const ie = $('#installEngine'); if (ie) ie.onclick = () => LD.emit('engine:install');
    const ak = $('#apiKey');
    if (ak) ak.onchange = async () => {
      const v = ak.value.trim();
      try {
        await providers.daemon.putSettings({ api_key: v || null });
        store.set('apiKey', v); providers.daemon.setConfig({ base: providers.daemon.base, apiKey: v });
        toast(v ? 'API key set.' : 'API key removed.');
      } catch (e) { toast('Couldn’t save key: ' + e.message); }
    };
  }

  /* -------------------------------------------------------------- Logs tab */
  async function refreshLogs() {
    try { logLines = ((await providers.daemon.logs(300)).lines || []); } catch (_) { /* ignore */ }
    if (isOpen() && tab === 'logs') renderLogs();
  }
  function logText() {
    return logLines.map((l) => new Date(l.t).toLocaleTimeString() + (l.model ? ' [' + String(l.model).split('/').pop() + '] ' : ' ') + l.line).join('\n');
  }
  function renderLogs() {
    if (!state.daemon.up) { body.innerHTML = note('Engine offline.'); return; }
    body.innerHTML = '<div class="dactions tight"><button type="button" class="chip-btn" id="logCopy">' + ICON.copy + ' Copy</button><button type="button" class="chip-btn" id="logClear">Clear</button></div><pre class="logbox" id="logBox"></pre>';
    const box = $('#logBox');
    box.textContent = logText() || 'No log output yet. Load a model to see the engine’s output here.';
    box.scrollTop = box.scrollHeight;
    $('#logCopy').onclick = () => navigator.clipboard.writeText(logText()).then(() => toast('Logs copied'), () => toast('Copy failed'));
    $('#logClear').onclick = () => { logLines = []; renderLogs(); };
  }
  LD.on('daemon:log', (e) => {
    logLines.push(e); if (logLines.length > 600) logLines.shift();
    if (isOpen() && tab === 'logs') {
      const box = $('#logBox'); if (!box) return;
      const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      box.textContent = logText(); if (stick) box.scrollTop = box.scrollHeight;
    }
  });

  /* ---------------------------------------------------------------- wiring */
  LD.on('daemon:status', () => {
    if (!isOpen()) return;
    if (tab === 'tune' && isDaemonModel()) paintState();
    else if (tab === 'server') renderServer();
  });
  LD.on('daemon:connection', () => { if (isOpen()) render(); });
  LD.on('models', () => {
    if (!model) return;
    const fresh = LD.modelByKey(model.key);
    if (fresh) { model = fresh; if (draft && !dirty()) { draft = null; } }
    if (isOpen()) render();
  });

  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    tab = b.dataset.tab; render();
    if (tab === 'logs') refreshLogs();
  });
  $('#devClose').addEventListener('click', close);

  LD.dev = {
    open, close, toggle, isOpen, setModel,
    /** Per-request overrides for Ollama models when Developer mode is on. */
    ollamaAdvanced() { return state.dev && Object.keys(ollamaAdv).length ? Object.assign({}, ollamaAdv) : undefined; },
    setEnabled(on) {
      state.dev = !!on; store.set('dev', on ? '1' : '0');
      $('#devBtn').hidden = !on;
      if (!on) close();
    }
  };
  $('#devBtn').hidden = !state.dev;
})();
