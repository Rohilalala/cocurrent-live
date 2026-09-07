// QA helper: screenshots every page at desktop / tablet / mobile in both themes.
// Usage: node scripts/shoot.mjs [baseUrl] [outDir]   (needs `npm run preview` or `npm run dev` running)
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const base = process.argv[2] || 'http://localhost:4173';
const out = process.argv[3] || 'screenshots';
mkdirSync(out, { recursive: true });
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const viewports = { desktop: [1440, 1024], tablet: [900, 1200], mobile: [390, 844] };
const pages = ['home', 'connection', 'workspace', 'advantages', 'contact'];

const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--disable-gpu'] });
const page = await browser.newPage();
for (const [name, [w, h]] of Object.entries(viewports)) {
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: name === 'mobile', hasTouch: name === 'mobile' });
  for (const theme of ['dark', 'light']) {
    for (const p of pages) {
      await page.goto(`${base}/?theme=${theme}&only=${p}`, { waitUntil: 'networkidle0', timeout: 60000 });
      await new Promise(r => setTimeout(r, 800));
      await page.screenshot({ path: join(out, `${name}_${theme}_${p}.png`), fullPage: true });
    }
  }
}
await browser.close();
console.log('done →', out);
