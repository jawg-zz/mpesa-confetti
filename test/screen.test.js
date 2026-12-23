'use strict';
// The counter screen (/screen) is the shared merchant + client confirmation
// display. These tests pin the pieces the page depends on: the static route,
// the public display config, and the SSE 'pending' broadcast that tells the
// room a PIN prompt is on its way.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const server = require('../server.js');
const { app, broadcast, clients } = server;

let srv;
let base;
before(async () => {
  srv = app.listen(0);
  await new Promise((resolve) => srv.once('listening', resolve));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => {
  if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
  await new Promise((resolve) => srv.close(resolve));
});

describe('counter screen page (public/screen.html)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'screen.html'), 'utf8');

  it('defines the four scenes and the merchant ledger', () => {
    for (const id of ['idle', 'pending', 'paid', 'failed', 'recentList', 'ledTotal']) {
      assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
    }
    assert.match(html, /MERCHANT LEDGER/);
  });

  it('keeps receipt refs short and dates older recents', () => {
    assert.match(html, /meta\.push\('Ref ' \+ shortRef\(p\.transactionId\)\)/);
    assert.match(html, /function isToday\(iso\)/);
    assert.match(html, /function fmtWhen\(iso\)/);
    assert.match(html, /isToday\(iso\)\) return t/);
    assert.match(html, /pendingStaleTimer = setTimeout/);
  });

  it('uses a personalized payment seal without a confetti splash', () => {
    assert.match(html, /class="paid-label">PAID BY<\/span>/);
    assert.match(html, /function celebrationName\(p\)/);
    assert.match(html, /@keyframes seal-arrive/);
    assert.match(html, /@keyframes seal-sweep/);
    assert.match(html, /@keyframes ring-glow/);
    assert.match(html, /@keyframes scan-sweep/);
    assert.match(html, /@keyframes hud-rise/);
    assert.match(html, /animation:crest-turn/);
    assert.match(html, /classList\.remove\('celebrating'\)/);
    assert.match(html, /classList\.add\('celebrating'\)/);
    assert.match(html, /prefers-reduced-motion: reduce/);
    assert.match(html, /new TWEEN\.Group\(\)/);
    assert.match(html, /src="\/vendor\/tween\.umd\.js"/);
    assert.doesNotMatch(html, /runConfetti|particleCount|confetti\(/i);
  });

  it('loads only same-origin assets (no CDN dependencies)', () => {
    assert.doesNotMatch(html, /<script[^>]+confetti/i);
    assert.doesNotMatch(html, /https?:\/\//);
  });

  it('embeds the paid celebration in the counter layout', () => {
    const idle = html.indexOf('<section id="idle"');
    const paid = html.indexOf('<section id="paid"');
    const recent = html.indexOf('<aside class="recent"');
    assert.ok(idle >= 0 && paid > idle && paid < recent, 'paid card should sit inside idle before recent confirmations');
    assert.match(html, /name === 'paid' && k === 'idle'/);
    assert.match(html, /\.ghost:focus-visible/);
    assert.match(html, /width:44px; height:44px/);
    assert.match(html, /class="screen-wave" aria-hidden="true"/);
    assert.match(html, /@keyframes resonance-ring/);
    assert.match(html, /\.mode-paid \.screen-wave, \.mode-paid #celebrationFx \{ opacity:0; \}/);
    assert.match(html, /id="celebrationFx" aria-hidden="true"/);
    assert.match(html, /function runCelebrationFX\(\)/);
    assert.match(html, /function drawCoin\(c\)/);
    assert.match(html, /function drawBalloon\(b, t\)/);
    assert.match(html, /burst\(w \* \.79/);
  });

  it('is served at /screen', async () => {
    const res = await fetch(base + '/screen');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const body = await res.text();
    assert.match(body, /Confetti · Counter Screen/);
  });

  it('serves Tween.js from the same origin', async () => {
    const res = await fetch(base + '/vendor/tween.umd.js');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /javascript/);
    assert.match(await res.text(), /TWEEN/);
  });
});

describe('public screen config', () => {
  it('exposes merchant + paybill and nothing secret', async () => {
    const res = await fetch(base + '/api/config');
    assert.equal(res.status, 200);
    const cfg = await res.json();
    assert.equal(typeof cfg.merchant, 'string');
    assert.match(cfg.paybill, /^\d+$/);
    assert.deepEqual(Object.keys(cfg).sort(), ['merchant', 'paybill']);
  });
});

describe('pending SSE broadcast', () => {
  it('writes a pending event frame to every connected screen', () => {
    let out = '';
    const fake = {
      destroyed: false,
      writableEnded: false,
      write(chunk) { out += chunk; },
    };
    clients.add(fake);
    try {
      broadcast('pending', { id: 'inv_1', amount: 250, method: 'mpesa', payer: 'M-Pesa 0712***678' });
    } finally {
      clients.delete(fake);
    }
    assert.match(out, /^event: pending\n/);
    assert.match(out, /"amount":250/);
    assert.match(out, /M-Pesa 0712\*\*\*678/);
  });

  it('drops dead clients instead of throwing', () => {
    const dead = { destroyed: true, writableEnded: false, write() { throw new Error('write after end'); } };
    clients.add(dead);
    try {
      broadcast('pending', { id: 'inv_2', amount: 1 });
    } finally {
      clients.delete(dead);
    }
    assert.equal(clients.has(dead), false);
  });
});
