// Phone hub dashboard. Polls /api/state every 3 s and patches the DOM in place.
// The <img> MJPEG element of each phone is created once and never re-created.

const POLL_MS = 3000;
const $ = (sel, root = document) => root.querySelector(sel);

let state = null;
const cols = new Map(); // phoneId -> column controller
const lastHtml = new WeakMap(); // element -> last innerHTML string

// ---------- helpers ----------
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function setHtml(el, html) {
  if (lastHtml.get(el) === html) return;
  lastHtml.set(el, html);
  el.innerHTML = html;
}
function nowMs() { return state && state.now ? Date.parse(state.now) : Date.now(); }
function dur(sec) {
  sec = Math.abs(Math.round(sec));
  if (sec < 60) return sec + 's';
  if (sec < 3600) return Math.round(sec / 60) + 'm';
  if (sec < 86400) { const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return h + 'h' + (m ? ' ' + m + 'm' : ''); }
  const d = Math.floor(sec / 86400), h = Math.round((sec % 86400) / 3600); return d + 'd' + (h ? ' ' + h + 'h' : '');
}
function ago(iso) {
  if (!iso) return '—';
  const s = (nowMs() - Date.parse(iso)) / 1000;
  if (isNaN(s)) return '—';
  return s >= 0 ? dur(s) + ' ago' : 'in ' + dur(s);
}
function until(iso) {
  if (!iso) return '—';
  const s = (Date.parse(iso) - nowMs()) / 1000;
  if (isNaN(s)) return '—';
  return s >= 0 ? 'in ' + dur(s) : dur(s) + ' ago';
}
function bytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i >= 3 ? 1 : 0) + ' ' + u[i];
}
function pill(text, cls, title) {
  return `<span class="pill ${cls || ''}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`;
}
function onOff(v) { return v === true ? 'on' : v === false ? 'off' : 'mid'; }

function toast(msg, kind) {
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 8000 : 4000);
}

async function postJson(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? '{}' : JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch (e) { /* non-JSON */ }
  if (!r.ok && !(j && j.error)) throw new Error('HTTP ' + r.status);
  return j || {};
}

// ---------- WebDriverAgent client ----------
class Wda {
  constructor(id) { this.base = '/p/' + encodeURIComponent(id) + '/wda'; this.sid = null; this.size = null; this.creating = null; }
  async req(method, path, body) {
    const r = await fetch(this.base + path, {
      method, headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    let j = null;
    try { j = await r.json(); } catch (e) { /* ignore */ }
    const v = j && j.value;
    if (v && typeof v === 'object' && v.error) {
      const e = new Error(v.message || v.error); e.wdaError = v.error; throw e;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return j;
  }
  async ensure() {
    if (this.sid) return this.sid;
    if (!this.creating) {
      this.creating = (async () => {
        const j = await this.req('POST', '/session', { capabilities: {} });
        const sid = j.sessionId || (j.value && j.value.sessionId);
        if (!sid) throw new Error('no session id');
        try {
          await this.req('POST', `/session/${sid}/appium/settings`, {
            settings: { mjpegServerFramerate: 15, mjpegScalingFactor: 60, mjpegServerScreenshotQuality: 50 },
          });
        } catch (e) { /* not fatal */ }
        const sz = await this.req('GET', `/session/${sid}/window/size`);
        this.size = sz.value;
        this.sid = sid;
        return sid;
      })().finally(() => { this.creating = null; });
    }
    return this.creating;
  }
  // Run a session command; on "invalid session id" recreate once and retry.
  async cmd(path, body) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const sid = await this.ensure();
      try {
        return await this.req('POST', `/session/${sid}${path}`, body);
      } catch (e) {
        const invalid = /invalid session/i.test(e.wdaError || '') || /invalid session/i.test(e.message);
        if (invalid && attempt === 0) { this.sid = null; continue; }
        throw e;
      }
    }
  }
  reset() { this.sid = null; this.size = null; }
}

// ---------- column ----------
const ACTIONS = [
  ['restart-wda', 'Restart WDA', ''],
  ['resign', 'Re-sign now', 'warn', 'Re-sign WebDriverAgent now? WDA will be down for a few minutes.'],
  ['restart-bridge', 'Restart bridge', 'warn', 'Restart the MAP bridge for this line? A text being sent could be interrupted.'],
  ['bt-connect', 'Reconnect BT', ''],
  ['pair-bluetooth', 'Pair Bluetooth', 'warn', 'Pair Bluetooth? The iPhone shows a pairing alert for about 20 s; the hub taps Pair for you.'],
  ['show-notifications', 'Show Notifications', ''],
  ['sms-sync', 'Check texts', ''],
];

class Column {
  constructor(id) {
    this.id = id;
    this.wda = new Wda(id);
    this.ready = false;
    this.backoff = 0;
    this.retryTimer = null;
    this.el = document.createElement('section');
    this.el.className = 'col';
    this.el.innerHTML = `
      <div class="hdr"></div>
      <div class="screen"><img alt="" draggable="false"><div class="overlay"></div></div>
      <div class="ctl">
        <button data-k="home">Home</button><button data-k="lock">Lock</button><button data-k="unlock">Unlock</button>
        <input type="text" placeholder="Type…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
        <button data-k="ret">Return</button><button data-k="reload">Reload</button>
        <span class="gap"></span>
        ${ACTIONS.map(([a, l, c]) => `<button data-a="${a}" class="${c}">${l}</button>`).join('')}
        <button data-a="pause" class="pausebtn">Pause</button>
      </div>
      <div class="queue"></div>
      <dl class="foot"></dl>`;
    this.hdr = $('.hdr', this.el);
    this.img = $('img', this.el);
    this.overlay = $('.overlay', this.el);
    this.queue = $('.queue', this.el);
    this.foot = $('.foot', this.el);
    this.input = $('input', this.el);
    this.pauseBtn = $('.pausebtn', this.el);
    this.img.addEventListener('error', () => this.onImgError());
    this.img.addEventListener('load', () => { this.backoff = 0; });
    this.bindPointer();
    this.bindControls();
  }

  // --- stream ---
  startStream() {
    clearTimeout(this.retryTimer);
    this.img.src = `/p/${encodeURIComponent(this.id)}/stream?t=${Date.now()}`;
  }
  stopStream() {
    clearTimeout(this.retryTimer);
    this.img.removeAttribute('src');
  }
  onImgError() {
    if (!this.ready) return;
    this.backoff = Math.min(this.backoff ? this.backoff * 2 : 1000, 30000);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { if (this.ready) this.startStream(); }, this.backoff);
  }

  // --- input ---
  async act(fn, label) {
    try { await fn(); } catch (e) { toast(`${this.label()}: ${label} failed — ${e.message}`, 'err'); }
  }
  label() { const p = this.phone; return (p && p.label) || this.id; }

  toPoint(clientX, clientY) {
    const r = this.img.getBoundingClientRect();
    const sz = this.wda.size;
    if (!sz || !r.width || !r.height) return null;
    const x = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    const y = Math.max(0, Math.min(1, (clientY - r.top) / r.height));
    return { x: Math.round(x * sz.width), y: Math.round(y * sz.height) };
  }

  bindPointer() {
    let down = null;
    this.img.addEventListener('pointerdown', (e) => {
      if (!this.ready) return;
      e.preventDefault();
      try { this.img.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      down = { x: e.clientX, y: e.clientY, t: Date.now() };
      this.wda.ensure().catch(() => {}); // warm the session so size is known
    });
    this.img.addEventListener('pointerup', (e) => {
      if (!down) return;
      const d = down; down = null;
      const held = (Date.now() - d.t) / 1000;
      const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y);
      this.act(async () => {
        await this.wda.ensure();
        const a = this.toPoint(d.x, d.y), b = this.toPoint(e.clientX, e.clientY);
        if (!a || !b) throw new Error('screen size unknown');
        if (moved > 10) {
          await this.wda.cmd('/wda/dragfromtoforduration', { fromX: a.x, fromY: a.y, toX: b.x, toY: b.y, duration: 0.2 });
        } else if (held > 0.5) {
          await this.wda.cmd('/wda/touchAndHold', { x: a.x, y: a.y, duration: Math.min(held, 5) });
        } else {
          await this.wda.cmd('/wda/tap', { x: a.x, y: a.y });
        }
      }, 'touch');
    });
    this.img.addEventListener('pointercancel', () => { down = null; });
    this.img.addEventListener('dragstart', (e) => e.preventDefault());
  }

  bindControls() {
    const w = this.wda;
    const keys = {
      home: () => this.act(() => w.req('POST', '/wda/homescreen'), 'home'),
      lock: () => this.act(() => w.cmd('/wda/lock'), 'lock'),
      unlock: () => this.act(() => w.cmd('/wda/unlock'), 'unlock'),
      ret: () => this.act(() => w.cmd('/wda/keys', { value: ['\n'] }), 'return'),
      reload: () => { this.backoff = 0; w.reset(); if (this.ready) this.startStream(); },
    };
    this.el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || !this.el.contains(b)) return;
      if (b.dataset.k) keys[b.dataset.k]();
      else if (b.dataset.a) this.hubAction(b.dataset.a, b);
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const text = this.input.value;
      if (!text) return;
      this.act(async () => { await w.cmd('/wda/keys', { value: Array.from(text) }); this.input.value = ''; }, 'type');
    });
  }

  async hubAction(action, btn) {
    const def = ACTIONS.find((a) => a[0] === action);
    if (def && def[3] && !confirm(`${this.label()}: ${def[3]}`)) return;
    btn.disabled = true;
    try {
      const j = await postJson(`/api/phones/${encodeURIComponent(this.id)}/${action}`);
      if (j.ok === false || j.error) toast(`${this.label()}: ${action} — ${j.error || 'failed'}`, 'err');
      else toast(`${this.label()}: ${action} ok${j.code ? ` (code ${j.code})` : ''}`, 'ok');
      if (action === 'restart-wda' || action === 'resign') this.wda.reset();
      schedulePoll(300);
    } catch (e) {
      toast(`${this.label()}: ${action} — ${e.message}`, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  // --- render ---
  update(p) {
    this.phone = p;
    const ready = !!(p.wda && p.wda.state === 'ready');
    if (ready !== this.ready) {
      this.ready = ready;
      if (ready) { this.backoff = 0; this.wda.reset(); this.startStream(); } else this.stopStream();
    }
    this.overlay.classList.toggle('hidden', ready);
    if (!ready) {
      const w = p.wda || {};
      setHtml(this.overlay, `<div class="st ${w.state === 'down' ? 'bad' : 'warnc'}">${esc(w.state || 'unknown')}</div>
        <div class="muted">since ${esc(ago(w.since))}</div>
        ${w.lastError ? `<div class="err">${esc(w.lastError)}</div>` : ''}`);
    }
    this.pauseBtn.textContent = p.paused ? 'Resume' : 'Pause';
    this.pauseBtn.dataset.a = p.paused ? 'resume' : 'pause';
    setHtml(this.hdr, renderHeader(p));
    setHtml(this.queue, renderQueue(p.queue));
    setHtml(this.foot, renderFoot(p));
  }
}

function renderHeader(p) {
  const a = p.assignment;
  const usb = p.usb || {}, w = p.wda || {}, bt = p.bluetooth, m = p.map, b = p.battery;
  const wcls = w.state === 'ready' ? 'on' : (w.state === 'down' || w.state === 'unplugged') ? 'off' : 'mid';
  const pills = [
    pill('USB', usb.connected ? 'on' : 'off'),
    pill('WDA ' + (w.state || '?'), wcls, w.lastError || ''),
    pill('BT', bt ? onOff(bt.connected) : 'mid', bt ? (bt.paired ? 'paired' : 'not paired') : 'no data'),
    pill('MAP', m ? onOff(m.connected) : 'mid', m && m.lastError ? m.lastError : ''),
    pill('Bridge', m ? onOff(m.bridgeRunning) : 'mid', m && m.pid ? 'pid ' + m.pid : ''),
  ];
  if (b) pills.push(pill(`${b.charging ? '⚡' : ''}${b.level}%`, b.level <= 20 && !b.charging ? 'off' : b.level <= 40 ? 'mid' : 'on', 'at ' + ago(b.at)));
  if (p.wifiIp) pills.push(pill(p.wifiIp));
  if (usb.iosVersion) pills.push(pill('iOS ' + usb.iosVersion));
  if (p.paused) pills.push(pill('PAUSED', 'mid'));
  let sub = a ? `${esc(a.marketLabel || a.marketKey || 'no market')} · ${esc(a.linePhone || a.lineId || '')}` : '<span class="muted">not assigned</span>';
  if (a && a.autoSend === false) sub += ' · <span class="warnc">auto-send off</span>';
  if (a && a.pausedReason) sub += ` · <span class="warnc">${esc(a.pausedReason)}</span>`;
  const solo = location.hash.slice(1) === p.id;
  return `<h2>${esc(p.label || p.id)} <span class="muted" style="font-size:13px">${esc(p.id)}</span>
    <a href="#${solo ? '' : esc(p.id)}">${solo ? '← all phones' : 'focus'}</a></h2>
    <div class="sub">${sub}</div><div class="pills">${pills.join('')}</div>`;
}

const KIND = { manual: 'manual', auto_cold: 'auto', cold_queue: 'cold' };
function renderItem(q) {
  return `<div class="qi"><div class="l1"><span class="kind">${esc(KIND[q.kind] || q.kind)}</span>
    <span class="nm">${esc(q.name || '—')}</span><span class="to">${esc(q.to || '')}</span>
    <span class="stt ${q.status === 'failed' ? 'bad' : q.status === 'sending' ? 'warnc' : 'muted'}">${esc(q.status || '')}</span></div>
    <div class="pv">${esc(q.preview || '')}</div></div>`;
}
function renderQueue(q) {
  if (!q) return '<div class="muted">No queue data</div>';
  const next = q.nextSendAt ? `next send ${until(q.nextSendAt)}` : 'no send scheduled';
  let h = `<div class="qhead"><span>Sent today <b>${esc(q.sentToday == null ? '—' : q.sentToday)}</b> / ${esc(q.cap == null ? '—' : q.cap)}</span><span>${esc(next)}</span></div>`;
  const pend = q.pending || [], up = q.upcoming || [];
  h += `<h3>Pending (${pend.length})</h3>` + (pend.length ? pend.map(renderItem).join('') : '<div class="muted">Nothing waiting</div>');
  h += `<h3>Up next (${up.length})</h3>` + (up.length ? up.map(renderItem).join('') : '<div class="muted">—</div>');
  return h;
}

function bars(n) {
  if (n == null) return '—';
  const v = Math.max(0, Math.min(5, Math.round(n)));
  return '▮'.repeat(v) + '<span class="muted">' + '▯'.repeat(5 - v) + '</span>';
}
function renderFoot(p) {
  const w = p.wda || {}, r = p.resign, bt = p.bluetooth, m = p.map;
  const rows = [];
  const row = (k, v) => rows.push(`<dt>${esc(k)}</dt><dd>${v}</dd>`);
  row('WDA', `${esc(w.state || '?')} since ${esc(ago(w.since))} · ${esc(w.restarts24h || 0)} restarts/24h`);
  if (r) {
    row('Re-sign', r.lastAt ? `<span class="${r.lastOk ? 'ok' : 'bad'}">${r.lastOk ? 'ok' : 'failed'}</span> ${esc(ago(r.lastAt))}${r.lastError && !r.lastOk ? ' — ' + esc(r.lastError) : ''}` : 'never');
    row('Next re-sign', esc(until(r.nextAt)));
    if (r.profileExpiresAt) {
      const left = (Date.parse(r.profileExpiresAt) - nowMs()) / 3600e3;
      row('Profile', `<span class="${left < 48 ? 'bad' : ''}">expires ${esc(until(r.profileExpiresAt))}</span>`);
    }
  } else row('Re-sign', `<span class="muted">${esc(p.signing || 'n/a')}</span>`);
  row('Bluetooth', bt ? `${bt.connected ? 'connected' : 'not connected'}${bt.name ? ' · ' + esc(bt.name) : ''}` : '—');
  if (p.pairing) {
    const pr = p.pairing;
    const cls = pr.state === 'ok' ? 'ok' : pr.state === 'failed' ? 'bad' : 'warnc';
    row('Pairing', `<span class="${cls}">${esc(pr.state || '?')}</span>${pr.at ? ' ' + esc(ago(pr.at)) : ''}${pr.error ? ' — ' + esc(pr.error) : ''}`);
  }
  if (m) {
    row('MAP', `${m.connected ? 'up since ' + esc(ago(m.connectedSince)) : m.connected === false ? 'down' : 'unknown'}${m.lastDisconnectAt ? ' · last drop ' + esc(ago(m.lastDisconnectAt)) : ''}`);
    if (m.lastError) row('MAP error', `<span class="bad" title="${esc(m.lastError)}">${esc(m.lastError)}</span>`);
    const s = m.snapshot;
    if (s) {
      const match = s.numberMatches === true ? '<span class="ok">number ok</span>' : s.numberMatches === false ? '<span class="bad">number mismatch</span>' : '';
      row('Phone', `${bars(s.signal != null ? s.signal : s.signalBars)} ${esc(s.carrier || '')} ${match}`);
    }
  }
  row('Text check', renderSmsSync(p.smsSync));
  return rows.join('');
}

function renderSmsSync(sc) {
  if (!sc) return '<span class="muted">—</span>';
  if (sc.state === 'running' || sc.state === 'queued') return '<span class="muted">running…</span>';
  if (sc.lastError) {
    const when = sc.lastAt ? esc(ago(sc.lastAt)) + ' — ' : '';
    return `<span class="bad" title="${esc(sc.lastError)}">${when}${esc(sc.lastError)}</span>`;
  }
  if (!sc.lastAt) return '<span class="muted">never</span>';
  const missing = sc.lastResult && sc.lastResult.missing != null ? sc.lastResult.missing : 0;
  return `${esc(ago(sc.lastAt))} — ${esc(missing)} missing`;
}

// ---------- top bar & adopt ----------
function renderTop(s) {
  const h = s.host || {}, lf = s.leadfinder || {};
  const mem = h.memTotalBytes ? `${bytes(h.memTotalBytes - h.memFreeBytes)} / ${bytes(h.memTotalBytes)}` : '—';
  const load = (h.loadavg || []).map((x) => Number(x).toFixed(2)).join(' ');
  const lfTxt = lf.lastReportAt
    ? `<span class="${lf.lastOk ? 'ok' : 'bad'}">LeadFinder ${lf.lastOk ? 'ok' : 'error'}</span> ${esc(ago(lf.lastReportAt))}${lf.lastError ? ' — <span class="bad">' + esc(lf.lastError) + '</span>' : ''}`
    : '<span class="warnc">LeadFinder: no report yet</span>';
  const chips = (s.alerts || []).map((a) => `<span class="chip" title="${esc(a.body || '')} · since ${esc(ago(a.since))}">${esc(a.title)}</span>`).join('');
  const back = location.hash.length > 1 ? '<a href="#">← all phones</a>' : '';
  return `<span class="host"><b>${esc(h.hostname || 'hub')}</b> <span class="muted">${esc(h.macos || '')}</span></span>
    <span>up ${esc(h.uptimeSec != null ? dur(h.uptimeSec) : '—')}</span><span>load ${esc(load || '—')}</span>
    <span>mem ${esc(mem)}</span><span>disk free ${esc(bytes(h.diskFreeBytes))}</span>
    <span>${lfTxt}</span>${back}<span class="sep"></span><span>${chips}</span>`;
}

function renderAdopt(list) {
  const box = $('#adopt');
  const key = (list || []).map((d) => d.udid).join(',');
  if (box.dataset.key === key) return; // don't wipe a half-filled form
  box.dataset.key = key;
  if (!list || !list.length) { box.innerHTML = ''; return; }
  box.innerHTML = '<b class="warnc">Unknown iPhone on USB</b>' + list.map((d) => `
    <form data-udid="${esc(d.udid)}">
      <span>${esc(d.name || '?')} <span class="muted">${esc(d.productType || '')} iOS ${esc(d.iosVersion || '?')} · ${esc(d.udid)}</span></span>
      <input name="id" placeholder="id (e.g. pdx02)" required pattern="[a-z0-9-]+">
      <input name="label" placeholder="label" value="${esc(d.name || '')}">
      <select name="signing"><option>free-apple-id</option><option>trollstore</option><option>none</option></select>
      <input name="bundleId" value="com.lfphone.wda.xctrunner" size="26">
      <button>Adopt</button>
    </form>`).join('');
}
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('#adopt form');
  if (!f) return;
  e.preventDefault();
  const fd = new FormData(f);
  const body = { udid: f.dataset.udid };
  fd.forEach((v, k) => { body[k] = String(v).trim(); });
  try {
    const j = await postJson('/api/adopt', body);
    if (j.ok === false || j.error) toast('Adopt failed — ' + (j.error || '?'), 'err');
    else { toast('Adopted ' + body.id, 'ok'); $('#adopt').dataset.key = ''; schedulePoll(300); }
  } catch (err) { toast('Adopt failed — ' + err.message, 'err'); }
});

// ---------- main render ----------
function render() {
  if (!state) return;
  setHtml($('#top'), renderTop(state));
  renderAdopt(state.unknownUsb);
  const main = $('#cols');
  const phones = state.phones || [];
  if (phones.length && lastHtml.has(main)) { main.innerHTML = ''; lastHtml.delete(main); }
  const ids = new Set(phones.map((p) => p.id));
  for (const [id, c] of cols) if (!ids.has(id)) { c.stopStream(); c.el.remove(); cols.delete(id); }
  const solo = location.hash.slice(1);
  const soloValid = solo && ids.has(solo);
  phones.forEach((p, i) => {
    let c = cols.get(p.id);
    if (!c) { c = new Column(p.id); cols.set(p.id, c); }
    if (main.children[i] !== c.el) main.insertBefore(c.el, main.children[i] || null);
    c.el.classList.toggle('hidden', !!soloValid && p.id !== solo);
    c.update(p);
  });
  const n = soloValid ? 1 : Math.max(1, phones.length);
  main.style.gridTemplateColumns = `repeat(${n}, minmax(0, 1fr))`;
  if (!phones.length) setHtml(main, '<div class="muted" style="padding:20px">No phones configured.</div>');
}

let pollTimer = null, inFlight = false;
function schedulePoll(ms) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, ms); }
async function poll() {
  if (inFlight) return;
  inFlight = true;
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    state = await r.json();
    render();
  } catch (e) {
    setHtml($('#top'), `<span class="bad">Hub unreachable — ${esc(e.message)}</span>`);
  } finally {
    inFlight = false;
    schedulePoll(POLL_MS);
  }
}
window.addEventListener('hashchange', render);
poll();
