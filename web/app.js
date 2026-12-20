// One page, two views (simple and advanced) sharing a single Bluetooth
// connection and a single log. The view is chosen by the URL hash:
// "#advanced" shows the advanced view, anything else the simple one. Switching
// views never reloads the page, so the toy stays connected.
'use strict';

const App = (() => {
  const MAX_LOG = 500;
  const SWITCH = {
    simple:   { href: '#advanced', text: '⚙ Advanced' },
    advanced: { href: '#',         text: '🧸 Simple' },
  };
  const events = new EventTarget();
  const logs = [];
  const pet = new CloudPet();

  function log(msg, level = '') {
    const entry = { time: new Date(), msg, level };
    logs.push(entry);
    if (logs.length > MAX_LOG) logs.shift();
    console.log(msg);
    events.dispatchEvent(new CustomEvent('log', { detail: entry }));
  }

  function view() { return location.hash === '#advanced' ? 'advanced' : 'simple'; }

  function route() {
    const v = view();
    document.body.dataset.view = v;
    const sw = document.getElementById('switch');
    sw.href = SWITCH[v].href;
    sw.textContent = SWITCH[v].text;
    window.scrollTo(0, 0);
    events.dispatchEvent(new CustomEvent('view', { detail: { view: v } }));
  }

  pet.addEventListener('log', e => log(e.detail.msg, e.detail.level));

  /* ---------- volume: shared by both views, remembered between visits ---------- */
  const VOLUME_KEY = 'cp-volume';
  const DEFAULT_VOLUME = 100;
  function savedVolume() {
    let v = NaN;
    try { v = parseInt(localStorage.getItem(VOLUME_KEY), 10); } catch (e) { /* storage disabled */ }
    return v >= 0 && v <= 255 ? v : DEFAULT_VOLUME;
  }
  async function setVolume(level) {
    try {
      await pet.setVolume(level);
      try { localStorage.setItem(VOLUME_KEY, String(pet.volume)); } catch (e) { /* ignore */ }
    } catch (e) { log('Volume failed: ' + (e.message || e), 'err'); }
  }
  pet.volume = savedVolume();
  // The toy can be quiet after a battery change; start from the last level.
  pet.addEventListener('connected', () => setVolume(savedVolume()));

  /* ---------- paw game: in game mode the paws step through the slots ---------- */
  const SLOTS = 5;
  let pawSlot = 0;   // last slot played by a paw, 0 = none yet
  async function setGameMode(on) {
    try {
      await pet.setGameMode(on);
      pawSlot = 0;
    } catch (e) { log('Game mode failed: ' + (e.message || e), 'err'); }
  }
  pet.addEventListener('paw', e => {
    // Play paw: next slot; the other (record) paw: previous slot. Wraps around.
    const step = e.detail.button === 'play' ? 1 : -1;
    pawSlot = ((pawSlot || (step > 0 ? 0 : 1)) - 1 + step + SLOTS) % SLOTS + 1;
    log(`${e.detail.button} paw → slot ${pawSlot}`);
    if (!pet.uploading) pet.play(pawSlot).catch(err => log('Play failed: ' + (err.message || err), 'err'));
  });

  // The paws only work while this page runs, so keep the screen on.
  let wakeLock = null;
  async function updateWakeLock() {
    const want = pet.gameMode && document.visibilityState === 'visible';
    if (want && !wakeLock && navigator.wakeLock) {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } catch (e) { log('Could not keep the screen on: ' + (e.message || e), 'warn'); }
    } else if (!want && wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }
  pet.addEventListener('gamemode', updateWakeLock);
  document.addEventListener('visibilitychange', updateWakeLock);

  // Called once at the end of the page, after both views are wired up.
  function start() {
    window.addEventListener('hashchange', route);
    if (!CloudPet.available) {
      log('⚠ Web Bluetooth unavailable: open this page in Chrome on Android over HTTPS.', 'warn');
    }
    route();
  }

  return { pet, log, logs, events, view, start, setVolume, setGameMode };
})();
