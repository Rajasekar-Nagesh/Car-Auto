// End-to-end smoke test: runs the car display and the phone remote side by
// side (local transport), with map/search/routing/radio services mocked.
// Usage: npm test   (needs Playwright: npm i -D playwright && npx playwright install chromium)

const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const PORT = 8099;
const BASE = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS_DIR || path.join(__dirname, 'screenshots');

const A = [77.5946, 12.9716];
const B = [77.5946, 12.9743];
const C = [77.59737, 12.9743];
const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];

const OSRM = {
  code: 'Ok',
  routes: [{
    distance: 600,
    duration: 90,
    geometry: { type: 'LineString', coordinates: [A, mid(A, B), B, mid(B, C), C] },
    legs: [{
      steps: [
        { name: 'MG Road', maneuver: { type: 'depart', location: A, bearing_after: 0 }, geometry: { coordinates: [A, mid(A, B), B] } },
        { name: 'Brigade Road', maneuver: { type: 'turn', modifier: 'right', location: B }, geometry: { coordinates: [B, mid(B, C), C] } },
        { name: '', maneuver: { type: 'arrive', location: C }, geometry: { coordinates: [C, C] } },
      ],
    }],
  }],
};

const NOMINATIM = [
  { name: 'City Airport', display_name: 'City Airport, Airport Road, Bengaluru', lat: String(C[1]), lon: String(C[0]) },
  { name: 'Old Airport', display_name: 'Old Airport Road, Bengaluru', lat: '12.96', lon: '77.64' },
];

const STATIONS = [
  { stationuuid: '1', name: 'Test Jazz FM', url_resolved: 'https://stream.example/jazz', favicon: '', country: 'Testland', tags: 'jazz,smooth' },
  { stationuuid: '2', name: 'Plain HTTP Radio', url_resolved: 'http://stream.example/http', favicon: '', country: 'Testland', tags: 'pop' },
];

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/akNPBYAAAAASUVORK5CYII=', 'base64');

let failures = 0;
function check(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`);
  else { failures++; console.log(`  ✗ ${msg}`); }
}

async function mockNetwork(context) {
  await context.route(/tile\.openstreetmap\.org/, (r) => r.fulfill({ body: PNG, contentType: 'image/png' }));
  await context.route(/photon\.komoot\.io/, (r) => {
    const q = new URL(r.request().url()).searchParams.get('q') || '';
    r.fulfill({ json: { features: [
      { properties: { name: `${q} Mall`, street: 'MG Road', city: 'Bengaluru', state: 'Karnataka', country: 'India' }, geometry: { coordinates: [C[0], C[1]] } },
      { properties: { name: `${q} Park`, city: 'Bengaluru', country: 'India' }, geometry: { coordinates: [77.6, 12.97] } },
    ] } });
  });
  await context.route(/tiles\.openfreemap\.org/, (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.startsWith('/styles/')) {
      return r.fulfill({ json: {
        version: 8,
        glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        sprite: 'https://tiles.openfreemap.org/sprites/ofm/ofm',
        sources: { openmaptiles: { type: 'vector', tiles: ['https://tiles.openfreemap.org/planet/20261120_pt/{z}/{x}/{y}.pbf'], maxzoom: 14 } },
        layers: [
          { id: 'bg', type: 'background', paint: { 'background-color': '#e8eaed' } },
          { id: 'roads', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: { 'line-color': '#fff' } },
          { id: 'names', type: 'symbol', source: 'openmaptiles', 'source-layer': 'place', layout: { 'text-field': '{name}', 'text-font': ['Noto Sans Regular'] } },
        ],
      } });
    }
    if (u.pathname.endsWith('.json')) return r.fulfill({ json: {} });
    if (u.pathname.endsWith('.png')) return r.fulfill({ body: PNG, contentType: 'image/png' });
    return r.fulfill({ body: Buffer.alloc(0), contentType: 'application/x-protobuf' });
  });
  await context.route(/nominatim\.openstreetmap\.org/, (r) => r.fulfill({ json: NOMINATIM }));
  await context.route(/router\.project-osrm\.org/, (r) => r.fulfill({ json: OSRM }));
  await context.route(/api\.open-meteo\.com/, (r) => r.fulfill({ json: { current: { temperature_2m: 27.4, weather_code: 1 } } }));
  await context.route(/radio-browser\.info/, (r) => r.fulfill({ json: STATIONS }));
  await context.route(/stream\.example/, (r) => r.fulfill({ status: 404, body: '' }));
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'serve.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: 'pipe' });
  await new Promise((res) => server.stdout.once('data', res));

  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    geolocation: { latitude: A[1], longitude: A[0] },
    permissions: ['geolocation'],
    serviceWorkers: 'block',
  });
  await mockNetwork(context);
  const errors = [];

  try {
    // ---------------- Car display ----------------
    console.log('Car display');
    const car = await context.newPage();
    car.on('pageerror', (e) => errors.push(`car: ${e.message}`));
    car.on('console', (m) => m.type() === 'error' && !/Failed to load resource|404/.test(m.text()) && errors.push(`car console: ${m.text()}`));
    await car.goto(`${BASE}/car.html?transport=local`);
    await car.waitForFunction(() => window.carauto?.host?.state === 'online');
    check(true, 'car app loaded and link online');
    await car.waitForFunction(() => document.querySelector('#home-weather').textContent.includes('27'));
    check(true, 'weather tile shows temperature');
    await car.screenshot({ path: `${SHOTS}/car-home.png` });

    await car.click('.taskbar [data-view=apps]');
    check(await car.locator('.launch').count() >= 6, 'app launcher grid shows apps');
    await car.waitForTimeout(250);
    await car.screenshot({ path: `${SHOTS}/car-apps.png` });
    await car.click('[data-open=settings]');
    await car.waitForSelector('#pair-qr svg', { state: 'attached' });
    const code = (await car.textContent('#pair-code')).trim();
    check(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code), `pairing code shown (${code})`);
    check(await car.locator('#pair-qr svg').count() === 1, 'QR code rendered (lazy-loaded)');
    await car.screenshot({ path: `${SHOTS}/car-settings.png` });

    // Voice command parser
    const parsed = await car.evaluate(async () => {
      const { parseCommand } = await import('./js/car/voice.js');
      return ['Navigate to the airport', 'go home', 'play jazz radio', 'call Mom', 'next song', 'stop navigation', 'pause']
        .map((t) => parseCommand(t));
    });
    check(parsed[0].cmd === 'navigate' && parsed[0].query === 'the airport', 'voice: navigate to');
    check(parsed[1].cmd === 'place' && parsed[1].place === 'home', 'voice: go home');
    check(parsed[2].cmd === 'playSearch' && parsed[2].query === 'jazz', 'voice: play jazz radio');
    check(parsed[3].cmd === 'call' && parsed[3].who === 'mom', 'voice: call');
    check(parsed[4].cmd === 'next' && parsed[5].cmd === 'stopNav' && parsed[6].cmd === 'pause', 'voice: next / stop navigation / pause');

    // Location parsing
    const locs = await car.evaluate(async () => {
      const { parseLocationText } = await import('./js/common.js');
      return [
        parseLocationText('https://www.google.com/maps/place/X/@12.9716,77.5946,15z'),
        parseLocationText('https://maps.google.com/?q=12.5,-70.25'),
        parseLocationText('geo:40.7,-74.0'),
        parseLocationText('Just a place name'),
      ];
    });
    check(locs[0]?.lat === 12.9716 && locs[1]?.lon === -70.25 && locs[2]?.lat === 40.7 && locs[3] === null, 'maps link / coordinate parsing');

    // Music: radio browse, favorite
    await car.click('.rail [data-view=music]');
    await car.click('#music-tabs [data-tab=browse]');
    await car.waitForSelector('.track');
    check(await car.locator('.track').count() === 1, 'radio list hides plain-HTTP streams');
    await car.click('.track .star');
    await car.click('#music-tabs [data-tab=favorites]');
    check(await car.locator('.track').count() === 1, 'station saved to favorites');
    await car.click('.track');
    await car.waitForFunction(() => document.querySelector('.music-side [data-np=title]').textContent === 'Test Jazz FM');
    check(true, 'selecting a station updates now playing');
    await car.screenshot({ path: `${SHOTS}/car-music.png` });

    // Phone tab: contacts
    await car.click('.rail [data-view=phone]');
    await car.fill('#contact-form [name=name]', 'Mom');
    await car.fill('#contact-form [name=number]', '+91 98765 43210');
    await car.click('#contact-form button');
    check(await car.locator('.contact').count() === 1, 'favorite contact added');
    await car.screenshot({ path: `${SHOTS}/car-phone.png` });
    await car.click('[data-ptab=keypad]');
    await car.screenshot({ path: `${SHOTS}/car-keypad.png` });
    await car.click('[data-ptab=contacts]');
    await car.goBack();
    await car.waitForSelector('#view-phone', { state: 'hidden' });
    check(true, 'Android back button returns to the dashboard');
    check(await car.locator('#quick-contacts .quick').count() === 1, 'contact appears in quick dial');

    // ---------------- Phone remote ----------------
    console.log('Phone remote');
    const phone = await context.newPage();
    phone.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto(`${BASE}/phone.html?transport=local#pair=${code}`);
    await phone.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Connected'), null, { timeout: 10000 });
    check(true, 'phone paired via QR link and connected');
    await car.waitForFunction(() => document.querySelector('#tile-link').textContent.includes('1 phone'));
    check(true, 'car shows phone connected');
    await phone.waitForFunction(() => document.querySelector('#np-title').textContent === 'Test Jazz FM');
    check(true, 'phone shows car now-playing');

    // Send a destination from the phone
    await phone.fill('#dest-form [name=q]', 'airport');
    await phone.click('#dest-form button');
    await phone.waitForSelector('[data-send]');
    await phone.click('[data-send="0"]');
    await car.waitForSelector('#maneuver:not([hidden])', { timeout: 10000 });
    const banner = await car.textContent('#maneuver .text');
    check(/Turn right onto Brigade Road/.test(banner), `car started turn-by-turn ("${banner.trim()}")`);
    await phone.waitForFunction(() => /Brigade Road/.test(document.querySelector('#nav-status').textContent));
    check(true, 'phone shows next turn from car');

    // Phone GPS drives the car along the route
    const send = (lat, lon) => phone.evaluate(([la, lo]) => window.carautoPhone.client.send({ t: 'gps', lat: la, lon: lo, speed: 10, acc: 5 }), [lat, lon]);
    await send(12.9735, 77.5946);
    await car.waitForFunction(() => /\d+ m/.test(document.querySelector('#maneuver .dist').textContent));
    const d1 = await car.textContent('#maneuver .dist');
    check(/^(80|90|100) m$/.test(d1.trim()), `distance to turn updates from phone GPS (${d1.trim()})`);
    await car.screenshot({ path: `${SHOTS}/car-navigating.png` });
    check(await car.locator('#tile-nav .step').count() >= 1, 'dashboard card lists upcoming turns');
    const mapInfo = await car.evaluate(() => { const v = window.carauto.ctx.nav.map; return { kind: v.kind, bearing: v.getBearing(), pitch: v.raw.getPitch ? v.raw.getPitch() : 0 }; });
    check(mapInfo.kind === 'vector', `vector map in use (${mapInfo.kind})`);
    check(await car.isVisible('#btn-compass'), 'compass button shown');
    await send(12.9737, 77.5946);
    await car.waitForTimeout(1400);
    const hu = await car.evaluate(() => { const v = window.carauto.ctx.nav.map; return { pitch: v.raw.getPitch(), bearing: v.getBearing() }; });
    check(hu.pitch > 30, `heading-up navigation tilts and follows the car (pitch ${Math.round(hu.pitch)}°)`);
    await car.click('#btn-compass');
    await car.waitForTimeout(600);
    check(Math.round(await car.evaluate(() => window.carauto.ctx.nav.map.getBearing())) === 0, 'compass switches to north-up');
    await car.click('#btn-compass');
    await car.evaluate(() => window.carauto.ctx.nav.map.raw.setBearing(35));
    check(Math.round(await car.evaluate(() => window.carauto.ctx.nav.map.getBearing())) === 35, 'map can be rotated');
    await car.click('#btn-expand');
    await car.waitForTimeout(200);
    await car.screenshot({ path: `${SHOTS}/car-map-full.png` });
    check(await car.evaluate(() => document.body.classList.contains('map-full')), 'map expands to full screen');
    await car.click('#btn-expand');
    await phone.screenshot({ path: `${SHOTS}/phone-remote.png`, fullPage: true });

    await send(12.9743, 77.5960);
    await car.waitForFunction(() => /arrived|destination/i.test(document.querySelector('#maneuver .text').textContent));
    check(true, 'after the turn, next instruction is arrival');
    await send(12.9743, 77.59735);
    await car.waitForSelector('#maneuver', { state: 'hidden' });
    check(true, 'arrival ends navigation');

    // Vehicle trip computer
    const before = await car.evaluate(() => window.carauto.ctx.vehicle._state().trip.dist);
    await car.evaluate(() => {
      // realistic drive: 30 fixes, 1 s apart, 14 m each (~50 km/h) + GPS jitter while parked
      const t0 = Date.now() + 5000;
      const bus = window.carauto.ctx.bus;
      for (let i = 0; i <= 30; i++) bus.emit('pos', { lat: 12.98 + i * 14 / 110540, lon: 77.6, speed: 14, acc: 5, time: t0 + i * 1000 });
      for (let i = 1; i <= 10; i++) bus.emit('pos', { lat: 12.98 + 420 / 110540 + (i % 2) * 0.00002, lon: 77.6, speed: 0, acc: 8, time: t0 + 31000 + i * 1000 });
    });
    const added = (await car.evaluate(() => window.carauto.ctx.vehicle._state().trip.dist)) - before;
    check(added > 400 && added < 440, `trip distance from GPS, parked jitter ignored (+${Math.round(added)} m of 420)`);
    check(/\d{1,2}:\d{2}/.test(await car.textContent('#veh-start')), 'home shows trip start time');
    await car.click('#trip-card');
    await car.waitForSelector('#view-vehicle:not([hidden])');
    await car.fill('#odo-form [name=odo]', '45000');
    await car.click('#odo-form button');
    await car.fill('#fuel-form [name=litres]', '30');
    await car.fill('#fuel-form [name=price]', '100');
    await car.fill('#fuel-form [name=odo]', '44600');
    await car.click('#fuel-form button');
    await car.fill('#fuel-form [name=litres]', '25');
    await car.fill('#fuel-form [name=price]', '102');
    await car.fill('#fuel-form [name=odo]', '45000');
    await car.click('#fuel-form button');
    check((await car.textContent('#veh-mileage')).includes('16.0 km/l'), 'mileage from full-tank fill-ups (16.0 km/l)');
    check((await car.textContent('#veh-totals')).includes('45,000'), 'odometer shown in totals');
    await car.fill('#service-form [name=due]', '45300');
    await car.click('#service-form button');
    check((await car.textContent('#veh-service')).includes('300'), 'service reminder shows distance left');
    check((await car.textContent('#veh-trip-stats')).includes('Fuel used'), 'trip fuel estimate shown');
    await car.screenshot({ path: `${SHOTS}/car-vehicle.png` });
    await car.goBack();
    await car.waitForSelector('#view-vehicle', { state: 'hidden' });
    check((await car.textContent('#veh-mileage-home')).includes('km/l'), 'home trip card shows mileage');
    const tripCmd = await car.evaluate(async () => (await import('./js/car/voice.js')).parseCommand('how far have I driven').cmd);
    check(tripCmd === 'trip', 'voice: "how far have I driven"');

    // Media + message from phone
    await phone.click('[data-media=next]');
    await phone.fill('#say-form textarea', 'Pick up milk');
    await phone.click('#say-form button');
    await car.waitForSelector('#message-overlay:not([hidden])');
    await car.waitForTimeout(300);
    await car.screenshot({ path: `${SHOTS}/car-notification.png` });
    check(await car.textContent('#msg-badge') === '1', 'notification badge on taskbar');
    check((await car.textContent('#message-overlay .body')) === 'Pick up milk', 'message from phone shown in car');
    await car.click('#message-overlay');

    // Off-route rerouting (start again from the beginning of the route)
    await send(A[1], A[0]);
    await phone.evaluate(() => window.carautoPhone.client.send({ t: 'nav', lat: 12.9743, lon: 77.59737, name: 'City Airport', start: true }));
    await car.waitForSelector('#maneuver:not([hidden])');
    let osrmCalls = 0;
    await context.route(/router\.project-osrm\.org/, (r) => { osrmCalls++; r.fulfill({ json: OSRM }); });
    for (let i = 0; i < 4; i++) { await send(12.9716, 77.6000); await car.waitForTimeout(150); }
    await car.waitForTimeout(500);
    check(osrmCalls >= 1, 'driving off route triggers a reroute (not a false arrival)');
    check(await car.evaluate(() => window.carauto.ctx.nav.getState().active), 'navigation still active after going off route');

    // ---------------- Car-Auto Link (Android phone app) ----------------
    console.log('Car-Auto Link (native phone bridge, simulated)');
    await phone.close(); // only one remote, like a real car
    const linkPage = await context.newPage();
    linkPage.on('pageerror', (e) => errors.push(`link: ${e.message}`));
    await linkPage.addInitScript(() => {
      window.__log = [];
      const now = Date.now();
      window.CarAutoLink = {
        getMedia: () => JSON.stringify({ title: 'Song A', artist: 'Artist A', app: 'Spotify', playing: true, duration: 200000, position: 50000, positionAt: now, speed: 1, art: null, artKey: 'a' }),
        getCall: () => JSON.stringify({ state: 'idle' }),
        getContacts: () => JSON.stringify([{ name: 'Alice', number: '111', starred: true }, { name: 'Bob', number: '222', starred: false }]),
        getRecents: () => JSON.stringify([{ name: 'Alice', number: '111', type: 'missed', date: now - 60000 }]),
        mediaCmd: (c) => window.__log.push(`media:${c}`),
        placeCall: (n) => window.__log.push(`call:${n}`),
        callAction: (a) => window.__log.push(`action:${a}`),
        replyMessage: (id, text) => { window.__log.push(`reply:${id}:${text}`); return true; },
        getSms: () => JSON.stringify([{ number: '+9198', name: 'Carol', text: 'Call me', date: now - 120000 }]),
        sendSms: (n, t) => { window.__log.push(`sms:${n}:${t}`); return true; },
        getMusic: () => JSON.stringify([{ id: 11, title: 'Local Song One', artist: 'Band', duration: 200000 }, { id: 12, title: 'Local Song Two', artist: '', duration: 180000 }]),
        playMusic: (ids, i) => window.__log.push(`play:${ids}:${i}`),
        onStatus: () => {},
      };
    });
    await linkPage.goto(`${BASE}/phone.html?transport=local&native=1#pair=${code}`);
    await car.waitForFunction(() => document.querySelector('#media-card [data-np=title]').textContent === 'Song A');
    check((await car.textContent('#media-card [data-np=sub]')).includes('Spotify'), "car shows the phone's music (Spotify)");
    check(await car.isVisible('#media-card [data-np=progress]'), 'progress bar for phone track');
    await car.click('#media-card [data-media=toggle]');
    await linkPage.waitForFunction(() => window.__log.includes('media:pause'));
    check(true, 'car play/pause controls the phone app');
    await car.click('#media-card [data-media=next]');
    await linkPage.waitForFunction(() => window.__log.includes('media:next'));
    check(true, 'car next-track controls the phone app');
    // Google Maps navigating on the phone → turn shown on the car map
    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'phoneNav', active: true, app: 'Google Maps', title: '200 m', text: 'Turn right onto MG Road', sub: '12 min · 4.3 km · 3:05 pm', icon: null }));
    if (await car.isVisible('#btn-stop-nav')) await car.click('#btn-stop-nav'); // Car-Auto's own route would take priority
    await car.waitForSelector('#phone-nav:not([hidden])');
    check((await car.textContent('#phone-nav')).includes('Turn right onto MG Road') && (await car.textContent('#phone-nav')).includes('Google Maps'), "Google Maps directions from the phone shown on the car");
    await car.screenshot({ path: `${SHOTS}/car-phone-nav.png` });
    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'phoneNav', active: false }));
    await car.waitForSelector('#phone-nav', { state: 'hidden' });
    check(true, 'directions banner goes away when Google Maps stops navigating');

    await car.click('.rail [data-view=phone]');
    await car.waitForFunction(() => document.querySelector('#contact-list').textContent.includes('Alice'));
    check(true, 'starred phone contacts appear in Favorites');
    await car.click('[data-ptab=recents]');
    await car.waitForSelector('.row-call.missed');
    check((await car.textContent('#synced-list')).includes('Alice'), 'recent calls synced from phone');
    await car.click('[data-ptab=all]');
    await car.waitForFunction(() => document.querySelector('#synced-list').textContent.includes('Bob'));
    await car.screenshot({ path: `${SHOTS}/car-contacts.png` });
    await car.click('#synced-list [data-num="222"]');
    await linkPage.waitForFunction(() => window.__log.includes('call:222'));
    check(true, 'tapping a contact places the call on the phone');
    await car.click('.rail [data-view=home]');

    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'call', state: 'ringing', number: '222', name: 'Bob' }));
    await car.waitForSelector('#call-overlay:not([hidden])');
    check((await car.textContent('#call-name')) === 'Bob', 'incoming call screen shows the caller');
    await car.waitForTimeout(200);
    await car.screenshot({ path: `${SHOTS}/car-incoming-call.png` });
    await car.click('[data-call=answer]');
    await linkPage.waitForFunction(() => window.__log.includes('action:answer'));
    check(true, 'Answer button answers on the phone');
    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'call', state: 'active', number: '222', name: 'Bob', since: Date.now() - 65000 }));
    await car.waitForSelector('#call-bar:not([hidden])');
    check(/1:0\d/.test(await car.textContent('#call-timer')), 'in-call bar shows the call timer');
    await car.screenshot({ path: `${SHOTS}/car-in-call.png` });
    await car.click('#call-bar [data-call=end]');
    await linkPage.waitForFunction(() => window.__log.includes('action:end'));
    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'call', state: 'idle' }));
    await car.waitForSelector('#call-bar', { state: 'hidden' });
    check(true, 'hanging up clears the call bar');
    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'media', media: { title: 'Song B', artist: 'Artist B', app: 'YouTube Music', playing: true, duration: 0, position: 0, artKey: 'b' } }));
    await car.waitForFunction(() => document.querySelector('#media-card [data-np=title]').textContent === 'Song B');
    check(true, 'track changes on the phone update the car');
    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'media', media: null }));
    await car.waitForTimeout(300);
    check(await car.textContent('#media-card [data-np=title]') === 'Song B', 'a gap between songs keeps the last song on screen (no flicker to "Nothing playing")');
    await car.screenshot({ path: `${SHOTS}/car-phone-media.png` });
    // Standard edition of the phone app: controls only, no track info
    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'media', media: { title: 'Music on your phone', artist: '', app: 'Phone', playing: false, duration: 0, keysOnly: true, artKey: 'keys', art: null } }));
    await car.waitForFunction(() => document.querySelector('#media-card [data-np=title]').textContent === 'Music on your phone');
    await linkPage.evaluate(() => { window.__log.length = 0; });
    await car.click('#media-card [data-media=toggle]');
    await linkPage.waitForFunction(() => window.__log.includes('media:toggle'));
    check(await car.getAttribute('#media-card [data-media=toggle]', 'aria-label') === 'Pause', 'standard phone app: car play button toggles phone music');

    // Messages from phone apps (WhatsApp, SMS…) with replies
    await linkPage.evaluate(() => window.carautoNative.onEvent({ type: 'message', id: 'wa1', app: 'WhatsApp', from: 'Dave', text: 'Where are you?', canReply: true, time: Date.now() }));
    await car.waitForSelector('#message-overlay:not([hidden])');
    check((await car.textContent('#message-overlay .from')).includes('WhatsApp') && await car.isVisible('[data-hu=reply]'), 'WhatsApp message pops up on the car with Reply');
    await car.waitForTimeout(250);
    await car.screenshot({ path: `${SHOTS}/car-message.png` });
    await car.click('[data-hu=reply]');
    await car.waitForSelector('#reply-sheet:not([hidden])');
    await car.screenshot({ path: `${SHOTS}/car-reply.png` });
    await car.click('#reply-quick [data-q="0"]');
    await linkPage.waitForFunction(() => window.__log.includes('reply:wa1:On my way'));
    check(true, 'quick reply is sent through the phone app');
    const replyCmd = await car.evaluate(async () => (await import('./js/car/voice.js')).parseCommand('reply I will be there in 5 minutes'));
    check(replyCmd.cmd === 'reply' && replyCmd.text === 'i will be there in 5 minutes', 'voice: "reply …"');
    await car.evaluate(() => window.carauto.ctx.voiceCmd.execute('reply see you soon'));
    await linkPage.waitForFunction(() => window.__log.includes('reply:wa1:see you soon'));
    check(true, 'voice reply goes to the latest message');
    await car.click('.taskbar [data-view=messages]');
    await car.click('#btn-load-sms');
    await car.waitForFunction(() => document.querySelector('#message-list').textContent.includes('Carol'));
    await car.click('.msg[data-sms="0"] [data-act=reply]');
    await car.click('#reply-quick [data-q="1"]');
    await linkPage.waitForFunction(() => window.__log.some((l) => l.startsWith('sms:+9198:')));
    check(true, 'text messages listed from the phone and answered by SMS');
    await car.goBack();

    // The phone's own music library
    await car.click('.rail [data-view=music]');
    await car.click('#music-tabs [data-tab=phone]');
    await car.waitForFunction(() => document.querySelector('#music-list').textContent.includes('Local Song Two'));
    await car.click('#music-list .track[data-i="1"]');
    await linkPage.waitForFunction(() => window.__log.includes('play:[11,12]:1'));
    check(true, "car's Music app plays songs stored on the phone");
    await car.screenshot({ path: `${SHOTS}/car-phone-library.png` });
    await car.click('.rail [data-view=home]');

    // ---------------- Car-Auto Dash (Android stereo app) ----------------
    console.log('Car-Auto Dash (native stereo bridge, simulated)');
    const dashCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' });
    await mockNetwork(dashCtx);
    const dash = await dashCtx.newPage();
    dash.on('pageerror', (e) => errors.push(`dash: ${e.message}`));
    await dash.addInitScript((icon) => {
      window.__log = [];
      window.CarAutoNative = {
        listApps: () => JSON.stringify([
          { pkg: 'com.google.android.apps.maps', label: 'Maps', icon },
          { pkg: 'com.spotify.music', label: 'Spotify', icon },
          { pkg: 'com.waze', label: 'Waze', icon },
        ]),
        launchApp: (p) => { window.__log.push(`launch:${p}`); return true; },
        openUrl: (u) => window.__log.push(`url:${u}`),
        dial: (n) => window.__log.push(`dial:${n}`),
        startVoice: () => setTimeout(() => {
          window.carautoNative.onEvent({ type: 'voice', partial: 'open spo' });
          window.carautoNative.onEvent({ type: 'voice', final: 'open spotify' });
        }, 50),
        stopVoice: () => {},
        setMediaState: () => {},
        getAutoStart: () => true,
        setAutoStart: (v) => window.__log.push(`autostart:${v}`),
        needsOverlayPermission: () => true,
        openSettings: (w) => window.__log.push(`settings:${w}`),
        getBtMedia: () => 'null',
        lanStart: (c) => window.__log.push(`lan:start:${c}`),
        setMediaSource: (local) => window.__log.push(`source:${local}`),
        bringToFront: () => window.__log.push('front'),
        stereoCallAction: (a) => { window.__log.push(`stereo-call:${a}`); return true; },
        getLocalContacts: () => JSON.stringify([{ name: 'Stereo Sam', number: '555 0101', starred: false }]),
        getLocalRecents: () => JSON.stringify([{ name: 'Stereo Sam', number: '555 0101', type: 'in', date: Date.now() - 3600000 }]),
        lanSend: (id, t) => window.__log.push(`lan:send:${id}:${JSON.parse(t).t}`),
        lanClose: (id) => window.__log.push(`lan:close:${id}`),
        lanStop: () => {},
        btCmd: (c) => window.__log.push(`bt:${c}`),
        btInfoAllowed: () => false,
        allowBtInfo: () => window.__log.push('bt:info'),
        bluetoothAppName: () => 'BT Music',
        switchToBluetooth: () => { window.__log.push('bt:switch'); return true; },
        isDefaultHome: () => true,
        overlayAllowed: () => true,
        callOverlay: (j) => window.__log.push(`overlay:${JSON.parse(j).state}`),
        hotspotInfo: () => JSON.stringify({ ssid: 'CarStereo', pass: 'secret123', on: true }),
      };
    }, `data:image/png;base64,${PNG.toString('base64')}`);
    await dash.addInitScript(() => {
      const now = Date.now();
      // previous drive that ended 30 minutes ago (stereo was off since)
      localStorage.setItem('carauto.trip', JSON.stringify({ start: now - 90 * 60000, lastSeen: now - 30 * 60000, dist: 12000, moving: 2400, idle: 600, maxSpeed: 20, lastFix: null }));
    });
    await dash.goto(`${BASE}/car.html?transport=local`);
    await dash.waitForFunction(() => window.carauto?.ctx?.vehicle);
    const st = await dash.evaluate(() => window.carauto.ctx.vehicle._state());
    check(st.v.trips.length === 1 && st.v.trips[0].dist === 12000 && Date.now() - st.trip.start < 60000, 'stereo off >10 min starts a new trip and saves the old one');

    // Music playing on the phone shows automatically (any stereo Bluetooth app name)
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'btmedia', media: { title: 'Auto Song', artist: 'Some Artist', app: 'Music', pkg: 'com.vendor.player', bluetooth: false, playing: true, duration: 0, artKey: 'auto', art: null } }));
    await dash.waitForFunction(() => document.querySelector('#media-card [data-np=title]').textContent === 'Auto Song');
    check(true, 'phone music shows on the dashboard automatically');
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'btmedia', media: null }));

    // Stereo Bluetooth app shares no song info, but sound is playing: still shows
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'btmedia', media: { title: '', artist: '', app: 'BT Music', pkg: 'com.vendor.bt', bluetooth: true, generic: true, playing: true, duration: 0, artKey: '||generic', art: null } }));
    await dash.waitForFunction(() => document.querySelector('#media-card [data-np=title]').textContent === 'Bluetooth audio');
    check((await dash.textContent('#media-card [data-np=sub]')).includes('Playing from your phone')
      && await dash.getAttribute('#media-card [data-media=toggle]', 'aria-label') === 'Pause', 'Bluetooth sound without song info shows as "Bluetooth audio" with Pause');
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'btmedia', media: null }));

    // Android Auto layout: media card on the left, map in the middle, rail on the right
    const lay = await dash.evaluate(() => ({
      media: document.querySelector('#media-card').getBoundingClientRect().left,
      map: document.querySelector('#view-map').getBoundingClientRect().left,
      rail: document.querySelector('.taskbar').getBoundingClientRect().left,
    }));
    check(lay.media < lay.map && lay.map < lay.rail, 'Android Auto layout: media | map | app rail');

    // Phone battery and signal on the rail (from the Bluetooth phone connection)
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'phoneStatus', from: 'bluetooth', signal: 3, battery: 80 }));
    check((await dash.textContent('#rail-status')).includes('80%') && await dash.isVisible('#rail-status .sig'), 'phone signal and battery shown on the rail');
    await dash.evaluate(() => window.carauto.ctx.bus.emit('phone:status', { from: 'link', battery: 64, charging: true, sims: [{ slot: 1, signal: 4, net: '5G', carrier: 'Jio' }, { slot: 2, signal: 2, net: '4G', carrier: 'Airtel' }] }));
    check(await dash.locator('#rail-status .sig').count() === 2 && (await dash.textContent('#rail-status')).includes('5G'), 'dual SIM: signal bars for both SIMs');
    await dash.screenshot({ path: `${SHOTS}/dash-aa-layout.png` });

    // Google Maps navigating on the phone: turns shown on the car
    await dash.evaluate(() => window.carauto.ctx.bus.emit('phone:linked', true));
    const shared = await dash.evaluate(() => [
      window.carauto.ctx.parseShared('Lalbagh Botanical Garden\nMavalli, Bengaluru, Karnataka\nhttps://maps.app.goo.gl/abc123'),
      window.carauto.ctx.parseShared('https://www.google.com/maps/search/?api=1&query=12.9507,77.5848'),
    ]);
    check(shared[0].query === 'Lalbagh Botanical Garden, Mavalli, Bengaluru, Karnataka' && !shared[0].coord
      && shared[1].coord && Math.abs(shared[1].coord.lat - 12.9507) < 1e-6, 'place shared from Google Maps is understood (name/address or coordinates)');

    // Stereo Home button returns to the dashboard
    await dash.click('.taskbar [data-view=apps]');
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'home' }));
    check(await dash.isHidden('#view-apps'), 'stereo Home button goes back to the dashboard');

    // Phone connects over Bluetooth: the stereo switches to Bluetooth audio by itself
    const btBefore = await dash.evaluate(() => window.__log.length);
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'btConnected', name: 'Phone' }));
    await dash.waitForTimeout(3000);
    check((await dash.evaluate((n) => window.__log.slice(n), btBefore)).includes('bt:switch'), 'phone connecting over Bluetooth switches the stereo to Bluetooth audio');
    // ...but only once per trip: playing again later doesn't open the stereo's Bluetooth page again
    const again = await dash.evaluate(() => window.carauto.ctx.music.ensureBluetoothAudio());
    check(again === false, "the stereo's Bluetooth page isn't opened again on every song");

    // A phone on the Bluetooth link gets the stereo's Wi-Fi; one already on Wi-Fi doesn't
    const wBefore = await dash.evaluate(() => window.__log.length);
    await dash.evaluate(() => {
      const hello = JSON.stringify({ t: 'hello', name: 'Phone', caps: { native: true, wifiJoin: true } });
      window.carautoNative.onEvent({ type: 'lan', ev: 'open', id: 100001 });
      window.carautoNative.onEvent({ type: 'lan', ev: 'msg', id: 100001, data: hello });
      window.carautoNative.onEvent({ type: 'lan', ev: 'open', id: 7 });
      window.carautoNative.onEvent({ type: 'lan', ev: 'msg', id: 7, data: hello });
    });
    const wlog = await dash.evaluate((n) => window.__log.slice(n), wBefore);
    check(wlog.includes('lan:send:100001:carWifi') && !wlog.includes('lan:send:7:carWifi'), "Bluetooth phone is sent the stereo's Wi-Fi hotspot (Wi-Fi phone isn't)");
    await dash.evaluate(() => { window.carautoNative.onEvent({ type: 'lan', ev: 'close', id: 100001 }); window.carautoNative.onEvent({ type: 'lan', ev: 'close', id: 7 }); });

    // Map settings from the map
    await dash.click('#btn-map-settings');
    await dash.waitForSelector('#view-settings:not([hidden])');
    check(await dash.isVisible('#map-card') && await dash.isVisible('#offline-card') && await dash.isVisible('#set-headingup'), 'map ⚙ opens Map & navigation and Offline maps settings');
    const hu0 = await dash.evaluate(() => window.carauto.ctx.nav.getHeadingUp());
    await dash.click('#set-headingup');
    check(await dash.evaluate(() => window.carauto.ctx.nav.getHeadingUp()) === !hu0, 'heading-up setting works');
    await dash.click('#set-headingup');
    await dash.screenshot({ path: `${SHOTS}/dash-map-settings.png` });
    await dash.goBack();
    await dash.click('.taskbar [data-view=apps]');
    await dash.waitForSelector('#stereo-apps .launch');
    check(await dash.locator('#stereo-apps .launch').count() === 3, 'app grid lists apps installed on the stereo');
    await dash.waitForTimeout(200);
    await dash.screenshot({ path: `${SHOTS}/dash-apps.png` });
    await dash.click('#stereo-apps .launch:nth-child(3)');
    check((await dash.evaluate(() => window.__log)).includes('launch:com.waze'), 'tapping an app launches it');
    await dash.click('.taskbar [data-view=apps]');
    await dash.click('[data-open=aa]');
    check((await dash.evaluate(() => window.__log)).includes('launch:com.andrerinas.headunitrevived'), 'Android Auto tile opens Open Headunit');
    const aaVoice = await dash.evaluate(async () => (await import('./js/car/voice.js')).parseCommand('Start Android Auto').cmd);
    check(aaVoice === 'androidAuto', 'voice: "start Android Auto"');
    check(await dash.evaluate(() => window.carauto.back()) === true, 'Back key closes the open app');
    check(await dash.evaluate(() => window.carauto.back()) === false, 'Back on the dashboard is ignored (launcher stays)');
    await dash.click('#btn-voice');
    await dash.waitForFunction(() => window.__log.includes('launch:com.spotify.music'));
    check(true, 'voice "open Spotify" launches the stereo app');
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'media', cmd: 'next' }));
    await dash.click('.taskbar [data-view=apps]');
    await dash.click('[data-open=settings]');
    check(await dash.isVisible('#native-card') && await dash.isVisible('#btn-overlay') && !(await dash.isVisible('#get-app-card')), 'native settings (auto-start, home screen) shown in the app');
    await dash.waitForSelector('#pair-qr svg', { state: 'attached' });
    check((await dash.textContent('#pair-url')).startsWith('carauto://pair?code='), 'stereo app QR opens Car-Auto Link (carauto:// link)');
    check((await dash.textContent('#pair-help')).includes('Scan QR code'), 'pairing help tells you to scan in Car-Auto Link');
    await dash.fill('#set-webaddress', 'https://my-car.netlify.app');
    await dash.press('#set-webaddress', 'Enter');
    await dash.locator('#set-webaddress').blur();
    await dash.waitForFunction(() => document.querySelector('#pair-url').textContent.startsWith('https://my-car.netlify.app/phone.html'));
    check(true, 'with a web address set, the QR code uses it (works for iPhones)');
    await dash.click('#set-autostart');

    // Direct local-network link (stereo app's local server)
    await dash.waitForFunction(() => window.__log.some((l) => l.startsWith('lan:start:')));
    check(true, 'stereo app starts the local server with the pairing code');
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'lan', ev: 'open', id: 7 }));
    await dash.waitForFunction(() => window.__log.includes('lan:send:7:welcome'));
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'lan', ev: 'msg', id: 7, data: JSON.stringify({ t: 'hello', name: 'Pixel', caps: { native: true } }) }));
    await dash.waitForFunction(() => document.querySelector('#tile-link').textContent.includes('1 phone'));
    check(true, 'phone connected over the local network is linked on the car');
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'lan', ev: 'close', id: 7 }));
    await dash.waitForFunction(() => !document.querySelector('#tile-link').textContent.includes('1 phone'));
    check(true, 'local link disconnect is handled');

    // Voice typing in the map search bar (native speech recognition)
    await dash.evaluate(() => { window.CarAutoNative.startVoice = () => setTimeout(() => window.carautoNative.onEvent({ type: 'voice', final: 'take me to city airport' }), 50); });
    await dash.click('.taskbar [data-view=home]');
    await dash.click('#nav-search-mic');
    await dash.waitForFunction(() => document.querySelector('#nav-search input').value === 'city airport');
    await dash.waitForSelector('#nav-results .result');
    check(true, 'map search mic: spoken place fills the search bar and shows results');
    await dash.screenshot({ path: `${SHOTS}/dash-voice-search.png` });

    // Suggestions while typing, without pressing search
    await dash.fill('#nav-search input', '');
    await dash.type('#nav-search input', 'Phoe', { delay: 40 });
    await dash.waitForFunction(() => document.querySelector('#nav-results').textContent.includes('Phoe Mall'));
    check(true, 'map search shows suggestions while typing');
    await dash.screenshot({ path: `${SHOTS}/dash-suggest.png` });
    await dash.evaluate(([lat, lon]) => window.carauto.ctx.nav.ingest({ lat, lon, speed: 0, acc: 5, time: Date.now() }, 'device'), [A[1], A[0]]);
    await dash.click('#nav-results .result[data-i="0"]');
    await dash.waitForSelector('#route-preview:not([hidden])');
    check((await dash.textContent('#route-preview')).includes('Phoe Mall'), 'tapping a suggestion opens the route preview');
    await dash.click('#route-preview [data-act=cancel]');

    // Voice search failure must not swallow the next voice command
    await dash.evaluate(() => { window.CarAutoNative.startVoice = () => setTimeout(() => window.carautoNative.onEvent({ type: 'voice', error: 'error-2' }), 30); });
    await dash.click('#nav-search-mic');
    await dash.waitForFunction(() => /internet/i.test(document.querySelector('#toast')?.textContent || ''));
    check(true, 'voice failure explains the reason (needs internet)');
    await dash.evaluate(() => { window.CarAutoNative.startVoice = () => setTimeout(() => window.carautoNative.onEvent({ type: 'voice', final: 'open music' }), 30); });
    await dash.click('#btn-voice');
    await dash.waitForSelector('#view-music:not([hidden])');
    check(true, 'next voice command still runs after a failed voice search');
    await dash.click('.taskbar [data-view=home]');

    // Stereo voice service that never answers: timeout, then offer offline voice
    await dash.evaluate(() => {
      window.CarAutoNative.startVoice = () => window.__log.push('voice:start'); // never responds
      window.CarAutoNative.voiceStatus = () => JSON.stringify({ google: true, offline: false, downloading: false, engine: 'auto' });
      window.CarAutoNative.downloadOfflineVoice = () => window.__log.push('voice:download');
      window.CarAutoNative.setVoiceEngine = (e) => window.__log.push(`voice:engine:${e}`);
    });
    await dash.click('#nav-search-mic');
    check(await dash.isVisible('#voice-overlay') && /Starting voice/.test(await dash.textContent('#voice-transcript')), 'map mic opens the voice panel ("Starting voice…")');
    await dash.click('#nav-search-mic'); // tapping again restarts instead of silently closing
    check(await dash.isVisible('#voice-overlay'), 'second tap on the map mic starts again (no silent close)');
    const dlgMsg = await new Promise((resolve) => {
      const t = setTimeout(() => { dash.off('dialog', onDlg); resolve(null); }, 15000);
      async function onDlg(d) {
        const m = d.message();
        if (/didn't respond/.test(m)) { clearTimeout(t); dash.off('dialog', onDlg); await d.accept(); resolve(m); } else await d.dismiss(); // e.g. the one-time now-playing question
      }
      dash.on('dialog', onDlg);
    });
    check(/didn't respond/.test(dlgMsg || '') && /offline voice/i.test(dlgMsg || ''), 'no answer from the stereo voice service: offers offline voice');
    await dash.waitForFunction(() => window.__log.includes('voice:download'));
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'voiceModel', progress: 100, done: true }));
    await dash.waitForFunction(() => window.__log.includes('voice:engine:offline'));
    check(true, 'after download, offline voice becomes the voice engine');

    // Compass toggles heading-up / north-up even without a route
    await dash.evaluate(() => window.carauto.ctx.nav.setHeadingUp(false));
    await dash.click('#btn-compass');
    check(await dash.evaluate(() => window.carauto.ctx.nav.getHeadingUp()) === true && await dash.evaluate(() => document.querySelector('#btn-compass').classList.contains('active')), 'compass turns heading-up on (no route needed), shown in blue');
    await dash.evaluate(() => window.carauto.ctx.nav.ingest({ lat: 12.9716, lon: 77.5946, heading: 90, speed: 8, acc: 5, time: Date.now() }, 'device'));
    await dash.waitForTimeout(1500);
    const hb = await dash.evaluate(() => window.carauto.ctx.nav.map.getBearing());
    check(Math.abs(hb) > 20, `heading-up turns the map with the car (bearing ${Math.round(hb)}°)`);
    await dash.click('#btn-compass');
    await dash.waitForTimeout(600);
    check(Math.round(await dash.evaluate(() => window.carauto.ctx.nav.map.getBearing())) === 0 && !(await dash.evaluate(() => window.carauto.ctx.nav.getHeadingUp())), 'compass back to north-up');

    // Play via Bluetooth (stereo's Bluetooth app)
    await dash.click('.taskbar [data-view=music]');
    await dash.click('#music-tabs [data-tab=bt]');
    await dash.waitForSelector('.bt-panel');
    check((await dash.textContent('.bt-panel')).includes('BT Music') && await dash.isVisible('[data-bt=info]'), 'Bluetooth tab: switch button names the stereo BT app, offers song info');
    await dash.click('[data-bt=switch]');
    let dlog = await dash.evaluate(() => window.__log);
    check(dlog.includes('bt:switch') && dlog.includes('bt:play'), 'Play via Bluetooth switches the stereo and starts the phone');
    check((await dash.textContent('.music-side [data-np=title]')) === 'Bluetooth audio', 'now playing shows Bluetooth audio');
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'btmedia', media: { title: 'BT Song', artist: 'BT Artist', app: 'BT Music', pkg: 'com.syu.bt', bluetooth: true, playing: true, duration: 240000, position: 1000, artKey: 'x', art: null } }));
    await dash.waitForFunction(() => document.querySelector('.music-side [data-np=title]').textContent === 'BT Song');
    check((await dash.textContent('.music-side [data-np=sub]')).includes('Bluetooth'), 'song info from the stereo Bluetooth app shown');
    await dash.click('.music-side [data-media=next]');
    await dash.click('.music-side [data-media=toggle]');
    dlog = await dash.evaluate(() => window.__log);
    check(dlog.includes('bt:next') && dlog.includes('bt:pause'), 'controls go to the phone over Bluetooth');
    await dash.screenshot({ path: `${SHOTS}/dash-bluetooth.png` });
    check((await dash.evaluate(() => window.__log)).includes('source:false'), 'Bluetooth/phone audio: Car-Auto steps aside so the stereo plays it');

    // Contacts without Car-Auto Link: the stereo's own synced contacts
    await dash.click('.taskbar [data-view=phone]');
    await dash.click('[data-ptab=all]');
    await dash.waitForFunction(() => document.querySelector('#synced-list').textContent.includes('Stereo Sam'));
    check(true, "contacts from the stereo's Bluetooth phone book shown when Link isn't connected");
    await dash.click('[data-ptab=recents]');
    check((await dash.textContent('#synced-list')).includes('Stereo Sam'), 'call history from the stereo shown');
    await dash.click('.taskbar [data-view=home]');

    // Calls from the stereo's own Bluetooth phone app
    const logStart = await dash.evaluate(() => window.__log.length);
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'stereoCall', state: 'ringing', name: 'Stereo Sam', number: '5550101' }));
    await dash.waitForSelector('#call-overlay:not([hidden])');
    let clog = (await dash.evaluate(() => window.__log)).slice(logStart);
    check((await dash.textContent('#call-name')) === 'Stereo Sam' && clog.includes('overlay:ringing'), "stereo's incoming call: Car-Auto's call card floats over the stereo's own call screen");
    await dash.click('[data-call=answer]');
    clog = (await dash.evaluate(() => window.__log)).slice(logStart);
    check(clog.includes('stereo-call:answer'), "Answer works through the stereo's phone app");
    await dash.evaluate(() => window.carautoNative.onEvent({ type: 'stereoCall', state: 'idle' }));
    await dash.waitForSelector('#call-overlay', { state: 'hidden' });

    const btVoice = await dash.evaluate(async () => (await import('./js/car/voice.js')).parseCommand('play bluetooth').cmd);
    check(btVoice === 'bluetooth', 'voice: "play bluetooth"');
    check((await dash.evaluate(() => window.__log)).includes('autostart:false'), 'auto-start toggle reaches the app');
    await dashCtx.close();

    // Phone side: looks for the car on the local network first, then falls back to the internet
    const lanPage = await context.newPage();
    await lanPage.goto(`${BASE}/index.html?choose`);
    const statuses = await lanPage.evaluate(async () => {
      const { PhoneClient } = await import('./js/link.js');
      const seen = [];
      const asked = [];
      const fake = { discoverCar: (c) => { asked.push(c); setTimeout(() => client.lanFound(''), 100); } };
      const client = new PhoneClient('WAXR-QZDF', { transport: 'peer', lan: fake });
      client.on('status', (s) => seen.push(s.message || s.state));
      client.start();
      await new Promise((r) => setTimeout(r, 700));
      client.stop();
      return { seen, asked };
    });
    check(statuses.asked[0] === 'WAXR-QZDF' && statuses.seen.some((m) => /nearby/i.test(m)) && statuses.seen.some((m) => /internet/i.test(m)),
      `phone tries the local network, then the internet (${statuses.seen.join(' → ')})`);
    const btRun = await lanPage.evaluate(async () => {
      const { PhoneClient } = await import('./js/link.js');
      const seen = [];
      const sent = [];
      const fake = {
        discoverCar: () => setTimeout(() => client.lanFound(''), 50),
        btConnect: () => setTimeout(() => client.btEvent({ ev: 'open', device: 'Car stereo' }), 50),
        btSend: (t) => sent.push(JSON.parse(t).t),
        btClose: () => {},
      };
      const client = new PhoneClient('WAXR-QZDF', { transport: 'peer', lan: fake, name: 'Phone' });
      client.on('status', (s) => seen.push(s.message || s.state));
      client.start();
      await new Promise((r) => setTimeout(r, 400));
      const via = client.via;
      client.btEvent({ ev: 'msg', data: JSON.stringify({ t: 'welcome', carName: 'Car' }) });
      client.stop();
      return { seen, sent, via };
    });
    check(btRun.via === 'bluetooth' && btRun.sent.includes('hello') && btRun.seen.some((m) => /bluetooth/i.test(m)),
      `falls back to Bluetooth when the hotspot isn't found (${btRun.seen.join(' → ')})`);

    // Like wireless Android Auto: over Bluetooth the car sends its Wi-Fi, the
    // phone joins it and moves the link to Wi-Fi without dropping.
    const wifiRun = await lanPage.evaluate(async () => {
      const { PhoneClient } = await import('./js/link.js');
      const log = [];
      let lanReady = false;
      class FakeWs {
        constructor(url) { log.push(`ws:${url}`); this.readyState = 0; setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 30); }
        send(t) { log.push(`ws:send:${JSON.parse(t).t}`); }
        close() { log.push('ws:close'); }
      }
      window.WebSocket = FakeWs;
      const fake = {
        discoverCar: () => setTimeout(() => client.lanFound(lanReady ? '192.168.43.1:47800' : ''), 30),
        btConnect: () => setTimeout(() => client.btEvent({ ev: 'open' }), 30),
        btSend: (t) => log.push(`bt:send:${JSON.parse(t).t}`),
        btClose: () => log.push('bt:close'),
        joinCarWifi: (ssid, pass) => { log.push(`join:${ssid}:${pass}`); lanReady = true; setTimeout(() => client.carWifiEvent({ type: 'carWifi', state: 'connected', ssid }), 30); },
      };
      const client = new PhoneClient('WAXR-QZDF', { transport: 'peer', lan: fake, name: 'Phone', caps: { native: true, wifiJoin: true } });
      client.start();
      await new Promise((r) => setTimeout(r, 300));
      client.btEvent({ ev: 'msg', data: JSON.stringify({ t: 'carWifi', ssid: 'CarStereo', pass: 'secret123' }) });
      await new Promise((r) => setTimeout(r, 400));
      const via = client.via;
      client.stop();
      return { log, via };
    });
    check(wifiRun.via === 'lan' && wifiRun.log.includes('join:CarStereo:secret123') && wifiRun.log.includes('ws:send:hello') && wifiRun.log.includes('bt:close')
      && wifiRun.log.indexOf('ws:send:hello') < wifiRun.log.indexOf('bt:close'),
      `phone joins the car's Wi-Fi from Bluetooth and moves the link onto it (${wifiRun.log.join(', ')})`);
    await lanPage.close();

    // Fallback map for stereos without WebGL
    const rasterCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' });
    await mockNetwork(rasterCtx);
    const raster = await rasterCtx.newPage();
    raster.on('pageerror', (e) => errors.push(`raster: ${e.message}`));
    await raster.goto(`${BASE}/car.html?transport=local&map=raster`);
    await raster.waitForFunction(() => window.carauto?.ctx?.nav);
    check(await raster.evaluate(() => window.carauto.ctx.nav.map.kind) === 'raster' && !(await raster.isVisible('#btn-compass')), 'raster fallback map works (no compass)');
    await rasterCtx.close();

    // Offline maps: download an area
    const fetched = new Set();
    car.on('request', (req) => { const u = req.url(); if (u.includes('tiles.openfreemap.org')) fetched.add(u); });
    car.on('dialog', (d) => d.accept());
    await car.click('.taskbar [data-view=apps]');
    await car.click('[data-open=settings]');
    await car.selectOption('#offline-radius', '10');
    await car.click('#btn-offline-area');
    await car.waitForFunction(() => /saved for offline/.test(document.querySelector('#offline-status').textContent), null, { timeout: 60000 });
    const tileUrls = [...fetched].filter((u) => /\/planet\/[^/]+\/\d+\/\d+\/\d+\.pbf/.test(u));
    const fontUrls = [...fetched].filter((u) => u.includes('/fonts/'));
    check(tileUrls.length > 100 && fontUrls.length >= 10, `offline download fetches tiles (${tileUrls.length}) and label fonts (${fontUrls.length})`);
    await car.screenshot({ path: `${SHOTS}/car-offline.png` });
    await car.goBack();

    // No internet and nothing saved: a message instead of a blank map
    const offCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' });
    await mockNetwork(offCtx);
    await offCtx.route(/tiles\.openfreemap\.org/, (r) => r.abort('internetdisconnected'));
    const offPage = await offCtx.newPage();
    await offPage.goto(`${BASE}/car.html?transport=local`);
    await offPage.waitForSelector('#map-offline:not([hidden])', { timeout: 15000 });
    check(true, 'offline without saved map shows a message, not a blank screen');
    await offCtx.close();

    // Unpaired phone view
    const fresh = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await fresh.goto(`${BASE}/phone.html`);
    check(await fresh.isVisible('#pair-form'), 'unpaired phone shows pairing form');
    await fresh.screenshot({ path: `${SHOTS}/phone-pair.png` });

    // The offline cache must never serve APK downloads (stale versions).
    const swSrc = require('fs').readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
    check(/pathname\.includes\('\/apk\/'\)[\s\S]*return;/.test(swSrc), 'service worker skips APK downloads');

    const landing = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await landing.goto(`${BASE}/index.html`);
    check(await landing.locator('.choice').count() === 2, 'landing page offers car / phone');
    await landing.screenshot({ path: `${SHOTS}/landing.png` });

    check(errors.length === 0, `no JavaScript errors${errors.length ? `:\n    ${errors.join('\n    ')}` : ''}`);
  } catch (e) {
    failures++;
    console.error(e);
    if (errors.length) console.error(errors.join('\n'));
  } finally {
    await browser.close();
    server.kill();
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})();
