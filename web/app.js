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
  // The toy can be quiet after a battery change; start from a sensible level.
  pet.addEventListener('connected', () => pet.setVolume(100).catch(() => {}));

  // Called once at the end of the page, after both views are wired up.
  function start() {
    window.addEventListener('hashchange', route);
    if (!CloudPet.available) {
      log('⚠ Web Bluetooth unavailable: open this page in Chrome on Android over HTTPS.', 'warn');
    }
    route();
  }

  return { pet, log, logs, events, view, start };
})();
