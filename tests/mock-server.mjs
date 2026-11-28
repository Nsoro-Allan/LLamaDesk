// Mock LLamaDesk daemon + mock Ollama + static UI server, for UI development and tests.
//   node tests/mock-server.mjs            -> UI http://127.0.0.1:1420, daemon :11500, ollama :11434
// The daemon mock follows docs/API.md (the same contract the Rust daemon implements).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const MiB = 1024 * 1024, GiB = 1024 * MiB;

export const MATH_REPLY = String.raw`## Worked example

The quadratic formula gives $x = \frac{-b \pm \sqrt{b^2-4ac}}{2a}$ for $ax^2+bx+c=0$. It costs $5 and $10 to run, which is **not** math.

$$
\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}
$$

Multi-line derivation:

\[
\begin{aligned}
(a+b)^2 &= a^2 + 2ab + b^2 \\
        &\ge 4ab \quad \text{(AM-GM)}
\end{aligned}
\]

A matrix and a piecewise function:

$$\mathbf{A} = \begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}, \qquad
|x| = \begin{cases} x & x \ge 0 \\ -x & x < 0 \end{cases}$$

1. Differentiate: $\frac{d}{dx}x^3 = 3x^2$
   - nested point with $\alpha, \beta$
2. Verify:
   $$\sum_{k=1}^{n} k = \frac{n(n+1)}{2}$$

| Function | Derivative |
|:--|--:|
| $\sin x$ | $\cos x$ |
| $|x|$ | $\operatorname{sgn}(x)$ |

\`\`\`bash
echo $$ and $HOME stay untouched
\`\`\`

- [x] Rendered live while streaming
- [ ] Copy LaTeX by clicking an equation

\`\`\`mermaid
graph LR; A[Prompt] --> B[Engine] --> C[Answer]
\`\`\`
`.replace(/\\`/g, '`');

const state = {
  models: [
    { id: 'mock/Llama-3.2-3B-Instruct-Q4_K_M', name: 'Llama-3.2-3B-Instruct-Q4_K_M', size: 2.0 * GiB, arch: 'llama', quant: 'Q4_K_M', params_label: '3B', context_length: 131072, block_count: 28, embedding_length: 3072, head_count: 24, head_count_kv: 8, vision: false, thinking: false },
    { id: 'mock/Qwen3-8B-Q4_K_M', name: 'Qwen3-8B-Q4_K_M', size: 5.0 * GiB, arch: 'qwen3', quant: 'Q4_K_M', params_label: '8B', context_length: 40960, block_count: 36, embedding_length: 4096, head_count: 32, head_count_kv: 8, vision: false, thinking: true },
    { id: 'mock/gemma-3-4b-it-Q4_K_M', name: 'gemma-3-4b-it-Q4_K_M', size: 2.5 * GiB, arch: 'gemma3', quant: 'Q4_K_M', params_label: '4B', context_length: 131072, block_count: 34, embedding_length: 2560, head_count: 8, head_count_kv: 4, vision: true, thinking: false }
  ].map((m) => ({ ...m, source: 'local', path: '/mock/' + m.id + '.gguf' })),
  loaded: new Map(),
  downloads: [],
  settings: {
    idle_timeout_secs: 600, warmup: true, max_loaded_models: 2, models_dir: '/mock/models', extra_model_dirs: [],
    llama_server_path: null, api_key: null, scan_ollama: true,
    default_settings: defaultLoad()
  },
  savedSettings: {},
  logs: [],
  active: 0, maxActive: 0, requests: [],
  sse: new Set()
};

function defaultLoad() {
  return { n_gpu_layers: -1, ctx_size: 8192, batch_size: 2048, ubatch_size: 512, flash_attn: 'auto', cache_type_k: 'f16', cache_type_v: 'f16', parallel: 2, threads: 0, mlock: false, no_mmap: false, extra_args: '' };
}
const KV_BYTES = { f32: 4, f16: 2, bf16: 2, q8_0: 1.0625, q5_1: 0.75, q5_0: 0.6875, q4_1: 0.625, q4_0: 0.5625, iq4_nl: 0.5625 };
const hw = () => ({
  cpu: { name: 'Mock CPU 8-core', physical_cores: 8, logical_cores: 16 },
  ram: { total: 32 * GiB, available: 20 * GiB },
  gpus: [{ index: 0, name: 'Mock RTX 4070', backend: 'cuda', vram_total: 12 * GiB, vram_free: 10.5 * GiB }],
  unified_memory: false
});

export function estimate(model, s) {
  const S = { ...defaultLoad(), ...(s || {}) };
  const L = model.block_count, E = model.embedding_length;
  const layer = model.size * 0.94 / L, output = model.size * 0.06;
  const headDim = E / model.head_count;
  const kvTok = model.head_count_kv * headDim * ((KV_BYTES[S.cache_type_k] || 2) + (KV_BYTES[S.cache_type_v] || 2));
  const ctx = Math.min(S.ctx_size || 8192, model.context_length);
  const kvLayer = kvTok * ctx * S.parallel;
  const compute = 200 * MiB + S.ubatch_size * MiB;
  const gpu = hw().gpus[0];
  const budget = gpu.vram_free * 0.9 - compute;
  const perLayer = layer + kvLayer;
  let n = Math.max(0, Math.floor(budget / perLayer));
  if (n >= L) n = budget >= L * perLayer + output ? L : L - 1;
  const ngl = S.n_gpu_layers < 0 ? n : Math.min(S.n_gpu_layers, L);
  const full = ngl >= L;
  const vram = ngl > 0 ? ngl * perLayer + (full ? output : 0) + compute : 0;
  const ram = (L - ngl) * perLayer + (full ? 0 : output);
  return {
    total_layers: L, layer_bytes: Math.round(layer), kv_bytes_per_layer: Math.round(kvLayer), kv_bytes_total: Math.round(kvLayer * L),
    compute_bytes: compute, effective_ctx: ctx, total_ctx: ctx * S.parallel,
    vram_free: gpu.vram_free, vram_total: gpu.vram_total, suggested_ngl: n, applied_ngl: ngl,
    est_vram_bytes: Math.round(vram), est_ram_bytes: Math.round(ram), fits: vram <= gpu.vram_free, full_offload: full
  };
}

/* ------------------------------------------------------------------- helpers */
const CORS = {
  'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', ...CORS }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { ok({}); } }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logLine = (model, line) => { const e = { t: Date.now(), model, line }; state.logs.push(e); if (state.logs.length > 500) state.logs.shift(); emit('log', e); };

function emit(event, data) {
  const msg = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const r of state.sse) r.write(msg);
}
function statusSnapshot() {
  const idle = state.settings.idle_timeout_secs;
  return {
    loaded: [...state.loaded.entries()].map(([id, l]) => ({
      id, state: l.state, pid: 4242, port: 50123, loaded_at: l.loaded_at, last_used: l.last_used, active_requests: l.active,
      idle_secs_left: idle > 0 && l.state === 'ready' && !l.active ? Math.max(0, Math.round(idle - (Date.now() - l.last_used) / 1000)) : null,
      settings: l.settings, applied_ngl: l.applied_ngl, error: l.error || null
    })),
    downloads: state.downloads.map(dlPublic),
    settings: state.settings
  };
}
const emitStatus = () => emit('status', statusSnapshot());
const dlPublic = (d) => ({ id: d.id, kind: d.kind, name: d.name, repo: d.repo, state: d.state, received: d.received, total: d.total, speed: d.speed, eta_secs: d.speed ? Math.round((d.total - d.received) / d.speed) : null, error: d.error || null });

async function ensureLoaded(id, overrides) {
  const m = state.models.find((x) => x.id === id);
  if (!m) throw Object.assign(new Error('Model not found: ' + id), { status: 404 });
  let l = state.loaded.get(id);
  if (l && l.state === 'ready') return l;
  if (l && l.state === 'loading') { while (state.loaded.get(id) && state.loaded.get(id).state === 'loading') await sleep(20); return state.loaded.get(id); }
  const settings = { ...defaultLoad(), ...state.settings.default_settings, ...(state.savedSettings[id] || {}), ...(overrides || {}) };
  // LRU eviction
  while ([...state.loaded.values()].filter((x) => x.state !== 'error').length >= state.settings.max_loaded_models) {
    const victim = [...state.loaded.entries()].sort((a, b) => a[1].last_used - b[1].last_used)[0];
    state.loaded.delete(victim[0]); logLine(victim[0], 'evicted (LRU)');
  }
  l = { state: 'loading', settings, loaded_at: Date.now(), last_used: Date.now(), active: 0, applied_ngl: estimate(m, settings).applied_ngl };
  state.loaded.set(id, l); emitStatus();
  logLine(id, 'llama-server: loading model ' + m.name + ' with -ngl ' + l.applied_ngl);
  await sleep(state.loadDelay ?? 500);
  l.state = 'ready'; l.loaded_at = Date.now(); logLine(id, 'warm-up done'); emitStatus();
  return l;
}

/* -------------------------------------------------------------- daemon routes */
async function daemon(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  try {
    if (p === '/api/health') return json(res, 200, { ok: true, version: '0.2.0-mock', api: 1, uptime_secs: 5, engine: { found: true, path: '/mock/llama-server', version: 'b9999', backend: 'cuda', supports: { flash_attn_value: true, kv_unified: true } } });
    if (p === '/api/hardware') return json(res, 200, hw());
    if (p === '/api/models' && req.method === 'GET') {
      return json(res, 200, { models_dir: state.settings.models_dir, models: state.models.map((m) => {
        const l = state.loaded.get(m.id);
        return { ...m, loaded: !!l && l.state === 'ready', state: l ? l.state : 'unloaded', settings: { ...defaultLoad(), ...state.settings.default_settings, ...(state.savedSettings[m.id] || {}) } };
      }) });
    }
    if (p === '/api/models' && req.method === 'DELETE') {
      const b = await readBody(req); state.models = state.models.filter((m) => m.id !== b.model); state.loaded.delete(b.model); emitStatus(); return json(res, 200, { ok: true });
    }
    if (p === '/api/status') return json(res, 200, statusSnapshot());
    if (p === '/api/settings') {
      if (req.method === 'PUT') { Object.assign(state.settings, await readBody(req)); emitStatus(); }
      return json(res, 200, state.settings);
    }
    if (p === '/api/models/estimate') {
      const b = await readBody(req); const m = state.models.find((x) => x.id === b.model);
      if (!m) return json(res, 404, { error: { message: 'Model not found' } });
      return json(res, 200, estimate(m, { ...(state.savedSettings[m.id] || {}), ...(b.settings || {}) }));
    }
    if (p === '/api/models/load') {
      const b = await readBody(req);
      if (!state.models.find((x) => x.id === b.model)) return json(res, 404, { error: { message: 'Model not found' } });
      if (b.save) state.savedSettings[b.model] = { ...(state.savedSettings[b.model] || {}), ...(b.settings || {}) };
      if (state.loaded.has(b.model) && b.settings) { state.loaded.delete(b.model); emitStatus(); }
      ensureLoaded(b.model, b.settings).catch(() => {});
      return json(res, 202, { ok: true, state: 'loading' });
    }
    if (p === '/api/models/settings') { const b = await readBody(req); state.savedSettings[b.model] = b.settings; return json(res, 200, { ok: true }); }
    if (p === '/api/models/unload') {
      const b = await readBody(req);
      if (b.model === 'all') state.loaded.clear(); else state.loaded.delete(b.model);
      logLine(b.model, 'unloaded'); emitStatus(); return json(res, 200, { ok: true });
    }
    if (p === '/api/logs') return json(res, 200, { lines: state.logs.slice(-Number(url.searchParams.get('n') || 200)) });
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...CORS });
      res.write('event: status\ndata: ' + JSON.stringify(statusSnapshot()) + '\n\n');
      state.sse.add(res); req.on('close', () => state.sse.delete(res)); return;
    }
    if (p === '/api/engine') return json(res, 200, { found: true, path: '/mock/llama-server', version: 'b9999', backend: 'cuda', install_dir: '/mock/engine' });
    if (p === '/api/engine/install') return json(res, 200, { ok: true });
    if (p === '/api/hf/search') {
      const q = url.searchParams.get('q') || '';
      return json(res, 200, { results: [{ repo: 'unsloth/Qwen3-8B-GGUF', downloads: 1200345, likes: 210, updated: '2026-10-01' }, { repo: 'bartowski/Llama-3.2-3B-Instruct-GGUF', downloads: 880000, likes: 95, updated: '2026-09-12' }].filter((r) => !q || r.repo.toLowerCase().includes(q.toLowerCase().split(' ')[0])) });
    }
    if (p === '/api/hf/files') {
      const repo = url.searchParams.get('repo');
      return json(res, 200, { repo, files: [{ file: 'model-Q4_K_M.gguf', size: 2.4 * GiB, quant: 'Q4_K_M' }, { file: 'model-Q8_0.gguf', size: 4.1 * GiB, quant: 'Q8_0' }] });
    }
    if (p === '/api/downloads' && req.method === 'GET') return json(res, 200, { downloads: state.downloads.map(dlPublic) });
    if (p === '/api/downloads' && req.method === 'POST') {
      const b = await readBody(req);
      const d = { id: 'dl' + (state.downloads.length + 1), kind: 'model', name: b.file || b.filename || 'model.gguf', repo: b.repo, state: 'downloading', received: 0, total: 300 * MiB, speed: 0 };
      state.downloads.push(d);
      d.timer = setInterval(() => {
        if (d.state !== 'downloading') return;
        d.received = Math.min(d.total, d.received + 15 * MiB); d.speed = 75 * MiB;
        if (d.received >= d.total) {
          d.state = 'done'; d.speed = 0; clearInterval(d.timer);
          const stem = d.name.replace(/\.gguf$/i, '');
          state.models.push({ ...state.models[0], id: 'dl/' + stem, name: stem, path: '/mock/dl/' + d.name });
        }
        emit('download', dlPublic(d));
      }, 200);
      emit('download', dlPublic(d));
      return json(res, 200, { id: d.id });
    }
    const act = /^\/api\/downloads\/(pause|resume|cancel|clear)$/.exec(p);
    if (act) {
      const b = await readBody(req);
      const d = state.downloads.find((x) => x.id === b.id);
      if (act[1] === 'clear') state.downloads = state.downloads.filter((x) => x.state === 'downloading' || x.state === 'paused');
      else if (d) { d.state = act[1] === 'pause' ? 'paused' : act[1] === 'resume' ? 'downloading' : 'cancelled'; if (act[1] === 'cancel') clearInterval(d.timer); emit('download', dlPublic(d)); }
      return json(res, 200, { ok: true });
    }
    if (p === '/__mock/requests') return json(res, 200, { requests: state.requests, maxActive: state.maxActive });
    if (p === '/api/shutdown') return json(res, 200, { ok: true });

    /* ---- OpenAI-compatible ---- */
    if (p === '/v1/models') return json(res, 200, { object: 'list', data: state.models.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'llamadesk' })) });
    if (p === '/v1/chat/completions') return chat(req, res);
    return json(res, 404, { error: { message: 'Not found: ' + p } });
  } catch (e) {
    return json(res, e.status || 500, { error: { message: e.message } });
  }
}

async function chat(req, res) {
  const b = await readBody(req);
  state.requests.push(b);
  const m = state.models.find((x) => x.id === b.model);
  if (!m) return json(res, 404, { error: { message: 'Model not found: ' + b.model } });
  const l = await ensureLoaded(b.model);
  l.active++; l.last_used = Date.now(); state.active++; state.maxActive = Math.max(state.maxActive, state.active);
  const lastUser = [...b.messages].reverse().find((x) => x.role === 'user');
  const userText = typeof lastUser.content === 'string' ? lastUser.content : lastUser.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
  let answer = /math|equation|latex/i.test(userText) ? MATH_REPLY : /fail/i.test(userText) ? null : 'Echo from ' + m.name + ': ' + userText;
  const think = m.thinking && !(b.chat_template_kwargs && b.chat_template_kwargs.enable_thinking === false) ? 'Let me think about "' + userText.slice(0, 40) + '" step by step.' : '';
  if (answer === null) { l.active--; state.active--; return json(res, 500, { error: { message: 'Simulated engine failure' } }); }

  const speed = Number(process.env.MOCK_TOKEN_MS || 4);
  if (!b.stream) {
    await sleep(50); l.active--; state.active--;
    return json(res, 200, { id: 'x', object: 'chat.completion', model: b.model, choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } });
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...CORS });
  let closed = false; res.on('close', () => { closed = true; });
  const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
  const chunk = (delta, fr) => ({ id: 'c', object: 'chat.completion.chunk', model: b.model, choices: [{ index: 0, delta, finish_reason: fr || null }] });
  send(chunk({ role: 'assistant' }));
  let n = 0;
  for (const part of [think && { reasoning_content: think }, { content: answer }].filter(Boolean)) {
    const text = part.content ?? part.reasoning_content, key = part.content != null ? 'content' : 'reasoning_content';
    for (let i = 0; i < text.length && !closed; i += 5) { send(chunk({ [key]: text.slice(i, i + 5) })); n++; if (speed) await sleep(speed); }
  }
  if (!closed) {
    send(chunk({}, 'stop'));
    send({ id: 'c', object: 'chat.completion.chunk', model: b.model, choices: [], usage: { prompt_tokens: 12, completion_tokens: n, total_tokens: 12 + n }, timings: { prompt_n: 12, prompt_ms: 30, prompt_per_second: 400, predicted_n: n, predicted_ms: n * speed, predicted_per_second: 1000 / Math.max(1, speed) } });
    res.write('data: [DONE]\n\n'); res.end();
  }
  l.active--; state.active--; l.last_used = Date.now();
}

/* ---------------------------------------------------------------- mock Ollama */
async function ollama(req, res) {
  const p = new URL(req.url, 'http://x').pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (p === '/api/tags') return json(res, 200, { models: [{ name: 'llama3.2:latest', size: 2 * GiB, details: { parameter_size: '3.2B', quantization_level: 'Q4_K_M' } }] });
  if (p === '/api/show') return json(res, 200, { capabilities: ['completion'] });
  if (p === '/api/chat') {
    const b = await readBody(req);
    if (b.stream === false) return json(res, 200, { message: { role: 'assistant', content: 'Summary.' }, done: true });
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', ...CORS });
    const t = 'Ollama says hi (' + (b.options && b.options.num_ctx ? 'ctx ' + b.options.num_ctx : 'default ctx') + ')';
    for (let i = 0; i < t.length; i += 4) { res.write(JSON.stringify({ message: { role: 'assistant', content: t.slice(i, i + 4) }, done: false }) + '\n'); await sleep(5); }
    res.write(JSON.stringify({ done: true, eval_count: 20, eval_duration: 5e8, prompt_eval_count: 8, prompt_eval_duration: 1e8 }) + '\n');
    return res.end();
  }
  if (p === '/api/pull') {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', ...CORS });
    for (let i = 0; i <= 4; i++) { res.write(JSON.stringify({ status: 'pulling', completed: i * 25, total: 100 }) + '\n'); await sleep(40); }
    res.write(JSON.stringify({ status: 'success' }) + '\n'); return res.end();
  }
  return json(res, 404, { error: 'not found' });
}

/* --------------------------------------------------------------- static files */
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.svg': 'image/svg+xml' };
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.join(SRC, path.normalize(p));
  if (!file.startsWith(SRC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

export function startMock(opts = {}) {
  const ports = { ui: 1420, daemon: 11500, ollama: 11434, ...opts };
  const servers = [];
  const listen = (handler, port) => new Promise((ok, fail) => {
    const s = http.createServer(handler); s.on('error', fail); s.listen(port, '127.0.0.1', () => { servers.push(s); ok(s); });
  });
  return Promise.all([
    listen(serveStatic, ports.ui), listen(daemon, ports.daemon), ports.ollama ? listen(ollama, ports.ollama) : null
  ]).then(() => {
    const reaper = setInterval(() => {
      const idle = state.settings.idle_timeout_secs;
      if (!idle) return;
      for (const [id, l] of state.loaded) if (l.state === 'ready' && !l.active && Date.now() - l.last_used > idle * 1000) { state.loaded.delete(id); logLine(id, 'idle timeout — unloaded'); emitStatus(); }
    }, 250);
    const ticker = setInterval(() => { if (state.sse.size) emitStatus(); }, 1000);
    return {
      state, ports, estimate,
      async close() { clearInterval(reaper); clearInterval(ticker); for (const r of state.sse) r.end(); servers.forEach((s) => { s.closeAllConnections && s.closeAllConnections(); s.close(); }); }
    };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startMock().then((m) => console.log('Mock UI http://127.0.0.1:' + m.ports.ui + '  daemon :' + m.ports.daemon + '  ollama :' + m.ports.ollama));
}
