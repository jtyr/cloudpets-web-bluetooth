// Games played with the toy's paws (in game mode the paws only report
// presses and the page decides what the toy plays).
//
//   Games.list       -> [{id, icon, title, description}]
//   Games.start(id), Games.stop()
//   Games.status     -> {id, state: 'idle'|'loading'|'running'|'ending', text,
//                        paws: {ready, mark: {button, right}}}
//
// Emits App.events 'game' whenever the status changes.
'use strict';

const Games = (() => {
  const pet = App.pet;
  const log = App.log;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // The play paw is blue and the record paw red on the toys seen so far.
  const PAW_COLOR = { play: 'blue', record: 'red' };

  let status = { id: null, state: 'idle', text: '', paws: {} };
  let current = null;   // the running game object

  let lastId = null;
  function setStatus(state, text = '', paws = {}) {
    if (current) lastId = current.id;
    status = { id: state === 'idle' ? null : lastId, state, text, paws };
    App.events.dispatchEvent(new CustomEvent('game', { detail: status }));
  }

  /* ---------- Paw walk: the paws step through all five slots ---------- */
  function pawWalk() {
    let slot = 0, queue = Promise.resolve();
    return {
      id: 'walk',
      async start() {
        await App.setGameMode(true);
        setStatus('running', 'Red paw: previous message. Blue paw: next one.', { ready: true });
      },
      onPaw(button) {
        const step = button === 'play' ? 1 : -1;
        slot = ((slot || (step > 0 ? 0 : 1)) - 1 + step + 5) % 5 + 1;
        const want = slot;
        log(`paw walk → slot ${want}`);
        // The toy ignores a play command while it plays: stop it first. Quick
        // presses skip straight to the last one.
        queue = queue.then(async () => {
          if (slot !== want || !current || current.id !== 'walk') return;
          if (pet.busy) await pet.stopAndWait();
          await pet.playInGame(want);
        }).catch(e => log('Play failed: ' + (e.message || e), 'err'));
      },
      async stop() { if (pet.connected) await App.setGameMode(false).catch(() => {}); },
    };
  }

  /* ---------- Quiz: questions answered with the blue or the red paw ---------- */
  // Everything is streamed: the toy plays it while it arrives, through slot 1,
  // so a quiz starts at once and leaves the messages in the slots alone.
  // Below this rate (B/s) the toy runs out of sound between two blocks.
  const SLOW_STREAM = 1800;

  // Quiz option: after a wrong answer, ask the same question again (only
  // first-try answers count). Remembered per quiz.
  const retryKey = id => 'cp-quiz-retry-' + id;
  function getRetry(id) {
    try { return localStorage.getItem(retryKey(id)) !== '0'; } catch (e) { return true; }
  }
  function setRetry(id, on) {
    try { localStorage.setItem(retryKey(id), on ? '1' : '0'); } catch (e) { /* ignore */ }
  }

  function quiz(def) {
    let questions = [], index = 0, score = 0, waiting = false, aborted = false, retry = true, tries = 0, slow = false;
    const fetchAu = async file => new Uint8Array(await (await fetch('games/' + file)).arrayBuffer());
    // Stream a clip and wait until the toy has played it.
    async function say(file) {
      const bytes = await fetchAu(file);
      for (let attempt = 1; ; attempt++) {
        if (aborted) throw new Error('stopped');
        try {
          if (!pet.connected && !(await pet.reconnect())) throw new Error('toy disconnected');
          // Connecting switches game mode off: the red paw would record
          // instead of answering.
          if (!pet.gameMode) await App.setGameMode(true);
          if (pet.busy) await pet.stopAndWait();
          await pet.settle();
          await pet.upload(bytes, 1, { stream: true });
          if (aborted) throw new Error('stopped');
          slow = pet.streamRate < SLOW_STREAM;
          if (slow) log(`quiz: streamed at ${pet.streamRate} B/s only, the sound may be choppy`, 'warn');
          return;
        } catch (e) {
          if (aborted) throw new Error('stopped');
          if (attempt >= 4) {
            // Seen on a real toy: it answers but does nothing until it is restarted.
            e.hint = 'The toy stopped playing. Switch it off and on, connect again and start the game.';
            throw e;
          }
          log(`quiz: streaming failed (${e.message || e}), trying again`, 'warn');
          await sleep(1000);
        }
      }
    }
    async function ask() {
      const q = questions[index];
      const where = `Question ${index + 1} of ${questions.length} · score ${score}`;
      setStatus('running', `${where} · listen…`);
      log(`quiz: question ${index + 1} (answer: ${PAW_COLOR[q.answer]} paw)`);
      await say(q.file);
      tries++;
      waiting = true;   // only now: presses during the question do not count
      setStatus('running', `${where} · your turn!${slow ? ' (Choppy sound? Disconnect Bluetooth headphones.)' : ''}`, { ready: true });
    }
    async function next() {
      index++;
      tries = 0;
      if (index >= questions.length) await finish(); else await ask();
    }
    async function finish() {
      setStatus('running', `You got ${score} of ${questions.length}!`);
      await say(def.scores[score]);
      await Games.stop();
    }
    return {
      id: def.id,
      async start() {
        aborted = false; index = 0; score = 0; waiting = false; tries = 0;
        retry = getRetry(def.id) && !!def.wrong_retry;
        questions = [...def.questions].sort(() => Math.random() - 0.5).slice(0, def.rounds);
        await ask();
      },
      async onPaw(button) {
        if (!waiting) { log('quiz: not counted, the question is not over yet'); return; }
        waiting = false;
        const right = button === questions[index].answer;
        if (right && tries === 1) score++;
        log(`quiz: ${PAW_COLOR[button] || button} paw, ${right ? 'correct' : 'wrong'}${tries > 1 ? ' (try ' + tries + ')' : ''}`);
        setStatus('running', `Question ${index + 1} of ${questions.length} · score ${score} · ${right ? 'correct!' : 'not quite'}`,
          { mark: { button, right } });
        await say(right ? def.correct : retry ? def.wrong_retry : def.wrong);
        if (aborted) return;
        if (!right && retry) await ask(); else await next();
      },
      async stop() {
        aborted = true; waiting = false;
        // Commands sent during an upload make the toy disconnect.
        pet.stopStream();
        while (pet.uploading) await sleep(100);
        if (pet.connected) await App.setGameMode(false).catch(() => {});
      },
    };
  }

  /* ---------- registry ---------- */
  const list = [{
    id: 'walk', icon: '🐾', title: 'Paw walk',
    description: 'The red paw plays the previous message, the blue paw the next one.',
    make: pawWalk,
  }];
  // The quizzes come from games/index.json, written by scripts/build_games.py.
  const ready = fetch('games/index.json')
    .then(r => (r.ok ? r.json() : { quizzes: [] }))
    .then(index => {
      for (const def of index.quizzes || []) {
        list.push({
          id: def.id, icon: def.icon || '❓', title: def.title, description: def.description, make: () => quiz(def),
          option: def.wrong_retry ? {
            label: 'Try again after a wrong answer',
            get: () => getRetry(def.id), set: on => setRetry(def.id, on),
          } : null,
        });
      }
    })
    .catch(() => {})
    .finally(() => App.events.dispatchEvent(new CustomEvent('game', { detail: status })));

  async function start(id) {
    if (current) await stop();
    if (!pet.connected) throw new Error('connect to the toy first');
    const entry = list.find(g => g.id === id);
    if (!entry) throw new Error('no such game: ' + id);
    current = entry.make();
    setStatus('loading', 'Starting…');
    try {
      await current.start();
    } catch (e) {
      if (e.message !== 'stopped') log('Game failed: ' + (e.message || e), 'err');
      await stop();
      if (e.message !== 'stopped') setStatus('idle', e.hint || 'The game could not start. Please try again.');
    }
  }

  async function stop() {
    if (!current) return;
    const game = current;
    setStatus('ending', 'Stopping…');
    current = null;   // a second stop() (e.g. from a failing start) does nothing
    try { await game.stop(); } catch (e) { /* disconnected */ }
    if (pet.busy && pet.connected) await pet.stopAndWait().catch(() => {});
    pet.led('off').catch(() => {});
    setStatus('idle');
  }

  function onPaw(button) {
    if (!current || !current.onPaw) return;
    const game = current;
    Promise.resolve(game.onPaw(button)).catch(async e => {
      if (e.message === 'stopped' || current !== game) return;
      log('Game failed: ' + (e.message || e), 'err');
      await stop();
      setStatus('idle', e.hint || 'The game stopped because the toy did not respond. Please try again.');
    });
  }

  // The toy drops the connection now and then. Reconnect (a
  // stream in progress does that by itself) and carry on; only end the
  // game if the toy cannot be reached.
  pet.addEventListener('disconnected', () => {
    if (!current) return;
    const game = current, before = status;
    setStatus(before.state, 'The toy disconnected. Reconnecting…');
    (async () => {
      await sleep(1500);
      const ok = await pet.reconnect();
      if (current !== game) return;
      if (!ok) {
        current = null;
        try { await game.stop(); } catch (e) { /* not connected */ }
        setStatus('idle', 'The toy disconnected. Connect again to play.');
        return;
      }
      log('reconnected: the game goes on', 'ok');
      // Connecting switches game mode off; a running game needs it back.
      // (A quiz does that itself before it streams, and must not be disturbed.)
      if (before.state === 'running' && !pet.uploading && !pet.gameMode) {
        try { await App.setGameMode(true); } catch (e) { await stop(); return; }
      }
      if (status.text.startsWith('The toy disconnected')) setStatus(before.state, before.text, before.paws);
    })();
  });

  return { list, start, stop, onPaw, ready, get status() { return status; } };
})();
