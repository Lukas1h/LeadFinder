// Phone hub wall display (bridge/hub/web/).
//
// Polls /api/state every 3 s and patches the DOM in place. One panel per
// phone: its market, line number and one status line, three split-flap
// numbers (sent today, replies today, reply rate), the live screen (MJPEG,
// created once and never re-created) with Home and Wake, and a single short
// line when something needs a look. On the right, the last few replies across
// every line; along the bottom, a dot-matrix ticker. Names are first name +
// last initial only: it hangs on an office wall.
//
// Numbers come from LeadFinder via the hub (phone.stats every ~5 min,
// phone.queue every minute; see bridge/hub/SPEC.md).
//
// Cheap by design for a 2010 iMac: no canvas, no per-frame JS. The clock and
// countdowns tick once a second; flip tiles animate only when a digit changes;
// the ticker steps one dot column at a time.

const POLL_MS = 3000;
const STALE_MS = 15 * 60 * 1000; // stats arrive every ~5 min
const NEW_MS = 15 * 60 * 1000;
const REPLY_ROWS = 5;

const $ = (sel, root) => (root || document).querySelector(sel);

let state = null;
let skewMs = 0; // hub clock − browser clock
let hubDown = null;
const panels = new Map(); // phoneId -> Panel
const lastHtml = new WeakMap();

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
function setText(el, text) { if (el.textContent !== text) el.textContent = text; }
function now() { return Date.now() + skewMs; }
function ms(iso) { const t = iso ? Date.parse(iso) : NaN; return isNaN(t) ? null : t; }
function rem() { return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16; }
function dur(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return sec + 's';
  if (sec < 3600) return Math.round(sec / 60) + 'm';
  if (sec < 86400) { const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return h + 'h' + (m ? ' ' + m + 'm' : ''); }
  const d = Math.floor(sec / 86400), h = Math.round((sec % 86400) / 3600); return d + 'd' + (h ? ' ' + h + 'h' : '');
}
function ago(iso) { const t = ms(iso); return t == null ? '—' : dur((now() - t) / 1000) + ' ago'; }
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function hm(t) {
  const d = new Date(t);
  const h = d.getHours() % 12 || 12;
  return h + ':' + String(d.getMinutes()).padStart(2, '0') + ' ' + (d.getHours() >= 12 ? 'PM' : 'AM');
}
function sameDay(a, b) { return new Date(a).toDateString() === new Date(b).toDateString(); }
/** "2:41 PM" today, "Yesterday", "Fri", or "Dec 12". */
function when(t) {
  if (t == null) return '';
  const n = now();
  if (sameDay(t, n)) return hm(t);
  if (sameDay(t, n - 86400e3)) return 'Yesterday';
  if (n - t < 6 * 86400e3) return DOW[new Date(t).getDay()].slice(0, 3);
  const d = new Date(t); return MON[d.getMonth()].slice(0, 3) + ' ' + d.getDate();
}
/** "today 9:00 AM", "tomorrow 8:53 AM", "Tue 8:53 AM". */
function dayTime(t) {
  const n = now();
  if (sameDay(t, n)) return hm(t);
  if (sameDay(t, n + 86400e3)) return 'tomorrow ' + hm(t);
  return DOW[new Date(t).getDay()].slice(0, 3) + ' ' + hm(t);
}
/** "today at 9:00 AM", "tomorrow" or "Tuesday" (the time itself is on the dot-matrix display). */
function dayWord(t) {
  const n = now();
  if (sameDay(t, n)) return 'today at ' + hm(t);
  if (sameDay(t, n + 86400e3)) return 'tomorrow';
  return DOW[new Date(t).getDay()];
}
function countdown(t) {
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
function prettyPhone(e164) {
  const d = String(e164 || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(e164 || '');
}
function marketName(p) {
  const a = p.assignment;
  return a ? (a.marketLabel || a.marketKey || 'Unassigned') : (p.label || p.id);
}

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 6000);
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
// staggered left to right.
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
    tile.style.animationDelay = (n++ * 80) + 'ms';
    tile.classList.add('flip');
  }
  el._t = text;
}
const pad = (v, n) => String(v == null ? '–' : v).padStart(n || 2, ' ');

// ---------- dot-matrix pitch ----------
// Whole pixels, so lit and unlit dots line up and the ticker can step one
// column at a time.
function setDotPitch() {
  const px = Math.max(3, Math.round(0.36 * rem()));
  document.documentElement.style.setProperty('--dot', px + 'px');
  return px;
}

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

// ---------- line status ----------
function phoneAlerts(p) { return ((state && state.alerts) || []).filter((a) => a.phoneId === p.id); }
function sentToday(p) { return p.queue ? p.queue.sentToday : p.stats ? p.stats.sentToday : null; }
function capOf(p) { return p.queue ? p.queue.cap : p.stats ? p.stats.cap : null; }
/** When the next cold text may go: the minute-fresh queue time while pacing, else LeadFinder's reason time. */
function nextAt(p) {
  const s = p.stats, q = p.queue;
  const reason = s && s.due ? s.due.reason : null;
  if (reason === 'outside_window' || reason === 'cap_reached') return ms(s.due.nextAt);
  return q ? ms(q.nextSendAt) : s && s.due ? ms(s.due.nextAt) : null;
}

/** { led: ok|warn|bad|off, word, reason, live } — `live` = show a countdown. */
function lineStatus(p) {
  const a = p.assignment, s = p.stats, m = p.map, bt = p.bluetooth;
  if (!a) return { led: 'off', word: 'No line', reason: 'not assigned in LeadFinder' };
  if (m && m.bridgeLoaded !== false && m.bridgeRunning === false) return { led: 'bad', word: 'Error', reason: 'texting bridge stopped' };
  const btOff = (bt && bt.connected === false) || (m && m.connected === false)
    || (!bt && !m && s && s.status && s.status.bluetoothConnected === false);
  if (btOff) return { led: 'bad', word: 'Off Bluetooth', reason: 'texts can’t go out' };
  const reason = s && s.due ? s.due.reason : null;
  if (a.pausedReason || reason === 'paused') return { led: 'warn', word: 'Paused', reason: a.pausedReason || '' };
  if (a.autoSend === false || reason === 'off') return { led: 'warn', word: 'Paused', reason: 'auto-send is off' };
  const al = phoneAlerts(p)[0];
  if (al) return { led: 'bad', word: 'Error', reason: al.title };
  if (s && s.lastFailure && now() - ms(s.lastFailure.at) < 2 * 3600e3) {
    return { led: 'bad', word: 'Error', reason: `${s.failedToday} text${s.failedToday === 1 ? '' : 's'} failed today` };
  }
  const ev = s && (s.errors || []).find((e) => e.severity === 'error' && now() - ms(e.at) < 3600e3);
  if (ev) return { led: 'bad', word: 'Error', reason: ev.title };
  if (!s && !p.queue) return { led: 'off', word: 'Waiting for data', reason: '' };
  const t = nextAt(p);
  if (reason === 'cap_reached') return { led: 'ok', word: 'Done for today', reason: t ? 'resumes ' + dayWord(t) : '' };
  if (reason === 'outside_window' && t && t > now()) return { led: 'ok', word: 'Outside hours', reason: 'starts ' + dayWord(t) };
  return { led: 'ok', word: 'Sending', reason: '', live: true };
}

/** One short line when something needs a look (beyond the status line), or null. */
function issueOf(p, ls) {
  const s = p.stats, b = p.battery, sc = p.smsSync, r = p.resign;
  const list = [];
  if (b && b.level != null && b.level <= 20 && !b.charging) list.push(['bad', `Battery ${b.level}% and not charging`]);
  if (sc && sc.lastError) list.push(['warn', 'Text check failed']);
  else if (sc && sc.lastResult && Number(sc.lastResult.missing) > 0) list.push(['warn', `Text check: ${sc.lastResult.missing} texts missing from LeadFinder`]);
  if (r && r.lastOk === false) list.push(['warn', 'Nightly re-sign failed']);
  if (r && r.profileExpiresAt && ms(r.profileExpiresAt) - now() < 48 * 3600e3) list.push(['warn', 'Signing profile expires ' + dayTime(ms(r.profileExpiresAt))]);
  const ev = s && (s.errors || [])[0];
  if (ev && ls.word !== 'Error') list.push(['warn', ev.title + ' · ' + when(ms(ev.at))]);
  const drops = s && s.status ? s.status.disconnects24h : null;
  if (drops >= 6) list.push(['warn', `Bluetooth dropped ${drops} times in 24 h`]);
  const snap = p.map && p.map.snapshot;
  const sig = snap ? (snap.signal != null ? snap.signal : snap.signalBars) : null;
  if (sig != null && sig <= 1) list.push(['warn', 'Weak cell signal']);
  if (!list.length) return null;
  return { led: list[0][0], text: list[0][1] + (list.length > 1 ? `  (+${list.length - 1} more)` : '') };
}

// ---------- panel (one phone) ----------
class Panel {
  constructor(id) {
    this.id = id;
    this.wda = new Wda(id);
    this.ready = false;
    this.backoff = 0;
    this.retryTimer = null;
    this.el = document.createElement('section');
    this.el.className = 'well line';
    this.el.innerHTML = `
      <div class="names"><div class="lname"></div><div class="lnum"></div></div>
      <div class="strow"><div class="stcol"><div class="status"><span class="led"></span><span class="sw"></span></div>
        <div class="reason"></div></div><div class="dm dm-next"><div class="dm-lit"></div></div></div>
      <div class="nums">
        <div class="num n-sent"><div class="lbl">Sent today</div><div class="v"><span class="flap"></span><span class="unit"></span></div></div>
        <div class="num n-rep"><div class="lbl">Replies</div><div class="v"><span class="flap"></span></div></div>
        <div class="num n-rate"><div class="lbl">7-day rate</div><div class="v"><span class="flap"></span><span class="unit">%</span></div></div>
      </div>
      <div class="phone">
        <div class="bezel"><div class="frame"><img alt="" draggable="false"><div class="ovl"></div></div></div>
        <div class="keys"><button data-k="home">Home</button><button data-k="wake">Wake</button></div>
      </div>
      <div class="issue"></div>`;
    const q = (s) => $(s, this.el);
    this.name = q('.lname'); this.num = q('.lnum');
    this.led = q('.status .led'); this.sw = q('.sw'); this.sr = q('.reason'); this.next = q('.dm-next .dm-lit');
    this.phoneBox = q('.phone'); this.bezel = q('.bezel'); this.keysEl = q('.keys');
    this.frame = q('.frame'); this.img = q('img'); this.ovl = q('.ovl'); this.issue = q('.issue');
    this.fSent = q('.n-sent .flap'); this.uSent = q('.n-sent .unit'); this.fRep = q('.n-rep .flap'); this.fRate = q('.n-rate .flap');
    this.img.addEventListener('error', () => this.onImgError());
    this.img.addEventListener('load', () => { this.backoff = 0; fitAll(); });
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

  /** The screen's width/height ratio: the stream's own, else a guess from the model. */
  aspect() {
    if (this.img.naturalWidth && this.img.naturalHeight) return this.img.naturalWidth / this.img.naturalHeight;
    const pt = (this.phone && this.phone.usb && this.phone.usb.productType) || '';
    return /^iPhone(12,8|14,6|8,4|9,|10,[1245])/.test(pt) ? 750 / 1334 : 1170 / 2532;
  }
  /** The tallest screen this panel can show: [height limit from its column, width limit / aspect]. */
  maxScreenHeight() {
    const pad = 1.8 * rem(); // bezel padding, both sides
    const availH = this.phoneBox.clientHeight - this.keysEl.offsetHeight - 1.3 * rem() - pad;
    const availW = this.phoneBox.clientWidth - pad;
    return Math.max(0, Math.min(availH, availW / this.aspect()));
  }
  setScreenHeight(h) {
    const w = Math.round(h * this.aspect());
    const key = w + 'x' + Math.round(h);
    if (this.fitKey === key) return;
    this.fitKey = key;
    this.frame.style.width = w + 'px';
    this.frame.style.height = Math.round(h) + 'px';
  }

  // --- input ---
  async act(fn, label) {
    try { await fn(); } catch (e) { toast(`${this.label()}: ${label} failed — ${e.message}`); }
  }
  key(k, btn) {
    const w = this.wda;
    btn.disabled = true;
    const done = () => { setTimeout(() => { btn.disabled = false; }, 600); };
    if (k === 'home') this.act(() => w.req('POST', '/wda/homescreen'), 'Home').then(done);
    else if (k === 'wake') {
      // WDA's /wda/unlock wakes the screen and swipes past the lock screen
      // (no passcode on these phones). Sessionless first; older WDA builds
      // only route it inside a session.
      this.act(async () => {
        try { await w.req('POST', '/wda/unlock'); } catch (e) { await w.cmd('/wda/unlock'); }
      }, 'Wake').then(done);
    }
  }
  /** Screen pixel → phone point, using the picture's own aspect (object-fit: contain may letterbox). */
  toPoint(clientX, clientY) {
    const r = this.img.getBoundingClientRect();
    const sz = this.wda.size;
    if (!sz || !r.width || !r.height) return null;
    const ar = this.aspect();
    let cw = r.width, ch = r.height;
    if (cw / ch > ar) cw = ch * ar; else ch = cw / ar;
    const left = r.left + (r.width - cw) / 2, top = r.top + (r.height - ch) / 2;
    const x = Math.max(0, Math.min(1, (clientX - left) / cw));
    const y = Math.max(0, Math.min(1, (clientY - top) / ch));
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
  update(p) {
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
      const word = { unplugged: 'Unplugged', paused: 'Paused for maintenance', starting: 'Starting…', down: 'Screen unavailable', resigning: 'Re-signing…', disabled: 'No screen control' }[st] || st;
      setHtml(this.ovl, `<div class="o1">${esc(word)}</div><div class="o2">${esc(ago(w.since))}${w.lastError && st !== 'paused' ? '<br>' + esc(w.lastError) : ''}</div>`);
    }

    const a = p.assignment, s = p.stats;
    setText(this.name, marketName(p));
    setText(this.num, a && a.linePhone ? prettyPhone(a.linePhone) : (p.label || p.id));

    const ls = lineStatus(p);
    this.status = ls;
    this.led.className = 'led ' + ls.led;
    setText(this.sw, ls.word);
    if (!ls.live) setText(this.sr, ls.reason ? ls.reason.charAt(0).toUpperCase() + ls.reason.slice(1) : '');

    this.el.classList.toggle('stale', !!(s && now() - ms(s.at) > STALE_MS));
    const sent = sentToday(p), cap = capOf(p);
    flap(this.fSent, pad(sent), sent == null ? 'dim' : '');
    setText(this.uSent, cap != null ? 'of ' + cap : '');
    flap(this.fRep, pad(s ? s.repliesToday : null), s ? '' : 'dim');
    const r7 = s ? pct(s.replyRate7d) : null;
    flap(this.fRate, pad(r7), r7 == null ? 'dim' : '');

    const iss = issueOf(p, ls);
    setHtml(this.issue, iss ? `<span class="led ${iss.led}"></span><span>${esc(iss.text)}</span>` : '');
    this.tick();
  }

  /** Every second: the countdown display and the "Sending" reason. */
  tick() {
    const p = this.phone;
    if (!p) return;
    const ls = this.status || lineStatus(p);
    const t = nextAt(p);
    let v = '--:--', dim = true;
    if (ls.live) {
      if (t != null && t > now()) {
        v = t - now() < 3600e3 ? countdown(t) : hm(t).replace(/ [AP]M$/, '');
        dim = false;
        setText(this.sr, 'Next text at ' + hm(t));
      } else { v = 'NOW'; dim = false; setText(this.sr, 'Next text going out now'); }
    } else if ((ls.word === 'Done for today' || ls.word === 'Outside hours') && t != null) {
      v = hm(t).replace(/ [AP]M$/, ''); dim = true;
    }
    setText(this.next, v);
    this.next.classList.toggle('dim', dim);
  }
}

/** Every phone screen at the same height: the smallest any panel allows. */
function fitAll() {
  const list = [...panels.values()].filter((pn) => pn.el.isConnected);
  if (!list.length) return;
  const h = Math.min(...list.map((pn) => pn.maxScreenHeight()));
  if (h > 0) list.forEach((pn) => pn.setScreenHeight(h));
}

// ---------- header ----------
function renderOverall(phones) {
  const box = $('#overall');
  if (!box._built) {
    box._built = true;
    box.innerHTML = [['sent', 'Texts today'], ['rep', 'Replies today'], ['rate', 'Reply rate · 7d']]
      .map(([k, l]) => `<div class="ov" data-k="${k}"><div class="lbl">${l}</div><div class="v"><span class="flap"></span><span class="unit"></span></div></div>`).join('');
  }
  const lines = phones.filter((p) => p.assignment);
  const withStats = lines.filter((p) => p.stats);
  const has = withStats.length > 0;
  const sum = (arr, f) => arr.reduce((n, p) => n + (Number(f(p)) || 0), 0);
  const sent = sum(lines, sentToday), cap = sum(lines, capOf);
  const texts7 = sum(withStats, (p) => p.stats.replyRate7d && p.stats.replyRate7d.texts);
  const replied7 = sum(withStats, (p) => p.stats.replyRate7d && p.stats.replyRate7d.replied);
  const set = (k, text, unit, dim) => {
    const el = box.querySelector(`[data-k="${k}"]`);
    flap($('.flap', el), text, dim ? 'dim' : '');
    setText($('.unit', el), unit || '');
  };
  set('sent', pad(lines.length ? sent : null, 3), lines.length ? 'of ' + cap : '', !lines.length);
  set('rep', pad(has ? sum(withStats, (p) => p.stats.repliesToday) : null, 2), '', !has);
  set('rate', pad(has && texts7 ? Math.round((replied7 / texts7) * 100) : null, 2), '%', !(has && texts7));
}
function renderHost(s) {
  const h = s.host || {}, lf = s.leadfinder || {};
  const link = lf.lastReportAt
    ? `<span class="led ${lf.lastOk ? 'ok' : 'bad'}"></span>LeadFinder ${lf.lastOk ? 'synced' : 'unreachable'} ${esc(ago(lf.lastReportAt))}`
    : '<span class="led warn"></span>LeadFinder: no report yet';
  setHtml($('#hostline'), `${link} · ${esc(String(h.hostname || 'hub').replace(/\.local$/, ''))} up ${esc(h.uptimeSec != null ? dur(h.uptimeSec) : '—')}`);
}
function tickClock() {
  const d = new Date(now());
  const h = d.getHours() % 12 || 12;
  const html = `${h}:${String(d.getMinutes()).padStart(2, '0')}<small>${d.getHours() >= 12 ? 'PM' : 'AM'}</small>`;
  setHtml($('#clk'), html);
  setHtml($('#clk-date'), `<b>${DOW[d.getDay()]}</b>${MON[d.getMonth()]} ${d.getDate()}`);
}

// ---------- recent replies ----------
let shownReplies = null;
function replyKey(p, r) { return p.id + '|' + r.at + '|' + (r.who || '') + '|' + (r.preview || '').slice(0, 20); }
function allReplies(phones) {
  const out = [];
  for (const p of phones) {
    const s = p.stats;
    if (!s || !Array.isArray(s.recentReplies)) continue;
    for (const r of s.recentReplies) out.push({ p, r, t: ms(r.at) || 0, key: replyKey(p, r) });
  }
  return out.sort((a, b) => b.t - a.t);
}
function renderReplies(phones) {
  const list = allReplies(phones).slice(0, REPLY_ROWS);
  const prev = shownReplies;
  const html = list.map((x) => {
    const isNew = now() - x.t < NEW_MS;
    const cls = 'rp' + (prev && !prev.has(x.key) ? ' in' : '');
    return `<div class="${cls}"><div class="r1"><span class="who">${esc(x.r.who || 'Unknown number')}</span>${isNew ? '<span class="new">NEW</span>' : ''}<span class="when">${esc(when(x.t))}</span></div>`
      + `<div class="mk">${esc(marketName(x.p))}</div>`
      + `<div class="pv">${x.r.preview ? '“' + esc(x.r.preview) + '”' : '—'}</div></div>`;
  }).join('');
  if (list.length || phones.some((p) => p.stats)) shownReplies = new Set(list.map((x) => x.key));
  setHtml($('#reply-list'), html || '<div class="empty">No replies yet.</div>');
}

// ---------- ticker ----------
let tickerPending = null;
function tickerItems(s, phones) {
  const items = [];
  const it = (text, dim) => items.push(`<span class="ti${dim ? ' dim' : ''}">${esc(String(text).toUpperCase())}</span>`);
  for (const p of phones) {
    if (!p.assignment) continue;
    const ls = lineStatus(p), st = p.stats, sent = sentToday(p), cap = capOf(p);
    let line = `${marketName(p)} · ${ls.word}`;
    if (sent != null) line += ` · ${sent} of ${cap} sent`;
    if (st) line += ` · ${st.repliesToday} ${st.repliesToday === 1 ? 'reply' : 'replies'} today · ${pct(st.replyRate7d) == null ? '–' : pct(st.replyRate7d) + '%'} reply rate`;
    if (!ls.live && ls.reason) line += ' · ' + ls.reason;
    it(line);
  }
  for (const x of allReplies(phones).filter((x) => now() - x.t < 6 * 3600e3).slice(0, 5)) {
    it(`Reply ${hm(x.t)} · ${x.r.who || 'unknown number'} · ${marketName(x.p)}`);
  }
  for (const a of s.alerts || []) it('Alert · ' + a.title);
  for (const p of phones) {
    for (const e of ((p.stats && p.stats.errors) || []).slice(0, 2)) it(`${marketName(p)} · ${e.title} · ${hm(ms(e.at))}`);
    const sc = p.smsSync;
    if (sc && sc.lastAt) {
      const missing = sc.lastResult && sc.lastResult.missing != null ? Number(sc.lastResult.missing) : 0;
      it(`Text check ${marketName(p)} ${when(ms(sc.lastAt))} · ${sc.lastError ? 'failed' : missing ? missing + ' texts missing' : 'all texts accounted for'}`, !(sc.lastError || missing));
    }
  }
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
  strip.innerHTML = `<span class="tk-copy">${html}</span><span class="tk-copy">${html}</span>`;
  // Lap = one copy, rounded up to whole dots, so the strip steps one dot
  // column at a time and loops seamlessly onto the lit-dot grid.
  const dot = setDotPitch();
  const copies = strip.querySelectorAll('.tk-copy');
  const lap = Math.ceil(copies[0].scrollWidth / dot) * dot;
  copies.forEach((c) => { c.style.width = lap + 'px'; });
  const steps = lap / dot;
  strip.style.setProperty('--lap', lap + 'px');
  strip.style.setProperty('--steps', String(steps));
  strip.style.setProperty('--dur', Math.max(30, lap / (6 * rem())) + 's');
}
$('#tk').addEventListener('animationiteration', () => { if (tickerPending) { applyTicker(tickerPending); tickerPending = null; } });

// ---------- unknown phone on USB (small banner, only when one is plugged in) ----------
function renderAdopt(list) {
  const box = $('#adopt');
  const key = (list || []).map((d) => d.udid).join(',');
  if (box.dataset.key === key) return; // don't wipe a half-filled form
  box.dataset.key = key;
  if (!list || !list.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<details><summary>New iPhone on USB (${list.length}) — set up…</summary>` + list.map((d) => `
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
    if (j.ok === false || j.error) toast('Adopt failed — ' + (j.error || '?'));
    else { toast('Adopted ' + body.id); $('#adopt').dataset.key = ''; schedulePoll(300); }
  } catch (err) { toast('Adopt failed — ' + err.message); }
});

// ---------- main render ----------
function render() {
  if (!state) return;
  const phones = state.phones || [];
  renderHost(state);
  renderAdopt(state.unknownUsb);
  const box = $('#lines');
  const ids = new Set(phones.map((p) => p.id));
  for (const [id, pn] of panels) if (!ids.has(id)) { pn.stopStream(); pn.el.remove(); panels.delete(id); }
  if (!phones.length) setHtml(box, '<div class="empty">No phones configured.</div>');
  else if (lastHtml.has(box)) { box.innerHTML = ''; lastHtml.delete(box); }
  box.style.gridTemplateColumns = `repeat(${Math.max(1, phones.length)}, minmax(0, 1fr))`;
  phones.forEach((p, i) => {
    let pn = panels.get(p.id);
    if (!pn) { pn = new Panel(p.id); panels.set(p.id, pn); }
    if (box.children[i] !== pn.el) box.insertBefore(pn.el, box.children[i] || null);
    pn.update(p);
  });
  fitAll();
  renderOverall(phones);
  renderReplies(phones);
  renderTicker(state, phones);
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
    setHtml($('#hostline'), `<span class="led bad"></span>Hub unreachable for ${esc(dur((Date.now() - hubDown) / 1000))} — ${esc(e.message)}`);
  } finally {
    inFlight = false;
    schedulePoll(POLL_MS);
  }
}

setInterval(() => {
  tickClock();
  for (const pn of panels.values()) pn.tick();
}, 1000);
window.addEventListener('resize', () => {
  setDotPitch();
  for (const pn of panels.values()) pn.fitKey = null;
  fitAll();
  const strip = $('#tk');
  if (strip._html) { const h = strip._html; strip._html = null; applyTicker(h); }
});
setDotPitch();
tickClock();
poll();
