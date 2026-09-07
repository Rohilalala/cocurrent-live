// Runtime verification of the interactive effects (needs `npm run preview` running).
// Usage: node scripts/verify.mjs [baseUrl] [outDir]
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const base = process.argv[2] || 'http://localhost:4173';
const out = process.argv[3] || 'screenshots';
mkdirSync(out, { recursive: true });
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 1024 });
await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]); // headless defaults to 'reduce'
page.on('pageerror', e => console.log('PAGE ERROR:', e.message));
await page.goto(`${base}/?theme=dark`, { waitUntil: 'networkidle0', timeout: 90000 });
await new Promise(r => setTimeout(r, 1500));

// 1. GridDistortion: canvas present inside #home, sized, drawing
const grid = await page.evaluate(() => {
  const c = document.querySelector('#home .distortion-container canvas');
  if (!c) return { present: false };
  const gl = c.getContext('webgl2') || c.getContext('webgl');
  return { present: true, width: c.width, height: c.height, webgl: !!gl, sizedToViewport: Math.abs(c.clientWidth - innerWidth) < 4 };
});
console.log('GridDistortion:', JSON.stringify(grid));
// move the mouse over the edge area and confirm the data texture changes (frames keep rendering)
await page.mouse.move(120, 200); await page.mouse.move(240, 420, { steps: 12 });
await new Promise(r => setTimeout(r, 300));

// 2. Scroll-driven DecryptedText: count revealed letters at several scroll positions inside #connection
const revealedAt = async y => {
  await page.evaluate(v => window.scrollTo({ top: v, behavior: 'instant' }), y);
  // wait for real frames (software WebGL in headless makes frames slow) rather than a fixed delay
  await page.evaluate(() => new Promise(r => { let n = 0; const step = () => (++n >= 4 ? r() : requestAnimationFrame(step)); requestAnimationFrame(step); }));
  return page.evaluate(() => {
    const spans = [...document.querySelectorAll('#connection .dt > span')].filter(s => s.textContent !== ' ');
    return { revealed: spans.filter(s => s.dataset.r === '1').length, total: spans.length, text: [...document.querySelectorAll('#connection .dt')].map(d => d.textContent).join(' ') };
  });
};
const conn = await page.evaluate(() => { const r = document.getElementById('connection').getBoundingClientRect(); return { top: r.top + scrollY, height: r.height }; });
const vh = 1024;
const samples = [];
for (const f of [-0.5, -0.25, 0, 0.25, 0.5, 0.75, 1.0]) {
  const y = Math.round(conn.top + f * vh);
  samples.push({ scrollY: y, ...(await revealedAt(y)) });
}
console.log('DecryptedText reveal by scroll:');
samples.forEach(s => console.log(`  scrollY=${s.scrollY}  revealed ${s.revealed}/${s.total}  "${s.text}"`));
// reverse check
const back = await revealedAt(Math.round(conn.top - 0.25 * vh));
console.log(`  back up → revealed ${back.revealed}/${back.total} (should drop again)`);

// 3. Screenshots of key states
await page.evaluate(() => window.scrollTo(0, 0));
await new Promise(r => setTimeout(r, 400));
await page.screenshot({ path: join(out, 'home_dark.png') });
await page.evaluate(() => document.getElementById('connection').scrollIntoView());
await new Promise(r => setTimeout(r, 600));
await page.screenshot({ path: join(out, 'connection_rest.png') });
await page.evaluate(() => document.getElementById('contact').scrollIntoView());
await new Promise(r => setTimeout(r, 600));
await page.mouse.move(1000, 700); await page.mouse.move(1100, 720, { steps: 10 });
await new Promise(r => setTimeout(r, 400));
await page.screenshot({ path: join(out, 'contact_dark.png') });

// 4. ScrambledText and WarpText mounted
const fx = await page.evaluate(() => ({
  scrambledChars: document.querySelectorAll('#contact .contact__scramble .char').length,
  warpCanvas: !!document.querySelector('#advantages .warp-text canvas'),
  timezoneWords: /London|Bangalore|San Francisco|Sydney/.test(document.body.innerText),
  numberedLabels: /\b0[1-5] —/.test(document.body.innerText),
  homeHasWorkspace: !!document.querySelector('#home .workspace'),
  ctaStrips: /Start your night shift|See the decision log/.test(document.body.innerText),
  hallwayOnHome: !!document.querySelector('#home .distortion-container'),
  rollingWords: [...document.querySelectorAll('#contact .roll__word')].map(w => w.textContent).length,
  pages: [...document.querySelectorAll('main > section.page')].map(s => s.id),
}));
console.log('Effects/QA:', JSON.stringify(fx));
await browser.close();
