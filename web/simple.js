// Simple view: connect, record, send to the paw slot or save for later,
// toggle the heart and set the volume.
'use strict';

const Simple = (() => {
  const MAX_MS = 40000;
  // The paw always plays slot 2: the original app sent every message there.
  const PAW_SLOT = 2;
  const pet = App.pet;
  const $ = id => document.getElementById('s-' + id);
  const say = t => { $('say').textContent = t; };
  const show = (id, on) => $(id).classList.toggle('hidden', !on);

  let mediaRec = null, mediaStream = null, chunks = [], blob = null, timerId = null, startTs = 0;
  let discard = false, sending = false, saving = false, recording = false;

  function refresh() {
    $('sendbtn').disabled = sending || saving || pet.busy || pet.connecting;
    $('savebtn').disabled = sending || saving;
  }

  // Which step is visible: connect (no toy, nothing recorded), record or review.
  function showStep(step) {
    show('connect', step === 'connect');
    show('later', step === 'connect');
    show('recstep', step === 'record');
    show('sendstep', step === 'review');
    show('heart', pet.connected);
    show('volume', pet.connected);
  }
  const idleStep = () => (pet.connected || recording) ? 'record' : 'connect';

  /* ---------- connection ---------- */
  async function connect() {
    if (!CloudPet.available) { say('Please open this in Chrome 🙂'); return false; }
    if (pet.connecting) return false;
    try {
      say('Looking for your toy…');
      await pet.connect();
      return true;
    } catch (e) {
      App.log('Connect failed: ' + (e.message || e), 'err');
      say('Could not find your toy. Is it turned on?');
      return false;
    }
  }

  function onConnected() {
    if (blob) { showStep('review'); return; }
    showStep('record');
    say('Tap the pink button and talk.');
  }

  function onDrop() {
    if (mediaRec && mediaRec.state === 'recording') { discard = true; stopRecord(); }
    sending = false;
    if (blob) {
      showStep('review');
      say('Your toy disconnected. You can still save the message.');
    } else {
      recording = false;
      showStep('connect');
      say('Your toy disconnected. Tap to connect again.');
    }
    refresh();
  }

  // Record without the toy, e.g. from far away, and save it for later.
  function recordLater() {
    recording = true;
    showStep('record');
    say('Record a message and save it for later.');
  }

  /* ---------- record ---------- */
  async function toggleRecord() {
    if (mediaRec && mediaRec.state === 'recording') { stopRecord(); return; }
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      App.log('Microphone permission denied: ' + (e.message || e), 'err');
      say('I need permission to use the microphone.');
      return;
    }
    chunks = []; discard = false;
    mediaRec = new MediaRecorder(mediaStream);
    mediaRec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    mediaRec.onstop = onRecStop;
    mediaRec.start();
    startTs = Date.now();
    $('recbtn').classList.add('recording');
    $('recbtn').innerHTML = '⏹<br>Stop';
    $('timer').textContent = '0:00';
    show('timer', true);
    $('teddy').classList.add('listening');
    say('Listening… tap to stop.');
    timerId = setInterval(tick, 200);
  }
  function tick() {
    const ms = Date.now() - startTs;
    const s = Math.floor(ms / 1000);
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
    $('recbtn').innerHTML = '🎤<br>Record';
    $('teddy').classList.remove('listening');
    show('timer', false);
    if (discard) return;
    blob = new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' });
    $('preview').src = URL.createObjectURL(blob);
    $('name').value = '';
    showStep('review');
    say(pet.connected ? 'Have a listen! Then send it to your toy.' : 'Have a listen! Then save it or send it.');
    refresh();
  }
  function again() {
    blob = null;
    showStep(idleStep());
    say(pet.connected ? 'Tap the pink button and talk.' : 'Record a message and save it for later.');
  }
  function done(message) {
    blob = null;
    showStep(idleStep());
    say(message);
    $('teddy').textContent = '🥳';
    setTimeout(() => { $('teddy').textContent = '🧸'; }, 4000);
  }

  /* ---------- send (encode on server, upload over BLE) ---------- */
  async function send() {
    if (!blob) return;
    if (!pet.connected && !(await connect())) return;
    if (pet.busy) { say('Wait until your toy finishes playing.'); return; }
    sending = true; refresh();
    say('Getting your message ready…');
    let auBuf;
    try {
      const resp = await fetch('encode', { method: 'POST', body: blob });
      if (!resp.ok) throw new Error((await resp.text()) || resp.statusText);
      auBuf = await resp.arrayBuffer();
    } catch (e) {
      App.log('Encoding the recording failed: ' + (e.message || e), 'err');
      say('Oops, could not prepare the message. Try again.');
      sending = false; refresh();
      return;
    }
    say('Sending to your toy…');
    try {
      await pet.upload(new Uint8Array(auBuf), PAW_SLOT);
      // Blink the heart so the child knows there is a new message.
      pet.led('slow').catch(() => {});
      done('All done! 🎉 Press the paw to hear it.');
    } catch (e) {
      if (pet.connected) {
        say('Sending did not work. Keep your toy close, pause any Bluetooth headphones and try again.');
      }
    }
    sending = false; refresh();
  }

  /* ---------- save to the message library on the server ---------- */
  function defaultName() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return `message-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }
  async function save() {
    if (!blob) return;
    saving = true; refresh();
    say('Saving your message…');
    try {
      const name = $('name').value.trim() || defaultName();
      const resp = await fetch('api/files?name=' + encodeURIComponent(name), { method: 'POST', body: blob });
      if (!resp.ok) throw new Error((await resp.text()) || resp.statusText);
      const info = await resp.json();
      App.log('Saved ' + info.name + ' (' + info.seconds.toFixed(1) + ' s)', 'ok');
      done('Saved as "' + info.name.replace(/\.au$/, '') + '" 💾');
    } catch (e) {
      App.log('Save failed: ' + (e.message || e), 'err');
      say('Oops, could not save the message. Try again.');
    }
    saving = false; refresh();
  }

  /* ---------- volume in percent (the toy takes 0-255) ---------- */
  const toPercent = level => Math.round(level * 100 / 255);
  function renderVolume() {
    $('vol').value = toPercent(pet.volume);
    $('volval').textContent = toPercent(pet.volume) + ' %';
  }
  function volumeInput() { $('volval').textContent = $('vol').value + ' %'; }
  function volumeChange() { App.setVolume(parseInt($('vol').value, 10) * 255 / 100); }

  /* ---------- wiring (the script is loaded after its markup) ---------- */
  for (const ev of ['state', 'playing', 'upload', 'connecting']) pet.addEventListener(ev, refresh);
  pet.addEventListener('connecting', e => { $('connect').disabled = e.detail.active; });
  pet.addEventListener('connected', onConnected);
  pet.addEventListener('disconnected', onDrop);
  pet.addEventListener('volume', renderVolume);
  pet.addEventListener('upload', e => show('prog', e.detail.active));
  pet.addEventListener('progress', e => { $('prog').max = e.detail.total; $('prog').value = e.detail.done; });
  App.events.addEventListener('view', e => { if (e.detail.view !== 'simple') stopRecord(); });
  bindHeartToggles($('heart'), pet);
  renderVolume();
  if (!CloudPet.available) say('Please open this page in Chrome 🙂');

  return { connect, recordLater, toggleRecord, again, send, save, volumeInput, volumeChange };
})();
