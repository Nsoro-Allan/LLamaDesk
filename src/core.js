/* core.js — shared state, storage, toasts, formatters, icons and provider instances. */
(() => {
  const LD = (window.LD = {});

  LD.$ = (s, r) => (r || document).querySelector(s);
  LD.$$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  LD.esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* ---------- storage ---------- */
  LD.store = {
    get(k, d) { try { const v = localStorage.getItem('llamadesk.' + k); return v === null ? d : v; } catch { return d; } },
    set(k, v) { try { localStorage.setItem('llamadesk.' + k, v); return true; } catch { return false; } }
  };

  /* ---------- tiny event bus ---------- */
  const handlers = {};
  LD.on = (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); };
  LD.emit = (ev, data) => { (handlers[ev] || []).slice().forEach((fn) => { try { fn(data); } catch (e) { console.error(ev, e); } }); };

  /* ---------- toast ---------- */
  function toastHost() {
    let host = document.getElementById('toastHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toastHost'; host.className = 'toast-host';
      host.setAttribute('aria-live', 'polite'); host.setAttribute('aria-relevant', 'additions');
      document.body.appendChild(host);
    }
    const open = document.querySelector('dialog[open]');   // keep toasts above modal top layer
    const target = open || document.body;
    if (host.parentElement !== target) target.appendChild(host);
    return host;
  }
  LD.toast = (msg, ms) => {
    const host = toastHost();
    const t = document.createElement('div');
    t.className = 'toast'; t.textContent = msg; t.setAttribute('role', 'status');
    host.appendChild(t);
    requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 280); }, Math.max(3500, ms | 0));
  };

  /* ---------- formatters ---------- */
  LD.fmt = {
    bytes(n, digits) {
      if (n == null || isNaN(n)) return '—';
      const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n);
      while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
      return n.toFixed(digits != null ? digits : (i >= 3 ? 1 : i >= 2 ? 0 : 0)) + ' ' + u[i];
    },
    gb(n) { return n == null ? '—' : (n / 1073741824).toFixed(1) + ' GB'; },
    dur(s) {
      if (s == null) return '';
      s = Math.max(0, Math.round(s));
      if (s < 60) return s + 's';
      if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60 ? (s % 60) + 's' : '');
      return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
    },
    tokens(n) {
      if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
      return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : String(n);
    },
    stats(st) {
      if (!st) return '';
      const parts = [];
      if (st.tps) parts.push(st.tps.toFixed(1) + ' tok/s');
      if (st.totalMs) parts.push((st.totalMs / 1000).toFixed(1) + 's');
      if (st.completionTokens) parts.push(st.completionTokens + ' tokens');
      return parts.join(' · ');
    }
  };

  /* ---------- icons ---------- */
  const svg = (p, o) => '<svg width="' + ((o && o.s) || 17) + '" height="' + ((o && o.s) || 17) + '" viewBox="0 0 24 24" fill="' + ((o && o.fill) || 'none') + '" stroke="currentColor" stroke-width="' + ((o && o.w) || 1.9) + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>';
  LD.svg = svg;
  LD.ICON = {
    up: svg('<path d="M12 19V5M5 12l7-7 7 7"/>', { s: 20, w: 2.4 }),
    stop: svg('<rect x="5" y="5" width="14" height="14" rx="3"/>', { s: 16, fill: 'currentColor', w: 0 }),
    copy: svg('<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>'),
    check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', { w: 2.2 }),
    regen: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
    pencil: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', { s: 14, w: 2 }),
    pin: svg('<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1z"/>', { s: 14, w: 2 }),
    pinFilled: svg('<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1z"/>', { s: 14, w: 1, fill: 'currentColor' }),
    continue: svg('<path d="M5 12h14"/><path d="M12 5l7 7-7 7"/>'),
    mic: svg('<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/>', { s: 19, w: 1.8 }),
    micOff: svg('<line x1="1" y1="1" x2="23" y2="23"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/>', { s: 19, w: 1.8 }),
    thinkOn: svg('<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-2.3A7 7 0 0 0 12 2z"/>', { s: 19, w: 1.8 }),
    thinkOff: svg('<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-2.3A7 7 0 0 0 12 2z"/><line x1="2" y1="2" x2="22" y2="22"/>', { s: 19, w: 1.8 }),
    x: svg('<path d="M6 6l12 12M18 6L6 18"/>', { s: 14, w: 2.2 }),
    chevron: svg('<path d="M6 9l6 6 6-6"/>', { s: 13, w: 2.4 }),
    download: svg('<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>', { s: 16, w: 2 }),
    eject: svg('<path d="M12 5 4 14h16z"/><path d="M5 19h14"/>', { s: 15, w: 2 }),
    play: svg('<path d="M7 4v16l13-8z"/>', { s: 14, fill: 'currentColor', w: 1 }),
    pause: svg('<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>', { s: 14, fill: 'currentColor', w: 1 }),
    trash: svg('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>', { s: 15, w: 1.9 }),
    eye: svg('<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/>', { s: 13, w: 2 }),
    bulb: svg('<path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>', { s: 13, w: 2 })
  };

  /* ---------- Tauri bridge ---------- */
  LD.isTauri = () => !!(window.__TAURI__ && window.__TAURI__.core);
  LD.invoke = (cmd, args) => (LD.isTauri() ? window.__TAURI__.core.invoke(cmd, args) : Promise.reject(new Error('Not running in the desktop app')));

  /* ---------- shared state + providers ---------- */
  LD.state = {
    models: [],                    // merged list from both providers
    modelErrors: { daemon: null, ollama: null },
    daemon: { up: false, health: null, hardware: null, status: { loaded: [], downloads: [], settings: null }, ready: false },
    ollama: { up: false },
    pulls: [],                     // Ollama pulls tracked client-side
    dev: LD.store.get('dev', '0') === '1',
    split: false
  };
  LD.providers = {
    daemon: new window.LDClient.DaemonProvider({ base: LD.store.get('daemonBase', 'http://127.0.0.1:11500'), apiKey: LD.store.get('apiKey', '') }),
    ollama: new window.LDClient.OllamaProvider({ base: LD.store.get('base', 'http://localhost:11434') })
  };
  LD.modelByKey = (key) => LD.state.models.find((m) => m.key === key) || null;
  LD.loadedInfo = (model) => {
    if (!model || model.provider !== 'daemon') return null;
    return (LD.state.daemon.status.loaded || []).find((l) => l.id === model.id) || null;
  };
})();
