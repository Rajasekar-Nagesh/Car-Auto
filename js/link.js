// Phone <-> car link.
//
// The car display is the "host": it registers a peer id derived from its
// pairing code. Phones connect to that id. Transport is WebRTC via PeerJS,
// so the two devices talk directly (or through a TURN relay when the phone's
// hotspot NAT blocks a direct path). A BroadcastChannel transport is also
// available for trying both screens in one browser (?transport=local).
//
// Messages are plain JSON objects with a `t` (type) field.

const PREFIX = 'carauto-v1-';
const HEARTBEAT_MS = 8000;
const STALE_MS = 25000;

// Load a classic script once, on demand (keeps startup fast).
const scriptLoads = new Map();
export function loadScript(src, ready = () => false) {
  if (ready()) return Promise.resolve();
  if (!scriptLoads.has(src)) {
    scriptLoads.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { scriptLoads.delete(src); s.remove(); reject(new Error(`Failed to load ${src}`)); };
      document.head.appendChild(s);
    }));
  }
  return scriptLoads.get(src);
}

const PEERJS_URL = new URL('../vendor/peerjs/peerjs.min.js', import.meta.url).href;
export const loadPeerJs = () => loadScript(PEERJS_URL, () => !!window.Peer);

export function peerIdFor(code) {
  return PREFIX + String(code).toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function transportFromUrl() {
  return new URLSearchParams(location.search).get('transport') === 'local' ? 'local' : 'peer';
}

function peerOptions(server) {
  const opts = { debug: 0 };
  if (server && server.host) {
    Object.assign(opts, {
      host: server.host,
      port: Number(server.port) || 443,
      path: server.path || '/',
      secure: server.secure !== false,
      key: server.key || 'peerjs',
    });
  }
  return opts;
}

class Base extends EventTarget {
  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
  on(type, fn) {
    this.addEventListener(type, (e) => fn(e.detail));
    return this;
  }
}

// ---------------------------------------------------------------------------
// Car side
// ---------------------------------------------------------------------------
export class CarHost extends Base {
  // lan: the Car-Auto Dash bridge (window.CarAutoNative) when running in the
  // stereo app; it serves phones directly over the hotspot/Wi-Fi.
  constructor(code, { transport = 'peer', server = null, lan = null } = {}) {
    super();
    this.code = code;
    this.transport = transport;
    this.server = server;
    this.lan = lan?.lanStart ? lan : null;
    this.clients = new Map(); // id -> { send, lastSeen, close }
    this.state = 'offline';
    this._timers = [];
  }

  get clientCount() {
    return this.clients.size;
  }

  start() {
    this._stopped = false;
    if (this.lan) {
      try { this.lan.lanStart(this.code); } catch { this.lan = null; }
    }
    if (this.transport === 'local') this._startLocal();
    else this._startPeer();
    this._timers.push(setInterval(() => this._heartbeat(), HEARTBEAT_MS));
  }

  stop() {
    this._stopped = true;
    this._timers.forEach(clearInterval);
    this._timers = [];
    clearTimeout(this._retry);
    for (const c of this.clients.values()) c.close?.();
    this.clients.clear();
    this.peer?.destroy();
    this.channel?.close();
  }

  // Events from the stereo app's local server: {ev: 'open'|'msg'|'close', id, data}
  lanEvent(ev) {
    if (!this.lan || this._stopped) return;
    const id = `lan:${ev.id}`;
    if (ev.ev === 'open') {
      this._addClient(id, (m) => this.lan.lanSend(ev.id, JSON.stringify(m)), () => this.lan.lanClose(ev.id));
    } else if (ev.ev === 'msg') {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      this._receive(id, m);
    } else if (ev.ev === 'close') {
      this._removeClient(id);
    }
  }

  broadcast(msg) {
    for (const c of this.clients.values()) c.send(msg);
  }

  _status(state, message = '') {
    this.state = state;
    this.emit('status', { state, message });
  }

  _addClient(id, send, close) {
    this.clients.set(id, { send, close, lastSeen: Date.now() });
    this.emit('clients', { count: this.clients.size });
    this.emit('join', { id, send });
  }

  _removeClient(id) {
    if (this.clients.delete(id)) this.emit('clients', { count: this.clients.size });
  }

  _receive(id, msg) {
    const c = this.clients.get(id);
    if (c) c.lastSeen = Date.now();
    if (!msg || typeof msg !== 'object' || msg.t === 'ping') return;
    this.emit('message', { id, msg, reply: (m) => c?.send(m) });
  }

  _heartbeat() {
    const now = Date.now();
    for (const [id, c] of this.clients) {
      if (now - c.lastSeen > STALE_MS) {
        c.close?.();
        this._removeClient(id);
      } else {
        c.send({ t: 'ping' });
      }
    }
  }

  _startLocal() {
    this.channel = new BroadcastChannel(peerIdFor(this.code));
    this.channel.onmessage = ({ data }) => {
      if (!data || data.to !== 'car') return;
      const { from, msg } = data;
      if (msg?.t === 'hello' && !this.clients.has(from)) {
        this._addClient(from, (m) => this.channel.postMessage({ to: from, msg: m }), null);
      }
      if (msg?.t === 'bye') return this._removeClient(from);
      if (this.clients.has(from)) this._receive(from, msg);
    };
    this._status('online');
  }

  _startPeer() {
    if (!window.Peer) {
      this._status('connecting');
      loadPeerJs().then(() => !this._stopped && this._startPeer()).catch(() => {
        this._status('error', 'Connection library failed to load. Retrying…');
        clearTimeout(this._retry);
        this._retry = setTimeout(() => this._startPeer(), 5000);
      });
      return;
    }
    const peer = new window.Peer(peerIdFor(this.code), peerOptions(this.server));
    this.peer = peer;
    this._status('connecting');

    peer.on('open', () => this._status('online'));
    peer.on('connection', (conn) => {
      const id = conn.connectionId;
      conn.on('open', () => this._addClient(id, (m) => conn.open && conn.send(m), () => conn.close()));
      conn.on('data', (d) => this._receive(id, d));
      conn.on('close', () => this._removeClient(id));
      conn.on('error', () => this._removeClient(id));
    });
    peer.on('disconnected', () => {
      if (this._stopped || peer.destroyed) return;
      this._status('connecting', 'Reconnecting to pairing server…');
      setTimeout(() => !peer.destroyed && peer.reconnect(), 2000);
    });
    peer.on('error', (err) => {
      if (this._stopped) return;
      const msg = err.type === 'unavailable-id'
        ? 'This pairing code is busy (is the car app open in another tab?). Retrying…'
        : err.type === 'browser-incompatible'
          ? 'This browser does not support WebRTC'
          : 'No internet connection to the pairing server. Retrying…';
      this._status('error', msg);
      if (err.type === 'browser-incompatible') return;
      peer.destroy();
      clearTimeout(this._retry);
      this._retry = setTimeout(() => this._startPeer(), err.type === 'unavailable-id' ? 10000 : 5000);
    });
  }
}

// ---------------------------------------------------------------------------
// Phone side
// ---------------------------------------------------------------------------
export class PhoneClient extends Base {
  // lan: the Car-Auto Link bridge (window.CarAutoLink) — finds the stereo on
  // the local network and connects directly before trying the internet.
  constructor(code, { transport = 'peer', server = null, name = 'Phone', caps = null, lan = null } = {}) {
    super();
    this.lan = lan?.discoverCar ? lan : null;
    this.via = null;
    this.code = code;
    this.transport = transport;
    this.server = server;
    this.name = name;
    this.caps = caps;
    this.queue = [];
    this.connected = false;
    this.lastRx = 0;
    this.backoff = 2000;
    this.id = Math.random().toString(36).slice(2);
  }

  start() {
    this._stopped = false;
    this._connect();
    this._watch = setInterval(() => {
      if (this.connected && Date.now() - this.lastRx > STALE_MS) this._dropped('Lost connection to car');
      if (this.connected) this._rawSend({ t: 'ping' });
    }, HEARTBEAT_MS);
    this._onVisible = () => {
      if (document.visibilityState === 'visible' && !this.connected) this._connect();
    };
    document.addEventListener('visibilitychange', this._onVisible);
  }

  stop() {
    this._stopped = true;
    clearInterval(this._watch);
    clearTimeout(this._retry);
    document.removeEventListener('visibilitychange', this._onVisible);
    if (this.transport === 'local') this.channel?.postMessage({ to: 'car', from: this.id, msg: { t: 'bye' } });
    this.ws?.close();
    if (this.via === 'bluetooth') this.lan?.btClose?.();
    this.conn?.close();
    this.peer?.destroy();
    this.channel?.close();
    this.connected = false;
  }

  // Queue messages while disconnected so actions taken during reconnects
  // (or a share that opened the app) are delivered once the car is reached.
  send(msg) {
    if (this.connected) this._rawSend(msg);
    else {
      // keep only the latest GPS fix / volume in the queue
      if (['gps', 'media', 'phoneMedia', 'phoneCall', 'phoneStatus', 'phoneNav'].includes(msg.t)) this.queue = this.queue.filter((m) => m.t !== msg.t || (msg.t === 'media' && m.cmd !== msg.cmd));
      this.queue.push(msg);
    }
  }

  _rawSend(msg) {
    if (this.transport === 'local') this.channel.postMessage({ to: 'car', from: this.id, msg });
    else if (this.via === 'bluetooth') this.lan.btSend(JSON.stringify(msg));
    else if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
    else if (this.conn?.open) this.conn.send(msg);
  }

  // Called by the phone app when the native local-network search finishes.
  lanFound(addr) {
    const w = this._lanWaiter;
    this._lanWaiter = null;
    w?.(addr || '');
  }

  _tryBt() {
    return new Promise((resolve) => {
      this._btWaiter = resolve;
      try { this.lan.btConnect(this.code); } catch { this._btDone(false); }
      setTimeout(() => { if (this._btWaiter === resolve) this._btDone(false); }, 25000);
    });
  }

  _btDone(ok) {
    const w = this._btWaiter;
    this._btWaiter = null;
    w?.(ok);
  }

  // Events from the phone app's Bluetooth link: {ev: 'open'|'fail'|'msg'|'close', data}
  btEvent(ev) {
    if (ev.ev === 'open') {
      if (this.connected || this._stopped) { this.lan.btClose?.(); return; }
      this.via = 'bluetooth';
      this._btDone(true);
      this._connected();
    } else if (ev.ev === 'fail') {
      this._btDone(false);
    } else if (ev.ev === 'msg') {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      this._receive(m);
    } else if (ev.ev === 'close') {
      if (this.via === 'bluetooth' && this.connected) this._dropped('Bluetooth link lost');
    }
  }

  _findLan() {
    return new Promise((resolve) => {
      this._lanWaiter = resolve;
      try { this.lan.discoverCar(this.code); } catch { this.lanFound(''); }
      setTimeout(() => { if (this._lanWaiter === resolve) this.lanFound(''); }, 3500);
    });
  }

  // ---- Car Wi-Fi (like wireless Android Auto) ----
  // Over Bluetooth the stereo sends its hotspot name/password; the phone app
  // joins that Wi-Fi just for Car-Auto, then the link moves from Bluetooth to
  // the faster Wi-Fi without dropping.
  _joinCarWifi(msg) {
    if (!this.lan?.joinCarWifi || this.via !== 'bluetooth' || !msg.ssid || this._wifiFailed === msg.ssid) return;
    this.emit('wifi', { state: 'joining', ssid: msg.ssid });
    try { this.lan.joinCarWifi(msg.ssid, msg.pass || ''); } catch { /* ignore */ }
  }

  // Events from the phone app: {state: 'joining'|'connected'|'failed'|'lost'|'unsupported', ssid}
  carWifiEvent(ev) {
    this.emit('wifi', ev);
    if (ev.state === 'failed' || ev.state === 'unsupported') this._wifiFailed = ev.ssid || true;
    if (ev.state === 'connected' && this.via === 'bluetooth') this._upgradeToLan(3);
  }

  async _upgradeToLan(tries) {
    if (this._upgrading) return;
    this._upgrading = true;
    const addr = await this._findLan();
    this._upgrading = false;
    if (this._stopped || this.via !== 'bluetooth') return;
    if (!addr) {
      if (tries > 1) setTimeout(() => this._upgradeToLan(tries - 1), 2000);
      return;
    }
    let ws;
    try { ws = new WebSocket(`ws://${addr}/${encodeURIComponent(this.code)}`); } catch { return; }
    const giveUp = setTimeout(() => { if (this.ws !== ws) ws.close(); }, 6000);
    ws.onopen = () => {
      clearTimeout(giveUp);
      if (this._stopped || this.via !== 'bluetooth') { ws.close(); return; }
      // Introduce ourselves on Wi-Fi first, then let go of Bluetooth.
      ws.send(JSON.stringify({ t: 'hello', name: this.name, caps: this.caps }));
      this.ws = ws;
      this.via = 'lan';
      this._wireWs(ws);
      this.lan.btClose?.();
      this.lastRx = Date.now();
      this._status('connected');
    };
  }

  _wireWs(ws) {
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      this._receive(m);
    };
    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
        this._dropped('Disconnected from car');
      }
    };
  }

  _connectWs(addr) {
    let opened = false;
    let ws;
    try {
      ws = new WebSocket(`ws://${addr}/${encodeURIComponent(this.code)}`);
    } catch {
      this._connectPeer();
      return;
    }
    ws.onopen = () => {
      opened = true;
      this.ws = ws;
      this.via = 'lan';
      this._connected();
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      this._receive(m);
    };
    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
        this._dropped('Disconnected from car');
      } else if (!opened && !this._stopped && !this.connected) {
        this._connectPeer(); // local link refused: fall back to the internet
      }
    };
  }

  _status(state, message = '') {
    this.emit('status', { state, message });
  }

  _connected() {
    this.connected = true;
    this.backoff = 2000;
    this.lastRx = Date.now();
    this._status('connected');
    this._rawSend({ t: 'hello', name: this.name, caps: this.caps });
    const q = this.queue;
    this.queue = [];
    q.forEach((m) => this._rawSend(m));
  }

  _dropped(message) {
    const was = this.connected;
    this.connected = false;
    if (this.via === 'bluetooth') this.lan?.btClose?.();
    this.via = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.conn?.close();
    this.conn = null;
    if (was || message) this._status('disconnected', message || 'Disconnected');
    this._scheduleRetry();
  }

  _scheduleRetry() {
    if (this._stopped) return;
    clearTimeout(this._retry);
    this._retry = setTimeout(() => this._connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 1.6, 15000);
  }

  _receive(msg) {
    this.lastRx = Date.now();
    if (!msg || msg.t === 'ping') return;
    if (msg.t === 'carWifi') { this._joinCarWifi(msg); return; }
    this.emit('message', msg);
  }

  async _connect() {
    if (this._stopped || this.connected || this._searching) return;
    this._status('connecting');
    if (this.transport === 'local') return this._connectLocal();
    // 1) Direct on the local network (phone hotspot / same Wi-Fi): no internet needed.
    if (this.lan) {
      this._searching = true;
      this._status('connecting', 'Looking for your car nearby…');
      const addr = await this._findLan();
      this._searching = false;
      if (this._stopped || this.connected) return;
      if (addr) return this._connectWs(addr);
      // 2) Bluetooth, over the pairing the phone already has with the stereo.
      if (this.lan.btConnect) {
        this._searching = true;
        this._status('connecting', 'Trying Bluetooth…');
        const ok = await this._tryBt();
        this._searching = false;
        if (this._stopped || this.connected || ok) return;
      }
    }
    // 2) Over the internet (WebRTC).
    this._connectPeer();
  }

  _connectPeer() {
    if (this._stopped || this.connected) return;
    this._status('connecting', 'Connecting over the internet…');
    if (!window.Peer) {
      loadPeerJs().then(() => this._connectPeer()).catch(() => {
        this._status('error', 'Connection library failed to load. Retrying…');
        this._scheduleRetry();
      });
      return;
    }

    if (!this.peer || this.peer.destroyed) {
      const peer = new window.Peer(peerOptions(this.server));
      this.peer = peer;
      peer.on('open', () => this._dial());
      peer.on('disconnected', () => !peer.destroyed && setTimeout(() => !peer.destroyed && peer.reconnect(), 1500));
      peer.on('error', (err) => {
        if (this._stopped) return;
        if (err.type === 'peer-unavailable') {
          this._status('error', this.lan
            ? "Car not found. Is Car-Auto open on the stereo, and is the stereo on your phone's hotspot?"
            : 'Car not found. Is the car app open and online?');
        } else {
          this._status('error', 'No connection to the pairing server. Retrying…');
          peer.destroy();
        }
        this._dropped();
      });
    } else if (this.peer.open) {
      this._dial();
    }
  }

  _dial() {
    if (this.connected) return;
    const conn = this.peer.connect(peerIdFor(this.code), { reliable: true, serialization: 'json' });
    conn.on('open', () => {
      this.conn = conn;
      this.via = 'internet';
      this._connected();
    });
    conn.on('data', (d) => this._receive(d));
    conn.on('close', () => this.conn === conn && this._dropped('Disconnected from car'));
    conn.on('error', () => this.conn === conn && this._dropped('Connection error'));
    // Without a direct path or relay, WebRTC can hang: give up and retry (LAN first again).
    setTimeout(() => {
      if (!conn.open && !this.connected && !this._stopped) {
        conn.close();
        this._status('error', this.lan
          ? "Couldn't connect over the internet. Connect the stereo to your phone's hotspot for a direct link."
          : "Couldn't reach the car over the internet. Retrying…");
        this._dropped();
      }
    }, 15000);
  }

  _connectLocal() {
    if (!this.channel) {
      this.channel = new BroadcastChannel(peerIdFor(this.code));
      this.channel.onmessage = ({ data }) => {
        if (!data || data.to !== this.id) return;
        if (!this.connected) this._connected();
        this._receive(data.msg);
      };
    }
    this.channel.postMessage({ to: 'car', from: this.id, msg: { t: 'hello', name: this.name, caps: this.caps } });
    this._scheduleRetry();
  }
}
