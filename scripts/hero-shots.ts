/**
 * Visual regression harness for the homepage hero. Serves the site from this checkout (no
 * database needed) and captures the hero at every width we design for, with motion and with
 * reduced motion, so each design change can be compared before and after.
 *
 *   npx tsx scripts/hero-shots.ts [outDir]
 *
 * Uses the bundled Chromium. Writes <outDir>/hero-<width>[-reduced].png (default: .hero-shots).
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import Fastify from 'fastify';
import { chromium } from 'playwright';
import { siteRoutes } from '../src/site/serve.js';

const WIDTHS: Array<[number, number]> = [
  [1920, 1080],
  [1586, 992],
  [1440, 900],
  [1280, 800],
  [1024, 1366],
  [768, 1024],
  [390, 844],
  [360, 780],
];
const out = path.resolve(process.argv[2] ?? '.hero-shots');
await mkdir(out, { recursive: true });

const app = Fastify();
siteRoutes(app, { studio: true, statusPage: false });
const address = await app.listen({ port: 0, host: '127.0.0.1' });

const browser = await chromium.launch();
try {
  for (const reduced of [false, true]) {
    for (const [width, height] of WIDTHS) {
      const page = await browser.newPage({
        viewport: { width, height },
        reducedMotion: reduced ? 'reduce' : 'no-preference',
      });
      await page.goto(address + '/', { waitUntil: 'networkidle' });
      await page.evaluate(() => document.fonts.ready);
      // Let entrance motion settle so frames are comparable between runs.
      if (!reduced) await page.waitForTimeout(1800);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 0) console.warn(`${width}px: page scrolls sideways by ${overflow}px`);
      const file = path.join(out, `hero-${width}${reduced ? '-reduced' : ''}.png`);
      await page.locator('section.hx').screenshot({ path: file });
      console.log(file);
      await page.close();
    }
  }
} finally {
  await browser.close();
  await app.close();
}
