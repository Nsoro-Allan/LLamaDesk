/*
 * client.js — talks to the LLamaDesk engine daemon (OpenAI-compatible + admin API)
 * and, optionally, directly to Ollama. Pure fetch; no DOM access (testable in Node).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LDClient = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const trimSlash = (s) => String(s || '').trim().replace(/\/+$/, '');
  const now = () => Date.now();

  async function httpError(res, fallback) {
    let msg = '';
    try {
      const t = await res.text();
      try {
        const j = JSON.parse(t);
        msg = (j.error && (j.error.message || (typeof j.error === 'string' ? j.error : ''))) || j.message || '';
      } catch (_) { msg = t.slice(0, 300); }
    } catch (_) { /* ignore */ }
    const e = new Error(msg || (fallback || 'HTTP ' + res.status));
    e.status = res.status;
    return e;
  }

  /** Reads a streaming Response line by line (works for NDJSON and SSE). */
  async function readLines(res, onLine) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '');
          buf = buf.slice(i + 1);
          onLine(line);
        }
      }
      buf += dec.decode();
      if (buf.trim()) onLine(buf.replace(/\r$/, ''));
    } finally {
      try { reader.releaseLock(); } catch (_) { /* ignore */ }
    }
  }

  /** Minimal SSE parser: calls cb(data, eventName) per dispatched event. */
  async function readSSE(res, cb) {
    let event = '', data = [];
    const flush = () => {
      if (data.length) cb(data.join('\n'), event || 'message');
      event = ''; data = [];
    };
    await readLines(res, (line) => {
      if (line === '') return flush();
      if (line[0] === ':') return;
      const c = line.indexOf(':');
      const field = c < 0 ? line : line.slice(0, c);
      let val = c < 0 ? '' : line.slice(c + 1);
      if (val[0] === ' ') val = val.slice(1);
      if (field === 'data') data.push(val);
      else if (field === 'event') event = val;
    });
    flush();
  }

  /* ------------------------------------------------------------ message shapes */
  function toOpenAIMessage(m) {
    if (m.images && m.images.length) {
      const parts = [{ type: 'text', text: m.content || '' }];
      m.images.forEach((b64) => parts.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } }));
      return { role: m.role, content: parts };
    }
    return { role: m.role, content: m.content || '' };
  }

  function buildStats(t0, tFirst, tEnd, timings, usage) {
    const s = { totalMs: tEnd - t0, ttftMs: tFirst ? tFirst - t0 : null, tps: null, promptTps: null, promptTokens: null, completionTokens: null };
    if (timings) {
      s.tps = timings.predicted_per_second || null;
      s.promptTps = timings.prompt_per_second || null;
      s.promptTokens = timings.prompt_n != null ? timings.prompt_n : null;
      s.completionTokens = timings.predicted_n != null ? timings.predicted_n : null;
    }
    if (usage) {
      if (usage.prompt_tokens != null) s.promptTokens = usage.prompt_tokens;
      if (usage.completion_tokens != null) s.completionTokens = usage.completion_tokens;
    }
    if (!s.tps && s.completionTokens && tFirst && tEnd > tFirst) s.tps = s.completionTokens / ((tEnd - tFirst) / 1000);
    return s;
  }

  /* ---------------------------------------------------------- Daemon provider */
  class DaemonProvider {
    constructor(opts) {
      this.id = 'daemon';
      this.label = 'LLamaDesk engine';
      this.setConfig(opts || {});
    }
    setConfig({ base, apiKey }) {
      this.base = trimSlash(base || 'http://127.0.0.1:11500');
      this.apiKey = apiKey || '';
    }
    headers(json) {
      const h = {};
      if (json) h['Content-Type'] = 'application/json';
      if (this.apiKey) h['Authorization'] = 'Bearer ' + this.apiKey;
      return h;
    }

    async api(path, opts) {
      opts = opts || {};
      let url = this.base + path;
      if (opts.query) url += '?' + new URLSearchParams(opts.query).toString();
      const res = await fetch(url, {
        method: opts.method || (opts.body ? 'POST' : 'GET'),
        headers: this.headers(!!opts.body),
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal
      });
      if (!res.ok) throw await httpError(res);
      const text = await res.text();
      return text ? JSON.parse(text) : {};
    }

    health() { return this.api('/api/health'); }
    hardware() { return this.api('/api/hardware'); }
    status() { return this.api('/api/status'); }
    getSettings() { return this.api('/api/settings'); }
    putSettings(s) { return this.api('/api/settings', { method: 'PUT', body: s }); }
    estimate(model, settings) { return this.api('/api/models/estimate', { body: { model, settings } }); }
    load(model, settings, save) { return this.api('/api/models/load', { body: { model, settings, save: !!save } }); }
    unload(model) { return this.api('/api/models/unload', { body: { model } }); }
    saveModelSettings(model, settings) { return this.api('/api/models/settings', { method: 'PUT', body: { model, settings } }); }
    deleteModel(model) { return this.api('/api/models', { method: 'DELETE', body: { model } }); }
    downloads() { return this.api('/api/downloads'); }
    startDownload(spec) { return this.api('/api/downloads', { body: spec }); }
    downloadAction(action, id) { return this.api('/api/downloads/' + action, { body: { id } }); }
    hfSearch(q) { return this.api('/api/hf/search', { query: { q } }); }
    hfFiles(repo) { return this.api('/api/hf/files', { query: { repo } }); }
    engine() { return this.api('/api/engine'); }
    installEngine() { return this.api('/api/engine/install', { body: {} }); }
    logs(n) { return this.api('/api/logs', { query: { n: n || 200 } }); }
    openaiBase() { return this.base + '/v1'; }

    async listModels() {
      const j = await this.api('/api/models');
      return {
        dir: j.models_dir,
        models: (j.models || []).map((m) => ({
          key: 'daemon::' + m.id, provider: 'daemon', id: m.id, name: m.name || m.id,
          size: m.size, params: m.params_label, quant: m.quant, arch: m.arch, source: m.source,
          vision: !!m.vision, thinking: !!m.thinking, ctxMax: m.context_length, blocks: m.block_count,
          loaded: !!m.loaded, state: m.state || 'unloaded', settings: m.settings, raw: m
        }))
      };
    }

    /** Subscribes to /api/events (SSE) with automatic reconnect. Returns {close()}. */
    subscribe(onEvent, onState) {
      let closed = false, ctl = null, delay = 800;
      const run = async () => {
        while (!closed) {
          ctl = new AbortController();
          try {
            const res = await fetch(this.base + '/api/events', { headers: this.headers(false), signal: ctl.signal });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            delay = 800;
            if (onState) onState('open');
            await readSSE(res, (data, ev) => {
              let j = null;
              try { j = JSON.parse(data); } catch (_) { return; }
              onEvent(ev, j);
            });
          } catch (_) { /* fall through to retry */ }
          if (closed) break;
          if (onState) onState('closed');
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 1.7, 10000);
        }
      };
      run();
      return { close() { closed = true; if (ctl) ctl.abort(); } };
    }

    /**
     * Streams a chat completion. onDelta({content, reasoning}) receives running totals.
     * Resolves with {content, reasoning, finish, stats}. Rejects on HTTP/stream errors
     * (AbortError included — callers keep whatever onDelta already delivered).
     */
    async stream(req) {
      const body = {
        model: req.model,
        messages: req.messages.map(toOpenAIMessage),
        stream: true,
        stream_options: { include_usage: true },
        temperature: req.temperature
      };
      if (req.maxTokens) body.max_tokens = req.maxTokens;
      if (req.think === true || req.think === false) body.chat_template_kwargs = { enable_thinking: req.think };
      const t0 = now();
      let tFirst = 0, content = '', reasoning = '', finish = null, timings = null, usage = null;
      const res = await fetch(this.base + '/v1/chat/completions', {
        method: 'POST', headers: this.headers(true), body: JSON.stringify(body), signal: req.signal
      });
      if (!res.ok) throw await httpError(res);
      await readSSE(res, (data) => {
        if (data === '[DONE]') return;
        let j;
        try { j = JSON.parse(data); } catch (_) { return; }
        if (j.error) throw new Error(j.error.message || (typeof j.error === 'string' ? j.error : 'Engine error'));
        const ch = j.choices && j.choices[0];
        if (ch && ch.delta) {
          const c = ch.delta.content, r = ch.delta.reasoning_content || ch.delta.reasoning;
          if (c) content += c;
          if (r) reasoning += r;
          if ((c || r) && !tFirst) tFirst = now();
          if ((c || r) && req.onDelta) req.onDelta({ content, reasoning });
        }
        if (ch && ch.finish_reason) finish = ch.finish_reason;
        if (j.timings) timings = j.timings;
        if (j.usage) usage = j.usage;
      });
      return { content, reasoning, finish, stats: buildStats(t0, tFirst, now(), timings, usage) };
    }

    /** One-shot completion (used for summarising old messages). */
    async complete(req) {
      const j = await this.api('/v1/chat/completions', {
        body: { model: req.model, messages: req.messages.map(toOpenAIMessage), stream: false, temperature: req.temperature },
        signal: req.signal
      });
      return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    }
  }

  /* ---------------------------------------------------------- Ollama provider */
  class OllamaProvider {
    constructor(opts) {
      this.id = 'ollama';
      this.label = 'Ollama';
      this.setConfig(opts || {});
    }
    setConfig({ base }) { this.base = trimSlash(base || 'http://localhost:11434'); }

    async listModels() {
      const r = await fetch(this.base + '/api/tags');
      if (!r.ok) throw await httpError(r);
      const j = await r.json();
      return {
        models: (j.models || []).map((m) => ({
          key: 'ollama::' + m.name, provider: 'ollama', id: m.name, name: m.name,
          size: m.size, params: m.details && m.details.parameter_size, quant: m.details && m.details.quantization_level,
          source: 'ollama', loaded: false, state: 'unloaded', raw: m
        })).sort((a, b) => a.name.localeCompare(b.name))
      };
    }

    async capabilities(model) {
      try {
        const r = await fetch(this.base + '/api/show', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model })
        });
        const j = await r.json();
        const caps = Array.isArray(j.capabilities) ? j.capabilities : [];
        return { vision: caps.includes('vision'), thinking: caps.includes('thinking') || !!(j.thinking && typeof j.thinking === 'object') };
      } catch (_) { return { vision: null, thinking: null }; }
    }

    async stream(req) {
      const options = { temperature: req.temperature };
      const adv = req.advanced || {};
      if (adv.ctx) options.num_ctx = adv.ctx;
      if (adv.ngl != null && adv.ngl >= 0) options.num_gpu = adv.ngl;
      if (adv.batch) options.num_batch = adv.batch;
      const body = {
        model: req.model,
        messages: req.messages.map((m) => {
          const o = { role: m.role, content: m.content || '' };
          if (m.images && m.images.length) o.images = m.images;
          return o;
        }),
        stream: true,
        options
      };
      if (req.think === true || req.think === false) body.think = req.think;
      if (req.keepAliveSecs != null) body.keep_alive = req.keepAliveSecs < 0 ? -1 : req.keepAliveSecs + 's';
      const t0 = now();
      let tFirst = 0, content = '', reasoning = '', timings = null;
      const res = await fetch(this.base + '/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: req.signal, body: JSON.stringify(body)
      });
      if (!res.ok) throw await httpError(res, 'Ollama returned HTTP ' + res.status);
      await readLines(res, (line) => {
        if (!line.trim()) return;
        const j = JSON.parse(line);
        if (j.error) throw new Error(j.error);
        if (j.message) {
          if (j.message.content) content += j.message.content;
          if (j.message.thinking) reasoning += j.message.thinking;
          if ((j.message.content || j.message.thinking) && !tFirst) tFirst = now();
          if ((j.message.content || j.message.thinking) && req.onDelta) req.onDelta({ content, reasoning });
        }
        if (j.done && j.eval_count && j.eval_duration) {
          timings = {
            predicted_per_second: j.eval_count / (j.eval_duration / 1e9), predicted_n: j.eval_count,
            prompt_n: j.prompt_eval_count,
            prompt_per_second: j.prompt_eval_count && j.prompt_eval_duration ? j.prompt_eval_count / (j.prompt_eval_duration / 1e9) : null
          };
        }
      });
      return { content, reasoning, finish: 'stop', stats: buildStats(t0, tFirst, now(), timings, null) };
    }

    async complete(req) {
      const r = await fetch(this.base + '/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: req.signal,
        body: JSON.stringify({ model: req.model, stream: false, messages: req.messages, options: { temperature: req.temperature } })
      });
      if (!r.ok) throw await httpError(r);
      const j = await r.json();
      return (j.message && j.message.content) || j.response || '';
    }

    /** Streams /api/pull progress. onProgress({status, pct, completed, total}). */
    async pull(name, onProgress, signal) {
      const res = await fetch(this.base + '/api/pull', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify({ name, stream: true })
      });
      if (!res.ok) throw await httpError(res);
      await readLines(res, (line) => {
        if (!line.trim()) return;
        let j; try { j = JSON.parse(line); } catch (_) { return; }
        if (j.error) throw new Error(j.error);
        const pct = j.total ? Math.round((j.completed || 0) / j.total * 100) : null;
        if (onProgress) onProgress({ status: j.status, pct, completed: j.completed || 0, total: j.total || 0 });
      });
    }

    async remove(name) {
      const res = await fetch(this.base + '/api/delete', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name })
      });
      if (!res.ok) throw await httpError(res);
    }
  }

  return { DaemonProvider, OllamaProvider, readSSE, readLines, toOpenAIMessage, httpError, trimSlash };
});
