// Shared CloudPets Web Bluetooth client used by both pages.
//
//   const pet = new CloudPet();
//   pet.addEventListener('log', e => console.log(e.detail.msg));
//   await pet.connect();
//   await pet.upload(bytes, 2);
//
// Events: log {msg, level}, connecting {active}, connected, disconnected,
// state {state, name}, playing {slot}, led {mode}, upload {active},
// progress {done, total}, volume {level}, gamemode {on},
// paw {button: 'play'|'record'} (only in game mode).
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
const CLOUDPET_LED = {
  off:  ledCommand(0),
  on:   ledCommand(1),
  slow: ledCommand(2, 1000),
  fast: ledCommand(2, 250),
};

// Abort an upload when the toy stops asking for data for this long.
const UPLOAD_IDLE_TIMEOUT_MS = 15000;
// Upload pacing of the original app: at least 14 ms between chunk writes and
// a confirmed write every 128 chunks (the others go without response). A
// failed write (e.g. the radio is busy with Bluetooth headphones) is retried.
const UPLOAD_MIN_GAP_MS = 14;
const UPLOAD_CONFIRM_EVERY = 128;
const WRITE_RETRIES = 5;
const WRITE_RETRY_DELAY_MS = 150;
// After a play command: give up waiting for PLAYBACK (e.g. an empty slot)
// after this long, and never consider the toy busy for longer than the max.
const PLAY_START_TIMEOUT_MS = 2500;
const PLAY_MAX_MS = 60000;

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
    this.ledMode = 'off';
    this.gameMode = false;
    this.volume = 100;
    this._waiters = {};
    this._up = null;
    this._byUuid = {};
    for (const n in CLOUDPET_UUID) this._byUuid[CLOUDPET_UUID[n]] = n;
  }

  static get available() { return !!navigator.bluetooth; }
  get uploading() { return !!this._up; }
  // Busy: uploading, or playing (started here or by pressing the paw).
  get busy() { return this.uploading || !!this.playing || this.state === CLOUDPET_STATE.PLAYBACK; }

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
    this.ledMode = 'off';
    this.gameMode = false;
    this.connected = true;
    // A game may have left the toy in game mode, where the paws do nothing.
    try { await this._write('cmd', [CMD_GAME_MODE, 0]); } catch (e) { /* older firmware */ }
    this._log('Connected ✓', 'ok');
    this._emit('connected');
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
    this._finishUpload(new Error('toy disconnected'));
    if (was) { this._log('Disconnected', 'warn'); this._emit('disconnected'); }
  }

  _onState(value, initial = false) {
    const s = value.getUint8(0);
    this.state = s;
    const paw = s === CLOUDPET_STATE.GAME_PLAY_PAW ? 'play' : s === CLOUDPET_STATE.GAME_RECORD_PAW ? 'record' : '';
    // In game mode a playback can be reported as the paw state, not PLAYBACK.
    if (this.playing && (s === CLOUDPET_STATE.PLAYBACK || (paw && this._playSent))) this._playSeen = true;
    else if (this.playing && this._playSeen && s === CLOUDPET_STATE.IDLE) this._setPlaying(0, true);
    if (!initial) this._log('state → ' + (CLOUDPET_STATE_NAME[s] || s));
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

  async _write(name, bytes) {
    if (!this.chars[name]) throw new Error('not connected');
    await this.chars[name].writeValue(new Uint8Array(bytes));
  }

  // Write with retries: a busy radio makes single writes fail now and then.
  async _writeRetry(char, chunk, confirm) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (confirm || !char.writeValueWithoutResponse) await char.writeValue(chunk);
        else await char.writeValueWithoutResponse(chunk);
        return;
      } catch (e) {
        if (!this.connected || attempt >= WRITE_RETRIES) throw e;
        await sleep(WRITE_RETRY_DELAY_MS * (attempt + 1));
      }
    }
  }

  // Upload a CloudPets .au file. playSlot is the slot number the Play buttons
  // use (1-5); the toy's upload byte is one less.
  upload(bytes, playSlot) {
    if (!this.connected) return Promise.reject(new Error('not connected'));
    if (this._up) return Promise.reject(new Error('an upload is already in progress'));
    if (this.busy) return Promise.reject(new Error('the toy is playing; stop it first'));
    if (!(bytes[0] === 0x41 && bytes[1] === 0x55)) {
      this._log('Warning: no CloudPets "AU" header, uploading anyway', 'warn');
    }
    return new Promise((resolve, reject) => {
      const up = this._up = { data: bytes, pos: 0, credit: 0, sending: false, resolve, reject, timer: 0 };
      this._kickTimer(up);
      this._emit('upload', { active: true });
      this._emit('progress', { done: 0, total: bytes.length });
      this._log(`Uploading ${bytes.length} bytes → slot ${playSlot} (byte ${playSlot - 1})`);
      // Like the original app: stop any looped playback first.
      this._write('cmd', [CMD_LOOP_PLAYBACK, 1, 0, 1, 0]).catch(() => {})
        .then(() => this._write('cmd', [0, playSlot - 1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]))
        .then(() => this.waitForState(CLOUDPET_STATE.BUFFER_PRIME))
        .then(() => this._pump())
        .catch(e => this._finishUpload(e));
    });
  }

  _kickTimer(up) {
    clearTimeout(up.timer);
    up.timer = setTimeout(() => this._finishUpload(new Error('upload stalled (toy stopped requesting data)')),
      UPLOAD_IDLE_TIMEOUT_MS);
  }

  _onDataReq(value) {
    const requested = value.getUint8(0) | (value.getUint8(1) << 8);
    if (!requested || !this._up) return;
    this._up.credit += requested;
    this._kickTimer(this._up);
    // Resume whenever mid-upload and idle; keyed on our own flag, not on the
    // toy's state (which may read BUFFER_PRIME or AUDIO_UPLOAD here).
    this._pump();
  }

  async _pump() {
    const up = this._up;
    if (!up || up.sending) return;
    up.sending = true;
    try {
      while (this._up === up && up.credit > 0 && up.pos < up.data.length) {
        const len = Math.min(20, up.data.length - up.pos, up.credit);
        const chunk = up.data.slice(up.pos, up.pos + len);
        const last = up.pos + len >= up.data.length;
        up.writes = (up.writes || 0) + 1;
        const t0 = performance.now();
        await this._writeRetry(this.chars.audio_send, chunk, last || up.writes % UPLOAD_CONFIRM_EVERY === 0);
        up.pos += len;
        up.credit -= len;
        this._kickTimer(up);
        this._emit('progress', { done: up.pos, total: up.data.length });
        const wait = UPLOAD_MIN_GAP_MS - (performance.now() - t0);
        if (wait > 0) await sleep(wait);
      }
      if (this._up === up && up.pos >= up.data.length) {
        await this._write('cmd', [1]);   // finish upload
        this._log('Upload complete ✓', 'ok');
        // Leave game mode as chosen on this page (the original app turned it off).
        await this._write('cmd', [CMD_GAME_MODE, this.gameMode ? 1 : 0]).catch(() => {});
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
    if (err) { this._log('Upload failed: ' + (err.message || err), 'err'); up.reject(err); }
    else up.resolve();
  }

  // Play a slot (1-5) or stop (0). While playing, `playing` holds the slot
  // until the toy reports IDLE again or playback is stopped.
  async play(slot) {
    this._playSent = false;
    this._setPlaying(slot);   // before the write, so a quick state change is not missed
    try { await this._write('cmd', [8, 1, slot]); }
    catch (e) { this._setPlaying(0); throw e; }
    this._playSent = true;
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
    }
    if (changed || slot) this._emit('playing', { slot });
    if (!slot && changed && quiet) this._log('playback finished');
  }
  async recordMic() { await this._write('cmd', [8, 2]); this._log('toy microphone → slot 1'); }
  async led(mode) {
    await this._write('led', CLOUDPET_LED[mode]);
    this.ledMode = mode;
    this._log('heart ' + mode);
    this._emit('led', { mode });
  }
  async setVolume(level) {
    level = Math.max(0, Math.min(255, Math.round(level)));
    await this._write('volume', [0, level]);
    this.volume = level;
    this._log('volume ' + level);
    this._emit('volume', { level });
  }
  async setGameMode(on) {
    await this._write('cmd', [CMD_GAME_MODE, on ? 1 : 0]);
    this.gameMode = !!on;
    this._log('game mode ' + (on ? 'on: the paws now report presses' : 'off'));
    this._emit('gamemode', { on: this.gameMode });
  }
  async getVolume() { return (await this.chars.volume.readValue()).getUint8(1); }
}

// Wire up the three heart buttons (data-led="on|slow|fast") as exclusive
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
