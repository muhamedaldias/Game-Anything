// Judge the rendered game using the public Game API and the screen pixels.
import { setTimeout as delay } from 'node:timers/promises';
// Loaded on first use: the pull-request verifier imports this module on a host without dependencies installed.
const sharp = async (...args) => (await import('sharp')).default(...args);
import { AGENT_SCRIPT, BROWSER_READY_MS, gameReady, openGame, pressStart } from './runtime.mjs';
import { gamePlatforms, platformViewport } from './presentation.mjs';
import { playerCopy } from './ux.mjs';

const WINDOW_MS = 300;
const CLOCK_ORIGIN = Date.UTC(2026, 0, 1);
const RESPONSE_FRAMES = [16, 32, 64, 100, 160, 224, WINDOW_MS];
const SETTLE_MS = 1000;
const CHANNEL_DELTA = 18;
const WORLD = '[data-ga-world]';
const HUD = '[data-ga-hud], [data-ga-meter], body > header, body > footer, [role="banner"], [role="contentinfo"]';

const HIDE_TEXT = `
  *, *::before, *::after, *::marker, *::placeholder {
    -webkit-text-fill-color: transparent !important;
    -webkit-text-stroke-color: transparent !important;
    text-shadow: none !important;
    text-decoration-color: transparent !important;
    text-emphasis-color: transparent !important;
  }
  *::marker, *::placeholder, svg text, svg tspan, svg textPath { color: transparent !important; }
  svg text, svg tspan, svg textPath { fill: transparent !important; stroke: transparent !important; }
  @supports not (-webkit-text-fill-color: transparent) {
    *, *::before, *::after { color: transparent !important; }
  }
  [data-ga-notext-hidden], [data-ga-notext-hidden] * { visibility: hidden !important; }
`;

async function plan(ctx) {
  const game = await openGame(ctx.browser, ctx.pkg, ctx.base);
  try {
    if (!game.agentReady) throw new Error(`Cannot plan no-text replay (HTTP ${game.httpStatus}): ${[game.readinessError, ...game.errors].filter(Boolean).join('; ')}`);
    return await game.page.evaluate(({ playtest, rules, singleEnding }) => {
      const G = window.__GA__, A = window.__GA_AGENTS__;
      const run = (agent, seed, rule) => {
        const r = A.episode(agent, seed, { ...playtest, rule, keepTrace: true });
        if (r.error) throw new Error(`${agent}, seed ${seed}: ${r.error}`);
        return r;
      };
      let win, loss, first;
      const attempts = [];
      for (let i = 0; i < playtest.episodes; i++) {
        const seed = 1000 + i;
        const informed = run('informed', seed);
        first ??= informed;
        const row = { seed, informed: informed.status, losing: [] };
        attempts.push(row);
        if (informed.status === 'won') win ??= informed;
        else if (!singleEnding) continue;
        const policies = [{ agent: 'idle' }, { agent: 'random' },
          ...rules.map((rule) => ({ agent: 'misconception', rule }))];
        for (const { agent, rule } of policies) {
          const candidate = run(agent, seed, rule);
          row.losing.push({ agent, rule, status: candidate.status });
          if (singleEnding && candidate.status === 'won') win ??= candidate;
          if (candidate.status !== 'lost') continue;
          if (!singleEnding) win = informed;
          loss ??= { ...candidate, rule };
          if (!singleEnding) break;
        }
        if (!singleEnding && loss) break;
      }

      // Sample the first appearance of every action ID and phase on both traces, plus fixed
      // checkpoints. At each sampled position check ALL available non-idle actions.
      const samples = [];
      for (const { seed, agent, trace } of [win || first, loss].filter(Boolean)) {
        G.reset(seed);
        const phases = new Set(), ids = new Set();
        for (let step = 0; step <= trace.length && G.status() === 'playing'; step++) {
          const legal = G.legalActions();
          const actions = legal.filter((a) => !a.idle).map((a) => a.id);
          const phase = G.phase?.() ?? null;
          if (!phases.has(phase) || actions.some((id) => !ids.has(id))
              || [0, 3, 10, 30, trace.length - 1].includes(step)) {
            samples.push({ seed, agent, step, phase, actions, snapshot: G.snapshot() });
          }
          phases.add(phase);
          for (const id of actions) ids.add(id);
          if (step < trace.length) G.step(legal.find((a) => a.id === trace[step]));
        }
      }
      return { samples, win, loss, attempts };
    }, {
      playtest: ctx.pkg.playtest,
      rules: (ctx.pkg.knowledge?.rules || []).filter((rule) => rule.kind === 'skill').map((rule) => rule.id),
      singleEnding: ctx.pkg.manifest.notext?.endings === 'single',
    });
  } finally {
    await game.context.close();
  }
}

async function openView(context, url) {
  const page = await context.newPage();
  // Advance time explicitly to compare action/no-input at equal render times, without charging
  // screenshot or IPC time to the game's 300 ms window. Do not use ?fast=1 for visual evidence.
  await page.clock.install({ time: CLOCK_ORIGIN });
  await page.clock.pauseAt(CLOCK_ORIGIN + 1000);
  await page.addInitScript({ content: AGENT_SCRIPT });
  await page.addInitScript(() => {
    const noteFrame = (time) => {
      window.__GA_NOTEXT_FRAME_TIME__ = time;
      requestAnimationFrame(noteFrame);
    };
    requestAnimationFrame(noteFrame);
  });
  await page.goto(url, { waitUntil: 'load' });
  const style = await page.addStyleTag({ content: HIDE_TEXT });
  await style.evaluate((el) => el.setAttribute('data-ga-hide-text-style', ''));
  const deadline = performance.now() + BROWSER_READY_MS;
  for (let i = 0; performance.now() < deadline; i++) {
    await page.clock.runFor(100);
    if (await page.evaluate(gameReady)) {
      // The probe measures play: leave the ready screen and paint the started frame.
      if (await pressStart(page)) await page.clock.runFor(100);
      return page;
    }
    // Fetch and WASM compilation need wall time, even while the render clock is paused.
    if (await page.evaluate(() => window.__GA_READY__ === false)) await delay(50);
    else if (i >= 79) break;
  }
  return null;
}

function readLayout({ world, hud, ids = [] }) {
  const box = (el) => {
    const r = el.getBoundingClientRect();
    const left = Math.max(0, Math.floor(r.left)), right = Math.min(innerWidth, Math.ceil(r.right));
    const top = Math.max(0, Math.floor(r.top)), bottom = Math.min(innerHeight, Math.ceil(r.bottom));
    if (right <= left || bottom <= top || getComputedStyle(el).visibility !== 'visible') return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  const boxes = (selector) => [...document.querySelectorAll(selector)].map(box).filter(Boolean);
  const worlds = boxes(world);
  const hudBoxes = boxes(hud);
  const contains = (r, x, y) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
  const nodes = [...document.querySelectorAll('[data-ga-action]')];
  const objects = [...document.querySelectorAll('[data-ga-world-object]')];
  const candidates = nodes.flatMap((el, index) => {
    const id = el.getAttribute('data-ga-action');
    const rect = box(el);
    if (!ids.includes(id) || !rect || el.matches(':disabled, [aria-disabled="true"]')) return [];
    const hit = [0.5, 0.2, 0.8].some((u) => [0.5, 0.2, 0.8].some((v) => {
      const top = document.elementFromPoint(rect.x + u * rect.width, rect.y + v * rect.height);
      return top?.closest('[data-ga-action]') === el;
    }));
    if (!hit) return [];
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    const targets = worlds.some((r) => contains(r, x, y)) && !hudBoxes.some((r) => contains(r, x, y))
      ? objects.flatMap((object, i) => {
        const bounds = box(object);
        return bounds && contains(bounds, x, y) && !el.contains(object) ? [i] : [];
      }) : [];
    // A canvas sprite can declare its positioned hotspot as the object. The mark check also
    // requires visible local texture in the hotspot after that DOM element is hidden.
    const sprite = el.hasAttribute('data-ga-world-object')
      && worlds.some((r) => contains(r, x, y)) && !hudBoxes.some((r) => contains(r, x, y));
    return [{ id, index, box: rect, targets, sprite }];
  });
  return { worlds, hud: hudBoxes, candidates };
}

const layout = (page, ids) => page.evaluate(readLayout, { world: WORLD, hud: HUD, ids });
class FrameTimeout extends Error {}

async function capture(page, clip) {
  try {
    return await page.screenshot({ clip, scale: 'css', timeout: BROWSER_READY_MS });
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    throw new FrameTimeout(`No screenshot available within ${BROWSER_READY_MS} ms`);
  }
}

const frame = (page) => capture(page);

async function normalLabels(page, ids) {
  const style = page.locator('style[data-ga-hide-text-style]');
  await style.evaluate((el) => { el.sheet.disabled = true; });
  try {
    const { actions } = await page.evaluate(playerCopy, { scan: false, ids });
    return ids.map((id) => ({ id, label: actions.find((action) => action.id === id && action.label)?.label || '' }));
  } finally {
    await style.evaluate((el) => { el.sheet.disabled = false; });
  }
}

async function without(page, locator, capture) {
  await locator.evaluate((el) => el.setAttribute('data-ga-notext-hidden', ''));
  try {
    return await capture(page);
  } finally {
    await locator.evaluate((el) => el.removeAttribute('data-ga-notext-hidden'));
  }
}

// Decode the same compositor PNGs outside the browser, once per capture. The full
// before frame is reusable even when the action changes the world bounds.
async function decodeFrame(png, { x = 0, y = 0 } = {}) {
  const { data, info: { width, height } } = await (await sharp(png)).toColourspace('srgb')
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width, height, x, y };
}

function pixelMask(region, include, exclude) {
  if (!include.length && !exclude.length) return null;
  const mask = new Uint8Array(region.width * region.height);
  if (!include.length) mask.fill(1);
  const fill = (boxes, value) => {
    for (const box of boxes) {
      const left = Math.max(box.x - region.x, 0);
      const right = Math.min(box.x - region.x + box.width, region.width);
      const top = Math.max(box.y - region.y, 0);
      const bottom = Math.min(box.y - region.y + box.height, region.height);
      if (right <= left) continue;
      for (let y = top; y < bottom; y++) {
        mask.fill(value, y * region.width + left, y * region.width + right);
      }
    }
  };
  fill(include, 1);
  fill(exclude, 0);
  return mask;
}

function compareFrames([first, before, quiet, quietBefore], options = {}) {
  const region = options.box ?? { x: first.x, y: first.y, width: first.width, height: first.height };
  const { x, y, width, height } = region;
  const { texture = false, include = [], exclude = [] } = options;
  const mask = pixelMask(region, include, exclude);
  const offset = (frame, row) => frame ? ((row - frame.y) * frame.width + x - frame.x) * 4 : 0;
  let pixels = 0, changed = 0;
  if (texture && width < 7) return { pixels, changed, share: 0 };
  for (let row = 0; row < height; row++) {
    const a = offset(first, y + row);
    const b = offset(before, y + row);
    const c = offset(quiet, y + row);
    const d = offset(quietBefore, y + row);
    for (let col = 0; col < width; col++) {
      if (mask && !mask[row * width + col]) continue;
      pixels++;
      const pixel = col * 4;
      const neighbor = col + 3 < width ? pixel + 12 : pixel - 12;
      for (let channel = 0; channel < 3; channel++) {
        const i = pixel + channel;
        let delta = first.data[a + i] - (texture ? first.data[a + neighbor + channel] : before.data[b + i]);
        if (quiet) delta -= quiet.data[c + i] - quietBefore.data[d + i];
        if (Math.abs(delta) < CHANNEL_DELTA) continue;
        changed++;
        break;
      }
    }
  }
  return { pixels, changed, share: pixels ? changed / pixels : 0 };
}

async function markEvidence(page, ids) {
  const { candidates } = await layout(page, ids);
  if (!candidates.length) return ids.map((id) => ({ id, method: null }));
  const baseline = await decodeFrame(await frame(page));
  const rows = [];
  for (const id of ids) {
    let best = { id, method: null };
    for (const { index, box, targets, sprite } of candidates.filter((row) => row.id === id)) {
      const action = page.locator('[data-ga-action]').nth(index);
      const crop = (page) => capture(page, box);
      const removed = await decodeFrame(await without(page, action, crop), box);
      const diff = compareFrames([baseline, removed], { box });
      const minimum = Math.max(8, Math.ceil(diff.pixels * 0.0025));
      best = { id, box, ...diff, minimum, method: diff.changed >= minimum ? 'action pixels' : null };
      if (!best.method) {
        for (const target of targets) {
          const object = page.locator('[data-ga-world-object]').nth(target);
          const png = await without(page, action, () => without(page, object, crop));
          const withoutObject = await decodeFrame(png, box);
          const evidence = compareFrames([removed, withoutObject], { box });
          if (evidence.changed >= minimum) {
            best = { ...best, ...evidence, method: 'world object pixels' };
            break;
          }
        }
      }
      if (!best.method && sprite) {
        const evidence = compareFrames([removed], { box, texture: true });
        if (evidence.changed >= minimum) best = { ...best, ...evidence, method: 'annotated sprite contrast' };
      }
      if (best.method) break;
    }
    rows.push(best);
  }
  return rows;
}

const clocks = (views) => Promise.all(views.map((page) => page.evaluate(() => ({
  wall: Date.now(), now: performance.now(), frame: window.__GA_NOTEXT_FRAME_TIME__ ?? null,
}))));
const matched = ([a, b]) => a.wall === b.wall && a.now === b.now && a.frame !== null && a.frame === b.frame;

async function restoreBoth(views, snapshot) {
  const times = await clocks(views);
  const tick = Math.max(...times.map((time) => time.now));
  await Promise.all(views.map(async (page, index) => {
    const delta = tick - times[index].now;
    if (delta) await page.clock.runFor(delta);
    if (times[index].wall + delta !== CLOCK_ORIGIN + tick) await page.clock.setSystemTime(CLOCK_ORIGIN + tick);
  }));
  await Promise.all(views.map(async (page) => {
    await page.evaluate((snap) => window.__GA__.restore(snap), snapshot);
    await page.clock.runFor(300);
  }));
}

const worldRegion = (layouts) => {
  const include = layouts.flatMap(({ worlds }) => worlds);
  const exclude = layouts.flatMap(({ hud }) => hud);
  return { include, exclude };
};

function captureBounds({ include }, viewport) {
  if (!include.length) return { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const x = Math.min(...include.map((box) => box.x));
  const y = Math.min(...include.map((box) => box.y));
  return { x, y, width: Math.max(...include.map((box) => box.x + box.width)) - x,
    height: Math.max(...include.map((box) => box.y + box.height)) - y };
}

async function responseEvidence(views, viewport, snapshot, id) {
  const [action, quiet] = views;
  await restoreBoth(views, snapshot);
  const before = await Promise.all(views.map((page) => layout(page)));
  const initial = await Promise.all(views.map(frame));
  const baseline = await clocks(views);
  const times = { baseline, frames: [] };
  if (!matched(baseline)) return { id, ms: null, incomplete: true, reason: 'unmatched baseline animation timestamps', times };
  const [initialAction, initialQuiet] = await Promise.all(initial.map((png) => decodeFrame(png)));
  const acted = await action.evaluate((id) => {
    const G = window.__GA__;
    const a = G.legalActions().find((entry) => entry.id === id && !entry.idle);
    if (G.status() !== 'playing' || !a) return false;
    G.step(a);
    return true;
  }, id);
  if (!acted) return { id, ms: null, reason: 'action unavailable in normal-speed replay' };
  let elapsed = 0;
  let best;
  for (const ms of RESPONSE_FRAMES) {
    await Promise.all(views.map((page) => page.clock.runFor(ms - elapsed)));
    elapsed = ms;
    const after = await Promise.all(views.map((page) => layout(page)));
    const options = worldRegion([...before, ...after]);
    const clip = captureBounds(options, viewport);
    const frames = await Promise.all(views.map((page) => capture(page, clip)));
    const pair = await clocks(views);
    times.frames.push({ ms, pair });
    if (!matched(pair)) return { id, ms: null, incomplete: true, reason: 'unmatched response animation timestamps', times };
    const [a, q] = await Promise.all(frames.map((png) => decodeFrame(png, clip)));
    const diff = compareFrames([a, initialAction, q, initialQuiet], { ...options, box: clip });
    const minimum = Math.max(24, Math.ceil(diff.pixels * 0.00005));
    if (diff.changed >= minimum) return { id, ms, ...diff, minimum, times };
    if (!best || diff.changed > best.changed) best = { ...diff, minimum };
  }
  return { id, ms: null, ...best, times };
}

async function endEvidence(views, win, loss) {
  if (!win || !loss) return { reason: 'no same-seed informed win and losing-agent loss' };
  const last = Math.max(win.trace.length, loss.trace.length);
  const screens = await Promise.all([win, loss].map(async ({ agent, rule, seed, trace }, i) => {
    const page = views[i];
    // Match the absolute presentation clock as well as time since the final action.
    await page.clock.runFor(16 * (last - trace.length));
    await page.evaluate((seed) => window.__GA__.reset(seed), seed);
    await page.clock.runFor(32);
    for (const id of trace) {
      const replayed = await page.evaluate((id) => {
        const G = window.__GA__;
        const action = G.legalActions().find((a) => a.id === id);
        if (G.status() !== 'playing' || !action) return false;
        G.step(action);
        return true;
      }, id);
      if (!replayed) return { agent, seed, rule, missing: id };
      await page.clock.runFor(16);
    }
    await page.clock.runFor(SETTLE_MS);
    return { agent, seed, rule, steps: trace.length, status: await page.evaluate(() => window.__GA__.status()),
      png: await frame(page) };
  }));
  const replay = screens.map(({ png, ...row }) => row);
  if (screens[0].status !== 'won' || screens[1].status !== 'lost') {
    return { reason: 'the two agents did not replay to the expected outcomes', replay };
  }
  const frames = await Promise.all(screens.map(({ png }) => decodeFrame(png)));
  const diff = compareFrames(frames);
  const minimum = Math.ceil(diff.pixels * 0.01);
  return { ...diff, minimum, replay, settleMs: SETTLE_MS };
}

function check(failures, measured, summary, unmeasured) {
  if (failures.length) return { status: 'FAIL', summary: failures[0], failures };
  if (!measured) return { status: 'NOT_RUN', summary: unmeasured };
  return { status: 'PASS', summary };
}

export async function notext(ctx) {
  ctx.progress?.('notext: planning same-seed win and loss');
  const planned = await plan(ctx);
  if (!planned) return { status: 'NOT_RUN', summary: 'no Game API', details: {} };
  const { samples, win, loss, attempts } = planned;
  const seed = win?.seed ?? samples[0]?.seed ?? 1000;
  const platform = gamePlatforms(ctx.pkg.manifest)[0];
  const { width, height } = platformViewport(ctx.pkg.manifest, platform);
  const viewport = { width, height };
  const contexts = [];
  try {
    const url = new URL(`${ctx.base}/${ctx.pkg.manifest.entry.split('/').map(encodeURIComponent).join('/')}`);
    url.searchParams.set('seed', seed);
    const lang = ctx.pkg.languages.default;
    if (lang) url.searchParams.set('lang', lang);
    const views = [];
    // browser automation clocks are context-wide. Two contexts give the replay and the control their
    // own clocks, and keep their input, cache and persisted game settings independent.
    for (let i = 0; i < 2; i++) {
      const context = await ctx.browser.newContext({ viewport, deviceScaleFactor: 1 });
      contexts.push(context);
      const page = await openView(context, url.href);
      if (!page) return { status: 'NOT_RUN', summary: 'no Game API in the normal-speed no-text view', details: { url: url.href } };
      views.push(page);
    }
    const states = [];
    for (const { snapshot, ...sample } of samples) {
      await restoreBoth(views, snapshot);
      const renderedActions = await views[0].evaluate(() => {
        const G = window.__GA__;
        return G.status() === 'playing' ? G.legalActions().filter((a) => !a.idle).map((a) => a.id) : [];
      });
      sample.actions = [...new Set([...sample.actions, ...renderedActions])];
      if (!sample.actions.length) continue;
      const label = `${sample.agent} seed ${sample.seed} phase ${sample.phase} step ${sample.step}`;
      ctx.progress?.(`notext: ${label}, ${sample.actions.length} action witnesses`);
      const labels = await normalLabels(views[1], sample.actions);
      const marks = await markEvidence(views[0], sample.actions);
      const responses = [];
      for (const id of sample.actions) {
        ctx.progress?.(`notext: ${label} action ${id}`);
        try { responses.push(await responseEvidence(views, viewport, snapshot, id)); }
        catch (error) {
          if (error instanceof FrameTimeout) throw error;
          const reason = `${label} action "${id}": ${error.message.split('\n')[0]}`;
          ctx.progress?.(`notext: ${reason}`);
          responses.push({ id, ms: null, incomplete: true, reason });
        }
      }
      states.push({ ...sample, labels, marks, responses });
    }
    const single = ctx.pkg.manifest.notext?.endings === 'single';
    const ending = single ? { declared: 'single', win: Boolean(win), loss: Boolean(loss) }
      : await endEvidence(views, win, loss);
    const location = ({ agent, seed, step }) => `${agent} seed ${seed} step ${step}`;
    const missingLabels = states.flatMap((s) => s.labels.filter(({ label }) => !label)
      .map(({ id }) => `${location(s)}: "${id}" lacks a readable label in normal play`));
    const missingMarks = states.flatMap((s) => s.marks.filter((r) => !r.method)
      .map(({ id }) => `${location(s)}: "${id}" lacks a visible non-text mark`));
    const missingResponses = states.flatMap((s) => s.responses.filter((r) => r.ms === null && !r.incomplete)
      .map(({ id, reason }) => `${location(s)}: "${id}" ${reason || 'did not change world pixels within 300 ms'}`));
    const incomplete = states.flatMap((s) => s.responses.filter((row) => row.incomplete)
      .map(({ id, reason }) => `${location(s)}: ${id}: ${reason}`));
    const actionCount = states.reduce((count, s) => count + s.marks.length, 0);
    const checks = {
      labels: check(missingLabels, actionCount, `${actionCount} readable normal-mode action labels`, 'no non-idle actions sampled'),
      marks: check(missingMarks, actionCount, `${actionCount} visible non-text action marks`, 'no non-idle actions sampled'),
      response: check(missingResponses, actionCount && !incomplete.length, `${actionCount} actions changed world pixels within 300 ms`, incomplete[0] || 'no non-idle actions sampled'),
      endings: single && (win || loss) && !(win && loss)
        ? { status: 'NOT_APPLICABLE', summary: 'ga.json declares a single ending class and only one was sampled' }
        : check(single && win && loss ? ['both a win and a loss contradict ga.json notext.endings: single']
          : ending.changed < ending.minimum ? ['win and loss frames are visually indistinguishable'] : [],
        !single && !ending.reason, 'win and loss have distinct final frames', ending.reason ?? 'no terminal route sampled'),
    };
    const rows = Object.values(checks);
    const status = rows.find((row) => row.status === 'FAIL')?.status
      ?? rows.find((row) => row.status === 'NOT_RUN')?.status ?? 'PASS';
    return { status, summary: rows.filter((row) => row.status === status).map((row) => row.summary).join(' | '),
      details: { checks, states, ending, attempts, viewport, platform, lang, responseBudgetMs: WINDOW_MS,
        responseClock: 'browser virtual time' } };
  } catch (error) {
    if (!(error instanceof FrameTimeout)) throw error;
    return { status: 'FAIL', summary: `No-text screenshot timed out: ${error.message.split("\n")[0]}. Check the scene and viewport readiness.`, details: { screenshotTimeoutMs: BROWSER_READY_MS } };
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
}
