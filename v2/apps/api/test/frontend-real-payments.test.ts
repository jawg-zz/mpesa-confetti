import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Source-level wiring checks for the real-payment frontend, following the
// existing pattern in access-hardening.test.ts (read apps/web sources).
const uiUrl = new URL('../../../apps/web/src/ui.tsx', import.meta.url);
const mainUrl = new URL('../../../apps/web/src/main.tsx', import.meta.url);
const cssUrl = new URL('../../../apps/web/src/style.css', import.meta.url);

describe('frontend real-payment wiring', () => {
  it('routes /pay publicly and /screen to Counter, otherwise Dashboard', async () => {
    const main = await readFile(mainUrl, 'utf8');
    assert.match(main, /\['\/pay', '\/pay\/'\]/);
    assert.match(main, /\['\/screen', '\/screen\/'\]/);
    assert.match(main, /<PayPage \/>/);
    assert.match(main, /<Counter realPayments=\{realPayments\} \/>/);
    assert.match(main, /<Dashboard realPayments=\{realPayments\} \/>/);
    assert.match(main, /usePayConfig\(\)/);
  });

  it('fetches /api/config no-store with abort and filters payments by mode', async () => {
    const ui = await readFile(uiUrl, 'utf8');
    assert.match(ui, /fetch\('\/api\/config', \{ signal: request\.signal, cache: 'no-store' \}\)/);
    assert.match(ui, /realPayments \? p\.isSimulated === false : p\.isSimulated === true/);
    assert.match(ui, /No live payments yet\./);
    assert.match(ui, /No simulated payments yet\./);
    assert.match(ui, /new \$\{realPayments \? 'live' : 'simulated'\} payment/);
    assert.match(ui, /<b>Live<\/b> Real payments/);
    assert.match(ui, /href="\/pay">New payment</);
  });

  it('Counter is live in real mode and only previews in sandbox mode', async () => {
    const ui = await readFile(uiUrl, 'utf8');
    assert.match(ui, /realPayments \? 'Live payments' : 'Sandbox · Simulated only · No real money'/);
    assert.match(ui, /realPayments \? 'Live payments appear here' : 'Simulated payments appear here'/);
    assert.match(ui, /\{!realPayments && <button disabled=\{!!current\} onClick=\{\(\) => previewing\(true\)\}/);
  });

  it('PayPage posts to /api/pay, maps errors, links checkout safely, and polls', async () => {
    const ui = await readFile(uiUrl, 'utf8');
    assert.match(ui, /Real payments are not enabled on this deployment/);
    assert.match(ui, /fetch\('\/api\/pay', \{/);
    assert.match(ui, /Too many payment attempts\. Try again shortly\./);
    assert.match(ui, /Retry-After/);
    assert.match(ui, /Payment could not be started\. Please try again\./);
    assert.match(ui, /target="_blank" rel="noopener noreferrer">Open card checkout<\/a>/);
    assert.match(ui, /\/api\/pay\/\$\{encodeURIComponent\(checkoutId\)\}/);
    assert.match(ui, /setInterval\(\(\) => \{ void tick\(\); \}, 2500\)/);
    assert.match(ui, /Payment confirmed/);
    assert.match(ui, /type="number" step=\{1\} min=\{1\} max=\{150000\}/);
    assert.match(ui, /inputMode="tel"/);
  });

  it('styles the pay page in the existing theme', async () => {
    const css = await readFile(cssUrl, 'utf8');
    assert.match(css, /\.payCard\{/);
    assert.match(css, /\.payCheckoutBtn\{/);
    assert.match(css, /\.sandbox\.liveMode b\{/);
  });
});
