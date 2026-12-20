/* live.js: the live canvas.

   Follows the chain block by block. When the page opens, the current epoch is
   rebuilt from its first slot, so the drawing is complete, and the same as
   everyone else's. Then each new block traces one stroke, slots left empty by
   their validator become dotted lines, and every finished epoch is held on
   screen for a moment, archived for the gallery, and dissolved. */

import * as chain from "./chain.js";
import { EpochArt, slotRecord, missedRecord, epochStats, toneRGB } from "./engine.js";
import { Tracer, paintBackground, drawPen, renderPNG, download } from "./render.js";
import { saveEpoch } from "./archive.js";
import {
  DOT,
  formatUsd,
  formatChange,
  formatInt,
  formatPercent,
  formatMissed,
  toneCss,
  beaconchainEpochUrl,
  etherscanBlockUrl,
} from "./format.js";

const TRACE_MS = 9500; // a stroke draws itself in a little under one slot
const CATCHUP_MS = 300; // replaying the slots that passed before the page opened
const GHOST_MS = 1400; // a missed slot's dotted line
const FREEZE_MS = 9000; // a finished epoch stays on screen this long
const FADE_MS = 1800; // then dissolves into the next one
const MAX_GAP = 64; // more unseen blocks than this (a sleeping laptop): rebuild
const IDLE_MS = 3500; // the interface fades out after this much stillness
const MAX_PARTICLES = 400;
const TAU = Math.PI * 2;

const $ = (id) => document.getElementById(id);
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const range = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

function setText(id, text) {
  const el = $(id);
  if (el.textContent !== text) el.textContent = text;
}

// ------------------------------------------------------------------ state ---

let current = null; // EpochArt receiving blocks
let shown = null; // EpochArt on screen: the same one, except while a finished epoch is held
let lastBlock = null; // the last block taken in
let freezeUntil = 0;
let fading = null; // { image, t0 }: the previous epoch dissolving
const particles = [];
const arrivals = new WeakMap(); // layer → when its live stroke started (pen flare)
const sparkDebt = new WeakMap(); // layer → fractional sparks owed

// ----------------------------------------------------------------- canvas ---

const canvas = $("art");
const ctx = canvas.getContext("2d");
const tracer = new Tracer({ fill: 0.88, minWidth: 0.8 });
let W = 0;
let H = 0;

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = `${W}px`;
  canvas.style.height = `${H}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  tracer.resize(W, H, dpr); // the art lives in frame units: it simply redraws
  fading = null;
  particles.length = 0;
}

// --------------------------------------------------------------- epochs ---

/** Queue a layer's stroke on the tracer. Live strokes take most of a slot;
    replayed ones go fast; a late live stroke speeds up to keep the pace. */
function schedule(layer, mode) {
  const now = performance.now();
  const start = Math.max(now, tracer.end);
  let dur;
  if (mode === "live") dur = layer.missed ? GHOST_MS : Math.max(CATCHUP_MS, TRACE_MS - (start - now));
  else dur = layer.missed ? CATCHUP_MS * 1.6 : CATCHUP_MS;
  tracer.add(layer, start, dur);
  if (mode === "live" && !layer.missed) arrivals.set(layer, start);
}

/** Take in one block. Blocks must come in order, with none skipped: that is
    what lets us call the slots between two blocks missed. */
function ingest(block, mode) {
  if (lastBlock && block.number <= lastBlock.number) return;
  if (!lastBlock) {
    lastBlock = block; // the very first block only marks a boundary
    return;
  }
  const epoch = chain.epochOf(block.slot);
  const index = chain.indexInEpoch(block.slot);

  if (current && epoch > current.epoch) {
    // the epoch is over: every slot after its last block stayed empty
    addMissed(current, chain.SLOTS_PER_EPOCH, mode);
    finish(current, mode);
    current = null;
  }
  // the previous block is older than this epoch, so we see it from its start
  if (!current) current = new EpochArt(epoch);
  addMissed(current, index, mode);
  addLayer(current, current.push(slotRecord(block)), mode);
  lastBlock = block;
}

function addMissed(art, until, mode) {
  while (art.nextIndex < until) addLayer(art, art.push(missedRecord(art.nextIndex)), mode);
}

function addLayer(art, layer, mode) {
  if (art !== shown) return;
  schedule(layer, mode);
  paintTick(layer);
}

function finish(art, mode) {
  saveEpoch(art);
  if (art === shown && mode === "live" && !document.hidden) hold(art);
}

/** Keep a finished epoch on screen for a moment, with its caption. */
function hold(art) {
  const now = performance.now();
  freezeUntil = now + FREEZE_MS;
  tracer.hurry(now, 1200);
  const stats = epochStats(art.records);
  setText("freezeTitle", `#${art.epoch} · ${art.identity.name}`);
  setText(
    "freezeSub",
    [`${stats.blocks} blocs`, formatMissed(stats.missed), stats.change == null ? "" : `ETH ${formatChange(stats.change)}`]
      .filter(Boolean)
      .join(" · ")
  );
  $("freeze").classList.add("visible");
}

/** After a batch of blocks: bring the right epoch on screen, refresh the HUD. */
function settle() {
  if (current && current !== shown && performance.now() >= freezeUntil) show(current);
  updateHud();
}

function show(art) {
  const now = performance.now();
  if (shown && shown.layers.length > 0) {
    tracer.flush();
    fading = { image: tracer.snapshot(), t0: now };
  }
  shown = art;
  tracer.clear();
  ticks.forEach((tick) => paintTick({ slot: Number(tick.dataset.slot) }, true));
  art.layers.forEach((layer, i) => {
    schedule(layer, i === art.layers.length - 1 ? "live" : "catchup");
    paintTick(layer);
  });
  canvas.setAttribute(
    "aria-label",
    `Œuvre générative de l'epoch ${art.epoch}, archétype ${art.identity.name}, tracée en direct.`
  );
}

// ------------------------------------------------------------------- hud ---

const ticks = [];
for (let i = 0; i < chain.SLOTS_PER_EPOCH; i++) {
  const tick = document.createElement("i");
  tick.dataset.slot = String(i);
  $("timeline").append(tick);
  ticks.push(tick);
}

/** One mark per slot: colored by price, tall when busy, hollow when missed. */
function paintTick(layer, blank = false) {
  const tick = ticks[layer.slot];
  if (!tick) return;
  tick.className = "";
  if (blank) {
    tick.style.cssText = "";
    return;
  }
  tick.className = layer.missed ? "missed" : "on";
  tick.style.setProperty("--c", toneCss(layer.tone, layer.missed));
  tick.style.setProperty("--h", (0.35 + 0.65 * layer.agi).toFixed(2));
}

function updateHud() {
  const art = shown;
  if (!art) return;
  const epochLink = $("epochId");
  setText("epochId", `#${art.epoch}`);
  epochLink.href = beaconchainEpochUrl(art.epoch);
  setText("motor", art.identity.name);
  setText("slotIndex", `${art.nextIndex} / ${chain.SLOTS_PER_EPOCH}`);

  let last = null;
  for (const record of art.records) if (!record.missed) last = record;
  if (!last) return;
  const blockLink = $("blockNumber");
  setText("blockNumber", String(last.block));
  blockLink.href = etherscanBlockUrl(last.block);
  setText("price", formatUsd(last.price));
  const { change } = epochStats(art.records);
  const changeEl = $("priceChange");
  setText("priceChange", formatChange(change));
  changeEl.dataset.trend = change > 0 ? "up" : change < 0 ? "down" : "flat";
  setText("txCount", formatInt(last.tx));
  const breath = last.gas == null ? DOT : `${formatPercent(last.gas)} ${last.gas >= 0.5 ? "↑" : "↓"}`;
  setText("breath", breath);
  $("breath").title = last.gas >= 0.5 ? "bloc plein au-delà de la cible\u00a0: la forme inspire" : "bloc sous la cible\u00a0: la forme expire";
}

function setStatus(state, text) {
  $("status").dataset.state = state;
  setText("statusText", text);
}

function tickClock() {
  const clock = chain.clock();
  setText("countdown", `${Math.max(1, Math.ceil(clock.msToNextSlot / 1000))}\u00a0s`);
  // the slot being produced right now pulses in the timeline
  for (const tick of ticks) tick.classList.remove("next");
  if (shown && shown === current && clock.epoch === shown.epoch && clock.index >= shown.nextIndex) {
    const tick = ticks[clock.index];
    if (tick) tick.classList.add("next");
  }
}

// -------------------------------------------------------------- polling ---

let pollTimer = 0;
let polling = false;
let failures = 0;

/** Rebuild the current epoch from its first slot (on load, or after a long
    sleep): fetch back to the last block of the previous epoch. */
async function resync(knownHead) {
  setStatus("sync", "reconstitution de l'epoch…");
  const head = knownHead ?? (await chain.fetchHeadNumber());
  let blocks = await chain.fetchBlocks(range(head - (chain.clock().index + 3), head));
  const headEpoch = chain.epochOf(blocks[blocks.length - 1].slot);
  for (let guard = 0; chain.epochOf(blocks[0].slot) >= headEpoch; guard++) {
    if (guard > 8) throw new Error("could not find the start of the epoch");
    const first = blocks[0].number;
    blocks = (await chain.fetchBlocks(range(first - 6, first - 1))).concat(blocks);
  }
  // keep exactly one block of the previous epoch: the boundary
  let start = 0;
  while (start + 1 < blocks.length && chain.epochOf(blocks[start + 1].slot) < headEpoch) start++;
  blocks = blocks.slice(start);

  if (current && current.layers.length > 0) saveEpoch(current); // what we had of an interrupted epoch
  current = null;
  lastBlock = null;
  for (const block of blocks) ingest(block, "catchup");
  settle();
}

async function poll() {
  if (polling) return;
  polling = true;
  clearTimeout(pollTimer);
  let delay = 2000;
  try {
    if (!lastBlock) {
      await resync();
    } else {
      const head = await chain.fetchHeadNumber();
      if (head - lastBlock.number > MAX_GAP) {
        await resync(head);
      } else if (head > lastBlock.number) {
        const blocks = await chain.fetchBlocks(range(lastBlock.number + 1, head));
        blocks.forEach((block, i) => ingest(block, i === blocks.length - 1 ? "live" : "catchup"));
        settle();
        $("status").classList.remove("beat");
        void $("status").offsetWidth; // restart the heartbeat animation
        $("status").classList.add("beat");
      }
    }
    failures = 0;
    setStatus("live", "en direct");
    // blocks land a second or two into their slot: wait for the next one
    const clock = chain.clock();
    delay = lastBlock.slot >= clock.slot ? clock.msToNextSlot + 1500 : 2000;
  } catch (err) {
    failures += 1;
    delay = Math.min(30000, 2000 * 2 ** Math.min(failures - 1, 4));
    // a single miss is usually a node one block behind: only report a streak
    if (failures > 1 || !lastBlock) {
      setStatus("offline", `hors ligne · nouvel essai dans ${Math.round(delay / 1000)}\u00a0s`);
    }
    console.warn(err);
  } finally {
    polling = false;
    pollTimer = setTimeout(poll, delay);
  }
}

// ------------------------------------------------------------ animation ---

function emitSparks(pen, dt) {
  const excess = (pen.layer.agi - 0.55) / 0.45; // only busy blocks throw sparks
  if (excess <= 0) return;
  let debt = (sparkDebt.get(pen.layer) || 0) + excess * 60 * dt;
  const rgb = toneRGB(pen.layer.tone);
  while (debt >= 1 && particles.length < MAX_PARTICLES) {
    debt -= 1;
    const angle = Math.random() * TAU;
    const speed = tracer.fit.s * (0.02 + Math.random() * 0.08);
    particles.push({
      x: pen.x,
      y: pen.y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      age: 0,
      life: 0.8 + Math.random() * 1.8,
      size: 0.5 + Math.random() * 1.3,
      rgb,
    });
  }
  sparkDebt.set(pen.layer, debt % 1);
}

function drawParticles(dt) {
  ctx.globalCompositeOperation = "lighter";
  const drag = Math.exp(-1.4 * dt);
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.age += dt;
    if (p.age >= p.life) {
      particles[i] = particles[particles.length - 1];
      particles.pop();
      continue;
    }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vx *= drag;
    p.vy *= drag;
    const a = 0.85 * (1 - p.age / p.life) ** 1.6;
    ctx.fillStyle = `rgba(${p.rgb[0]}, ${p.rgb[1]}, ${p.rgb[2]}, ${a})`;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.size, 0, TAU);
    ctx.fill();
  }
  ctx.globalCompositeOperation = "source-over";
}

let lastFrame = 0;
let lastClock = 0;

function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, Math.max(0, (now - lastFrame) / 1000));
  lastFrame = now;

  paintBackground(ctx, W, H);
  if (fading) {
    const f = (now - fading.t0) / FADE_MS;
    if (f >= 1) {
      fading = null;
    } else {
      ctx.globalCompositeOperation = "screen";
      ctx.globalAlpha = (1 - f) * (1 - f);
      ctx.drawImage(fading.image, 0, 0, W, H);
      ctx.globalAlpha = 1;
    }
  }

  const pens = tracer.draw(ctx, now);
  for (const pen of pens) {
    if (pen.layer.missed) continue;
    const born = arrivals.get(pen.layer);
    const flare = born === undefined ? 0 : Math.exp(-(now - born) / 450);
    drawPen(ctx, pen.x, pen.y, pen.layer.tone, tracer.fit.s, flare);
    if (!reducedMotion.matches) emitSparks(pen, dt);
  }
  if (particles.length > 0) drawParticles(dt);
  ctx.globalCompositeOperation = "source-over";

  if (freezeUntil && now >= freezeUntil) {
    freezeUntil = 0;
    $("freeze").classList.remove("visible");
    settle();
  }
  if (now - lastClock > 250) {
    lastClock = now;
    tickClock();
  }
}

// ------------------------------------------------------------- controls ---

async function snapshot() {
  if (!shown || shown.layers.length === 0) return;
  const button = $("snapBtn");
  button.disabled = true;
  try {
    const blob = await renderPNG(shown.layers, {
      caption: `Blockchain Breathing · epoch ${shown.epoch} · ${shown.identity.name}`,
    });
    download(blob, `blockchain-breathing-epoch-${shown.epoch}.png`);
  } catch (err) {
    console.error(err);
  } finally {
    button.disabled = false;
  }
}

function toggleFullscreen() {
  if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
  else document.exitFullscreen().catch(() => {});
}

// keep the screen awake while the canvas runs fullscreen, like a painting
let wakeLock = null;
document.addEventListener("fullscreenchange", async () => {
  document.body.classList.toggle("is-fullscreen", Boolean(document.fullscreenElement));
  if (document.fullscreenElement && "wakeLock" in navigator) {
    wakeLock = await navigator.wakeLock.request("screen").catch(() => null);
  } else if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
});

const about = $("about");
function openAbout() {
  if (!about.open) about.showModal();
}
about.addEventListener("click", (e) => {
  if (e.target === about) about.close(); // a click on the backdrop
});

$("aboutBtn").addEventListener("click", openAbout);
$("snapBtn").addEventListener("click", snapshot);
const fsButton = $("fsBtn");
if (document.fullscreenEnabled) fsButton.addEventListener("click", toggleFullscreen);
else fsButton.hidden = true;

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || about.open) return;
  const key = e.key.toLowerCase();
  if (key === "f" && document.fullscreenEnabled) toggleFullscreen();
  else if (key === "h") document.body.classList.toggle("hud-hidden");
  else if (key === "s") snapshot();
  else if (key === "g") window.location.href = "gallery.html";
  else if (key === "?" || key === "i") openAbout();
});

// the interface fades away when nobody moves: the artwork alone remains
let idleTimer = 0;
function wake(delay = IDLE_MS) {
  document.body.classList.remove("idle");
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add("idle"), delay);
}
for (const type of ["pointermove", "pointerdown", "keydown", "wheel"]) {
  window.addEventListener(type, () => wake(), { passive: true });
}

// -------------------------------------------------------------------- boot ---

window.addEventListener("resize", resize);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) poll(); // timers sleep in background tabs: catch up now
});
window.addEventListener("online", () => poll());

resize();
wake(10000); // first visit: leave time to read the interface
requestAnimationFrame(frame);
poll();
