const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScript } = require('./load.cjs');
const C = loadScript('client.js', { URLSearchParams });

let mock, D, O;
test.before(async () => {
  const { startMock } = await import('./mock-server.mjs');
  mock = await startMock({ ui: 14201, daemon: 11501, ollama: 11435 });
  mock.state.loadDelay = 80;
  D = new C.DaemonProvider({ base: 'http://127.0.0.1:11501' });
  O = new C.OllamaProvider({ base: 'http://127.0.0.1:11435' });
});
test.after(async () => { await mock.close(); });

const Q8 = 'mock/Qwen3-8B-Q4_K_M', L3 = 'mock/Llama-3.2-3B-Instruct-Q4_K_M';

test('readSSE handles events split across arbitrary chunk boundaries', async () => {
  const enc = new TextEncoder();
  const parts = ['da', 'ta: {"a":1}\n', '\ndata: two\ndata: lines\n\nevent: st', 'atus\ndata: {"b":2}\n\n'];
  const res = { body: new ReadableStream({ start(c) { parts.forEach((p) => c.enqueue(enc.encode(p))); c.close(); } }) };
  const got = [];
  await C.readSSE(res, (d, e) => got.push([d, e]));
  assert.deepEqual(got, [['{"a":1}', 'message'], ['two\nlines', 'message'], ['{"b":2}', 'status']]);
});

test('listModels maps daemon models', async () => {
  const { models } = await D.listModels();
  const q = models.find((m) => m.id === Q8);
  assert.equal(q.provider, 'daemon'); assert.equal(q.thinking, true); assert.equal(q.ctxMax, 40960); assert.equal(q.key, 'daemon::' + Q8);
  assert.equal(models.find((m) => m.vision).id, 'mock/gemma-3-4b-it-Q4_K_M');
});

test('stream: on-demand load, deltas, reasoning, timings', async () => {
  const seen = [];
  const r = await D.stream({ model: Q8, messages: [{ role: 'user', content: 'hello' }], temperature: 0.5, think: true, onDelta: (d) => seen.push(d) });
  assert.match(r.content, /^Echo from Qwen3-8B-Q4_K_M: hello/);
  assert.match(r.reasoning, /step by step/);
  assert.ok(seen.length > 3, 'multiple incremental deltas');
  assert.ok(r.stats.tps > 0 && r.stats.completionTokens > 0 && r.stats.ttftMs !== null);
  const last = mock.state.requests.at(-1);
  assert.equal(last.chat_template_kwargs.enable_thinking, true);
  assert.equal(last.stream_options.include_usage, true);
});

test('think=false is forwarded and suppresses reasoning', async () => {
  const r = await D.stream({ model: Q8, messages: [{ role: 'user', content: 'x' }], think: false });
  assert.equal(r.reasoning, '');
});

test('vision messages become OpenAI image_url parts', async () => {
  await D.stream({ model: L3, messages: [{ role: 'user', content: 'what is this', images: ['QUJD'] }] });
  const last = mock.state.requests.at(-1);
  assert.equal(last.messages[0].content[1].image_url.url, 'data:image/jpeg;base64,QUJD');
});

test('errors surface the daemon message', async () => {
  await assert.rejects(D.stream({ model: Q8, messages: [{ role: 'user', content: 'please fail' }] }), /Simulated engine failure/);
  await assert.rejects(D.stream({ model: 'nope', messages: [{ role: 'user', content: 'x' }] }), /Model not found/);
});

test('abort keeps partial output via onDelta and rejects with AbortError', async () => {
  const ctl = new AbortController(); let partial = '';
  const p = D.stream({ model: L3, messages: [{ role: 'user', content: 'math please' }], signal: ctl.signal, onDelta: (d) => { partial = d.content; if (partial.length > 30) ctl.abort(); } });
  await assert.rejects(p, (e) => e.name === 'AbortError');
  assert.ok(partial.length > 30);
});

test('continuous serving: two chats on the same model run concurrently', async () => {
  mock.state.maxActive = 0;
  await Promise.all([
    D.stream({ model: L3, messages: [{ role: 'user', content: 'math one' }] }),
    D.stream({ model: L3, messages: [{ role: 'user', content: 'math two' }] })
  ]);
  assert.ok(mock.state.maxActive >= 2, 'maxActive=' + mock.state.maxActive);
});

test('events: status snapshot arrives, and load/unload are reflected', async () => {
  const events = [];
  const sub = D.subscribe((ev, d) => events.push([ev, d]));
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(events.some(([e]) => e === 'status'));
  await D.unload('all');
  await new Promise((r) => setTimeout(r, 200));
  const lastStatus = events.filter(([e]) => e === 'status').at(-1)[1];
  assert.equal(lastStatus.loaded.length, 0);
  sub.close();
});

test('idle unload honours the configured timeout', async () => {
  await D.putSettings({ idle_timeout_secs: 1 });
  await D.stream({ model: L3, messages: [{ role: 'user', content: 'ping' }] });
  assert.equal((await D.status()).loaded.length, 1);
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal((await D.status()).loaded.length, 0, 'model should have idled out');
  await D.putSettings({ idle_timeout_secs: 600 });
});

test('downloads progress to completion and the model appears in the library', async () => {
  const { id } = await D.startDownload({ repo: 'x/y', file: 'cool-Q4_K_M.gguf' });
  let d;
  for (let i = 0; i < 60; i++) { d = (await D.downloads()).downloads.find((x) => x.id === id); if (d.state === 'done') break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(d.state, 'done');
  assert.ok((await D.listModels()).models.some((m) => m.name === 'cool-Q4_K_M'));
});

test('VRAM estimate: suggests full offload for small ctx, fewer layers for huge ctx, quantised KV helps', async () => {
  const small = await D.estimate(Q8, { ctx_size: 4096, parallel: 1 });
  assert.equal(small.full_offload, true); assert.equal(small.suggested_ngl, small.total_layers);
  const huge = await D.estimate(Q8, { ctx_size: 40960, parallel: 4 });
  assert.ok(huge.suggested_ngl < huge.total_layers);
  const hugeQ = await D.estimate(Q8, { ctx_size: 40960, parallel: 4, cache_type_k: 'q8_0', cache_type_v: 'q8_0' });
  assert.ok(hugeQ.suggested_ngl > huge.suggested_ngl, 'q8 KV cache should fit more layers');
  const manual = await D.estimate(Q8, { ctx_size: 8192, parallel: 1, n_gpu_layers: 10 });
  assert.equal(manual.applied_ngl, 10);
  assert.ok(manual.est_vram_bytes < small.est_vram_bytes);
});

test('Ollama provider: streaming, options mapping, models, pull progress', async () => {
  const { models } = await O.listModels();
  assert.equal(models[0].provider, 'ollama');
  const r = await O.stream({ model: 'llama3.2:latest', messages: [{ role: 'user', content: 'hi' }], temperature: 0.7, advanced: { ctx: 16384 }, keepAliveSecs: 600 });
  assert.match(r.content, /Ollama says hi \(ctx 16384\)/);
  assert.ok(r.stats.tps > 0);
  const pcts = []; await O.pull('x', (p) => pcts.push(p.pct));
  assert.ok(pcts.includes(100));
});
