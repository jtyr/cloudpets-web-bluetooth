// Simple view: connect, record, pick the slot, send, toggle the heart.
'use strict';

const Simple = (() => {
  const MAX_MS = 40000;
  const pet = App.pet;
  const $ = id => document.getElementById('s-' + id);
  const say = t => { $('say').textContent = t; };
  const show = (id, on) => $(id).classList.toggle('hidden', !on);

  let mediaRec = null, mediaStream = null, chunks = [], blob = null, timerId = null, startTs = 0;
  let discard = false, sending = false;
  const refreshSend = () => { $('sendbtn').disabled = sending || pet.busy; };

  /* ---------- connection ---------- */
  async function connect() {
    if (!CloudPet.available) { say('Please open this in Chrome 🙂'); return; }
    if (pet.connecting) return;
    try {
      say('Looking for your toy…');
      await pet.connect();
    } catch (e) {
      App.log('Connect failed: ' + (e.message || e), 'err');
      say('Could not find your toy. Is it turned on?');
    }
  }

  function onConnected() {
    show('connect', false); show('heart', true);
    if (!blob) { show('recstep', true); say('Tap the pink button and talk.'); }
  }

  function onDrop() {
    if (mediaRec && mediaRec.state === 'recording') { discard = true; stopRecord(); }
    show('connect', true); show('recstep', false); show('sendstep', false); show('heart', false);
    sending = false; refreshSend();
    blob = null;
    say('Your toy disconnected. Tap to connect again.');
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
    show('recstep', false); show('sendstep', true);
    say('Have a listen! Then send it to your toy.');
  }
  function again() {
    blob = null;
    show('sendstep', false); show('recstep', true);
    say('Tap the pink button and talk.');
  }

  /* ---------- send (encode on server, upload over BLE) ---------- */
  async function send() {
    if (!blob) return;
    if (!pet.connected) { onDrop(); return; }
    if (pet.busy) { say('Wait until your toy finishes playing.'); return; }
    sending = true; refreshSend();
    say('Getting your message ready…');
    let auBuf;
    try {
      const resp = await fetch('encode', { method: 'POST', body: blob });
      if (!resp.ok) throw new Error((await resp.text()) || resp.statusText);
      auBuf = await resp.arrayBuffer();
    } catch (e) {
      App.log('Encoding the recording failed: ' + (e.message || e), 'err');
      say('Oops, could not prepare the message. Try again.');
      sending = false; refreshSend();
      return;
    }
    say('Sending to your toy…');
    try {
      await pet.upload(new Uint8Array(auBuf), parseInt($('slot').value, 10));
      blob = null;
      say('All done! 🎉 Press the paw to hear it.');
      $('teddy').textContent = '🥳';
      setTimeout(() => { $('teddy').textContent = '🧸'; }, 4000);
      show('sendstep', false); show('recstep', true);
    } catch (e) {
      if (pet.connected) say('Sending did not work. Keep your toy close and try again.');
    }
    sending = false; refreshSend();
  }

  /* ---------- wiring (the script is loaded after its markup) ---------- */
  for (const ev of ['state', 'playing', 'upload']) pet.addEventListener(ev, refreshSend);
  pet.addEventListener('connecting', e => { $('connect').disabled = e.detail.active; });
  pet.addEventListener('connected', onConnected);
  pet.addEventListener('disconnected', onDrop);
  pet.addEventListener('upload', e => show('prog', e.detail.active));
  pet.addEventListener('progress', e => { $('prog').max = e.detail.total; $('prog').value = e.detail.done; });
  App.events.addEventListener('view', e => { if (e.detail.view !== 'simple') stopRecord(); });
  bindHeartToggles($('heart'), pet);
  if (!CloudPet.available) say('Please open this page in Chrome 🙂');

  return { connect, toggleRecord, again, send };
})();
