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

  // Log lines also go to the server (POST api/log), so a problem seen on a
  // phone shows up in the server log too. Sent in small batches.
  const outbox = [];
  let flushTimer = 0;
  function flushLog() {
    flushTimer = 0;
    if (!outbox.length) return;
    const body = outbox.splice(0).join('\n');
    fetch('api/log', { method: 'POST', body, keepalive: true }).catch(() => {});
  }

  function log(msg, level = '') {
    const entry = { time: new Date(), msg, level };
    logs.push(entry);
    if (logs.length > MAX_LOG) logs.shift();
    console.log(msg);
    events.dispatchEvent(new CustomEvent('log', { detail: entry }));
    outbox.push((level ? level.toUpperCase() + ' ' : '') + msg);
    if (outbox.length > 100) outbox.shift();
    if (!flushTimer) flushTimer = setTimeout(flushLog, 1000);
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

  /* ---------- upload time ---------- */
  // The rate of the last upload makes the next estimate right from the start.
  const RATE_KEY = 'cp-upload-rate';
  try { pet.uploadRate = +localStorage.getItem(RATE_KEY) || pet.uploadRate; } catch (e) { /* default */ }
  pet.addEventListener('upload', e => {
    if (e.detail.active) return;
    try { localStorage.setItem(RATE_KEY, String(pet.uploadRate)); } catch (err) { /* ignore */ }
  });
  const minutes = s => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  let shownEstimate = 0;
  function progressText({ done, left, estimate }) {
    // Small changes of the estimate would only make the text flicker.
    if (!done || Math.abs(estimate - shownEstimate) >= 2) shownEstimate = Math.round(estimate);
    if (!done) return `about ${minutes(shownEstimate)}`;
    return `${minutes(Math.ceil(left))} left of about ${minutes(shownEstimate)}`;
  }

  /* ---------- slot map: what each toy slot holds (kept on the server) ---------- */
  let slots = {};   // "1".."5" -> {label, seconds, time} | null
  async function loadSlots() {
    try {
      const resp = await fetch('api/slots');
      if (resp.ok) slots = await resp.json();
    } catch (e) { /* offline: keep what we have */ }
    for (const n in slots) {
      if (slots[n]) pet.slotSeconds[n] = slots[n].seconds;
    }
    events.dispatchEvent(new CustomEvent('slots'));
  }
  const UPLOAD_ATTEMPTS = 4;

  // Upload to a slot. If the toy drops the connection (it does now and then),
  // reconnect and try again. Uploads are remembered in the slot map.
  async function upload(bytes, slot, label) {
    for (let attempt = 1; ; attempt++) {
      try { await pet.upload(bytes, slot); break; }
      catch (e) {
        // Refused before it started (e.g. the toy is busy): say why.
        if (!e.logged) log('Upload refused: ' + (e.message || e), 'err');
        if (pet.connected || !pet.device || attempt >= UPLOAD_ATTEMPTS) throw e;
        log('Reconnecting to try the upload again…', 'warn');
        await new Promise(r => setTimeout(r, 1000));
        await pet.reconnect();   // if this fails, the next attempt fails too and counts
      }
    }
    const seconds = Math.round(Math.max(bytes.length - 32, 0) / 2000 * 10) / 10;
    pet.slotSeconds[slot] = seconds;
    slots[slot] = { label, seconds, time: Date.now() / 1000 };
    events.dispatchEvent(new CustomEvent('slots'));
    try {
      const resp = await fetch(`api/slots/${slot}?label=${encodeURIComponent(label)}`, { method: 'PUT', body: bytes });
      if (resp.ok) slots[slot] = await resp.json();
    } catch (e) { log('Could not remember slot ' + slot + ': ' + (e.message || e), 'warn'); }
  }

  // "Empty" a slot. The toy reports a really empty slot like a message that
  // never ends, so the slot gets a clip saying that it is empty instead.
  async function clearSlot(slot) {
    log(`Clearing slot ${slot}`);
    const resp = await fetch('games/common/empty.au');
    if (!resp.ok) throw new Error('could not fetch the clip');
    await upload(new Uint8Array(await resp.arrayBuffer()), slot, 'empty');
  }

  /* ---------- game mode (used by the games) ---------- */
  // Throws if the toy did not switch (games must not go on without it: out
  // of game mode the red paw records a message).
  async function setGameMode(on) {
    try { await pet.setGameMode(on); }
    catch (e) { log('Game mode failed: ' + (e.message || e), 'err'); throw e; }
  }
  // Paw presses go to the running game.
  pet.addEventListener('paw', e => {
    log(`${e.detail.button} paw pressed`);
    if (typeof Games !== 'undefined') Games.onPaw(e.detail.button);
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
    loadSlots();
  }

  return {
    pet, log, logs, events, view, start, setVolume, setGameMode,
    upload, progressText, clearSlot, loadSlots, get slots() { return slots; },
  };
})();
