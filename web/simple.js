// Simple view with two screens: messages (connect, record, send to the paw
// slot or save for later, heart light) and games. The volume sits behind the
// speaker button in the top-left corner.
'use strict';

const Simple = (() => {
  const MAX_MS = 40000;
  // The paw always plays slot 2: the original app sent every message there.
  const PAW_SLOT = 2;
  const pet = App.pet;
  const $ = id => document.getElementById('s-' + id);
  const say = t => { lastSay = t; if (screen === 'messages') $('say').textContent = t; };
  // Connecting works on both screens, so its messages show on both.
  const sayConnect = t => { say(t); connectSay = t; renderSay(); };
  function renderSay() {
    if (screen === 'games') $('say').textContent = pet.connected ? 'Play a game with the paws!' : connectSay || Games.status.text || 'Connect to your toy to play.';
  }
  const show = (id, on) => $(id).classList.toggle('hidden', !on);

  let mediaRec = null, mediaStream = null, chunks = [], blob = null, timerId = null, startTs = 0;
  let discard = false, sending = false, saving = false, recording = false;
  let screen = 'messages', lastSay = '', connectSay = '';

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
    renderChrome();
  }
  // Parts that depend on the connection and the screen.
  function renderChrome() {
    show('heart', pet.connected && screen === 'messages');
    show('volbtn', pet.connected);
    if (!pet.connected) show('volpop', false);
  }

  /* ---------- screens ---------- */
  function showScreen(name) {
    screen = name;
    if (name !== 'messages') stopRecord();
    show('messages', name === 'messages');
    show('games', name === 'games');
    $('tab-messages').setAttribute('aria-selected', String(name === 'messages'));
    $('tab-games').setAttribute('aria-selected', String(name === 'games'));
    if (name === 'messages') $('say').textContent = lastSay;
    renderChrome();
    renderGames();
  }

  // Starred games come first; the list can be limited to them. Both are
  // remembered on this phone.
  const STARS_KEY = 'cp-game-stars', ONLY_KEY = 'cp-game-stars-only';
  let stars = new Set(), onlyStars = false;
  try {
    stars = new Set(JSON.parse(localStorage.getItem(STARS_KEY)) || []);
    onlyStars = localStorage.getItem(ONLY_KEY) === '1';
  } catch (e) { /* start without stars */ }
  function saveStars() {
    try {
      localStorage.setItem(STARS_KEY, JSON.stringify([...stars]));
      localStorage.setItem(ONLY_KEY, onlyStars ? '1' : '0');
    } catch (e) { /* ignore */ }
    renderGames();
  }
  function toggleStar(id) { if (!stars.delete(id)) stars.add(id); saveStars(); }
  function toggleOnlyStars() { onlyStars = !onlyStars; saveStars(); }
  // What to list: only the running game (so the paws stay in view), else the
  // starred games and then, unless limited to them, the others.
  function listedGames() {
    const st = Games.status;
    if (st.state !== 'idle') return Games.list.filter(g => g.id === st.id);
    const starred = Games.list.filter(g => stars.has(g.id));
    if (onlyStars && starred.length) return starred;
    return [...starred, ...Games.list.filter(g => !stars.has(g.id))];
  }

  const openOptions = new Set();   // games whose options are unfolded
  function renderOptions(g, active) {
    const box = document.createElement('div');
    box.className = 'opts';
    for (const o of g.options) {
      const label = document.createElement('label'), input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = o.get();
      input.disabled = active || !!(o.locked && o.locked());
      input.onchange = () => { o.set(input.checked); renderGames(); };
      label.append(input, ' ' + o.label);
      box.append(label);
    }
    return box;
  }

  async function startGame(id) {
    window.scrollTo(0, 0);   // the list may have been scrolled
    if (!pet.connected && !(await connect())) return;
    Games.start(id).catch(e => App.log(e.message, 'err'));
  }

  function renderGames() {
    const st = Games.status, busy = st.state === 'loading' || st.state === 'ending';
    // Without a toy the connect button is above the games. A game that is
    // waiting for a dropped toy to come back stays on the screen.
    const ready = pet.connected || st.state !== 'idle';
    show('gconnect', !ready);
    for (const id of ['gamestatus', 'gamenote']) show(id, ready);
    show('paws', st.state !== 'idle');
    renderSay();
    const list = $('gamelist');
    list.replaceChildren();
    const anyStar = Games.list.some(g => stars.has(g.id));
    show('starsonly', st.state === 'idle');
    $('starsonly').disabled = !anyStar;
    $('starsonly').setAttribute('aria-pressed', String(onlyStars && anyStar));
    for (const g of listedGames()) {
      const active = st.id === g.id && st.state !== 'idle';
      const card = document.createElement('div');
      card.className = 'game' + (active ? ' active' : '');
      const icon = document.createElement('div'); icon.className = 'icon'; icon.textContent = g.icon;
      const title = document.createElement('div'); title.className = 'title'; title.textContent = g.title;
      const desc = document.createElement('div'); desc.className = 'desc'; desc.textContent = g.description;
      const btn = document.createElement('button');
      btn.textContent = active ? 'Stop' : 'Play';
      btn.className = active ? 'stop' : '';
      btn.disabled = pet.connecting || (!pet.connected && active) || (busy && !active) || (st.id && !active && st.state !== 'idle') || st.state === 'ending';
      btn.onclick = () => (active ? Games.stop() : startGame(g.id));
      const ctl = document.createElement('div'); ctl.className = 'ctl';
      ctl.append(btn);
      card.append(icon, title, ctl, desc);
      const tools = document.createElement('div'); tools.className = 'tools';
      ctl.append(tools);
      if (st.state === 'idle') {
        const on = stars.has(g.id), star = document.createElement('button');
        star.className = 'tool star' + (on ? ' on' : '');
        star.textContent = on ? '★' : '☆';
        star.title = on ? 'Remove the star' : 'Star this game';
        star.setAttribute('aria-label', 'Star ' + g.title);
        star.setAttribute('aria-pressed', String(on));
        star.onclick = () => toggleStar(g.id);
        tools.append(star);
      }
      if (g.options.length) {
        const open = openOptions.has(g.id);
        const cog = document.createElement('button');
        cog.className = 'tool cog';
        cog.textContent = '⚙';
        cog.title = 'Options';
        cog.setAttribute('aria-label', 'Options of ' + g.title);
        cog.setAttribute('aria-expanded', String(open));
        cog.onclick = () => { if (open) openOptions.delete(g.id); else openOptions.add(g.id); renderGames(); };
        tools.append(cog);
        if (open) card.append(renderOptions(g, active));
      }
      list.appendChild(card);
    }
    $('gamestatus').textContent = st.text || '';
    const note = $('gamenote');
    note.replaceChildren();
    if (st.state === 'running') {
      note.textContent = 'Keep this page open while playing (the screen stays on).';
    }
    renderPaws();
    placeConnect();
  }

  // Keep the connect button at the same spot as on the Messages screen, where
  // it is centred together with the button below it: measure that layout with
  // the list out of the way, then put the list below the button.
  function placeConnect() {
    const btn = $('gconnect'), main = $('games');
    btn.style.marginTop = '';
    if (screen !== 'games' || btn.classList.contains('hidden')) return;
    const list = [$('starsonly'), $('gamelist')], was = list.map(el => el.style.display);
    list.forEach(el => { el.style.display = 'none'; });
    show('gspace', true);
    main.style.justifyContent = 'center';
    const y = () => btn.getBoundingClientRect().top + window.scrollY;
    const top = y();
    main.style.justifyContent = '';
    show('gspace', false);
    list.forEach((el, i) => { el.style.display = was[i]; });
    btn.style.marginTop = Math.max(0, top - y()) + 'px';
  }

  /* ---------- the toy's paws ---------- */
  // Dimmed until the game waits for an answer; a chosen answer gets a mark.
  function renderPaws() {
    const { ready, mark } = Games.status.paws;
    for (const b of ['record', 'play']) {
      const el = $('paw-' + b), marked = mark && mark.button === b;
      el.classList.toggle('ready', !!ready);
      el.classList.toggle('right', !!marked && mark.right);
      el.classList.toggle('wrong', !!marked && !mark.right);
    }
  }
  // Every press shows at once, also one that does not count.
  function pawPressed(e) {
    const el = $('paw-' + e.detail.button);
    el.classList.remove('pressed');
    void el.offsetWidth;   // restart the animation
    el.classList.add('pressed');
  }

  /* ---------- volume popup ---------- */
  function toggleVolume() { show('volpop', $('volpop').classList.contains('hidden')); }
  const idleStep = () => (pet.connected || recording) ? 'record' : 'connect';

  /* ---------- connection ---------- */
  async function connect() {
    if (!CloudPet.available) { sayConnect('Please open this in Chrome 🙂'); return false; }
    if (pet.connecting) return false;
    try {
      sayConnect('Looking for your toy…');
      await pet.connect();
      connectSay = '';
      return true;
    } catch (e) {
      App.log('Connect failed: ' + (e.message || e), 'err');
      sayConnect('Could not find your toy. Is it turned on?');
      return false;
    }
  }

  // The picture of the toy; the last one is remembered for the next visit.
  const ANIMAL_KEY = 'cp-animal';
  const ICONS = { bear: '🧸', cat: '🐱', dog: '🐶', bunny: '🐰', unicorn: '🦄' };
  let animal = 'bear';
  try { animal = localStorage.getItem(ANIMAL_KEY) || animal; } catch (e) { /* default */ }
  function renderAnimal() {
    const icon = ICONS[animal] || ICONS.bear;
    $('teddy').textContent = icon;
    $('sendbtn').textContent = 'Send to your toy ' + icon;
  }

  function onConnected() {
    animal = pet.animal || 'bear';
    try { localStorage.setItem(ANIMAL_KEY, animal); } catch (e) { /* ignore */ }
    renderAnimal();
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
    setTimeout(renderAnimal, 4000);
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
      const label = 'Message ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      await App.upload(new Uint8Array(auBuf), PAW_SLOT, label);
      await keepSent(auBuf);
      // Blink the heart so the child knows there is a new message.
      pet.blinkOnce().catch(() => {});
      done('All done! 🎉 Press the paw to hear it.');
    } catch (e) {
      if (pet.connected) {
        say('Sending did not work. Keep your toy close, pause any Bluetooth headphones and try again.');
      }
    }
    sending = false; refresh();
  }

  // The last sent message is also kept in the library, to listen to it or to
  // download it; the next one replaces it (unless it was renamed). It is on
  // the toy already, so a failure is only logged.
  async function keepSent(auBuf) {
    try {
      const resp = await fetch(`api/files?name=last-sent-slot-${PAW_SLOT}&replace=1`, { method: 'POST', body: auBuf });
      if (!resp.ok) throw new Error((await resp.text()) || resp.statusText);
      App.log('Saved ' + (await resp.json()).name, 'ok');
    } catch (e) { App.log('Could not keep the message in the library: ' + (e.message || e), 'warn'); }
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
      const name = defaultName();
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
  pet.addEventListener('connecting', e => { $('connect').disabled = $('gconnect').disabled = e.detail.active; renderGames(); });
  pet.addEventListener('connected', onConnected);
  pet.addEventListener('disconnected', onDrop);
  for (const ev of ['connected', 'disconnected']) pet.addEventListener(ev, renderGames);
  App.events.addEventListener('game', renderGames);
  window.addEventListener('resize', placeConnect);
  pet.addEventListener('paw', pawPressed);
  // Close the volume popup when tapping elsewhere.
  document.addEventListener('pointerdown', e => {
    if (!$('volpop').contains(e.target) && e.target !== $('volbtn')) show('volpop', false);
  });
  pet.addEventListener('volume', renderVolume);
  pet.addEventListener('upload', e => show('progbox', e.detail.active));
  pet.addEventListener('progress', e => {
    $('prog').max = e.detail.total;
    $('prog').value = e.detail.done;
    $('progtext').textContent = App.progressText(e.detail);
  });
  App.events.addEventListener('view', e => { if (e.detail.view !== 'simple') stopRecord(); });
  bindHeartToggles($('heart'), pet);
  renderVolume();
  renderAnimal();
  renderGames();
  if (!CloudPet.available) say('Please open this page in Chrome 🙂');
  else lastSay = $('say').textContent;

  return {
    connect, recordLater, toggleRecord, again, send, save, volumeInput, volumeChange,
    toggleVolume, showScreen, toggleOnlyStars,
  };
})();
