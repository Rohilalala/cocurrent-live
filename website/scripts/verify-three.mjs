// Production verification for the Three.js landing experience.
// Usage: node scripts/verify-three.mjs [baseUrl] [screenshotDir] [flowSceneModule]
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const baseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:4173';
const screenshotDir = process.argv[3] || process.env.SCREENSHOT_DIR || mkdtempSync(join(tmpdir(), 'cocurrent-three-'));
const sourceArgument = process.argv[4] || process.env.FLOW_SCENE_MODULE || 'src/components/flow-scene.js';
const sourcePath = isAbsolute(sourceArgument) ? sourceArgument : resolve(sourceArgument);
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
mkdirSync(screenshotDir, { recursive: true });

const failures = [];
const results = [];
const check = (condition, message, detail = '') => {
  if (!condition && failures.length < 100) failures.push(`${message}${detail ? `: ${detail}` : ''}`);
};
const near = (actual, expected, epsilon = 1e-5) => Math.abs(actual - expected) <= epsilon;
async function geometryChecks() {
  const { updateLane, pointOnLine } = await import(pathToFileURL(sourcePath));
  assert.equal(typeof updateLane, 'function', 'updateLane must be exported');
  assert.equal(typeof pointOnLine, 'function', 'pointOnLine must be exported');

  const laneYs = [150, 285, 435, 570];
  const laneCount = laneYs.length;
  const positions = new Float32Array((240 + 1) * 3);
  const segments = positions.length / 3 - 1;
  const firstSegments = Math.round(segments * (975 / 1360));
  const secondSegments = segments - firstSegments;
  const smoothstep = (value, min, max) => {
    const unit = Math.max(0, Math.min(1, (value - min) / (max - min)));
    return unit * unit * (3 - 2 * unit);
  };
  const mix = (from, to, amount) => from + (to - from) * amount;
  const cubic = (p0, p1, p2, p3, t) => {
    const inverse = 1 - t;
    return inverse ** 3 * p0 + 3 * inverse ** 2 * t * p1 + 3 * inverse * t ** 2 * p2 + t ** 3 * p3;
  };

  for (const progress of [-0.4, 0, 0.2, 0.5, 0.68, 0.78, 0.92, 1, 1.4]) {
    for (let lane = 0; lane < laneCount; lane += 1) {
      positions.fill(Number.NaN);
      updateLane(positions, lane, progress);
      const clampedProgress = Math.max(0, Math.min(1, progress));
      const converge = smoothstep(clampedProgress, 0.2, 0.78);
      const laneY = laneYs[lane];
      const middleY = mix(laneY, 360, converge * 0.42);
      const finalY = mix(laneY, 360, converge);
      for (let index = 0; index <= segments; index += 1) {
        const first = index <= firstSegments;
        const t = first ? index / firstSegments : (index - firstSegments) / secondSegments;
        const expected = first
          ? [cubic(-40, 280, 570, 935, t), cubic(laneY, laneY, middleY, finalY, t), 0]
          : [cubic(935, 1300, 1160, 1320, t), cubic(finalY, 2 * finalY - middleY, 360, 360, t), 0];
        expected.forEach((value, axis) => check(
          near(positions[index * 3 + axis], value, 2e-4),
          'updateLane geometry mismatch',
          `lane=${lane} progress=${progress} vertex=${index} axis=${axis}`,
        ));
      }

      for (const t of [-0.25, 0, 0.001, 0.127, 0.5, 0.999, 1, 1.25]) {
        const clamped = Math.max(0, Math.min(1, t));
        const scaled = clamped * segments;
        const left = Math.min(segments - 1, Math.floor(scaled));
        const amount = scaled - left;
        const expected = [0, 1, 2].map(axis => (
          positions[left * 3 + axis] + (positions[(left + 1) * 3 + axis] - positions[left * 3 + axis]) * amount
        ));
        const target = { set(x, y, z) { this.values = [x, y, z]; return this; } };
        const returned = pointOnLine(positions, t, target);
        check(returned === target, 'pointOnLine must return its target');
        expected.forEach((value, axis) => check(
          near(target.values[axis], value),
          'pointOnLine interpolation mismatch',
          `lane=${lane} progress=${progress} t=${t} axis=${axis}`,
        ));
      }
    }
  }
  results.push(`geometry: ${laneCount} lanes × 9 progress values × ${segments + 1} cubic vertices`);
}

async function settle(page, frames = 5) {
  await page.evaluate(frameCount => new Promise(resolveFrames => {
    let count = 0;
    const frame = () => {
      count += 1;
      if (count >= frameCount) resolveFrames();
      else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }), frames);
}

async function readState(page) {
  return page.evaluate(() => {
    const scene = document.querySelector('.experience__scene');
    const film = document.querySelector('#story.film');
    const chapters = [...document.querySelectorAll('.film__chapter')];
    const sceneRect = scene?.getBoundingClientRect();
    const filmRect = film?.getBoundingClientRect();
    return {
      ready: scene?.dataset.ready,
      phase: scene?.dataset.phase,
      progress: Number(scene?.dataset.progress),
      canvasCount: scene?.querySelectorAll('canvas').length ?? 0,
      scenePosition: scene ? getComputedStyle(scene).position : null,
      sceneParentPosition: scene?.parentElement ? getComputedStyle(scene.parentElement).position : null,
      sceneRect: sceneRect && { top: sceneRect.top, left: sceneRect.left, width: sceneRect.width, height: sceneRect.height },
      filmHeight: filmRect?.height,
      chapterCount: chapters.length,
      chapterTexts: chapters.map(chapter => chapter.textContent.trim()).filter(Boolean),
      hasTop: Boolean(document.querySelector('#top')),
      hasStory: Boolean(document.querySelector('#story')),
      hasContact: Boolean(document.querySelector('#contact')),
      videoNodes: document.querySelectorAll('video, source[type^="video/"]').length,
      bodyTextLength: document.body.innerText.trim().length,
      horizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      viewport: { width: innerWidth, height: innerHeight },
    };
  });
}

async function scrollTo(page, y) {
  await page.evaluate(nextY => {
    document.documentElement.style.scrollBehavior = 'auto';
    window.scrollTo(0, nextY);
  }, y);
  await settle(page);
  return readState(page);
}

async function capture(page, path) {
  await new Promise(resolveDelay => setTimeout(resolveDelay, 450));
  await page.screenshot({ path, fullPage: false });
}

async function runBrowserCase(browser, name, viewport, options = {}) {
  const page = await browser.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const videoRequests = [];
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => {
    if (request.resourceType() === 'media' || /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(request.url())) videoRequests.push(request.url());
  });
  await page.setViewport(viewport);
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: options.reducedMotion ? 'reduce' : 'no-preference' }]);
  if (options.noWebgl) {
    await page.evaluateOnNewDocument(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function getContext(type, ...args) {
        if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') return null;
        return original.call(this, type, ...args);
      };
    });
  }

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForSelector('.experience__scene', { timeout: 10_000 });
  if (!options.reducedMotion) {
    await page.waitForFunction(() => ['true', 'false'].includes(document.querySelector('.experience__scene')?.dataset.ready), { timeout: 10_000 });
  }
  await settle(page);
  const initial = await readState(page);
  const expectedFilmVh = viewport.isMobile ? 260 : 280;
  if (!options.reducedMotion && !options.noWebgl) check(initial.ready === 'true', `${name}: scene did not become ready`, initial.ready);
  if (options.noWebgl) check(initial.ready === 'false', `${name}: WebGL failure state must be explicit`, initial.ready);
  check(initial.hasTop && initial.hasStory && initial.hasContact, `${name}: required sections missing`);
  check(initial.chapterCount >= 1, `${name}: film chapter missing`, String(initial.chapterCount));
  check(initial.chapterTexts.length === initial.chapterCount, `${name}: film chapters must have text`);
  check(initial.scenePosition === 'absolute' && initial.sceneParentPosition === 'fixed', `${name}: scene must be fixed through its experience container`, `${initial.scenePosition}/${initial.sceneParentPosition}`);
  check(initial.sceneRect && Math.abs(initial.sceneRect.top) <= 1 && Math.abs(initial.sceneRect.left) <= 1, `${name}: scene not pinned to viewport origin`);
  check(initial.sceneRect && Math.abs(initial.sceneRect.width - viewport.width) <= 2 && Math.abs(initial.sceneRect.height - viewport.height) <= 2, `${name}: scene does not fill viewport`);
  check(near(initial.filmHeight, viewport.height * expectedFilmVh / 100, 3), `${name}: film height must be ${expectedFilmVh}svh`, String(initial.filmHeight));
  check(initial.horizontalOverflow <= 1, `${name}: horizontal overflow`, String(initial.horizontalOverflow));
  check(initial.videoNodes === 0, `${name}: video DOM nodes found`, String(initial.videoNodes));
  check(initial.bodyTextLength > 200, `${name}: textual fallback/content is unexpectedly empty`, String(initial.bodyTextLength));

  if (!options.noWebgl && !options.reducedMotion) {
    check(initial.canvasCount === 1, `${name}: expected exactly one scene canvas`, String(initial.canvasCount));
    check(initial.phase === 'intro', `${name}: initial phase must be intro`, initial.phase);
    const bounds = await page.evaluate(() => {
      const story = document.querySelector('#story').getBoundingClientRect();
      const contact = document.querySelector('#contact').getBoundingClientRect();
      return { storyTop: story.top + scrollY, storyHeight: story.height, contactTop: contact.top + scrollY };
    });
    const scrollableStory = bounds.storyHeight - viewport.height;
    const observedChapters = new Set(initial.chapterTexts);
    for (const [label, amount] of [['start', 0], ['middle', 0.5], ['end', 1]]) {
      const state = await scrollTo(page, bounds.storyTop + scrollableStory * amount);
      state.chapterTexts.forEach(text => observedChapters.add(text));
      check(state.sceneRect && Math.abs(state.sceneRect.top) <= 1 && Math.abs(state.sceneRect.width - viewport.width) <= 2, `${name}: scene moved during ${label} scroll`, JSON.stringify(state.sceneRect));
      await capture(page, join(screenshotDir, `${name}-story-${label}.png`));
    }
    for (const amount of [0.17, 0.34, 0.67, 0.84]) {
      const state = await scrollTo(page, bounds.storyTop + scrollableStory * amount);
      state.chapterTexts.forEach(text => observedChapters.add(text));
    }
    check(observedChapters.size === 4, `${name}: expected four distinct chapter states`, [...observedChapters].join(' | '));

    const story = await scrollTo(page, bounds.storyTop + scrollableStory * 0.52);
    check(story.phase === 'story', `${name}: middle scroll phase must be story`, story.phase);
    check(Number.isFinite(story.progress) && story.progress > 0.15 && story.progress < 0.95, `${name}: middle progress out of range`, String(story.progress));
    const outro = await scrollTo(page, bounds.contactTop);
    check(outro.phase === 'outro', `${name}: contact scroll phase must be outro`, outro.phase);
    check(Number.isFinite(outro.progress) && outro.progress >= story.progress, `${name}: forward progress must be monotonic`);
    await capture(page, join(screenshotDir, `${name}-outro.png`));
    const reversed = await scrollTo(page, bounds.storyTop + scrollableStory * 0.22);
    check(reversed.phase === 'story', `${name}: reverse scroll must restore story phase`, reversed.phase);
    check(reversed.progress < story.progress, `${name}: reverse scroll must reduce progress`, `${reversed.progress} !< ${story.progress}`);
    const intro = await scrollTo(page, 0);
    check(intro.phase === 'intro', `${name}: reverse scroll must restore intro phase`, intro.phase);
    check(intro.progress <= reversed.progress, `${name}: intro progress must not exceed story progress`);
    await capture(page, join(screenshotDir, `${name}-intro.png`));

    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await settle(page);
    await new Promise(resolveDelay => setTimeout(resolveDelay, 500));
    const switched = await page.evaluate(() => {
      const scene = document.querySelector('.experience__scene');
      const canvas = scene?.querySelector('canvas');
      const svg = scene?.querySelector('svg');
      const canvasStyle = canvas && getComputedStyle(canvas);
      const parentStyle = scene?.parentElement && getComputedStyle(scene.parentElement);
      return {
        canvasHidden: !canvas || canvasStyle.display === 'none' || canvasStyle.visibility === 'hidden' || Number(canvasStyle.opacity) === 0 || Number(parentStyle?.opacity) === 0,
        svgVisible: Boolean(svg) && getComputedStyle(svg).display !== 'none' && getComputedStyle(svg).visibility !== 'hidden',
      };
    });
    check(switched.canvasHidden && switched.svgVisible, `${name}: dynamic reduced-motion switch must hide WebGL and show SVG`, JSON.stringify(switched));
  }

  if (options.noWebgl || options.reducedMotion) await capture(page, join(screenshotDir, `${name}.png`));
  check(pageErrors.length === 0, `${name}: uncaught page errors`, pageErrors.join(' | '));
  const relevantConsoleErrors = options.noWebgl
    ? consoleErrors.filter(message => !/webgl|context/i.test(message))
    : consoleErrors;
  check(relevantConsoleErrors.length === 0, `${name}: console errors`, relevantConsoleErrors.join(' | '));
  check(videoRequests.length === 0, `${name}: video network requests`, videoRequests.join(', '));
  results.push(`${name}: phase=${initial.phase} progress=${initial.progress} chapters=${initial.chapterCount}`);
  await page.close();
}

let browser;
try {
  await geometryChecks();
} catch (error) {
  failures.push(`geometry: ${error.stack || error.message}`);
}
try {
  browser = await puppeteer.launch({
    executablePath: chrome,
    headless: 'new',
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  await runBrowserCase(browser, 'desktop', { width: 1440, height: 900, deviceScaleFactor: 1 });
  await runBrowserCase(browser, 'mobile', { width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await runBrowserCase(browser, 'reduced-motion', { width: 1440, height: 900, deviceScaleFactor: 1 }, { reducedMotion: true });
  await runBrowserCase(browser, 'no-webgl', { width: 1440, height: 900, deviceScaleFactor: 1 }, { noWebgl: true });
} catch (error) {
  failures.push(`browser: ${error.stack || error.message}`);
} finally {
  await browser?.close();
}

console.log(`Screenshots: ${screenshotDir}`);
results.forEach(result => console.log(`PASS ${result}`));
if (failures.length) {
  failures.forEach(failure => console.error(`FAIL ${failure}`));
  process.exitCode = 1;
} else {
  console.log('PASS all Three.js landing checks');
}
