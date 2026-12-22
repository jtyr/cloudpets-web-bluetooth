// Advanced view: message library, recording, any slot, toy controls, log.
'use strict';

const Adv = (() => {
  const MAX_MS = 40000;
  const pet = App.pet;
  const $ = id => document.getElementById('a-' + id);
  const show = (id, on) => $(id).classList.toggle('hidden', !on);
  const fileUrl = name => 'api/files/' + encodeURIComponent(name);
  const log = App.log;

  let files = [], selected = null;
  let mediaRec = null, mediaStream = null, chunks = [], recBlob = null, timerId = null, startTs = 0;

  /* ---------- log (shared with the simple view) ---------- */
  function renderLogEntry(entry) {
    const el = $('log');
    const line = document.createElement('div');
    if (entry.level) line.className = entry.level;
    line.textContent = entry.time.toLocaleTimeString([], { hour12: false }) + '  ' + entry.msg;
    el.appendChild(line);
    while (el.childElementCount > 500) el.firstElementChild.remove();
  }
  function scrollLog(force) {
    const el = $('log');
    if (force || el.scrollTop + el.clientHeight >= el.scrollHeight - 40) el.scrollTop = el.scrollHeight;
  }
  function clearLog() { App.logs.length = 0; $('log').replaceChildren(); }

  // Drag the grip above the log (finger or mouse) to resize it; the height is
  // remembered between visits.
  function initLogResize() {
    const KEY = 'cp-log-height';
    const panel = $('logpanel'), grip = $('grip');
    const clamp = h => Math.round(Math.max(70, Math.min(h, window.innerHeight * 0.8)));
    const apply = h => { panel.style.height = clamp(h) + 'px'; };
    let saved = null;
    try { saved = parseInt(localStorage.getItem(KEY), 10); } catch (e) { /* storage disabled */ }
    if (saved) apply(saved);

    let startY = 0, startH = 0;
    grip.addEventListener('pointerdown', e => {
      startY = e.clientY;
      startH = panel.getBoundingClientRect().height;
      grip.setPointerCapture(e.pointerId);
      panel.classList.add('dragging');
      e.preventDefault();
    });
    grip.addEventListener('pointermove', e => {
      if (grip.hasPointerCapture(e.pointerId)) apply(startH + startY - e.clientY);
    });
    const end = e => {
      if (!grip.hasPointerCapture(e.pointerId)) return;
      grip.releasePointerCapture(e.pointerId);
      panel.classList.remove('dragging');
      try { localStorage.setItem(KEY, String(Math.round(panel.getBoundingClientRect().height))); } catch (err) { /* ignore */ }
      scrollLog(true);
    };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => { if (panel.style.height) apply(parseFloat(panel.style.height)); });
  }

  function refresh() {
    const c = pet.connected, busy = pet.busy || pet.connecting;
    $('connbtn').textContent = c ? 'Disconnect' : pet.connecting ? 'Connecting…' : 'Connect';
    $('connbtn').disabled = pet.connecting;
    $('uploadbtn').disabled = $('streambtn').disabled = !(c && !busy && selected);
    $('clearbtn').disabled = !(c && !busy) || $('slot').value === '1';   // slot 1 is for streaming
    $('saveupbtn').disabled = !(c && !busy && recBlob);
    for (const id of ['playbtn', 'renbtn', 'dlbtn', 'delbtn']) $(id).disabled = !selected;
    document.querySelectorAll('#advanced .needconn').forEach(b => { b.disabled = !c; });
    // While the toy plays or records, only Stop stays usable; stopping during an upload
    // makes the toy disconnect.
    $('stopbtn').disabled = !c || pet.uploading;
    document.querySelectorAll('#advanced .needidle').forEach(b => {
      b.disabled = !c || busy;
      if (b.dataset.slot) b.setAttribute('aria-pressed', String(c && pet.playing === +b.dataset.slot));
    });
    if (!c) $('state').textContent = '—';
  }

  async function api(url, opts) {
    const resp = await fetch(url, opts);
    if (!resp.ok) throw new Error((await resp.text()) || resp.statusText);
    return resp;
  }

  /* ---------- connection ---------- */
  async function toggleConnect() {
    if (pet.connected) { pet.disconnect(); return; }
    if (pet.connecting) return;
    try { await pet.connect(); }
    catch (e) { log('Connect failed: ' + (e.message || e), 'err'); }
    refresh();
  }

  async function uploadBytes(bytes, label) {
    try { await App.upload(bytes, parseInt($('slot').value, 10), label); }
    catch (e) {
      if (pet.connected && e.logged) log('Tip: keep the toy close and pause any Bluetooth headphones, then try again.', 'warn');
    }
  }

  /* ---------- server files ---------- */
  function fmtSize(n) { return n < 1024 ? n + ' B' : (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'; }
  function fmtDate(t) {
    const d = new Date(t * 1000);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' +
           d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  async function loadFiles(select) {
    try {
      files = await (await api('api/files')).json();
    } catch (e) {
      log('Could not list server files: ' + e.message, 'err');
      files = [];
    }
    if (select !== undefined) selected = select;
    if (!files.some(f => f.name === selected)) selected = null;
    renderFiles();
  }

  function renderFiles() {
    const ul = $('files');
    ul.replaceChildren();
    if (!files.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'No messages yet. Record one below or add a file.';
      ul.appendChild(li);
    }
    for (const f of files) {
      const li = document.createElement('li');
      li.className = f.name === selected ? 'sel' : '';
      const name = document.createElement('span');
      name.className = 'name'; name.textContent = f.name;
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = f.seconds.toFixed(1) + ' s · ' + fmtSize(f.size) + ' · ' + fmtDate(f.mtime);
      li.append(name, meta);
      li.onclick = () => select(f.name);
      ul.appendChild(li);
    }
    refresh();
  }

  function select(name) {
    if (selected !== name) stopPlayer();
    selected = name;
    renderFiles();
  }

  function stopPlayer() {
    const p = $('player');
    p.pause(); p.removeAttribute('src'); p.load();
    show('player', false);
  }

  function playSelected() {
    if (!selected) return;
    const p = $('player');
    p.src = fileUrl(selected) + '?format=wav';
    show('player', true);
    p.play().catch(e => log('Playback failed: ' + e.message, 'err'));
  }

  async function uploadSelected() {
    if (!selected) return;
    try {
      const buf = await (await api(fileUrl(selected))).arrayBuffer();
      log('Sending ' + selected);
      await uploadBytes(new Uint8Array(buf), selected.replace(/\.au$/, ''));
    } catch (e) { log('Could not fetch ' + selected + ': ' + e.message, 'err'); }
  }

  function downloadSelected() {
    if (!selected) return;
    const a = document.createElement('a');
    a.href = fileUrl(selected) + '?download=1';
    a.download = selected;
    a.click();
  }

  async function renameSelected() {
    if (!selected) return;
    const current = selected.replace(/\.au$/, '');
    const name = prompt('New name for ' + selected, current);
    if (!name || name.trim() === current) return;
    try {
      const info = await (await api(fileUrl(selected) + '?name=' + encodeURIComponent(name.trim()), { method: 'PATCH' })).json();
      log('Renamed ' + selected + ' → ' + info.name, 'ok');
      await loadFiles(info.name);
    } catch (e) { log('Rename failed: ' + e.message, 'err'); }
  }

  async function deleteSelected() {
    if (!selected || !confirm('Delete ' + selected + '?')) return;
    try {
      await api(fileUrl(selected), { method: 'DELETE' });
      log('Deleted ' + selected, 'ok');
      stopPlayer();
      await loadFiles(null);
    } catch (e) { log('Delete failed: ' + e.message, 'err'); }
  }

  async function storeOnServer(body, name) {
    const resp = await api('api/files?name=' + encodeURIComponent(name), { method: 'POST', body });
    const info = await resp.json();
    log('Saved ' + info.name + ' (' + info.seconds.toFixed(1) + ' s)', 'ok');
    await loadFiles(info.name);
    return info;
  }

  async function addFile() {
    const f = $('file').files[0];
    $('file').value = '';
    if (!f) return;
    log('Adding ' + f.name + '…');
    try { await storeOnServer(f, f.name); }
    catch (e) { log('Could not add ' + f.name + ': ' + e.message, 'err'); }
  }

  /* ---------- recording ---------- */
  function defaultName() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return `recording-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  async function toggleRecord() {
    if (mediaRec && mediaRec.state === 'recording') { stopRecord(); return; }
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) { log('Microphone permission denied: ' + e.message, 'err'); return; }
    chunks = [];
    mediaRec = new MediaRecorder(mediaStream);
    mediaRec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    mediaRec.onstop = onRecStop;
    mediaRec.start();
    startTs = Date.now();
    $('recbtn').classList.add('recording');
    $('recbtn').textContent = '⏹ Stop';
    $('timer').textContent = '0:00';
    show('timer', true);
    show('recreview', false);
    timerId = setInterval(tick, 200);
    log('Recording…');
  }
  function tick() {
    const ms = Date.now() - startTs, s = Math.floor(ms / 1000);
    $('timer').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    if (ms >= MAX_MS) stopRecord();
  }
  function stopRecord() {
    if (mediaRec && mediaRec.state === 'recording') mediaRec.stop();
    clearInterval(timerId);
  }
  function onRecStop() {
    if (mediaStream) mediaStream.getTracks().forEach(t => t.stop());
    $('recbtn').classList.remove('recording');
    $('recbtn').textContent = '🎤 Record';
    recBlob = new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' });
    $('preview').src = URL.createObjectURL(recBlob);
    $('recname').value = defaultName();
    show('recreview', true);
    log('Recorded ' + $('timer').textContent);
    refresh();
  }
  function discardRecording() {
    recBlob = null;
    show('recreview', false);
    show('timer', false);
    refresh();
  }
  async function saveRecording(andUpload) {
    if (!recBlob) return;
    try {
      await storeOnServer(recBlob, $('recname').value || defaultName());   // selects the new file
      discardRecording();
      if (andUpload) await uploadSelected();
    } catch (e) { log('Save failed: ' + e.message, 'err'); }
  }

  async function clearSlot() {
    const slot = +$('slot').value;
    if (!confirm(`Clear slot ${slot}? Its message is replaced by a voice saying "This slot is empty".`)) return;
    try { await App.clearSlot(slot); }
    catch (e) { log('Clearing failed: ' + (e.message || e), 'err'); }
  }
  // The toy plays slot 1 while it receives it.
  async function streamSelected() {
    if (!selected) return;
    try {
      const bytes = new Uint8Array(await (await api(fileUrl(selected))).arrayBuffer());
      log('Streaming ' + selected);
      pet.slotSeconds[1] = (bytes.length - 32) / 2000;
      await pet.upload(bytes, 1, { stream: true });
    } catch (e) { log('Streaming failed: ' + (e.message || e), 'err'); }
  }

  /* ---------- toy ---------- */
  function play(slot) {
    // In game mode the toy needs a reset before it plays (see playInGame).
    const p = slot && pet.gameMode ? pet.playInGame(slot) : pet.play(slot);
    p.catch(e => log('Play failed: ' + e.message, 'err'));
  }
  function recordMic() { pet.recordMic().catch(e => log('Record failed: ' + e.message, 'err')); }
  // The button shows a recording that is running; Stop ends it.
  let micTimer = 0;
  function renderMic() {
    clearInterval(micTimer);
    const b = $('micbtn'), t0 = Date.now();
    b.classList.toggle('recording', pet.recording);
    if (!pet.recording) { b.textContent = '● Toy mic → slot 1'; refresh(); return; }
    const tick = () => {
      const s = Math.floor((Date.now() - t0) / 1000);
      b.textContent = `● Recording… ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    tick();
    micTimer = setInterval(tick, 250);
    refresh();
  }
  // The heart: the slider sets the blink speed, right away while it blinks.
  const blinking = () => pet.connected && pet.ledMode !== 'on' && pet.ledMode !== 'off';
  function heart(mode) {
    pet.led(mode, mode === 'blink' ? +$('blink').value : undefined)
      .catch(e => log('LED failed: ' + (e.message || e), 'err'));
  }
  function toggleBlink() { heart(blinking() ? 'off' : 'blink'); }
  function setBlink() { if (blinking()) heart('blink'); }
  function renderBlink() {
    $('blinkbtn').setAttribute('aria-pressed', String(blinking()));
    if (blinking()) { $('blink').value = pet.ledPeriod; $('blinkval').textContent = pet.ledPeriod; }
  }
  function toggleMode() { App.setGameMode(!pet.gameMode).catch(() => {}); }
  // Slot buttons show what was last uploaded to each slot.
  function renderSlots() {
    document.querySelectorAll('#advanced [data-slot]').forEach(b => {
      const n = b.dataset.slot, info = App.slots[n];
      const label = info ? info.label : '';
      b.replaceChildren(document.createTextNode('▶ ' + n));
      if (label) {
        const small = document.createElement('small');
        small.className = 'slotlabel';
        small.textContent = label;
        b.appendChild(small);
      }
      b.title = info ? `${info.label} (${info.seconds} s)` : 'Slot ' + n;
    });
  }
  function renderVolume() { $('volume').value = pet.volume; $('volval').textContent = String(pet.volume); }
  function renderGameMode() {
    $('modebtn').setAttribute('aria-pressed', String(pet.connected && pet.gameMode));
  }

  /* ---------- wiring (the script is loaded after its markup) ---------- */
  App.logs.forEach(renderLogEntry);
  App.events.addEventListener('log', e => { renderLogEntry(e.detail); scrollLog(false); });
  App.events.addEventListener('view', e => {
    if (e.detail.view === 'advanced') { loadFiles(); refresh(); scrollLog(true); }
    else { stopRecord(); stopPlayer(); }
  });
  pet.addEventListener('state', e => { $('state').textContent = e.detail.name; refresh(); });
  pet.addEventListener('playing', refresh);
  pet.addEventListener('connected', refresh);
  pet.addEventListener('disconnected', () => { renderGameMode(); refresh(); });
  pet.addEventListener('recording', renderMic);
  pet.addEventListener('volume', renderVolume);
  pet.addEventListener('gamemode', renderGameMode);
  App.events.addEventListener('slots', renderSlots);
  pet.addEventListener('connecting', refresh);
  pet.addEventListener('upload', e => { show('progbox', e.detail.active); refresh(); });
  pet.addEventListener('progress', e => {
    $('prog').max = e.detail.total;
    $('prog').value = e.detail.done;
    $('progtext').textContent = App.progressText(e.detail);
  });
  bindHeartToggles($('heart'), pet);
  for (const ev of ['connected', 'disconnected', 'led']) pet.addEventListener(ev, renderBlink);
  initLogResize();
  renderVolume();
  renderSlots();
  refresh();

  return {
    toggleConnect, playSelected, uploadSelected, streamSelected, clearSlot, refresh, renameSelected, downloadSelected, deleteSelected, addFile,
    toggleRecord, saveRecording, discardRecording, play, recordMic, toggleBlink, setBlink, toggleMode, clearLog,
    pickFile: () => $('file').click(),
  };
})();
