// Car display entry point: taskbar + split-screen dashboard + full-screen apps.
// The map is created once and never torn down; apps open as overlays on top.

import {
  $, $$, store, toast, speak, fmtSpeed, genPairCode, keepAwake,
  registerServiceWorker, searchPlaces, escapeHtml, debounce, fmtClock, openExternal,
} from '../common.js';
import { CarHost, transportFromUrl, loadScript } from '../link.js';
import { createNav } from './nav.js';
import { createMusic } from './music.js';
import { createPhone } from './phone.js';
import { createVoice } from './voice.js';
import { createHome } from './home.js';
import { createCalls } from './calls.js';
import { createVehicle } from './vehicle.js';
import { createOffline } from './offline.js';

// The Car-Auto Dash Android app (stereo) exposes window.CarAutoNative and
// delivers events (media keys, voice results) through this hook.
const native = window.CarAutoNative || null;
window.carautoNative = { onEvent: (ev) => { try { bus.emit(`native:${ev.type}`, ev); } catch (e) { console.error(e); } } };

const DEFAULTS = {
  carName: 'My Car',
  units: 'km',
  voiceGuidance: true,
  autoBtAudio: true,
  carWifi: true, // send the stereo's hotspot to phones that connect over Bluetooth
  hotspotSsid: '',
  hotspotPass: '', // switch the stereo to Bluetooth audio when the phone connects / plays
  gpsSource: 'auto', // auto | device | phone
  theme: 'auto', // map colors: auto | day | night
  keepAwake: true,
  demo: false,
  home: null,
  work: null,
  peerServer: null,
  webAddress: '',
};

const settings = { ...DEFAULTS, ...store.get('settings', {}) };
const saveSettings = () => store.set('settings', settings);

const bus = {
  t: new EventTarget(),
  emit(type, detail) { this.t.dispatchEvent(new CustomEvent(type, { detail })); },
  on(type, fn) { this.t.addEventListener(type, (e) => fn(e.detail)); },
};

// Views: 'home' (split screen) and 'map' (full map) show the dashboard;
// everything else is a full-screen app over it.
const DASH_VIEWS = new Set(['home', 'map']);
let currentView = 'home';
let music;
let nav;

const ctx = {
  settings,
  bus,
  showView,
  showMap: () => { if (!DASH_VIEWS.has(currentView)) showView('home'); },
  isViewVisible: (v) => currentView === v,
  mapVisible: () => DASH_VIEWS.has(currentView),
  speedText: (ms) => fmtSpeed(ms, settings.units),
  voice(text) {
    if (!settings.voiceGuidance || !text) return;
    music?.duck(true);
    speak(text);
    clearTimeout(ctx._unduck);
    ctx._unduck = setTimeout(() => music?.duck(false), Math.min(9000, 1500 + text.length * 70));
  },
  emitState: debounce(() => broadcastState(), 150),
};

function showView(name, { fromHistory = false } = {}) {
  if (name === currentView) return;
  const wasApp = !DASH_VIEWS.has(currentView);
  currentView = name;
  const isDash = DASH_VIEWS.has(name);
  $$('.app-view').forEach((v) => { v.hidden = v.id !== `view-${name}`; });
  document.body.classList.toggle('map-full', name === 'map');
  $$('.taskbar [data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  if (isDash) nav?.refresh();
  if (name === 'music') music?.onShow();
  if (name === 'settings') { renderPairing(); offline?.onShow(); renderCarWifi(); }
  if (name === 'messages') renderMessages();
  if (name === 'apps') renderStereoApps();
  if (name === 'vehicle') vehicle?.onShow();
  // Android back button / gesture closes apps and returns to the dashboard.
  if (!fromHistory) {
    if (!isDash && !wasApp) history.pushState({ app: name }, '');
    else if (!isDash && wasApp) history.replaceState({ app: name }, '');
    else if (isDash && wasApp) history.back();
  }
}
window.addEventListener('popstate', () => {
  if (!DASH_VIEWS.has(currentView)) showView('home', { fromHistory: true });
});

$$('.taskbar [data-view]').forEach((b) => b.addEventListener('click', () => {
  const v = b.dataset.view;
  // Tapping Maps again while it is full screen returns to split screen.
  showView(v === 'map' && currentView === 'map' ? 'home' : v);
}));
$('#btn-expand').addEventListener('click', () => showView(currentView === 'map' ? 'home' : 'map'));

// ---- Map colors (UI stays dark like a car head unit; map follows daylight) ----

function applyTheme() {
  let night = settings.theme === 'night';
  if (settings.theme === 'auto') {
    const h = new Date().getHours() + new Date().getMinutes() / 60;
    night = h >= 18.75 || h < 6.5;
  }
  document.body.classList.toggle('night-map', night);
  document.body.classList.toggle('day-map', !night);
}
applyTheme();
setInterval(applyTheme, 5 * 60000);

// ---- Modules ----

// Native phone link (Car-Auto Link app on an Android phone).
let nativeLinkId = null;
ctx.phoneLink = {
  available: () => !!nativeLinkId && !!host?.clients.has(nativeLinkId),
  send: (m) => host?.clients.get(nativeLinkId)?.send(m),
};

const home = createHome(ctx);
const phone = createPhone(ctx);
ctx.phone = phone;
music = createMusic(ctx);
ctx.music = music;
nav = createNav(ctx);
ctx.nav = nav;
const voice = createVoice(ctx);
ctx.voiceCmd = voice;
const calls = createCalls(ctx);
ctx.calls = calls;
const vehicle = createVehicle(ctx);
const offline = createOffline(ctx);
ctx.vehicle = vehicle;
bus.on('notify', ({ from, text }) => showMessage(from, text, { silent: true }));

// Steering-wheel / hardware media keys forwarded by the Android app.
// Calls seen by the stereo's own Bluetooth phone app (used when Car-Auto Link isn't
// connected; when it is, Link's richer call events drive the call screen).
// Buttons on the floating call card (shown over other apps)
bus.on('native:callOverlay', ({ action }) => calls.action(action));
bus.on('native:stereoCall', (ev) => {
  if (!ctx.phoneLink.available()) bus.emit('phone:call', { ...ev, source: 'stereo' });
  else if (ev.state !== 'idle') native?.bringToFront?.();
});
ctx.getPairCode = () => code;

// Direct local-network connections from Car-Auto Link (stereo app's local server).
bus.on('native:lan', (ev) => host?.lanEvent(ev));

// Bluetooth audio info from the stereo's Bluetooth app (Car-Auto Dash).
bus.on('native:btmedia', ({ media }) => music.setBtMedia(media));
// Phone connected over Bluetooth: put the stereo on Bluetooth audio right away,
// so music from any phone app plays without opening the Bluetooth music app.
bus.on('native:btConnected', () => {
  music.newBluetoothSession();
  clearTimeout(ctx._btSwitch);
  ctx._btSwitch = setTimeout(() => music.ensureBluetoothAudio({ reason: 'connected' }), 2500);
});
if (native?.getBtMedia) {
  try { music.setBtMedia(JSON.parse(native.getBtMedia())); } catch { /* none yet */ }
}

bus.on('native:media', ({ cmd }) => ({ play: music.resume, pause: music.pause, toggle: music.toggle, next: music.next, prev: music.prev }[cmd])?.());
bus.on('recents', () => home.refreshSuggestions());

$('#btn-voice').addEventListener('click', () => voice.listen());

// Voice typing in the map search bar.
$('#nav-search-mic').addEventListener('click', () => {
  voice.dictate((text) => {
    if (!text) return toast("Didn't catch that. Try again.");
    // "navigate to X" / "take me to X" → just the place name
    const place = text.replace(/^(navigate|directions|take me|drive|go|get me)( me)? to /i, '').trim();
    nav.search(place);
  }, 'Where to? Say a place or address');
});
const setSpeedUnit = () => { $('#speed-unit').textContent = settings.units === 'mi' ? 'mph' : 'km/h'; };
setSpeedUnit();

// ---- Launcher ----

$('#view-apps').addEventListener('click', (e) => {
  const open = e.target.closest('[data-open]')?.dataset.open;
  if (!open) return;
  if (open === 'voice') { showView('home'); voice.listen(); return; }
  if (open === 'fullscreen') { toggleFullscreen(); return; }
  if (open === 'radio') { showView('music'); music.openTab('browse'); return; }
  if (open === 'aa') { startAndroidAuto(); return; }
  showView(open);
});

// Real Android Auto projection is provided by the free Open Headunit app
// (github.com/andreknieriem/open-headunit), launched as a separate app.
const AA_PKG = 'com.andrerinas.headunitrevived';
const AA_DOWNLOAD = 'https://github.com/andreknieriem/open-headunit/releases';
function startAndroidAuto() {
  if (native?.launchApp && native.launchApp(AA_PKG)) {
    toast('Starting Android Auto… connect your phone by USB or wireless');
    return true;
  }
  ctx.voice('To use Android Auto, install the Open Headunit app on this stereo.');
  toast('Install the free Open Headunit app on this stereo for real Android Auto', 6000);
  openExternal(AA_DOWNLOAD);
  return false;
}
ctx.startAndroidAuto = startAndroidAuto;

// Apps installed on the stereo (Android app) or quick links (browser).
const WEB_APPS = [
  { label: 'Google Maps', url: 'https://www.google.com/maps', color: '#188038' },
  { label: 'Waze', url: 'https://waze.com/ul', color: '#33ccff' },
  { label: 'Spotify', url: 'https://open.spotify.com', color: '#1db954' },
  { label: 'YouTube Music', url: 'https://music.youtube.com', color: '#c4302b' },
  { label: 'YouTube', url: 'https://m.youtube.com', color: '#e62117' },
];
let stereoApps = null;
function renderStereoApps() {
  const grid = $('#stereo-apps');
  const hint = $('#stereo-apps-hint');
  if (native?.listApps) {
    if (!stereoApps) {
      try { stereoApps = JSON.parse(native.listApps()); } catch { stereoApps = []; }
    }
    grid.innerHTML = stereoApps.map((a, i) => `<button class="launch" data-pkg="${i}"><span class="ic ic-app"><img src="${a.icon}" alt="" decoding="async"></span><span class="lbl">${escapeHtml(a.label)}</span></button>`).join('');
    hint.textContent = '';
  } else {
    $('#stereo-apps-head').textContent = 'Open in app';
    grid.innerHTML = WEB_APPS.map((a, i) => `<button class="launch" data-web="${i}"><span class="ic ic-letter" style="background:${a.color}">${escapeHtml(a.label.charAt(0))}</span><span class="lbl">${escapeHtml(a.label)}</span></button>`).join('');
    hint.innerHTML = 'Install the <a href="apk/car-auto-dash.apk">Car-Auto Dash</a> Android app on this stereo to open every installed app from here and start automatically with the car.';
  }
}
$('#stereo-apps').addEventListener('click', (e) => {
  const b = e.target.closest('.launch');
  if (!b) return;
  if (b.dataset.pkg != null) native.launchApp(stereoApps[+b.dataset.pkg].pkg);
  else openExternal(WEB_APPS[+b.dataset.web].url);
});
ctx.openStereoApp = (name) => {
  if (/^(android auto|headunit|open headunit)$/i.test(name.trim())) { startAndroidAuto(); return true; }
  if (!native?.listApps) return false;
  renderStereoApps();
  const q = name.toLowerCase();
  const app = stereoApps.find((a) => a.label.toLowerCase() === q) || stereoApps.find((a) => a.label.toLowerCase().includes(q));
  if (app) native.launchApp(app.pkg);
  return !!app;
};

// ---- Notifications & messages ----
// Messages come from the phone remote ("say"), the trip computer, and — with
// Car-Auto Link — WhatsApp/SMS/Telegram notifications, which can be answered.

let messages = store.get('messages', []);
let smsList = [];
let unread = 0;
const QUICK_REPLIES = ['On my way', "I'm driving, I'll call you back", 'OK 👍', 'Running a bit late'];

function updateBadge() {
  const badge = $('#msg-badge');
  badge.hidden = !unread;
  badge.textContent = unread;
}

const replyable = (m) => !!(m && (m.canReply || m.number) && ctx.phoneLink.available());

function msgHtml(m, attr) {
  const from = m.from || m.name || m.number || '?';
  return `<div class="msg" ${attr}>
    <span class="avatar">${escapeHtml(from.charAt(0).toUpperCase())}</span>
    <div class="meta"><b>${escapeHtml(from)}</b> <span class="muted small">${m.app ? `${escapeHtml(m.app)} · ` : ''}${fmtClock(new Date(m.at || m.date))}</span><p>${escapeHtml(m.text)}</p></div>
    <button class="btn small" data-act="read">Read</button>
    ${replyable(m) ? '<button class="btn small primary" data-act="reply">Reply</button>' : ''}
  </div>`;
}

function renderMessages() {
  unread = 0;
  updateBadge();
  $('#btn-load-sms').hidden = !ctx.phoneLink.available();
  const list = messages.map((m, i) => msgHtml(m, `data-i="${i}"`)).join('') || '<div class="empty muted">No notifications</div>';
  const sms = smsList.length
    ? `<div class="tile-label pad">Text messages on your phone</div>${smsList.map((m, i) => msgHtml({ ...m, app: 'SMS' }, `data-sms="${i}"`)).join('')}`
    : '';
  $('#message-list').innerHTML = list + sms;
}

$('#message-list').addEventListener('click', (e) => {
  const row = e.target.closest('.msg');
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!row || !act) return;
  const m = row.dataset.sms != null ? { ...smsList[+row.dataset.sms], from: smsList[+row.dataset.sms].name || smsList[+row.dataset.sms].number } : messages[+row.dataset.i];
  if (act === 'read') speak(`${m.from} says: ${m.text}`);
  if (act === 'reply') openReply(m);
});
$('#btn-clear-msgs').addEventListener('click', () => { messages = []; smsList = []; store.set('messages', messages); renderMessages(); });
$('#btn-load-sms').addEventListener('click', () => { ctx.phoneLink.send({ t: 'getSms' }); toast('Loading text messages from your phone…'); });
bus.on('phone:sms', (items) => { smsList = items || []; if (currentView === 'messages') renderMessages(); });

let huTimer;
let huMsg = null;
function showMessage(from, text, { silent = false, app = '', id = null, canReply = false, number = null } = {}) {
  const m = { from, text, at: Date.now(), app, id, canReply, number };
  messages.unshift(m);
  messages = messages.slice(0, 40);
  store.set('messages', messages.map((x) => ({ ...x, canReply: false, id: null }))); // reply links don't survive a restart
  if (currentView === 'messages') renderMessages(); else { unread++; updateBadge(); }
  huMsg = m;
  const box = $('#message-overlay');
  box.querySelector('.from').textContent = app ? `${from} · ${app}` : from;
  box.querySelector('.body').textContent = text;
  box.querySelector('[data-hu=reply]').hidden = !replyable(m);
  box.hidden = false;
  if (!silent) speak(`${app ? `${app} message` : 'Message'} from ${from}. ${text}`);
  clearTimeout(huTimer);
  huTimer = setTimeout(() => { box.hidden = true; }, 15000);
}
$('#message-overlay').addEventListener('click', (e) => {
  const act = e.target.closest('[data-hu]')?.dataset.hu;
  if (act === 'read' && huMsg) speak(`${huMsg.from} says: ${huMsg.text}`);
  else if (act === 'reply' && huMsg) { e.currentTarget.hidden = true; openReply(huMsg); }
  else e.currentTarget.hidden = true;
});

// ---- Reply sheet: quick replies or dictation ----
let replyTo = null;
function openReply(m) {
  if (!replyable(m)) { toast('Replying needs Car-Auto Link connected on your phone'); return; }
  replyTo = m;
  $('#reply-to').textContent = m.from;
  $('#reply-quick').innerHTML = QUICK_REPLIES.map((q, i) => `<button class="chip" data-q="${i}">${escapeHtml(q)}</button>`).join('');
  $('#reply-sheet').hidden = false;
}
function closeReply() { $('#reply-sheet').hidden = true; }
function sendReply(m, text) {
  text = String(text || '').trim();
  if (!m || !text) return;
  if (m.id && m.canReply) ctx.phoneLink.send({ t: 'msgReply', id: m.id, text });
  else if (m.number) ctx.phoneLink.send({ t: 'smsSend', id: 'sms', number: m.number, text });
  else return toast("This message can't be answered from the car");
  toast(`Sending to ${m.from}…`);
}
$('#reply-quick').addEventListener('click', (e) => {
  const q = e.target.closest('[data-q]');
  if (!q) return;
  sendReply(replyTo, QUICK_REPLIES[+q.dataset.q]);
  closeReply();
});
$('#reply-voice').addEventListener('click', () => {
  const m = replyTo;
  closeReply();
  voice.dictate((text) => {
    if (!text) return toast("Didn't catch that");
    sendReply(m, text);
    ctx.voice(`Sent: ${text}`);
  });
});
$('#reply-cancel').addEventListener('click', closeReply);

ctx.messages = {
  readLatest() {
    const recent = messages.filter((m) => m.from).slice(0, 3);
    if (!recent.length) return ctx.voice('You have no new messages.');
    ctx.voice(recent.map((m) => `${m.from}${m.app ? ` on ${m.app}` : ''} says: ${m.text}`).join('. '));
  },
  replyLatest(text) {
    const m = messages.find((x) => replyable(x));
    if (!m) return ctx.voice('There is no message to reply to.');
    sendReply(m, text);
    ctx.voice(`Replied to ${m.from}: ${text}`);
  },
};

// ---- Phone link ----

let code = store.get('pairCode', null);
if (!code) { code = genPairCode(); store.set('pairCode', code); }
let host = null;
let linkState = 'offline';

// What the pairing QR code contains:
// - a hosted web address (browser version, or "Web address" set in Advanced):
//   phones open the web remote, and Car-Auto Link can scan it too;
// - otherwise (stereo app with no hosting): a carauto:// link that opens the
//   Car-Auto Link phone app directly.
function webBase() {
  if (settings.webAddress) return settings.webAddress;
  return native ? null : location.href;
}

function phoneUrl() {
  const srv = settings.peerServer?.host ? btoa(JSON.stringify(settings.peerServer)) : null;
  const base = webBase();
  if (!base) {
    const p = new URLSearchParams({ code });
    if (srv) p.set('srv', srv);
    return `carauto://pair?${p}`;
  }
  const u = new URL('phone.html', base);
  if (transportFromUrl() === 'local') u.searchParams.set('transport', 'local');
  const hash = new URLSearchParams({ pair: code });
  if (srv) hash.set('srv', srv);
  u.hash = hash.toString();
  return u.toString();
}

function pairHelpText() {
  return webBase()
    ? 'Scan with your phone camera (Android or iPhone) to open the remote. In Car-Auto Link, tap <b>Scan QR code</b>.'
    : 'On your Android phone, open <b>Car-Auto Link</b> and tap <b>Scan QR code</b>. For iPhones, set a <b>Web address</b> under Advanced.';
}

function startLink() {
  host?.stop();
  host = new CarHost(code, { transport: transportFromUrl(), server: settings.peerServer, lan: native });
  host.on('status', ({ state, message }) => {
    linkState = state;
    $('#pair-status').textContent = state === 'online' ? 'Online — ready for phones' : message || state;
    $('#pair-status').className = state === 'online' ? 'good' : state === 'error' ? 'bad' : 'muted';
    bus.emit('link', { count: host.clientCount, state });
  });
  host.on('clients', ({ count }) => {
    bus.emit('link', { count, state: linkState });
    if (nativeLinkId && !host.clients.has(nativeLinkId)) {
      nativeLinkId = null;
      // Short drop-outs (Wi-Fi/Bluetooth reconnects) don't blank the screen.
      clearTimeout(ctx._unlinkTimer);
      ctx._unlinkTimer = setTimeout(() => {
        if (nativeLinkId) return;
        music.setPhoneMedia(null, { clear: true });
        bus.emit('phone:linked', false);
      }, 15000);
    }
  });
  host.on('join', ({ send }) => {
    send({ t: 'welcome', carName: settings.carName, home: settings.home, work: settings.work });
    send(stateMsg());
  });
  host.on('message', ({ id, msg, reply }) => handlePhoneMessage(msg, reply, id));
  host.start();
}

function stateMsg() {
  const n = nav.getState();
  delete n.upcoming;
  return { t: 'state', music: music.getState(), nav: n, gpsSource: settings.gpsSource };
}

function broadcastState() {
  if (host?.clientCount) host.broadcast(stateMsg());
}
bus.on('nav', debounce(broadcastState, 500));

// The stereo's Wi-Fi hotspot: typed in Settings, else read from the stereo.
function carWifiInfo() {
  let det = {};
  try { det = JSON.parse(native?.hotspotInfo?.() || '{}') || {}; } catch { det = {}; }
  if (settings.hotspotSsid) return { ssid: settings.hotspotSsid, pass: settings.hotspotPass || '', on: det.on, from: 'settings' };
  return { ssid: det.ssid || '', pass: det.pass || '', on: det.on, from: det.ssid ? 'stereo' : '' };
}
// Phones on the Bluetooth link have ids lan:100000 and up (see BtServer).
const isBtClient = (id) => typeof id === 'string' && id.startsWith('lan:') && +id.slice(4) >= 100000;

function handlePhoneMessage(msg, reply, id) {
  switch (msg.t) {
    case 'hello':
      // Like wireless Android Auto: a phone that came in over Bluetooth gets the
      // stereo's Wi-Fi details and moves the link onto Wi-Fi by itself.
      if (msg.caps?.wifiJoin && settings.carWifi !== false && isBtClient(id)) {
        const w = carWifiInfo();
        if (w.ssid) reply({ t: 'carWifi', ssid: w.ssid, pass: w.pass });
      }
      if (msg.caps?.native && nativeLinkId !== id) {
        clearTimeout(ctx._unlinkTimer);
        const moved = nativeLinkId && host?.clients.has(nativeLinkId);
        nativeLinkId = id;
        if (moved) toast(`${msg.name || 'Phone'} moved to Wi-Fi`);
        else toast(`${msg.name || 'Phone'} linked: music, calls and contacts`);
        bus.emit('phone:linked', true);
      } else if (!msg.caps?.native) {
        toast(`${msg.name || 'Phone'} connected`);
      }
      break;
    case 'phoneNav':
      if (id === nativeLinkId) showPhoneNav(msg.nav);
      break;
    case 'navShare':
      if (msg.text) navigateShared(msg.text);
      break;
    case 'phoneStatus':
      if (id === nativeLinkId && msg.status) {
        linkStatusAt = Date.now();
        bus.emit('phone:status', { ...msg.status, from: 'link' });
      }
      break;
    case 'phoneMedia':
      if (id === nativeLinkId) music.setPhoneMedia(msg.media);
      break;
    case 'phoneCall':
      if (id === nativeLinkId) bus.emit('phone:call', msg);
      break;
    case 'contacts':
      if (id === nativeLinkId) bus.emit('phone:contacts', msg);
      break;
    case 'phoneMsg': {
      const x = msg.msg || {};
      if (id === nativeLinkId && x.text) showMessage(x.from || 'Message', x.text, { app: x.app, id: x.id, canReply: !!x.canReply });
      break;
    }
    case 'msgReplyResult':
      toast(msg.ok ? 'Reply sent ✓' : "Couldn't send the reply from the phone");
      break;
    case 'sms':
      if (id === nativeLinkId) bus.emit('phone:sms', msg.items);
      break;
    case 'music':
      if (id === nativeLinkId) bus.emit('phone:music', msg);
      break;
    case 'recents':
      if (id === nativeLinkId) bus.emit('phone:recents', msg);
      break;
    case 'nav':
      if (Number.isFinite(msg.lat) && Number.isFinite(msg.lon)) {
        toast(`Destination from phone: ${msg.name || msg.label || ''}`);
        nav.navigateTo({ lat: msg.lat, lon: msg.lon, name: msg.name, label: msg.label }, { immediate: !!msg.start });
      } else if (msg.query) {
        nav.searchAndGo(msg.query);
      }
      break;
    case 'stopNav':
      nav.stop();
      break;
    case 'media': {
      const fns = { toggle: music.toggle, play: music.resume, pause: music.pause, next: music.next, prev: music.prev };
      if (msg.cmd === 'volume') music.setVolume(Number(msg.value));
      else fns[msg.cmd]?.();
      break;
    }
    case 'say':
      showMessage(msg.from || 'Phone', String(msg.text || '').slice(0, 500));
      break;
    case 'gps':
      nav.ingest({ ...msg, time: Date.now() }, 'phone');
      break;
    case 'call':
      phone.call(msg.number, msg.name);
      break;
    case 'getState':
      reply(stateMsg());
      break;
    default:
      break;
  }
}

// ---- Settings ----

async function renderPairing() {
  $('#pair-code').textContent = code;
  $('#pair-help').innerHTML = pairHelpText();
  $('#link-ways').textContent = native?.lanStart
    ? `Phones connect directly over your phone's hotspot${native.bluetoothLinkAvailable?.() ? ', over Bluetooth' : ''}, or over the internet.${native.bluetoothLinkAvailable && !native.bluetoothLinkAvailable() ? " (Bluetooth link: this stereo doesn't let apps use Bluetooth, or it's off.)" : ''}`
    : '';
  const url = phoneUrl();
  $('#pair-url').textContent = url;
  try {
    await loadScript(new URL('../../vendor/qrcode/qrcode.js', import.meta.url).href, () => window.qrcode);
    const qr = window.qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    $('#pair-qr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
  } catch {
    $('#pair-qr').textContent = 'QR unavailable — use the code';
  }
}

function bindSetting(id, key, { parse = (v) => v, after } = {}) {
  const input = $(id);
  if (input.type === 'checkbox') input.checked = !!settings[key];
  else input.value = settings[key] ?? '';
  input.addEventListener('change', () => {
    settings[key] = input.type === 'checkbox' ? input.checked : parse(input.value);
    saveSettings();
    after?.(settings[key]);
  });
}

bindSetting('#set-carname', 'carName');
bindSetting('#set-units', 'units', { after: () => { home.refreshUnits(); vehicle.refreshUnits(); setSpeedUnit(); broadcastState(); } });
bindSetting('#set-voice', 'voiceGuidance');
bindSetting('#set-bt-audio', 'autoBtAudio');
bindSetting('#set-car-wifi', 'carWifi');
bindSetting('#set-hotspot-ssid', 'hotspotSsid', { parse: (v) => v.trim(), after: renderCarWifi });
bindSetting('#set-hotspot-pass', 'hotspotPass', { after: renderCarWifi });
function renderCarWifi() {
  const w = carWifiInfo();
  const el = $('#car-wifi-status');
  if (!native?.lanStart) { el.textContent = 'Needs the Car-Auto Dash app on the stereo.'; return; }
  el.textContent = !w.ssid
    ? "Couldn't read this stereo's hotspot: type its name and password below."
    : `${w.from === 'stereo' ? 'Found' : 'Using'} hotspot “${w.ssid}”${w.on === false ? ' — it is OFF: turn it on' : ''}.`;
  el.className = !w.ssid || w.on === false ? 'small bad' : 'small good';
}
$('#btn-hotspot-settings').addEventListener('click', () => native?.openSettings?.('hotspot'));
$('#btn-hotspot-settings').hidden = !native?.openSettings;
if (!native?.switchToBluetooth) $('#bt-audio-row').hidden = true;
bindSetting('#set-gps', 'gpsSource', { after: broadcastState });
bindSetting('#set-theme', 'theme', { after: applyTheme });
bindSetting('#set-awake', 'keepAwake', { after: (v) => v && keepAwake(true) });
// Voice recognition engine (stereo app): Google, offline (Vosk) or auto.
if (native?.voiceStatus) {
  $('#voice-engine-row').hidden = false;
  const sel = $('#set-voice-engine');
  const renderVoice = () => {
    let st = {};
    try { st = JSON.parse(native.voiceStatus()); } catch { /* ignore */ }
    sel.value = st.engine || 'auto';
    $('#voice-engine-status').textContent = `Google speech: ${st.google ? 'available' : 'not on this stereo'} · Offline voice: ${st.downloading ? 'downloading…' : st.offline ? 'ready' : 'not downloaded'}`;
    $('#btn-voice-download').hidden = !!st.offline || !!st.downloading;
  };
  renderVoice();
  sel.addEventListener('change', () => {
    native.setVoiceEngine(sel.value);
    if (sel.value === 'offline' && !JSON.parse(native.voiceStatus()).offline) $('#btn-voice-download').click();
    renderVoice();
  });
  $('#btn-voice-download').addEventListener('click', () => {
    if (confirm('Download offline voice? About 36 MB, once. Works without Google and without internet.')) {
      native.downloadOfflineVoice();
      setTimeout(renderVoice, 300);
    }
  });
  bus.on('voice:status', renderVoice);
  bus.on('native:voiceModel', (ev) => { if (ev.done || ev.error) renderVoice(); });
}

// Map ⚙ button: open Settings at the map card.
$('#btn-map-settings').addEventListener('click', () => {
  showView('settings');
  requestAnimationFrame(() => $('#map-card').scrollIntoView({ block: 'start' }));
});
const headingInput = $('#set-headingup');
headingInput.checked = nav.getHeadingUp();
headingInput.addEventListener('change', () => nav.setHeadingUp(headingInput.checked));

// Stereo app: ask once to allow notification access, so whatever plays on the
// phone (YouTube, Spotify…) shows on the dashboard automatically, even without
// Car-Auto Link (song info comes from the stereo's Bluetooth app).
if (native?.btInfoAllowed && !native.btInfoAllowed() && !store.get('askedNowPlaying', false)) {
  setTimeout(() => {
    store.set('askedNowPlaying', true);
    if (confirm('Show what plays on your phone (YouTube, Spotify…) on the dashboard automatically?\n\nNext screen: turn on notification access for Car-Auto Dash.')) native.allowBtInfo();
  }, 4000);
}

// Stereo Home button: Car-Auto must be the home screen for Android to send it here.
bus.on('native:home', () => {
  if (currentView !== 'home') showView('home');
  $('#reply-sheet').hidden = true;
});
// Ask once for "display over other apps" so Car-Auto's call card can cover
// the stereo's own call screen.
if (native?.overlayAllowed && !native.overlayAllowed() && !store.get('askedOverlay', false)) {
  setTimeout(() => {
    store.set('askedOverlay', true);
    if (confirm("Show Car-Auto's call screen instead of the stereo's own?\n\nNext screen: allow Car-Auto Dash to display over other apps.")) native.openSettings('overlay');
  }, 14000);
}
if (native?.isDefaultHome && !native.isDefaultHome() && !store.get('askedHome', false)) {
  setTimeout(() => {
    store.set('askedHome', true);
    if (confirm('Open Car-Auto when you press the stereo\'s Home button?\n\nNext screen: choose Car-Auto Dash as the home app.')) native.openSettings('home');
  }, store.get('askedNowPlaying', false) ? 4000 : 9000);
}

// ---- Google Maps on the phone → car ----
// Turn-by-turn from Google Maps' navigation notification, shown on the car map
// (only while Car-Auto itself isn't navigating).
let phoneNav = null;
function showPhoneNav(n) {
  phoneNav = n && n.active ? n : null;
  const box = $('#phone-nav');
  const own = nav.getState()?.active;
  box.hidden = !phoneNav || own;
  if (!phoneNav) return;
  box.querySelector('.pn-icon').innerHTML = phoneNav.icon ? `<img src="${escapeHtml(phoneNav.icon)}" alt="">` : '➜';
  box.querySelector('.pn-title').textContent = phoneNav.title || '';
  box.querySelector('.pn-text').textContent = phoneNav.text || '';
  box.querySelector('.pn-sub').textContent = [phoneNav.sub, phoneNav.app ? `from ${phoneNav.app} on your phone` : ''].filter(Boolean).join(' · ');
  if (!DASH_VIEWS.has(currentView) && currentView !== 'phone') showView('home');
}
bus.on('nav', (st) => { if (phoneNav) $('#phone-nav').hidden = !!st?.active; });
bus.on('phone:linked', (on) => { if (!on) showPhoneNav(null); });

// A place shared from Google Maps: "Name\nAddress\nhttps://maps.app.goo.gl/…"
function parseShared(text) {
  const coord = text.match(/(?:[@=]|q=|ll=|query=|destination=)(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/) || text.match(/^\s*(-?\d{1,2}\.\d{3,}),\s*(-?\d{1,3}\.\d{3,})\s*$/m);
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !/^https?:\/\//i.test(l));
  const query = lines.join(', ').replace(/https?:\/\/\S+/g, '').trim();
  return { coord: coord ? { lat: +coord[1], lon: +coord[2] } : null, name: lines[0] || '', query };
}
function navigateShared(text) {
  const p = parseShared(text);
  if (p.coord) return nav.navigateTo({ ...p.coord, name: p.name || 'Shared place', label: p.query || p.name }, { immediate: true });
  if (!p.query) return toast("Couldn't read that place");
  toast(`Navigating to ${p.name || p.query}`);
  return nav.searchAndGo(p.query, { immediate: true });
}
ctx.parseShared = parseShared;

// Phone battery & signal: from Car-Auto Link, else from the Bluetooth phone connection.
let linkStatusAt = 0;
bus.on('native:phoneStatus', (s) => {
  const fresh = Date.now() - linkStatusAt < 90000;
  if (fresh) return; // Car-Auto Link's numbers are more precise
  bus.emit('phone:status', { ...ctx.phoneStatus, ...s });
});
bus.on('phone:status', (s) => { ctx.phoneStatus = s; });

bindSetting('#set-demo', 'demo', { after: (v) => { nav.setDemo(v); toast(v ? 'Demo drive on: routes will be driven automatically' : 'Demo drive off'); } });

$('#btn-new-code').addEventListener('click', () => {
  if (!confirm('Create a new pairing code? Paired phones will need to scan again.')) return;
  code = genPairCode();
  store.set('pairCode', code);
  renderPairing();
  startLink();
});

function renderPlaces() {
  for (const key of ['home', 'work']) {
    const p = settings[key];
    $(`#place-${key} .place-val`).textContent = p ? p.label : 'Not set';
  }
  home.refreshSuggestions();
}

$$('.place').forEach((row) => {
  const key = row.dataset.place;
  row.querySelector('[data-act=here]').addEventListener('click', () => {
    const pos = nav.getPos();
    if (!pos) return toast('Location not available yet');
    settings[key] = { lat: pos.lat, lon: pos.lon, label: `Current location (${pos.lat.toFixed(4)}, ${pos.lon.toFixed(4)})` };
    saveSettings();
    renderPlaces();
  });
  row.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = e.target.q.value.trim();
    if (!q) return;
    try {
      const [first] = await searchPlaces(q, nav.getPos());
      if (!first) return toast('Address not found');
      settings[key] = { lat: first.lat, lon: first.lon, label: first.label };
      saveSettings();
      e.target.reset();
      renderPlaces();
      toast(`${key === 'home' ? 'Home' : 'Work'} saved`);
    } catch (err) {
      toast(`Search failed: ${err.message}`);
    }
  });
  row.querySelector('[data-act=clear]').addEventListener('click', () => {
    settings[key] = null;
    saveSettings();
    renderPlaces();
  });
});
renderPlaces();

const webInput = $('#set-webaddress');
webInput.value = settings.webAddress || '';
webInput.addEventListener('change', () => {
  const v = webInput.value.trim();
  if (v) {
    try {
      const u = new URL(v);
      if (u.protocol !== 'https:') throw new Error('https');
      settings.webAddress = u.href.endsWith('/') || u.pathname.endsWith('.html') ? u.href : `${u.href}/`;
    } catch {
      toast('Enter the full https:// address where the web version is hosted');
      return;
    }
  } else {
    settings.webAddress = '';
  }
  webInput.value = settings.webAddress;
  saveSettings();
  renderPairing();
});

const srvInput = $('#set-server');
srvInput.value = settings.peerServer ? `${settings.peerServer.secure === false ? 'http' : 'https'}://${settings.peerServer.host}:${settings.peerServer.port}${settings.peerServer.path || '/'}` : '';
srvInput.addEventListener('change', () => {
  const v = srvInput.value.trim();
  if (!v) settings.peerServer = null;
  else {
    try {
      const u = new URL(v);
      settings.peerServer = { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), path: u.pathname, secure: u.protocol === 'https:' };
    } catch {
      return toast('Enter a full URL, e.g. https://peer.example.com:443/');
    }
  }
  saveSettings();
  renderPairing();
  startLink();
});

$('#btn-reset').addEventListener('click', () => {
  if (!confirm('Erase all Car-Auto settings, favorites and contacts on this device?')) return;
  Object.keys(localStorage).filter((k) => k.startsWith('carauto.')).forEach((k) => localStorage.removeItem(k));
  location.reload();
});

if (native) {
  $('#native-card').hidden = false;
  $('#get-app-card').hidden = true;
  const auto = $('#set-autostart');
  auto.checked = !!native.getAutoStart?.();
  auto.addEventListener('change', () => native.setAutoStart(auto.checked));
  const refreshOverlay = () => { $('#btn-overlay').hidden = !native.needsOverlayPermission?.(); };
  refreshOverlay();
  document.addEventListener('visibilitychange', refreshOverlay);
  $('#btn-overlay').addEventListener('click', () => native.openSettings('overlay'));
  $('#btn-home').addEventListener('click', () => native.openSettings('home'));
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => toast('Fullscreen not available'));
}
$('#btn-fullscreen').addEventListener('click', toggleFullscreen);

let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
  $('#btn-install').hidden = false;
});
$('#btn-install').addEventListener('click', async () => {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice;
  installEvt = null;
  $('#btn-install').hidden = true;
});

// ---- Start ----

if (settings.keepAwake) keepAwake(true);
store.set('role', 'car');
// Connection and offline cache start after first paint so the dashboard appears instantly.
requestAnimationFrame(() => setTimeout(() => {
  startLink();
  registerServiceWorker();
}, 0));
const startView = new URLSearchParams(location.hash.slice(1)).get('view');
if (startView) showView(startView);

// Called by the Android app for the Back key: close the open app, if any.
function back() {
  if (currentView !== 'home') { showView('home'); return true; }
  return false;
}

window.carauto = { ctx, settings, back, get host() { return host; }, code: () => code };
