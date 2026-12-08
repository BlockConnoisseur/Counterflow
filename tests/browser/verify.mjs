import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const endpoint = process.env.COUNTERFLOW_BROWSER_URL || 'http://localhost:3000';
const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
const browser = await chromium.launch({ executablePath: process.env.COUNTERFLOW_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--ignore-certificate-errors'] });
const checks = [];
const errors = [];
const clips = [];
const routes = ['/', '/discover', '/discover?source=native', '/markets', '/markets/counterflow', '/launch', '/portfolio', '/vault', '/explorer', '/protocol', '/docs', '/settings'];
const viewports = [1920, 1440, 1280, 1024, 768, 390, 375];
const out = resolve(process.env.COUNTERFLOW_BROWSER_OUTPUT || resolve(tmpdir(), 'counterflow-browser'));
await mkdir(out, { recursive: true });

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  for (const width of viewports) {
    await page.setViewportSize({ width, height: width <= 390 ? 850 : 1000 });
    for (const route of routes) {
      await page.goto(endpoint + route, { waitUntil: 'domcontentloaded' });
      await page.locator('h1').waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (route === '/markets/counterflow') await page.getByText('Native activity is not indexed').waitFor();
      const size = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, viewport: innerWidth }));
      assert.ok(size.doc <= size.viewport, 'Page overflow at ' + width + ' ' + route + ' ' + JSON.stringify(size));
      if (route === '/discover?source=native' && (width === 1440 || width === 375)) {
        const visiblePanels = () => page.locator('.lifecycle-column:visible').count();
        assert.equal(await visiblePanels(), width === 375 ? 1 : 3, 'Responsive native lifecycle panels');
        if (width === 375) {
          await page.getByRole('navigation', { name: 'Native lifecycle views' }).getByRole('button', { name: 'Final stretch' }).click();
          await page.getByRole('region', { name: 'Final stretch', exact: true }).waitFor();
          assert.equal(await visiblePanels(), 1);
          await page.getByRole('navigation', { name: 'Native lifecycle views' }).getByRole('button', { name: 'New pairs' }).click();
        }
      }
      if ((width === 1440 || width === 375) && ['/', '/markets/counterflow', '/vault', '/discover', '/discover?source=native'].includes(route)) {
        const filename = out + '/' + (route === '/' ? 'overview' : route.slice(1).replace(/[/?=]/g, '-')) + '-' + width + '.png';
        await page.screenshot({ path: filename });
        clips.push(filename);
      }
      if (width === 375) {
        await page.addScriptTag({ path: axePath });
        const violations = await page.evaluate(async () => {
          const { violations } = await window.axe.run({ runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } });
          return violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(node => node.target) }));
        });
        assert.deepEqual(violations, [], route + ' accessibility findings');
      }
      checks.push(width + ' ' + route);
    }
  }

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(endpoint + '/settings');
  await page.getByRole('switch', { name: 'Show simulation tools' }).click();
  await page.goto(endpoint + '/vault');
  await page.getByRole('button', { name: 'Enroll sample credential' }).click();
  await page.getByText('Independent sample credential enrolled.').waitFor();
  await page.getByLabel('Amount (USDC)').fill('250');
  await page.getByRole('button', { name: 'Review deposit' }).click();
  await page.getByRole('button', { name: 'Confirm in simulation' }).click();
  await page.getByText(/Sample deposit verified/).waitFor();
  await page.getByRole('button', { name: 'Start sample session' }).click();
  await page.getByText('The bounded sample session is active.').waitFor();
  await page.getByRole('navigation', { name: 'Primary', exact: true }).getByRole('link', { name: 'Discover' }).click();
  await page.getByRole('heading', { level: 1 }).waitFor();
  await page.evaluate(() => { history.pushState(null, '', '/discover?source=native'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.getByRole('navigation', { name: 'Market feeds' }).getByRole('link', { name: 'Simulation' }).click();
  await page.getByLabel('Amount', { exact: true }).fill('50');
  await page.getByRole('combobox', { name: 'Authorization mode' }).click();
  await page.getByRole('option', { name: 'Protected', exact: true }).click();
  await page.getByRole('button', { name: 'Review buy' }).click();
  await page.getByRole('button', { name: 'Execute in simulation' }).click();
  await page.getByText('Sample buy completed.').waitFor();
  await page.getByRole('link', { name: 'View receipt' }).click();
  await page.getByText('2,420 bytes verified').waitFor();
  await page.getByRole('button', { name: 'Search Counterflow' }).click();
  await page.getByRole('textbox', { name: 'Search pages and markets' }).fill('launch');
  await page.getByRole('navigation', { name: 'Search results' }).getByRole('link', { name: 'Launch' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Mineral');
  await page.getByLabel('Ticker', { exact: true }).fill('MNRL');
  await page.getByRole('button', { name: 'Review launch configuration' }).click();
  await page.getByRole('dialog', { name: 'Review launch draft' }).waitFor();
  await page.evaluate(() => {
    window.counterflowOriginalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function () { throw new DOMException('Test storage unavailable', 'QuotaExceededError'); };
  });
  await page.getByRole('button', { name: 'Save reviewed configuration' }).click();
  await page.getByText(/This browser could not save your configuration/).waitFor();
  assert.equal(await page.getByRole('dialog', { name: 'Configuration saved', exact: true }).count(), 0);
  await page.evaluate(() => { Storage.prototype.setItem = window.counterflowOriginalSetItem; delete window.counterflowOriginalSetItem; });
  await page.getByRole('button', { name: 'Save reviewed configuration' }).click();
  await page.getByRole('dialog', { name: 'Configuration saved', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('counterflow.launch-draft')).symbol), 'MNRL');
  await page.getByText(/No token has been published and no transaction has been signed/).waitFor();
  await page.getByRole('button', { name: 'Back to configuration' }).click();

  await page.getByRole('navigation', { name: 'Primary', exact: true }).getByRole('link', { name: 'Discover' }).click();
  await page.getByRole('heading', { level: 1 }).waitFor();
  await page.evaluate(() => { history.pushState(null, '', '/discover?source=native'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.getByRole('navigation', { name: 'Market feeds' }).getByRole('link', { name: 'Simulation' }).click();
  await page.getByLabel('Amount', { exact: true }).fill('11000');
  await page.getByRole('button', { name: 'Review buy' }).click();
  await page.getByRole('button', { name: 'Execute in simulation' }).click();
  await page.getByRole('button', { name: 'Review graduation' }).click();
  await page.getByRole('button', { name: 'Execute in simulation' }).click();
  await page.getByText('AMM active', { exact: true }).waitFor();

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(endpoint + '/discover?source=native');
  const lifecycle = page.locator('.lifecycle-grid');
  await lifecycle.getByRole('button', { name: 'Watch CFLOW' }).click();
  await page.getByRole('navigation', { name: 'Market feeds' }).getByRole('button', { name: 'Watchlist' }).click();
  await lifecycle.getByRole('link', { name: 'Open CFLOW chart' }).waitFor();
  await page.goto(endpoint + '/markets?source=external');
  const sourceStatus = await page.getByText('External pool data').innerText();
  await page.waitForFunction(() => !!document.querySelector('tbody tr') || !!document.querySelector('.notice.error'), { timeout: 15_000 });
  const feedRows = await page.locator('tbody tr').count();
  const feedIssue = await page.locator('.notice.error').allTextContents();
  await page.goto(endpoint + '/settings');
  await page.getByRole('button', { name: 'light', exact: true }).click();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  await page.goto(endpoint + '/markets/counterflow');
  await page.locator('.chart-stage canvas').first().waitFor();
  await page.screenshot({ path: out + '/terminal-light-1440.png' });

  assert.deepEqual(errors, []);
  const info = { layouts: checks.length, screenshots: clips, feedRows, feedIssue, sourceStatus, browser: browser.version(), errors };
  await writeFile(out + '/results.json', JSON.stringify(info, null, 2));
  console.log(JSON.stringify(info, null, 2));
} finally {
  await browser.close();
}
