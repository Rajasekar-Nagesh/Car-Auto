// Hands-free voice commands (Web Speech API; needs an internet connection
// on most Android devices).

import { $, toast, fmtClock, openExternal } from '../common.js';

export function parseCommand(text) {
  const t = text.toLowerCase().trim().replace(/[.!?]+$/, '');
  let m;
  if (/^(stop|cancel|end) (the )?(navigation|navigating|route|directions)$/.test(t)) return { cmd: 'stopNav' };
  if ((m = t.match(/^(?:navigate|directions|drive|take me|go|get me|route) (?:to )?(?:the )?(home|work)$/))) return { cmd: 'place', place: m[1] };
  if (/^(go|take me|drive|navigate) home$/.test(t)) return { cmd: 'place', place: 'home' };
  if ((m = t.match(/^(?:navigate to|directions to|take me to|drive to|go to|get me to|find|where is|show me) (.+)$/))) return { cmd: 'navigate', query: m[1] };
  if (/^(answer|pick up|accept)( it| the call| call)?$/.test(t)) return { cmd: 'callAction', action: 'answer' };
  if (/^(decline|reject|ignore)( it| the call| call)?$/.test(t)) return { cmd: 'callAction', action: 'decline' };
  if (/^(hang up|end( the)? call)$/.test(t)) return { cmd: 'callAction', action: 'end' };
  if (/^(read|play)( my| the)?( new| latest)? (messages|texts|notifications)$/.test(t)) return { cmd: 'readMessages' };
  if ((m = t.match(/^(?:reply|respond|answer)(?: with| saying| that)? (.+)$/))) return { cmd: 'reply', text: m[1] };
  if ((m = t.match(/^(?:call|dial|phone|ring) (.+)$/))) return { cmd: 'call', who: m[1] };
  if (/^(pause|stop)( the)?( music| radio| playback)?$/.test(t)) return { cmd: 'pause' };
  if (/^(next|skip)( song| track| station)?$/.test(t)) return { cmd: 'next' };
  if (/^(previous|back|go back|last)( song| track| station)?$/.test(t)) return { cmd: 'prev' };
  if (/^(volume up|louder|turn it up)$/.test(t)) return { cmd: 'volume', delta: 0.15 };
  if (/^(volume down|quieter|softer|turn it down)$/.test(t)) return { cmd: 'volume', delta: -0.15 };
  if (/^(play|resume)( music| the music| radio| the radio)?$/.test(t)) return { cmd: 'play' };
  if (/^(play |use |switch to )?(via |from |over )?(bluetooth|bt)( music| audio)?$/.test(t)) return { cmd: 'bluetooth' };
  if ((m = t.match(/^play (.+?)(?: radio| station)?$/))) return { cmd: 'playSearch', query: m[1] };
  if (/what time is it|what's the time|tell me the time/.test(t)) return { cmd: 'time' };
  if (/^(trip|vehicle)( info| status| summary| details)?$|how far (have i|did i) (driven|drive|gone)|what('s| is) my mileage|how long have i been driving/.test(t)) return { cmd: 'trip' };
  if (/how (long|far)|when (will|do) (we|i) arrive|eta/.test(t)) return { cmd: 'eta' };
  if (/^(open |show )?(the )?(map|music|phone|home|settings|vehicle)$/.test(t)) return { cmd: 'view', view: t.match(/(map|music|phone|home|settings|vehicle)/)[1] };
  if (/^(start|open|launch|connect)( to)? android auto$/.test(t)) return { cmd: 'androidAuto' };
  if ((m = t.match(/^(?:open|launch|start) (.+)$/))) return { cmd: 'openApp', name: m[1] };
  return { cmd: 'unknown', text: t };
}

export function createVoice(ctx) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const overlay = $('#voice-overlay');
  const transcript = $('#voice-transcript');
  let rec = null;

  async function execute(text) {
    const c = parseCommand(text);
    const { nav, music, phone, settings } = ctx;
    switch (c.cmd) {
      case 'navigate': ctx.voice(`Searching for ${c.query}`); return nav.searchAndGo(c.query, { immediate: true });
      case 'place': {
        const p = settings[c.place];
        if (!p) { ctx.voice(`Set your ${c.place} address in settings first.`); return ctx.showView('settings'); }
        return nav.navigateTo({ ...p, name: c.place === 'home' ? 'Home' : 'Work' }, { immediate: true });
      }
      case 'stopNav': nav.stop(); return ctx.voice('Navigation stopped.');
      case 'call': if (!phone.callByName(c.who)) ctx.voice(`I couldn't find ${c.who} in your favorite contacts.`); return;
      case 'pause': return music.pause();
      case 'play': return music.resume();
      case 'next': return music.next();
      case 'prev': return music.prev();
      case 'volume': return music.setVolume(music.getState().volume + c.delta);
      case 'playSearch':
        if (!(await music.playSearch(c.query))) ctx.voice(`I couldn't find ${c.query}.`);
        return;
      case 'time': return ctx.voice(`It's ${fmtClock()}`);
      case 'eta': {
        const s = nav.getState();
        if (!s.active) return ctx.voice('You are not navigating right now.');
        return ctx.voice(`${s.remainingText} to go. You'll arrive at ${fmtClock(new Date(s.eta))}.`);
      }
      case 'view': return ctx.showView(c.view);
      case 'callAction': return ctx.calls.action(c.action);
      case 'androidAuto': return ctx.startAndroidAuto();
      case 'bluetooth': return ctx.music.useBluetooth({ switchStereo: true });
      case 'trip': return ctx.voice(ctx.vehicle.summary());
      case 'readMessages': return ctx.messages.readLatest();
      case 'reply': return ctx.messages.replyLatest(c.text);
      case 'openApp':
        if (!ctx.openStereoApp?.(c.name)) ctx.voice(`I couldn't find an app called ${c.name}.`);
        return;
      default:
        ctx.voice("Sorry, I didn't get that. Try: navigate to, play, or call.");
    }
  }

  function close() {
    overlay.hidden = true;
    ctx.music.duck(false);
  }

  // Android app on the stereo: native speech recognition.
  const native = window.CarAutoNative?.startVoice ? window.CarAutoNative : null;
  let nativeActive = false;
  let readyTimer = 0;
  let gotSignal = false;
  let pendingPrompt = '';
  function finishNative() {
    nativeActive = false;
    clearTimeout(readyTimer);
    close();
  }

  function startNative(prompt) {
    nativeActive = true;
    gotSignal = false;
    pendingPrompt = prompt || 'Listening… speak now';
    speechSynthesis?.cancel();
    ctx.music.duck(true);
    overlay.hidden = false;
    transcript.textContent = 'Starting voice…';
    // Some stereos have a speech service that never answers: don't wait forever.
    clearTimeout(readyTimer);
    readyTimer = setTimeout(() => {
      if (nativeActive && !gotSignal) {
        native.stopVoice();
        finishNative();
        voiceError('no-response');
      }
    }, 7000);
    native.startVoice(navigator.language || 'en-US');
  }

  // Offline voice (Car-Auto Dash 2.0+): works without Google or internet.
  function offerOffline(reason) {
    if (!native?.downloadOfflineVoice) {
      if (!offeredInstall && confirm(`${reason}\n\nOpen the Play Store to install the Google app (it provides voice recognition)?`)) {
        openExternal('https://play.google.com/store/apps/details?id=com.google.android.googlequicksearchbox');
      }
      offeredInstall = true;
      return toast('You can still type in the search bar.', 5000);
    }
    let st = {};
    try { st = JSON.parse(native.voiceStatus()); } catch { /* old app */ }
    if (st.offline && st.engine !== 'offline') {
      native.setVoiceEngine('offline');
      return toast(`${reason} Switched to offline voice: tap the mic again.`, 6000);
    }
    if (st.downloading) return toast('Offline voice is still downloading…', 4000);
    if (confirm(`${reason}\n\nDownload offline voice? About 36 MB, once. It works without Google and without internet.`)) {
      native.downloadOfflineVoice();
      toast('Downloading offline voice…', 4000);
    } else {
      toast('You can still type in the search bar.', 5000);
    }
  }

  let lastPct = -10;
  ctx.bus.on('native:voiceModel', (ev) => {
    if (ev.error) return toast(`Offline voice download failed: ${ev.error}. Check the internet connection and try again.`, 7000);
    if (ev.done) {
      native.setVoiceEngine('offline');
      ctx.bus.emit('voice:status');
      return toast('✓ Offline voice ready. Tap the mic and speak.', 6000);
    }
    if (ev.progress - lastPct >= 10) { lastPct = ev.progress; toast(`Downloading offline voice… ${ev.progress}%`, 3000); }
  });

  // Plain-language reasons (Android SpeechRecognizer error codes).
  let offeredInstall = false;
  function voiceError(code) {
    dictateCb = null; // a failed map search must not swallow the next voice command
    const msg = {
      'no-match': "Didn't catch that. Try again.",
      'not-allowed': 'Allow the microphone for Car-Auto Dash, then try again.',
      'error-1': 'Voice needs internet: connect the stereo to your phone\'s hotspot.',
      'error-2': 'Voice needs internet: connect the stereo to your phone\'s hotspot.',
      'error-4': 'Voice service not responding. Check the internet connection.',
      'error-3': "The stereo's microphone isn't available.",
      'error-8': 'Voice is busy. Try again in a moment.',
    }[code];
    if (msg) return toast(msg, 5000);
    if (code === 'unavailable') return offerOffline("This stereo has no voice recognition service.");
    if (code === 'no-response') return offerOffline("The stereo's voice service didn't respond.");
    if (code === 'offline-model') return offerOffline('Offline voice needs its language file.');
    toast('Voice recognition failed. Try again.', 4000);
  }
  ctx.bus.on('native:voice', (ev) => {
    if (!nativeActive) return;
    gotSignal = true;
    clearTimeout(readyTimer);
    if (ev.ready) transcript.textContent = pendingPrompt;
    if (ev.partial) transcript.textContent = ev.partial;
    if (ev.error) {
      finishNative();
      voiceError(ev.error);
    } else if (ev.final != null) {
      finishNative();
      handleFinal(ev.final || '');
    }
  });

  // Dictation (message replies): the next recognised phrase goes to a callback.
  let dictateCb = null;
  function handleFinal(text) {
    if (dictateCb) {
      const cb = dictateCb;
      dictateCb = null;
      cb(text);
    } else if (text) {
      execute(text);
    }
  }
  function dictate(cb, prompt = 'Speak your reply…') {
    if (native) {
      // Always a fresh start (never toggles a stuck session off).
      if (nativeActive) { native.stopVoice(); finishNative(); }
      dictateCb = cb;
      startNative(prompt);
      return;
    }
    dictateCb = cb;
    listen();
    transcript.textContent = prompt;
  }

  function listen() {
    if (native) {
      if (nativeActive) { native.stopVoice(); finishNative(); return; }
      startNative();
      return;
    }
    if (!SR) {
      dictateCb = null;
      toast('Voice commands are not supported in this browser. Use Chrome on Android.', 5000);
      return;
    }
    if (rec) { rec.abort(); return; }
    speechSynthesis?.cancel();
    ctx.music.duck(true);
    rec = new SR();
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    let finalText = '';
    overlay.hidden = false;
    transcript.textContent = 'Listening…';
    rec.onresult = (e) => {
      const r = [...e.results].map((x) => x[0].transcript).join(' ');
      transcript.textContent = r;
      if (e.results[e.results.length - 1].isFinal) finalText = r;
    };
    rec.onerror = (e) => {
      voiceError({ 'not-allowed': 'not-allowed', network: 'error-2', 'no-speech': 'no-match', 'audio-capture': 'error-3' }[e.error] || 'other');
    };
    rec.onend = () => {
      rec = null;
      close();
      handleFinal(finalText);
    };
    try { rec.start(); } catch { rec = null; close(); }
  }

  overlay.addEventListener('click', () => {
    if (nativeActive) { native.stopVoice(); finishNative(); }
    rec?.abort();
  });

  return { listen, execute, dictate };
}
