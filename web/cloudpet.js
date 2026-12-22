// Shared CloudPets Web Bluetooth client used by both pages.
//
//   const pet = new CloudPet();
//   pet.addEventListener('log', e => console.log(e.detail.msg));
//   await pet.connect();
//   await pet.upload(bytes, 2);
//
// Events: log {msg, level}, connecting {active}, connected, disconnected,
// state {state, name}, playing {slot}, led {mode}, upload {active},
// progress {done, total, left, estimate} (bytes; seconds), volume {level}, gamemode {on},
// recording {active}, paw {button: 'play'|'record'} (only in game mode).
//
// The protocol details follow the original CloudPets Android app (2.3.3).
'use strict';

const CLOUDPET_SERVICE = 'aaddf75d-a95a-0000-0000-3ca499b74009';
const CLOUDPET_UUID = {
  cmd:        'aaddf75d-a95a-0000-0001-3ca499b74009',
  audio_send: 'aaddf75d-a95a-0000-0002-3ca499b74009',
  audio_recv: 'aaddf75d-a95a-0000-0003-3ca499b74009',
  state:      'aaddf75d-a95a-0000-0004-3ca499b74009',
  data_req:   'aaddf75d-a95a-0000-0005-3ca499b74009',
  config:     'aaddf75d-a95a-0000-0006-3ca499b74009',
  led:        'aaddf75d-a95a-0000-0007-3ca499b74009',
  volume:     'aaddf75d-a95a-0000-0008-3ca499b74009',
};
// The characters, in the order of the number the original app stored in the toy.
const CLOUDPET_ANIMALS = ['bear', 'cat', 'dog', 'bunny', 'unicorn'];
const CLOUDPET_STATE = {
  IDLE: 1, AUDIO_UPLOAD: 3, PLAYBACK: 5, AUDIO_DOWNLOAD: 7, BUFFER_PRIME: 9,
  GAME_RECORD_PAW: 18, GAME_PLAY_PAW: 19,
};
const CLOUDPET_STATE_NAME = {
  0: 'INVALID', 1: 'IDLE', 2: 'AUDIO_RECORD', 3: 'AUDIO_UPLOAD', 4: 'UNPLAYED_RECORDING',
  5: 'PLAYBACK', 6: 'AUDIO_STREAMING', 7: 'AUDIO_DOWNLOAD', 8: 'AUDIO_GET_RECORD_LENGTH',
  9: 'BUFFER_PRIME', 10: 'TEST_STARTUP', 11: 'TEST_RECORD', 12: 'TEST_RECORD_END',
  13: 'TEST_IDLE', 14: 'TEST_PLAYBACK', 15: 'SECURITY_KEY_FAILED', 16: 'INITIALIZE',
  17: 'AUDIO_GET_RETURN_VALUE', 18: 'GAME_RECORD_PAW_PRESSED', 19: 'GAME_PLAY_PAW_PRESSED',
};
// `cmd` opcodes beyond upload (0/1), download (2) and play/record (8, ...).
const CMD_GAME_MODE = 11;      // [11, 0|1]: in game mode the paws only report presses
const CMD_LOOP_PLAYBACK = 12;  // [12, loops u16le, length_ms u16le]; 1 loop of 1 ms stops a loop

// Heart LED commands: [mode, period_lo, period_hi, 100, 0]; mode 0 off, 1 on, 2 blink.
function ledCommand(mode, periodMs = 0) {
  return [mode, periodMs & 0xff, (periodMs >> 8) & 0xff, 100, 0];
}
const CLOUDPET_BLINK_MS = { slow: 1000, fast: 250 };
const CLOUDPET_LED = {
  off:  ledCommand(0),
  on:   ledCommand(1),
};

// Abort an upload when the toy stops asking for data for this long.
const UPLOAD_IDLE_TIMEOUT_MS = 15000;
// Every chunk is a confirmed write, at least 8 ms apart. (The original app
// sent most chunks without response, but from Chrome on Android some of
// those got lost, which corrupted the audio, and the toy disconnected.)
// A failed write (e.g. the radio is busy with Bluetooth headphones) is retried.
const UPLOAD_MIN_GAP_MS = 8;
// The toy asks for data in blocks. Like the original app, each block is
// answered on its own (never a chunk across two blocks) and the last one is
// filled up with this byte.
const CHUNK_BYTES = 20;
const UPLOAD_PADDING = 0x80;
// Streaming: the toy plays 2000 B/s, more than confirmed writes
// reach. Chunks go without response at a steady pace of about 2200 B/s, with
// a confirmed one now and then (as the original app did) to stay in step.
const STREAM_GAP_MS = 9;
const STREAM_CONFIRM_EVERY = 128;
// The "stop loop" command makes the toy report IDLE twice. A command sent
// before the second one can crash it or leave it silent.
const LOOP_RESET_IDLES = 2;
// For the time estimates: usual rates (B/s) and the time before the data flows.
const UPLOAD_RATE = 770, STREAM_RATE = 1980, UPLOAD_PREPARE_S = 2;
const IDLE_REPORT_TIMEOUT_MS = 1500;
const WRITE_RETRIES = 5;
const WRITE_RETRY_DELAY_MS = 150;
// Pause after a command before the next one (the original app used 250 ms).
const COMMAND_GAP_MS = 250;
const BUFFER_PRIME_TIMEOUT_MS = 5000;
// After a play command in game mode: how long to wait for PLAYBACK.
const GAME_PLAY_START_MS = 1500;
// The longest message a slot holds.
const SLOT_MAX_SECONDS = 40;
// The paw plays this slot (outside game mode).
const PAW_SLOT = 2;
// A state change this soon after one of our commands is caused by it.
const OWN_COMMAND_MS = 1500;
// Stop a slot this long after its known length (playback starts a bit late).
const AUTO_STOP_EXTRA_MS = 800;
// After a play command: give up waiting for PLAYBACK (e.g. an empty slot)
// after this long, and never consider the toy busy for longer than the max.
const PLAY_START_TIMEOUT_MS = 2500;
const PLAY_MAX_MS = 70000;
// The toy does not report a recording started from here, nor does it end one:
// a forgotten recording is stopped after this long.
const RECORD_MAX_MS = 40000;

const sleep = ms => new Promise(r => setTimeout(r, ms));

class CloudPet extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.chars = {};
    this.connected = false;
    this.connecting = false;
    this.playing = 0;          // slot started from this page, 0 = none
    this._playSeen = false;
    this._playTimers = [];
    this.state = 0;
    this.ledPeriod = 500;      // of the last blinking, in ms
    this.ledMode = 'off';
    this.gameMode = false;
    this.animal = null;              // see CLOUDPET_ANIMALS; null = not known
    this.volume = 100;
    this.uploadRate = UPLOAD_RATE;   // measured by the last upload
    // Length in seconds of what each slot holds, when known (set by the page).
    // The toy often keeps playing (silently) long after a message ends, so
    // playback started here is stopped once the message is over.
    this.slotSeconds = {};
    this._waiters = {};
    this._idles = 0;                       // IDLE reports so far
    this._stopping = Promise.resolve();    // a stop command still being carried out
    this._gattQueue = Promise.resolve();
    this._up = null;
    this._byUuid = {};
    for (const n in CLOUDPET_UUID) this._byUuid[CLOUDPET_UUID[n]] = n;
  }

  static get available() { return !!navigator.bluetooth; }
  get uploading() { return !!this._up; }
  get streaming() { return !!(this._up && this._up.stream); }
  get recording() { return !!this._recordAt; }   // toy microphone, started here
  // Busy: uploading, recording, or playing (started here or by pressing the paw).
  get busy() { return this.uploading || this.recording || !!this.playing || this.state === CLOUDPET_STATE.PLAYBACK; }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  _log(msg, level = '') { this._emit('log', { msg, level }); }

  async connect() {
    if (!CloudPet.available) throw new Error('Web Bluetooth is not available in this browser');
    if (this.connecting) throw new Error('already connecting');
    this.connecting = true;
    this._emit('connecting', { active: true });
    try {
      await this._connect();
    } finally {
      this.connecting = false;
      this._emit('connecting', { active: false });
    }
  }

  async _connect() {
    this._log('Requesting CloudPets device…');
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'CloudPets' }],
      optionalServices: ['generic_access', CLOUDPET_SERVICE],
    });
    this.device.addEventListener('gattserverdisconnected', () => this._onDisconnected());
    await this._setup();
  }

  // Connect again to the toy chosen before (no device picker needed), e.g.
  // after it dropped the connection during an upload.
  async reconnect() {
    while (this.connecting) await sleep(200);   // someone else is already at it
    if (!this.device || this.connected) return this.connected;
    this.connecting = true;
    this._emit('connecting', { active: true });
    try {
      await this._setup();
      return true;
    } catch (e) {
      this._log('Reconnect failed: ' + (e.message || e), 'err');
      return false;
    } finally {
      this.connecting = false;
      this._emit('connecting', { active: false });
    }
  }

  async _setup() {
    this._log('Connecting to ' + (this.device.name || 'toy') + '…');
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(CLOUDPET_SERVICE);
    this.chars = {};
    for (const c of await service.getCharacteristics()) {
      const name = this._byUuid[c.uuid];
      if (name) this.chars[name] = c;
    }
    this.chars.state.addEventListener('characteristicvaluechanged', ev => this._onState(ev.target.value));
    await this.chars.state.startNotifications();
    this.chars.data_req.addEventListener('characteristicvaluechanged', ev => this._onDataReq(ev.target.value));
    await this.chars.data_req.startNotifications();
    try { this._onState(await this.chars.state.readValue(), true); } catch (e) { /* optional */ }
    this.animal = await this._readAnimal();
    this.ledMode = 'off';
    this.gameMode = false;
    this.connected = true;
    // A game may have left the toy in game mode, where the paws do nothing.
    try { await this._write('cmd', [CMD_GAME_MODE, 0]); } catch (e) { /* older firmware */ }
    this._log('Connected ✓', 'ok');
    this._emit('connected');
  }

  // The original app wrote "<character, 2 hex digits>MM_dd_HH_mm_ss" when a toy
  // was set up. A toy that never was has something else there.
  async _readAnimal() {
    try {
      const v = await this.chars.config.readValue();
      const id = new TextDecoder().decode(v).replace(/\0+$/, '');
      const known = /^[0-9a-f]{2}\d{2}(_\d{2}){4}$/i.test(id);
      const animal = (known && CLOUDPET_ANIMALS[parseInt(id.slice(0, 2), 16)]) || null;
      this._log(`toy setup: ${JSON.stringify(id)} (${animal || 'animal not known'})`);
      return animal;
    } catch (e) { return null; }
  }

  disconnect() {
    if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
  }

  _onDisconnected() {
    const was = this.connected;
    this.connected = false;
    this.state = 0;
    if (this.gameMode) { this.gameMode = false; this._emit('gamemode', { on: false }); }
    this._setPlaying(0);
    this._endRecording();
    this._finishUpload(new Error('toy disconnected'));
    if (was) { this._log('Disconnected', 'warn'); this._emit('disconnected'); }
  }

  _onState(value, initial = false) {
    const s = value.getUint8(0);
    this.state = s;
    if (s === CLOUDPET_STATE.IDLE && !initial) this._idles++;
    // Something else is going on now (e.g. a paw was pressed), so the
    // recording is over. Reports caused by our own commands do not count.
    if (this.recording && (s === CLOUDPET_STATE.IDLE || s === CLOUDPET_STATE.PLAYBACK) &&
        performance.now() - (this._cmdAt || 0) > OWN_COMMAND_MS) this._endRecording();
    const paw = s === CLOUDPET_STATE.GAME_PLAY_PAW ? 'play' : s === CLOUDPET_STATE.GAME_RECORD_PAW ? 'record' : '';
    // In game mode a playback can be reported as the paw state, not PLAYBACK.
    if (this.playing && (s === CLOUDPET_STATE.PLAYBACK || (paw && this._playSent))) this._playSeen = true;
    else if (!initial && s === CLOUDPET_STATE.PLAYBACK && !this.playing && !this._up && !this.gameMode &&
             performance.now() - (this._cmdAt || 0) > OWN_COMMAND_MS) {
      // Nobody here asked for this: the paw was pressed, and it plays slot 2.
      this._log('paw pressed: playing slot ' + PAW_SLOT);
      this._setPlaying(PAW_SLOT);
      this._playSeen = true;
    }
    else if (this.playing && this._playSeen && s === CLOUDPET_STATE.IDLE) this._setPlaying(0, true);
    if (!initial) this._log('state → ' + (CLOUDPET_STATE_NAME[s] || s) + ' (' + s + ')');
    this._emit('state', { state: s, name: CLOUDPET_STATE_NAME[s] || String(s) });
    const fns = this._waiters[s];
    if (fns) { delete this._waiters[s]; fns.forEach(f => f()); }
    if (paw && !initial && this.gameMode) this._emit('paw', { button: paw });
  }

  waitForState(s, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (this.state === s) { resolve(); return; }   // already there: don't miss the edge
      const done = () => { clearTimeout(t); resolve(); };
      const t = setTimeout(() => {
        const list = this._waiters[s] || [];
        const i = list.indexOf(done);
        if (i >= 0) list.splice(i, 1);
        reject(new Error('timed out waiting for ' + (CLOUDPET_STATE_NAME[s] || s)));
      }, timeoutMs);
      (this._waiters[s] = this._waiters[s] || []).push(done);
    });
  }

  // One Bluetooth operation at a time: Android rejects a second one while the
  // first is still running ("GATT operation already in progress").
  _gatt(fn) {
    const run = this._gattQueue.then(fn, fn);
    this._gattQueue = run.catch(() => {});
    return run;
  }

  async _write(name, bytes) {
    if (!this.chars[name]) throw new Error('not connected');
    const char = this.chars[name], data = new Uint8Array(bytes);
    // A busy toy rejects a command now and then: try once more.
    for (let attempt = 1; ; attempt++) {
      try {
        await this._gatt(() => {
          if (name === 'cmd') this._cmdAt = performance.now();
          return char.writeValue(data);
        });
        return;
      } catch (e) {
        if (attempt >= 2 || !this.connected) throw e;
        await sleep(WRITE_RETRY_DELAY_MS);
      }
    }
  }

  // Write with retries: a busy radio makes single writes fail now and then.
  async _writeRetry(char, chunk, { confirm = true, onRetry = () => {} } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        await this._gatt(() => {
          if (!confirm && char.writeValueWithoutResponse) return char.writeValueWithoutResponse(chunk);
          return char.writeValueWithResponse ? char.writeValueWithResponse(chunk) : char.writeValue(chunk);
        });
        return;
      } catch (e) {
        if (!this.connected || attempt >= WRITE_RETRIES) throw e;
        onRetry();
        await sleep(WRITE_RETRY_DELAY_MS * (attempt + 1));
      }
    }
  }

  // Upload a CloudPets .au file. playSlot is the slot number the Play buttons
  // use (1-5); the toy's upload byte is one less.
  upload(bytes, playSlot, { stream = false } = {}) {
    if (!this.connected) return Promise.reject(new Error('not connected'));
    if (this._up) return Promise.reject(new Error('an upload is already in progress'));
    if (this.busy) return Promise.reject(new Error('the toy is playing or recording; stop it first'));
    if (!(bytes[0] === 0x41 && bytes[1] === 0x55)) {
      this._log('Warning: no CloudPets "AU" header, uploading anyway', 'warn');
    }
    if (playSlot === 1) {
      // Slot 1 (upload byte 0) is the streaming slot: the original app sent
      // the 32-byte header twice there, and the toy plays while receiving.
      const padded = new Uint8Array(bytes.length + 32);
      padded.set(bytes.subarray(0, 32), 0);
      padded.set(bytes, 32);
      bytes = padded;
      this._log('Slot 1 is the streaming slot: the toy may play while receiving');
    }
    return new Promise((resolve, reject) => {
      const up = this._up = {
        data: bytes, pos: 0, requests: [], asked: false, sending: false, resolve, reject, timer: 0,
        stream, writes: 0, retries: 0, blocks: 0, blockSizes: new Set(), dataAt: 0, t0: performance.now(),
      };
      this._kickTimer(up);
      this._emit('upload', { active: true });
      this._emitProgress(up);
      this._log(`Uploading ${bytes.length} bytes → slot ${playSlot} (byte ${playSlot - 1})${stream ? ', streaming' : ''}`);
      this._startUpload(playSlot)
        .then(() => this._pump())
        .catch(e => this._finishUpload(e));
    });
  }

  // Like the original app: stop any looped playback, give the toy a moment
  // (the app waited 250 ms after each command) and make sure it is idle, then
  // ask for the upload. If the toy does not get ready, ask once more.
  async _startUpload(playSlot) {
    const start = [0, playSlot - 1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    await this._resetLoop().catch(() => {});
    if (this.state !== CLOUDPET_STATE.IDLE) {
      this._log('waiting for the toy to be idle (state ' + (CLOUDPET_STATE_NAME[this.state] || this.state) + ')');
      await this.waitForState(CLOUDPET_STATE.IDLE, 2000).catch(() => {});
    }
    for (let attempt = 1; ; attempt++) {
      if (!this._up) throw new Error('toy disconnected');
      this._up.requests = [];
      this._up.asked = true;   // data requests from now on are for this upload
      await this._write('cmd', start);
      try {
        await this.waitForState(CLOUDPET_STATE.BUFFER_PRIME, BUFFER_PRIME_TIMEOUT_MS);
        return;
      } catch (e) {
        if (attempt >= 2 || !this._up) throw e;
        this._log('toy not ready (state ' + (CLOUDPET_STATE_NAME[this.state] || this.state) + '), asking again', 'warn');
        await sleep(COMMAND_GAP_MS);
      }
    }
  }

  // Play a slot in game mode after a paw press. After a press the toy only
  // plays again once it went through a playback: the "stop loop" command
  // (what the original app sent after a press) does that. If the toy still
  // stays silent, setting the volume first (as the app's games did) is tried.
  async playInGame(slot) {
    for (const method of ['loop', 'volume']) {
      if (method === 'loop') await this._resetLoop();
      else { await this._write('volume', [0, this.volume]); await sleep(COMMAND_GAP_MS); }
      const started = this.waitForState(CLOUDPET_STATE.PLAYBACK, GAME_PLAY_START_MS).then(() => true, () => false);
      await this.play(slot);
      if (await started) return true;
      this._log(`slot ${slot} did not start after "${method}"`, 'warn');
      if (!this.gameMode) break;
    }
    return false;
  }

  // Wait until the toy reported IDLE `count` times since `since` (a value of
  // this._idles), or give up quietly.
  async _waitIdles(since, count) {
    const end = performance.now() + IDLE_REPORT_TIMEOUT_MS;
    while (this.connected && this._idles - since < count && performance.now() < end) await sleep(20);
    return this._idles - since >= count;
  }

  // Stop a looped playback and wait until the toy is really done with it.
  async _resetLoop() {
    await this._stopping;
    const since = this._idles;
    await this._write('cmd', [CMD_LOOP_PLAYBACK, 1, 0, 1, 0]);
    if (!(await this._waitIdles(since, LOOP_RESET_IDLES))) this._log('the toy did not finish the loop reset', 'warn');
    await sleep(COMMAND_GAP_MS);
  }

  _stop() {
    const run = (async () => {
      const since = this._idles;
      await this._write('cmd', [8, 1, 0]);
      this._endRecording();
      await this._waitIdles(since, 1);
    })();
    this._stopping = run.catch(() => {});
    return run;
  }

  // Wait for a stop command that is still being carried out.
  settle() { return this._stopping; }

  // Stop playback and wait (briefly) until the toy reports IDLE.
  async stopAndWait() {
    if (this._up) throw new Error('wait for the upload to finish');
    await this._stopping;
    if (!this.busy) return;
    this._setPlaying(0);
    await this._stop();
    this._log('stop');
    await sleep(COMMAND_GAP_MS);
  }

  // End a running stream early: the toy gets no more data after the current
  // block and falls silent once it played what it has.
  stopStream() { if (this.streaming) this._up.cut = true; }

  // The rate of this upload is only used once it had time to settle.
  _emitProgress(up) {
    const now = performance.now(), total = up.data.length;
    const flowing = up.dataAt ? (now - up.dataAt) / 1000 : 0;
    const rate = flowing > 3 ? up.pos / flowing : up.stream ? STREAM_RATE : this.uploadRate;
    const left = (total - up.pos) / rate + (up.dataAt ? 0 : UPLOAD_PREPARE_S);
    this._emit('progress', { done: up.pos, total, left, estimate: (now - up.t0) / 1000 + left });
  }

  _kickTimer(up) {
    clearTimeout(up.timer);
    up.timer = setTimeout(() => this._finishUpload(new Error('upload stalled (toy stopped requesting data)')),
      UPLOAD_IDLE_TIMEOUT_MS);
  }

  // Data request: [size u16le, count u16le]. Size 0 ends the transfer and
  // reports how much arrived.
  _onDataReq(value) {
    const requested = value.getUint8(0) | (value.getUint8(1) << 8);
    const up = this._up;
    if (!requested) {
      if (value.byteLength >= 4) this._log(`toy received ${value.getUint8(2) | (value.getUint8(3) << 8)} requests`);
      return;
    }
    if (!up) return;
    if (!up.asked) { this._log(`ignoring a late request for ${requested} B`, 'warn'); return; }
    up.requests.push(requested);
    this._kickTimer(up);
    // Resume whenever mid-upload and idle; keyed on our own flag, not on the
    // toy's state (which may read BUFFER_PRIME or AUDIO_UPLOAD here).
    this._pump();
  }

  async _pump() {
    const up = this._up;
    if (!up || up.sending) return;
    up.sending = true;
    try {
      while (this._up === up && up.requests.length && up.pos < up.data.length && !up.cut) {
        const size = up.requests.shift();
        up.blocks++;
        up.blockSizes.add(size);
        for (let sent = 0; sent < size && this._up === up;) {
          const len = Math.min(CHUNK_BYTES, size - sent);
          const chunk = new Uint8Array(len).fill(UPLOAD_PADDING);
          const part = up.data.subarray(up.pos, up.pos + len);
          chunk.set(part);
          const last = up.pos + part.length >= up.data.length && sent + len >= size;
          const now = performance.now();
          if (!up.dataAt) up.dataAt = up.nextAt = now;
          await this._writeRetry(this.chars.audio_send, chunk, {
            confirm: !up.stream || last || up.writes % STREAM_CONFIRM_EVERY === 0,
            onRetry: () => { up.retries++; },
          });
          up.writes++;
          sent += len;
          up.pos += part.length;
          this._kickTimer(up);
          this._emitProgress(up);
          // Streaming keeps a steady rate: a late chunk shortens the next
          // pause, but never catches up with a long burst.
          if (up.stream) up.nextAt = Math.max(up.nextAt + STREAM_GAP_MS, performance.now() - 5 * STREAM_GAP_MS);
          const wait = (up.stream ? up.nextAt : now + UPLOAD_MIN_GAP_MS) - performance.now();
          if (wait > 0) await sleep(wait);
        }
      }
      if (this._up === up && (up.pos >= up.data.length || up.cut)) {
        const dataSec = (performance.now() - up.dataAt) / 1000;
        if (up.stream) this.streamRate = Math.round(up.pos / dataSec);
        else if (dataSec > 3) this.uploadRate = Math.round(up.pos / dataSec);
        const since = this._idles;
        await this._write('cmd', [1]);   // finish upload
        await this._waitIdles(since, 1);
        const sec = (performance.now() - up.t0) / 1000;
        this._log(`${up.stream ? 'Stream' : 'Upload'} ${up.cut ? 'cut short' : 'complete ✓'} (${up.pos} B in ${sec.toFixed(1)} s, data at ${Math.round(up.pos / dataSec)} B/s)`, 'ok');
        this._log(`${up.blocks} blocks of ${[...up.blockSizes].join('/')} B, ${up.writes} writes, ${up.retries} retried`);
        // Leave game mode as chosen on this page (the original app turned it off).
        await sleep(COMMAND_GAP_MS);
        await this._write('cmd', [CMD_GAME_MODE, this.gameMode ? 1 : 0]).catch(() => {});
        await sleep(COMMAND_GAP_MS);   // the toy rejects commands sent right after an upload
        this._finishUpload(null);
      }
    } catch (e) {
      this._finishUpload(e);
    } finally {
      up.sending = false;
    }
  }

  _finishUpload(err) {
    const up = this._up;
    if (!up) return;
    this._up = null;
    clearTimeout(up.timer);
    this._emit('upload', { active: false });
    if (err) { this._log('Upload failed: ' + (err.message || err), 'err'); err.logged = true; up.reject(err); }
    else up.resolve();
  }

  // Play a slot (1-5) or stop (0). While playing, `playing` holds the slot
  // until the toy reports IDLE again or playback is stopped.
  async play(slot) {
    // The toy drops the connection when told to play or stop while it receives.
    if (this._up) throw new Error('wait for the upload to finish');
    this._playSent = false;
    this._setPlaying(slot);   // before the write, so a quick state change is not missed
    try { await this._write('cmd', [8, 1, slot]); }
    catch (e) { this._setPlaying(0); throw e; }
    this._playSent = true;
    this._endRecording();   // playing or stopping ends it
    this._log(slot ? 'play slot ' + slot : 'stop');
  }

  _setPlaying(slot, quiet = false) {
    this._playTimers.forEach(clearTimeout);
    this._playTimers = [];
    const changed = this.playing !== slot;
    this.playing = slot;
    this._playSeen = false;   // wait for the toy to report PLAYBACK for this command
    if (slot) {
      this._playTimers.push(
        setTimeout(() => { if (!this._playSeen) this._setPlaying(0); }, PLAY_START_TIMEOUT_MS),
        setTimeout(() => this._setPlaying(0), PLAY_MAX_MS));
      // An empty slot plays (silently) without an end, so a slot with unknown
      // content is stopped after the longest it can hold.
      const sec = this.slotSeconds[slot] || SLOT_MAX_SECONDS;
      this._playTimers.push(setTimeout(() => this._autoStop(slot), sec * 1000 + AUTO_STOP_EXTRA_MS));
    }
    if (changed || slot) this._emit('playing', { slot });
    if (!slot && changed && quiet) this._log('playback finished');
  }
  async _autoStop(slot) {
    if (this.playing !== slot || !this.connected) return;
    this._log(`slot ${slot} message is over (${this.slotSeconds[slot] || 'at most ' + SLOT_MAX_SECONDS} s): stopping the toy`);
    this._setPlaying(0);
    await this._stop().catch(() => {});   // fails when disconnected
  }
  // Record with the toy's microphone to slot 1 until stopped (play(0)).
  async recordMic() {
    if (this.busy) throw new Error('the toy is busy; stop it first');
    await this._write('cmd', [8, 2]);
    delete this.slotSeconds[1];
    this._recordAt = performance.now();
    this._recordTimer = setTimeout(() => {
      this._log('recording stopped: it reached the maximum length');
      this._stop().catch(() => {});
    }, RECORD_MAX_MS);
    this._log('toy microphone → slot 1');
    this._emit('recording', { active: true });
  }
  _endRecording() {
    if (!this.recording) return;
    clearTimeout(this._recordTimer);
    this.slotSeconds[1] = Math.round((performance.now() - this._recordAt) / 100) / 10;
    this._recordAt = 0;
    this._log(`recorded ${this.slotSeconds[1]} s to slot 1`);
    this._emit('recording', { active: false });
  }
  // mode: off, on, slow, fast, or blink with its own period.
  async led(mode, periodMs = CLOUDPET_BLINK_MS[mode]) {
    await this._write('led', CLOUDPET_LED[mode] || ledCommand(2, periodMs));
    this.ledMode = mode;
    if (periodMs) this.ledPeriod = periodMs;
    this._log('heart ' + mode + (mode === 'blink' ? ` every ${periodMs} ms` : ''));
    this._emit('led', { mode });
  }
  // One blink, then back to what the heart was doing (or was set to meanwhile).
  async blinkOnce(ms = 700) {
    await this._write('led', CLOUDPET_LED[this.ledMode === 'off' ? 'on' : 'off']);
    await sleep(ms);
    await this._write('led', CLOUDPET_LED[this.ledMode] || ledCommand(2, this.ledPeriod));
    this._log('heart blinked once');
  }
  async setVolume(level) {
    level = Math.max(0, Math.min(255, Math.round(level)));
    await this._write('volume', [0, level]);
    this.volume = level;
    this._log('volume ' + level);
    this._emit('volume', { level });
  }
  async setGameMode(on) {
    // Right after an upload the toy may reject commands: try a few times.
    for (let attempt = 1; ; attempt++) {
      try { await this._write('cmd', [CMD_GAME_MODE, on ? 1 : 0]); break; }
      catch (e) {
        if (attempt >= 4 || !this.connected) throw e;
        this._log('game mode command failed, trying again', 'warn');
        await sleep(COMMAND_GAP_MS * attempt);
      }
    }
    this.gameMode = !!on;
    this._log('game mode ' + (on ? 'on: the paws now report presses' : 'off'));
    this._emit('gamemode', { on: this.gameMode });
  }
  async getVolume() { return (await this.chars.volume.readValue()).getUint8(1); }
}

// Wire up heart buttons (data-led="on|slow|fast") as exclusive
// toggles: tapping the active one turns the heart off. Several sets of buttons
// can be bound to the same toy; they all follow its current mode.
function bindHeartToggles(root, pet) {
  const buttons = [...root.querySelectorAll('[data-led]')];
  const render = () => buttons.forEach(b => {
    b.setAttribute('aria-pressed', String(pet.connected && b.dataset.led === pet.ledMode));
    b.disabled = !pet.connected;
  });
  buttons.forEach(b => b.addEventListener('click', async () => {
    const mode = pet.ledMode === b.dataset.led ? 'off' : b.dataset.led;
    try { await pet.led(mode); }
    catch (e) { pet._log('LED failed: ' + (e.message || e), 'err'); }
  }));
  for (const ev of ['connected', 'disconnected', 'led']) pet.addEventListener(ev, render);
  render();
}
