// LF Transit — the phone hub's wall display (bridge/hub/web/).
//
// Polls /api/state every 3 s and patches the DOM in place. Each phone is a
// "gate": its live screen (MJPEG, created once and never re-created), Home and
// Wake keys, and its line's numbers from LeadFinder (phone.stats / .queue,
// see bridge/hub/SPEC.md). The right side is a pair of flight-information
// boards: ARRIVALS (agents' replies) and DEPARTURES (the next cold texts).
// Names are first name + last initial only: this hangs on an office wall.
//
// Cheap by design for a 2010 iMac: no canvas, no per-frame JS. The clock and
// countdowns tick once a second; split-flap tiles only animate when a
// character actually changes.

const POLL_MS = 3000;
const STALE_MS = 3 * 60 * 1000;
const ANNOUNCE_MS = 14000;
const ANNOUNCE_MAX_AGE_MS = 20 * 60 * 1000;
const FRESH_MS = 10 * 60 * 1000;
const ARRIVAL_ROWS = 5;
const DEPARTURE_ROWS = 7;

const $ = (sel, root) => (root || document).querySelector(sel);

let state = null;
let skewMs = 0; // hub clock − browser clock
let hubDown = null;
const gates = new Map(); // phoneId -> Gate
const lastHtml = new WeakMap();

// Airport-style codes per market; anything else gets its first three letters.
const IATA = { sacramento: 'SMF', portland: 'PDX', inland_empire: 'ONT', bend: 'RDM', eugene: 'EUG', salem: 'SLE', medford: 'MFR', seattle: 'SEA' };

// ---------- helpers ----------
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function setHtml(el, html) {
  if (lastHtml.get(el) === html) return false;
  lastHtml.set(el, html);
  el.innerHTML = html;
  return true;
}
function now() { return Date.now() + skewMs; }
function ms(iso) { const t = iso ? Date.parse(iso) : NaN; return isNaN(t) ? null : t; }
function dur(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return sec + 'S';
  if (sec < 3600) return Math.round(sec / 60) + 'M';
  if (sec < 86400) { const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return h + 'H' + (m ? ' ' + m + 'M' : ''); }
  const d = Math.floor(sec / 86400), h = Math.round((sec % 86400) / 3600); return d + 'D' + (h ? ' ' + h + 'H' : '');
}
function ago(iso) { const t = ms(iso); return t == null ? '—' : dur((now() - t) / 1000) + ' AGO'; }
function hm(t, small) {
  const d = new Date(t);
  let h = d.getHours(); const m = d.getMinutes();
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  const s = h + ':' + String(m).padStart(2, '0');
  return small ? `${s}<small>${ap}</small>` : `${s} ${ap}`;
}
function sameDay(a, b) { const x = new Date(a), y = new Date(b); return x.toDateString() === y.toDateString(); }
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DOW = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
/** Board time: "2:41PM" today, "FRI 2:41PM" this week, "DEC 12" older. */
function boardTime(t, small) {
  if (t == null) return '';
  const n = now();
  if (sameDay(t, n)) return hm(t, small);
  if (Math.abs(n - t) < 6 * 86400e3) return DOW[new Date(t).getDay()] + ' ' + hm(t, small);
  const d = new Date(t); return MON[d.getMonth()] + ' ' + d.getDate();
}
function clockLeft(t) {
  const s = Math.max(0, Math.round((t - now()) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(x).padStart(2, '0');
}
/** "Jane Marie Doe" → "Jane D." (same rule as LeadFinder's lineStats shortName). */
function shortName(full) {
  const words = String(full || '').replace(/\(.*?\)/g, ' ').split(/\s+/)
    .map((w) => w.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ'’-]/g, '')).filter(Boolean);
  if (!words.length) return null;
  const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);
  if (words.length === 1) return cap(words[0]);
  return cap(words[0]) + ' ' + words[words.length - 1].charAt(0).toUpperCase() + '.';
}
function pct(r) { return r && r.rate != null ? Math.round(r.rate * 100) : null; }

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

// ---------- split-flap ----------
// Each character is a tile; a tile flips only when its character changes,
// staggered left to right like a real Solari board.
function flap(el, text, cls) {
  text = String(text);
  const k = 'flap ' + (cls || '');
  if (el._t === text && el.className === k) return;
  el.className = k;
  if (el.children.length !== text.length) {
    el.innerHTML = Array.from(text).map(() => '<span class="fl"></span>').join('');
  }
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const tile = el.children[i], c = text[i];
    if (tile.textContent === c) continue;
    tile.textContent = c;
    tile.classList.toggle('sp', c === ' ');
    tile.classList.remove('flip');
    void tile.offsetWidth; // restart the animation
    tile.style.animationDelay = (n++ * 70) + 'ms';
    tile.classList.add('flip');
  }
  el._t = text;
}
const pad = (v, n) => String(v == null ? '-' : v).padStart(n || 2, ' ');

// ---------- WebDriverAgent client (through the hub's /p/:id/wda proxy) ----------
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

// ---------- line status (the gate's pill) ----------
function lineCode(p) {
  const a = p.assignment;
  const m = a && a.linePhone ? String(a.linePhone).replace(/\D/g, '').match(/^1?(\d{3})/) : null;
  if (m) return m[1];
  return (p.line || p.id || '---').toUpperCase().slice(0, 3);
}
function marketCode(p) {
  const k = p.assignment && p.assignment.marketKey;
  return k ? (IATA[k] || k.replace(/[^a-z]/gi, '').slice(0, 3).toUpperCase()) : '---';
}
function marketName(p) {
  const a = p.assignment;
  return a ? (a.marketLabel || a.marketKey || 'UNASSIGNED') : 'NO LINE';
}
function phoneAlerts(p) { return ((state && state.alerts) || []).filter((a) => a.phoneId === p.id); }
function nextAt(p) {
  const s = p.stats, q = p.queue;
  if (s && s.due) return ms(s.due.nextAt);
  return q ? ms(q.nextSendAt) : null;
}

/**
 * { word, cls, note, remark, rcls } — `word` for the gate pill, `remark` for
 * the departures board (airport wording), `note` for the strip under the
 * header when something needs explaining.
 */
function lineStatus(p) {
  const a = p.assignment, s = p.stats, m = p.map, bt = p.bluetooth;
  if (!a) return { word: 'NO LINE', cls: 'dim', note: null, remark: '—', rcls: 'x-dim' };
  const bridgeDown = m && m.bridgeLoaded !== false && m.bridgeRunning === false;
  if (bridgeDown) return { word: 'ERROR', cls: 'bad', note: 'MAP BRIDGE NOT RUNNING', remark: 'HOLD', rcls: 'x-red' };
  const btOff = (bt && bt.connected === false) || (m && m.connected === false)
    || (!bt && !m && s && s.status && s.status.bluetoothConnected === false);
  if (btOff) return { word: 'OFF BLUETOOTH', cls: 'bad', note: 'PHONE IS OFF BLUETOOTH — TEXTS CAN’T GO OUT', remark: 'HOLD', rcls: 'x-red' };
  const reason = s && s.due ? s.due.reason : null;
  if (a.pausedReason || reason === 'paused') return { word: 'PAUSED', cls: 'hold', note: a.pausedReason || 'PAUSED', remark: 'DELAYED', rcls: 'x-am' };
  if (a.autoSend === false || reason === 'off') return { word: 'PAUSED', cls: 'hold', note: 'AUTO-SEND IS OFF', remark: 'DELAYED', rcls: 'x-am' };
  const recentErr = phoneAlerts(p).length > 0
    || (s && s.lastFailure && now() - ms(s.lastFailure.at) < 2 * 3600e3)
    || (s && (s.errors || []).some((e) => e.severity === 'error' && now() - ms(e.at) < 3600e3));
  if (recentErr) return { word: 'ERROR', cls: 'bad', note: null, remark: 'CHECK', rcls: 'x-red' };
  if (!s) return { word: 'NO DATA', cls: 'dim', note: null, remark: 'SCHEDULED', rcls: 'x-dim' };
  const t = nextAt(p);
  if (reason === 'cap_reached') return { word: 'COMPLETE', cls: 'done', note: null, remark: t && !sameDay(t, now() + 86400e3) ? 'NEXT ' + DOW[new Date(t).getDay()] : 'TOMORROW', rcls: 'x-cy' };
  if (reason === 'outside_window') return { word: 'STANDBY', cls: 'wait', note: null, remark: 'SCHEDULED', rcls: 'x-cy' };
  if (reason === 'due' || (t != null && t - now() < 120e3)) return { word: 'BOARDING', cls: 'board', note: null, remark: 'BOARDING', rcls: 'x-go x-blink' };
  return { word: 'SENDING', cls: 'go', note: null, remark: 'ON TIME', rcls: 'x-go' };
}

// ---------- gate (one phone) ----------
class Gate {
  constructor(id) {
    this.id = id;
    this.wda = new Wda(id);
    this.ready = false;
    this.backoff = 0;
    this.retryTimer = null;
    this.el = document.createElement('section');
    this.el.className = 'gate';
    this.el.innerHTML = `
      <div class="g-hd"><div class="g-code"></div><div class="g-mk"></div>
        <div class="g-sub"><span class="g-meta"></span><span class="pill"></span></div></div>
      <div class="g-reason hidden"></div>
      <div class="g-body">
        <div class="g-phone">
          <div class="frame"><img alt="" draggable="false"><div class="ovl"></div></div>
          <div class="keys"><button data-k="home"><span class="k">&#x2302;&#xFE0E;</span>HOME</button><button data-k="wake"><span class="k">&#x25C9;&#xFE0E;</span>WAKE</button></div>
        </div>
        <div class="g-stats">
          <div class="st s-sent"><div class="sl">SENT TODAY<i></i></div><div class="sv"><span class="flap"></span><span class="su"></span></div><div class="segs"></div></div>
          <div class="st s-rep"><div class="sl">REPLIES TODAY<i></i></div><div class="sv"><span class="flap"></span></div><div class="sx"></div></div>
          <div class="st s-rate"><div class="sl">REPLY RATE<i>7 DAYS</i></div><div class="sv"><span class="flap"></span><span class="su">%</span></div><div class="sx"></div></div>
          <div class="st s-book"><div class="sl">BOOKED<i>30 DAYS</i></div><div class="sv"><span class="flap"></span></div><div class="sx"></div></div>
          <div class="st next"><div class="sl">NEXT TEXT<i></i></div><div class="sv"></div><div class="sx"></div></div>
        </div>
      </div>
      <div class="g-sys"></div>
      <div class="g-adv"></div>`;
    const q = (s) => $(s, this.el);
    this.code = q('.g-code'); this.mk = q('.g-mk'); this.meta = q('.g-meta'); this.pill = q('.pill');
    this.reason = q('.g-reason'); this.body = q('.g-body'); this.frame = q('.frame'); this.img = q('img'); this.ovl = q('.ovl');
    this.sent = q('.s-sent'); this.rep = q('.s-rep'); this.rate = q('.s-rate'); this.book = q('.s-book'); this.next = q('.next');
    this.sys = q('.g-sys'); this.adv = q('.g-adv');
    this.img.addEventListener('error', () => this.onImgError());
    this.img.addEventListener('load', () => { this.backoff = 0; this.fit(); });
    this.bindPointer();
    this.el.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-k]');
      if (b) this.key(b.dataset.k, b);
    });
  }

  label() { return (this.phone && this.phone.label) || this.id; }

  // --- stream ---
  startStream() { clearTimeout(this.retryTimer); this.img.src = `/p/${encodeURIComponent(this.id)}/stream?t=${Date.now()}`; }
  stopStream() { clearTimeout(this.retryTimer); this.img.removeAttribute('src'); }
  onImgError() {
    if (!this.ready) return;
    this.backoff = Math.min(this.backoff ? this.backoff * 2 : 1000, 30000);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { if (this.ready) this.startStream(); }, this.backoff);
  }

  /** Size the screen frame to the phone's aspect ratio, leaving room for the stats column. */
  fit() {
    const p = this.phone || {};
    let ar = this.img.naturalWidth && this.img.naturalHeight ? this.img.naturalWidth / this.img.naturalHeight : 0;
    if (!ar) {
      const pt = (p.usb && p.usb.productType) || '';
      ar = /^iPhone(12,8|14,6|8,4|9,|10,[1245])/.test(pt) ? 750 / 1334 : 1170 / 2532;
    }
    const col = this.frame.parentNode, keys = col.lastElementChild;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const availH = col.clientHeight - keys.offsetHeight - 0.8 * rem;
    if (availH <= 0) return;
    const maxW = this.body.clientWidth - 2.2 * rem - 1.1 * rem - 13 * rem; // padding + gap + stats column
    const w = Math.max(8 * rem, Math.min(Math.round(availH * ar), maxW));
    const h = Math.min(availH, Math.round(w / ar));
    const key = w + 'x' + h;
    if (this.fitKey !== key) { this.fitKey = key; this.frame.style.width = w + 'px'; this.frame.style.height = h + 'px'; }
  }

  // --- input ---
  async act(fn, label) {
    try { await fn(); } catch (e) { toast(`${this.label()}: ${label} failed — ${e.message}`, 'err'); }
  }
  key(k, btn) {
    const w = this.wda;
    btn.disabled = true;
    const done = () => { setTimeout(() => { btn.disabled = false; }, 600); };
    if (k === 'home') this.act(() => w.req('POST', '/wda/homescreen'), 'home').then(done);
    else if (k === 'wake') {
      // WDA's /wda/unlock wakes the screen and swipes past the lock screen
      // (no passcode on these phones). Sessionless first; older WDA builds
      // only route it inside a session.
      this.act(async () => {
        try { await w.req('POST', '/wda/unlock'); } catch (e) { await w.cmd('/wda/unlock'); }
      }, 'wake').then(done);
    }
  }
  toPoint(clientX, clientY) {
    const r = this.img.getBoundingClientRect();
    const sz = this.wda.size;
    if (!sz || !r.width || !r.height) return null;
    const x = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    const y = Math.max(0, Math.min(1, (clientY - r.top) / r.height));
    return { x: Math.round(x * sz.width), y: Math.round(y * sz.height) };
  }
  // Tap / hold / drag on the live screen still works; it just has no buttons.
  bindPointer() {
    let down = null;
    this.img.addEventListener('pointerdown', (e) => {
      if (!this.ready) return;
      e.preventDefault();
      try { this.img.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      down = { x: e.clientX, y: e.clientY, t: Date.now() };
      this.wda.ensure().catch(() => {});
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
        if (moved > 10) await this.wda.cmd('/wda/dragfromtoforduration', { fromX: a.x, fromY: a.y, toX: b.x, toY: b.y, duration: 0.2 });
        else if (held > 0.5) await this.wda.cmd('/wda/touchAndHold', { x: a.x, y: a.y, duration: Math.min(held, 5) });
        else await this.wda.cmd('/wda/tap', { x: a.x, y: a.y });
      }, 'touch');
    });
    this.img.addEventListener('pointercancel', () => { down = null; });
    this.img.addEventListener('dragstart', (e) => e.preventDefault());
  }

  // --- render ---
  update(p, index) {
    this.phone = p;
    const w = p.wda || {};
    const ready = w.state === 'ready';
    if (ready !== this.ready) {
      this.ready = ready;
      if (ready) { this.backoff = 0; this.wda.reset(); this.startStream(); } else this.stopStream();
    }
    this.ovl.classList.toggle('hidden', ready);
    if (!ready) {
      const st = w.state || 'unknown';
      const word = { unplugged: 'UNPLUGGED', paused: 'MAINTENANCE', starting: 'STARTING', down: 'SCREEN DOWN', resigning: 'RE-SIGNING', disabled: 'NO CONTROL' }[st] || st.toUpperCase();
      setHtml(this.ovl, `<div class="o1 ${st === 'down' || st === 'unplugged' ? 'bad' : ''}">${esc(word)}</div>
        <div class="o2">WDA ${esc(st.toUpperCase())} · ${esc(ago(w.since))}</div>
        ${w.lastError && st !== 'paused' ? `<div class="o3">${esc(w.lastError)}</div>` : ''}`);
    }
    this.fit();

    const a = p.assignment, s = p.stats, q = p.queue;
    const ls = lineStatus(p);
    this.status = ls;
    setHtml(this.code, `<small>LF</small>${esc(lineCode(p))}`);
    setHtml(this.mk, esc(marketName(p).toUpperCase()));
    setHtml(this.meta, `GATE ${String.fromCharCode(65 + index)} · ${esc(marketCode(p))}`);
    const pillCls = 'pill ' + ls.cls + (ls.word.length > 9 ? ' long' : '');
    if (this.pill.textContent !== ls.word || this.pill.className !== pillCls) {
      this.pill.className = pillCls; this.pill.textContent = ls.word;
    }
    this.reason.classList.toggle('hidden', !ls.note);
    this.reason.classList.toggle('bad', ls.cls === 'bad');
    if (ls.note) setHtml(this.reason, '&#x25B6;&#xFE0E; ' + esc(String(ls.note).toUpperCase()));

    const stale = !!(s && now() - ms(s.at) > STALE_MS);
    this.el.classList.toggle('stale', stale);

    // SENT TODAY n / cap, with a segmented bar of the day's cap.
    const sentToday = s ? s.sentToday : q ? q.sentToday : null;
    const cap = s ? s.cap : q ? q.cap : null;
    flap($('.flap', this.sent), pad(sentToday), sentToday != null && cap && sentToday >= cap ? 'cyan' : '');
    setHtml($('.su', this.sent), cap != null ? '/' + esc(cap) : '');
    setHtml($('.sl i', this.sent), s ? esc(s.sent7d) + ' · 7D' : '');
    const nSeg = Math.min(Math.max(cap || 0, 1), 40);
    const on = cap ? Math.round(Math.min(1, (sentToday || 0) / cap) * nSeg) : 0;
    let segs = '';
    for (let i = 0; i < nSeg; i++) segs += `<i class="${i < on ? 'on' + (i === on - 1 ? ' last' : '') : ''}"></i>`;
    setHtml($('.segs', this.sent), segs);

    flap($('.flap', this.rep), pad(s ? s.repliesToday : null), s && s.repliesToday ? 'green' : '');
    setHtml($('.sl i', this.rep), '');
    setHtml($('.sx', this.rep), s ? `<b>${esc(s.replies7d)}</b> PEOPLE · 7D` : '<span class="nodata">AWAITING DATA</span>');

    const r7 = s ? pct(s.replyRate7d) : null, r30 = s ? pct(s.replyRate30d) : null;
    flap($('.flap', this.rate), pad(r7), r7 == null ? 'dim' : 'white');
    setHtml($('.sx', this.rate), s
      ? (s.replyRate7d && s.replyRate7d.texts ? `<b>${esc(s.replyRate7d.replied)}/${esc(s.replyRate7d.texts)}</b> · 30D <b>${r30 == null ? '—' : r30 + '%'}</b>` : 'SETTLING · <12H OLD')
      : '');

    flap($('.flap', this.book), pad(s ? s.booked30d : null), s && s.booked30d ? 'green' : '');
    setHtml($('.sx', this.book), s ? `7D <b>${esc(s.booked7d)}</b> · ALL <b>${esc(s.bookedTotal)}</b>` : '');

    this.tickNext();
    this.renderSys(p);
    this.renderAdv(p);
  }

  /** NEXT DEPARTURE: a mm:ss countdown inside the hour, else the clock time. Runs every second. */
  tickNext() {
    const p = this.phone;
    if (!p) return;
    const ls = this.status || lineStatus(p);
    const t = nextAt(p);
    const sv = $('.sv', this.next), sx = $('.sx', this.next), sl = $('.sl i', this.next);
    let v, cls = '', x = '', lab = '';
    const reason = p.stats && p.stats.due ? p.stats.due.reason : null;
    if (!p.assignment) { v = '— —'; cls = 'off'; }
    else if (ls.cls === 'bad' && ls.word !== 'ERROR') { v = 'ON HOLD'; cls = 'off word'; x = 'WAITING FOR PHONE'; }
    else if (ls.word === 'PAUSED') { v = 'DELAYED'; cls = 'off word'; x = 'AUTO-SEND PAUSED'; }
    else if (reason === 'due' || (t != null && t <= now())) { v = 'NOW'; cls = 'word'; x = 'NEXT TEXT GOING OUT'; }
    else if (t != null && t - now() < 3600e3) { v = clockLeft(t); x = 'AT ' + hm(t); }
    else if (t != null) {
      v = hm(t, true); cls = 'wait';
      lab = sameDay(t, now()) ? 'TODAY' : now() + 86400e3 > t && new Date(t).getDate() === new Date(now() + 86400e3).getDate() ? 'TOMORROW' : DOW[new Date(t).getDay()];
      x = reason === 'cap_reached' ? 'DAILY CAP REACHED' : reason === 'outside_window' ? 'WINDOW OPENS' : 'SCHEDULED';
    } else { v = '— —'; cls = 'off'; x = 'NOTHING SCHEDULED'; }
    if (sv._v !== v || sv.className !== 'sv ' + cls) { sv._v = v; sv.className = 'sv ' + cls; sv.innerHTML = v; }
    if (sx.textContent !== x) sx.textContent = x;
    if (sl.textContent !== lab) sl.textContent = lab;
  }

  renderSys(p) {
    const b = p.battery, bt = p.bluetooth, m = p.map, w = p.wda || {}, sc = p.smsSync, s = p.stats;
    const cell = (label, value, cls, title) => `<div class="sys"${title ? ` title="${esc(title)}"` : ''}><div class="yl">${label}</div><div class="yv ${cls}">${value}</div></div>`;
    const out = [];
    if (b && b.level != null) {
      const cls = b.level <= 20 && !b.charging ? 'bad' : b.level <= 40 && !b.charging ? 'warn' : 'ok';
      out.push(cell('BATT', `${esc(b.level)}%${b.charging ? ' &#x26A1;&#xFE0E;' : ''}`, cls));
    } else out.push(cell('BATT', '—', 'dim'));
    const snap = m && m.snapshot;
    const sig = snap ? (snap.signal != null ? snap.signal : snap.signalBars) : null;
    if (sig != null) {
      const v = Math.max(0, Math.min(5, Math.round(sig)));
      let bars = '<span class="bars">';
      for (let i = 0; i < 5; i++) bars += `<i class="${i < v ? 'on' : ''}" style="height:${30 + i * 17}%"></i>`;
      out.push(cell('SIGNAL', bars + '</span>', v <= 1 ? 'bad' : v <= 2 ? 'warn' : 'ok', snap.carrier || ''));
    } else out.push(cell('SIGNAL', '—', 'dim'));
    const drops = s && s.status ? s.status.disconnects24h : null;
    if (bt) {
      out.push(cell('BT', `${bt.connected ? 'ON' : bt.paired ? 'OFF' : 'UNPAIRED'}${drops ? ` <small>${esc(drops)}&#x2193;</small>` : ''}`,
        bt.connected ? (drops >= 6 ? 'warn' : 'ok') : 'bad', drops != null ? drops + ' drops in 24 h' : ''));
    } else out.push(cell('BT', '—', 'dim'));
    if (m) {
      const v = m.bridgeRunning === false ? 'STOPPED' : m.connected ? 'UP' : m.connected === false ? 'DOWN' : '?';
      out.push(cell('MAP', v, m.bridgeRunning === false || m.connected === false ? 'bad' : m.connected ? 'ok' : 'dim',
        m.connectedSince ? 'up since ' + new Date(m.connectedSince).toLocaleString() : ''));
    } else out.push(cell('MAP', '—', 'dim'));
    const ws = w.state || '?';
    out.push(cell('SCREEN', ws === 'ready' ? 'LIVE' : esc(ws.toUpperCase()), ws === 'ready' ? 'ok' : ws === 'starting' || ws === 'resigning' || ws === 'paused' ? 'warn' : 'bad'));
    if (sc) {
      const missing = sc.lastResult && sc.lastResult.missing != null ? Number(sc.lastResult.missing) : 0;
      if (sc.state === 'running' || sc.state === 'queued') out.push(cell('TXT CHECK', 'RUNNING', 'warn'));
      else if (sc.lastError) out.push(cell('TXT CHECK', 'FAILED', 'bad', sc.lastError));
      else if (!sc.lastAt) out.push(cell('TXT CHECK', 'NEVER', 'dim'));
      else if (missing > 0) out.push(cell('TXT CHECK', `${esc(missing)} MISSING`, 'bad'));
      else out.push(cell('TXT CHECK', '&#x2713;&#xFE0E; OK', 'ok', 'checked ' + ago(sc.lastAt)));
    } else out.push(cell('TXT CHECK', '—', 'dim'));
    setHtml(this.sys, out.join(''));
  }

  renderAdv(p) {
    const s = p.stats, m = p.map, w = p.wda || {}, sc = p.smsSync, r = p.resign;
    const items = [];
    const add = (t, tag, cls, text) => items.push({ t: t || 0, html: `<div class="adv"><span class="tag ${cls}">${esc(tag)}</span>${t ? `<span class="at">${boardTime(t)}</span>` : ''}${esc(text)}</div>` });
    for (const al of phoneAlerts(p)) add(ms(al.since), 'ALERT', '', `${al.title}${al.body ? ' — ' + al.body : ''}`);
    if (s) {
      for (const e of s.errors || []) add(ms(e.at), e.severity === 'error' ? 'ERROR' : 'WARN', e.severity === 'error' ? '' : 'warn', `${e.title}${e.detail ? ' — ' + e.detail : ''}`);
      if (s.lastFailure) add(ms(s.lastFailure.at), 'FAILED', '', `${s.failedToday} text${s.failedToday === 1 ? '' : 's'} failed today${s.lastFailure.error ? ' — ' + s.lastFailure.error : ''}`);
    }
    if (m && m.lastError && m.connected === false) add(ms(m.lastDisconnectAt), 'MAP', '', m.lastError);
    if (w.lastError && w.state !== 'ready' && w.state !== 'paused') add(ms(w.since), 'SCREEN', 'warn', w.lastError);
    if (sc && sc.lastError) add(ms(sc.lastAt), 'TEXT CHECK', '', sc.lastError);
    else if (sc && sc.lastResult && Number(sc.lastResult.missing) > 0) add(ms(sc.lastAt), 'TEXT CHECK', '', `${sc.lastResult.missing} texts on the phone are missing from LeadFinder`);
    if (r && r.lastOk === false && r.lastError) add(ms(r.lastAt), 'RE-SIGN', '', r.lastError);
    if (r && r.profileExpiresAt && ms(r.profileExpiresAt) - now() < 48 * 3600e3) add(0, 'PROFILE', 'warn', 'signing profile expires ' + boardTime(ms(r.profileExpiresAt)));
    items.sort((x, y) => y.t - x.t);
    let html = items.slice(0, 3).map((i) => i.html).join('');
    if (!items.length) {
      const st = s && s.status;
      const since = st && st.connectedSince ? 'BT LINK UP SINCE ' + boardTime(ms(st.connectedSince)) : null;
      const drops = st && st.disconnects24h != null ? `${st.disconnects24h} DROP${st.disconnects24h === 1 ? '' : 'S'} IN 24H` : null;
      html = `<div class="adv ok"><span class="tag">ALL CLEAR</span>NO ADVISORIES · SYSTEMS NOMINAL</div>`
        + (since || drops ? `<div class="adv"><span class="at">${[since, drops].filter(Boolean).join(' · ')}</span></div>` : '')
        + (p.wifiIp || (p.usb && p.usb.iosVersion) ? `<div class="adv"><span class="at">${esc([(p.label || p.id).toUpperCase(), p.usb && p.usb.iosVersion ? 'IOS ' + p.usb.iosVersion : null, p.wifiIp ? 'WI-FI ' + p.wifiIp : null, p.signing ? p.signing.toUpperCase() : null].filter(Boolean).join(' · '))}</span></div>` : '');
    }
    setHtml(this.adv, html);
  }
}

// ---------- network totals ----------
function renderTotals(phones) {
  const box = $('#totals');
  if (!box._built) {
    box._built = true;
    box.innerHTML = [
      ['sent', 'TEXTS SENT TODAY'], ['rep', 'REPLIES TODAY'], ['rate', 'REPLY RATE'], ['people', 'REPLIES'],
      ['book', 'BOOKED'], ['lines', 'LINES ON TIME'],
    ].map(([k, l]) => `<div class="tot" data-k="${k}"><div class="tl">${l}<i></i></div><div class="tv"><span class="flap"></span><span class="tu"></span></div></div>`).join('');
  }
  const lines = phones.filter((p) => p.assignment);
  const withStats = lines.filter((p) => p.stats);
  const sum = (f) => withStats.reduce((n, p) => n + (Number(f(p.stats)) || 0), 0);
  const sent = sum((s) => s.sentToday), cap = sum((s) => s.cap);
  const texts7 = sum((s) => s.replyRate7d && s.replyRate7d.texts), replied7 = sum((s) => s.replyRate7d && s.replyRate7d.replied);
  const okWords = { SENDING: 1, BOARDING: 1, STANDBY: 1, COMPLETE: 1 };
  const onTime = lines.filter((p) => okWords[lineStatus(p).word]).length;
  const set = (k, text, cls, unit, sub, tone) => {
    const el = box.querySelector(`[data-k="${k}"]`);
    flap($('.flap', el), text, cls);
    setHtml($('.tu', el), unit || '');
    setHtml($('.tl i', el), sub || '');
    el.className = 'tot ' + (tone || '');
  };
  const has = withStats.length > 0;
  set('sent', pad(has ? sent : null, 3), '', has ? '/' + cap : '', 'ALL LINES', 'warn');
  set('rep', pad(has ? sum((s) => s.repliesToday) : null, 2), has && sum((s) => s.repliesToday) ? 'green' : '', '', 'PEOPLE', 'go');
  set('rate', pad(has && texts7 ? Math.round((replied7 / texts7) * 100) : null, 2), 'white', '%', '7 DAYS', '');
  set('people', pad(has ? sum((s) => s.replies7d) : null, 3), '', '', '7 DAYS', '');
  set('book', pad(has ? sum((s) => s.booked30d) : null, 2), has && sum((s) => s.booked30d) ? 'green' : '', '', '30 DAYS', 'go');
  set('lines', String(onTime) + '/' + String(lines.length), onTime === lines.length ? 'green' : 'red', '', '', onTime === lines.length ? 'go' : 'bad');
}

// ---------- boards ----------
let prevArrKeys = new Set(), prevDepKeys = new Set();
function replyKey(p, r) { return p.id + '|' + r.at + '|' + (r.who || '') + '|' + (r.preview || '').slice(0, 20); }
const INTENT = {
  yes: ['INTERESTED', 'x-go'], email: ['EMAIL', 'x-cy'], decline: ['DECLINED', 'x-red'], complex: ['REPLIED', 'x-am'],
};

function allReplies(phones) {
  const out = [];
  for (const p of phones) {
    const s = p.stats;
    if (!s || !Array.isArray(s.recentReplies)) continue;
    for (const r of s.recentReplies) out.push({ p, r, t: ms(r.at) || 0, key: replyKey(p, r) });
  }
  return out.sort((a, b) => b.t - a.t);
}

function renderArrivals(phones) {
  const list = allReplies(phones).slice(0, ARRIVAL_ROWS);
  const keys = new Set(list.map((x) => x.key));
  const rows = list.map((x) => {
    const st = INTENT[x.r.intent] || ['ARRIVED', 'x-am'];
    const fresh = now() - x.t < FRESH_MS;
    const cls = ['fr', fresh ? 'fresh' : '', prevArrKeys.size && !prevArrKeys.has(x.key) ? 'in' : ''].join(' ');
    return `<div class="${cls}"><span class="c-t">${boardTime(x.t, true)}</span><span class="c-f">LF${esc(lineCode(x.p))}</span>`
      + `<span class="c-w">${esc(x.r.who || 'UNKNOWN')} <em class="x-dim">· ${esc(marketCode(x.p))}</em></span><span class="c-s ${st[1]}">${st[0]}</span>`
      + `<span class="c-m">${x.r.preview ? '“' + esc(x.r.preview) + '”' : '<span class="x-dim">—</span>'}</span></div>`;
  });
  while (rows.length < ARRIVAL_ROWS) rows.push('<div class="fr empty"><span class="c-t"></span><span class="c-f"></span><span class="c-w"></span><span class="c-s"></span><span class="c-m"></span></div>');
  setHtml($('#arr-rows'), rows.join(''));
  prevArrKeys = keys.size ? keys : prevArrKeys;
  const today = phones.reduce((n, p) => n + ((p.stats && p.stats.repliesToday) || 0), 0);
  setHtml($('#arr-x'), phones.some((p) => p.stats) ? `${today} TODAY` : '');
}

function renderDepartures(phones) {
  const lines = phones
    .filter((p) => p.assignment && p.queue)
    .map((p) => ({ p, ls: lineStatus(p), t: nextAt(p), pending: p.queue.pending || [], upcoming: p.queue.upcoming || [] }))
    .sort((a, b) => (a.t == null ? Infinity : a.t) - (b.t == null ? Infinity : b.t));
  const rows = [];
  // Texts already in the outbox go first (manual texts jump the queue).
  for (const L of lines) {
    for (const it of L.pending.slice().reverse()) {
      rows.push({ L, it, time: it.status === 'sending' ? 'NOW' : 'NEXT', remark: it.status === 'sending' ? ['SENDING', 'x-go x-blink'] : [it.kind === 'manual' ? 'PRIORITY' : 'QUEUED', 'x-cy'] });
    }
  }
  // Then the cold queues, interleaved line by line like a shared board.
  const depth = Math.max(0, ...lines.map((L) => L.upcoming.length));
  for (let i = 0; i < depth && rows.length < DEPARTURE_ROWS * 2; i++) {
    for (const L of lines) {
      const it = L.upcoming[i];
      if (!it) continue;
      const first = i === 0 && !L.pending.length;
      const time = first && L.t != null && ['go', 'board', 'wait', 'done'].includes(L.ls.cls) ? hm(L.t, true) : '';
      const remark = first ? [L.ls.remark, L.ls.rcls] : L.ls.cls === 'bad' || L.ls.cls === 'hold' ? [L.ls.remark, L.ls.rcls] : ['SCHEDULED', 'x-dim'];
      rows.push({ L, it, time, remark });
    }
  }
  const shown = rows.slice(0, DEPARTURE_ROWS);
  const keys = new Set(shown.map((x) => x.L.p.id + '|' + x.it.id));
  const html = shown.map((x) => {
    const key = x.L.p.id + '|' + x.it.id;
    const dest = x.it.city || (x.it.kind === 'manual' ? 'DIRECT' : x.it.kind === 'auto_cold' ? 'COLD TEXT' : '—');
    const cls = 'fr' + (prevDepKeys.size && !prevDepKeys.has(key) ? ' in' : '');
    return `<div class="${cls}"><span class="c-t">${x.time}</span><span class="c-f">LF${esc(lineCode(x.L.p))}</span>`
      + `<span class="c-d">${esc(String(dest).toUpperCase())}</span><span class="c-a">${esc(shortName(x.it.name) || 'UNKNOWN')}</span>`
      + `<span class="c-g">${String.fromCharCode(65 + phones.indexOf(x.L.p))}</span><span class="c-r ${x.remark[1]}">${esc(x.remark[0])}</span></div>`;
  });
  while (html.length < DEPARTURE_ROWS) html.push('<div class="fr empty"><span></span><span></span><span></span><span></span><span></span><span></span></div>');
  setHtml($('#dep-rows'), html.join(''));
  prevDepKeys = keys.size ? keys : prevDepKeys;
  const queued = lines.reduce((n, L) => n + L.upcoming.length + L.pending.length, 0);
  setHtml($('#dep-x'), lines.length ? `${queued}${queued >= 10 ? '+' : ''} QUEUED` : '');
}

// ---------- arrival announcements ----------
const seen = new Set();
const seededPhones = new Set();
const annQueue = [];
let annBusy = false;
function detectArrivals(phones) {
  for (const p of phones) {
    const s = p.stats;
    if (!s || !Array.isArray(s.recentReplies)) continue;
    const first = !seededPhones.has(p.id);
    seededPhones.add(p.id);
    for (const r of s.recentReplies.slice().reverse()) {
      const k = replyKey(p, r);
      if (seen.has(k)) continue;
      seen.add(k);
      if (!first && now() - (ms(r.at) || 0) < ANNOUNCE_MAX_AGE_MS) annQueue.push({ p, r });
    }
  }
  if (!annBusy) nextAnnouncement();
}
function nextAnnouncement() {
  const box = $('#announce');
  const item = annQueue.shift();
  if (!item) { annBusy = false; return; }
  annBusy = true;
  const { p, r } = item;
  box.className = '';
  box.innerHTML = `<div class="an-l"><div class="an-k">NOW ARRIVING</div><div class="an-code">LF${esc(lineCode(p))}</div>
      <div class="an-mk">${esc(marketName(p).toUpperCase())} · ${esc(marketCode(p))}</div></div>
    <div class="an-r"><div class="an-who">${esc((r.who || 'UNKNOWN SENDER').toUpperCase())}</div>
      <div class="an-msg">${r.preview ? '“' + esc(r.preview) + '”' : 'sent a reply'}</div>
      <div class="an-meta">REPLY RECEIVED ${esc(hm(ms(r.at) || now()))} · PLEASE PROCEED TO THE INBOX</div></div>`;
  setTimeout(() => {
    box.className = 'out';
    setTimeout(() => { box.className = 'hidden'; nextAnnouncement(); }, 520);
  }, ANNOUNCE_MS);
}

// ---------- ticker ----------
let tickerPending = null;
function tickerItems(s, phones) {
  const items = [];
  const it = (text, cls) => items.push(`<span class="ti ${cls || ''}">${esc(text)}</span>`);
  it('WELCOME TO LEADFINDER TRANSIT · ' + phones.filter((p) => p.assignment).length + ' LINES IN SERVICE', 'cy');
  for (const p of phones) {
    if (!p.assignment) continue;
    const st = p.stats, ls = lineStatus(p), t = nextAt(p);
    let line = `LF${lineCode(p)} ${marketName(p).toUpperCase()} · ${ls.word}`;
    if (st) line += ` · ${st.sentToday} OF ${st.cap} SENT · ${st.repliesToday} ${st.repliesToday === 1 ? 'REPLY' : 'REPLIES'} TODAY`;
    if (t != null && t > now()) line += ' · NEXT ' + boardTime(t);
    it(line, ls.cls === 'bad' ? 'bad' : ls.cls === 'hold' ? '' : 'go');
  }
  for (const x of allReplies(phones).filter((x) => now() - x.t < 6 * 3600e3).slice(0, 6)) {
    it(`ARRIVED ${hm(x.t)} · LF${lineCode(x.p)} · ${(x.r.who || 'UNKNOWN').toUpperCase()}`, '');
  }
  for (const a of s.alerts || []) it('ADVISORY · ' + String(a.title).toUpperCase() + (a.body ? ' · ' + String(a.body).toUpperCase().slice(0, 90) : ''), 'bad');
  for (const p of phones) {
    for (const e of (p.stats && p.stats.errors) || []) it(`LF${lineCode(p)} · ${String(e.title).toUpperCase()} · ${hm(ms(e.at))}`, e.severity === 'error' ? 'bad' : '');
    const sc = p.smsSync;
    if (sc && sc.lastAt) {
      const missing = sc.lastResult && sc.lastResult.missing != null ? Number(sc.lastResult.missing) : 0;
      it(`TEXT CHECK LF${lineCode(p)} ${boardTime(ms(sc.lastAt))} · ${sc.lastError ? 'FAILED' : missing ? missing + ' TEXTS MISSING' : 'ALL TEXTS ACCOUNTED FOR'}`, sc.lastError || missing ? 'bad' : 'dim');
    }
  }
  const h = s.host || {}, lf = s.leadfinder || {};
  it(`HUB ${String(h.hostname || 'HUB').toUpperCase()} · UP ${h.uptimeSec != null ? dur(h.uptimeSec) : '—'} · LOAD ${(h.loadavg || [])[0] != null ? Number(h.loadavg[0]).toFixed(2) : '—'} · LEADFINDER ${lf.lastOk ? 'LINK OK' : 'LINK DOWN'}`, lf.lastOk ? 'dim' : 'bad');
  const resign = phones.map((p) => p.resign && ms(p.resign.nextAt)).filter(Boolean).sort((a, b) => a - b)[0];
  it('PLEASE KEEP ALL IPHONES PLUGGED IN AND ON BLUETOOTH AT ALL TIMES', 'dim');
  if (resign) it('UNATTENDED IPHONES WILL BE RE-SIGNED AT ' + hm(resign), 'dim');
  it('REPLIES ARE TREATED IN THE ORDER THEY ARRIVE · THANK YOU FOR TEXTING WITH LEADFINDER', 'dim');
  return items.join('');
}
function renderTicker(s, phones) {
  const html = tickerItems(s, phones);
  const strip = $('#tk');
  if (!strip._started) { strip._started = true; applyTicker(html); return; }
  tickerPending = html; // swapped in at the end of the current lap, no jump
}
function applyTicker(html) {
  const strip = $('#tk');
  if (strip._html === html) return;
  strip._html = html;
  strip.innerHTML = html + html; // two copies: translateX(-50%) loops seamlessly
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const lap = strip.scrollWidth / 2;
  strip.style.animationDuration = Math.max(30, lap / (7 * rem)) + 's';
}
$('#tk').addEventListener('animationiteration', () => { if (tickerPending) { applyTicker(tickerPending); tickerPending = null; } });

// ---------- header ----------
function renderHeader(s) {
  const h = s.host || {}, lf = s.leadfinder || {};
  const link = lf.lastReportAt
    ? `<span class="${lf.lastOk ? 'ok' : 'bad'}">● LEADFINDER ${lf.lastOk ? 'LINK' : 'DOWN'}</span> ${esc(ago(lf.lastReportAt))}`
    : '<span class="bad">● LEADFINDER: NO REPORT YET</span>';
  setHtml($('#hostline'), `HUB ${esc(String(h.hostname || 'hub').replace(/\.local$/, '').toUpperCase())} · UP ${esc(h.uptimeSec != null ? dur(h.uptimeSec) : '—')} · ${link}`);
}
function tickClock() {
  const d = new Date(now());
  let hh = d.getHours();
  const ap = hh >= 12 ? 'PM' : 'AM';
  hh = hh % 12 || 12;
  const hmTxt = hh + ':' + String(d.getMinutes()).padStart(2, '0');
  const el = $('#clk-hm');
  if (el.textContent !== hmTxt) el.textContent = hmTxt;
  $('#clk-s').textContent = String(d.getSeconds()).padStart(2, '0');
  if ($('#clk-ap').textContent !== ap) $('#clk-ap').textContent = ap;
  const date = `${DOW[d.getDay()]} ${String(d.getDate()).padStart(2, '0')} ${MON[d.getMonth()]} ${d.getFullYear()}`;
  if ($('#clk-date').textContent !== date) $('#clk-date').textContent = date;
}

// ---------- unknown phone on USB (small banner, only when one is plugged in) ----------
function renderAdopt(list) {
  const box = $('#adopt');
  const key = (list || []).map((d) => d.udid).join(',');
  if (box.dataset.key === key) return; // don't wipe a half-filled form
  box.dataset.key = key;
  if (!list || !list.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<details><summary>&#x26A0;&#xFE0E; UNKNOWN IPHONE ON USB (${list.length}) — ADOPT</summary>` + list.map((d) => `
    <form data-udid="${esc(d.udid)}">
      <span>${esc(d.name || '?')} · ${esc(d.productType || '')} iOS ${esc(d.iosVersion || '?')}</span>
      <input name="id" placeholder="id (e.g. pdx02)" required pattern="[a-z0-9-]+">
      <input name="label" placeholder="label" value="${esc(d.name || '')}">
      <select name="signing"><option>free-apple-id</option><option>trollstore</option><option>none</option></select>
      <input name="bundleId" value="com.lfphone.wda.xctrunner" size="26">
      <button>Adopt</button>
    </form>`).join('') + '</details>';
}
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('#adopt form');
  if (!f) return;
  e.preventDefault();
  const body = { udid: f.dataset.udid };
  new FormData(f).forEach((v, k) => { body[k] = String(v).trim(); });
  try {
    const j = await postJson('/api/adopt', body);
    if (j.ok === false || j.error) toast('Adopt failed — ' + (j.error || '?'), 'err');
    else { toast('Adopted ' + body.id, 'ok'); $('#adopt').dataset.key = ''; schedulePoll(300); }
  } catch (err) { toast('Adopt failed — ' + err.message, 'err'); }
});

// ---------- main render ----------
function render() {
  if (!state) return;
  const phones = state.phones || [];
  renderHeader(state);
  renderAdopt(state.unknownUsb);
  const box = $('#gates');
  const ids = new Set(phones.map((p) => p.id));
  for (const [id, g] of gates) if (!ids.has(id)) { g.stopStream(); g.el.remove(); gates.delete(id); }
  if (!phones.length) setHtml(box, '<div class="nodata" style="padding:2rem">NO PHONES CONFIGURED</div>');
  else if (lastHtml.has(box)) { box.innerHTML = ''; lastHtml.delete(box); }
  phones.forEach((p, i) => {
    let g = gates.get(p.id);
    if (!g) { g = new Gate(p.id); gates.set(p.id, g); }
    if (box.children[i] !== g.el) box.insertBefore(g.el, box.children[i] || null);
    g.update(p, i);
  });
  box.style.gridTemplateColumns = `repeat(${Math.max(1, phones.length)}, minmax(0, 1fr))`;
  renderTotals(phones);
  renderArrivals(phones);
  renderDepartures(phones);
  renderTicker(state, phones);
  detectArrivals(phones);
}

let pollTimer = null, inFlight = false;
function schedulePoll(t) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, t); }
async function poll() {
  if (inFlight) return;
  inFlight = true;
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    state = await r.json();
    const hubNow = ms(state.now);
    if (hubNow != null) skewMs = hubNow - Date.now();
    hubDown = null;
    render();
  } catch (e) {
    hubDown = hubDown || Date.now();
    setHtml($('#hostline'), `<span class="bad">● HUB UNREACHABLE — ${esc(e.message)} · ${esc(dur((Date.now() - hubDown) / 1000))}</span>`);
  } finally {
    inFlight = false;
    schedulePoll(POLL_MS);
  }
}

setInterval(() => {
  tickClock();
  for (const g of gates.values()) g.tickNext();
}, 1000);
window.addEventListener('resize', () => { for (const g of gates.values()) g.fit(); });
tickClock();
poll();
