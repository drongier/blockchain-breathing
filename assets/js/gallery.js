/* gallery.js: archived epochs, redrawn from their raw data.
   The engine is deterministic, so a few numbers per slot rebuild each artwork
   exactly as it was drawn live. Click one to open it large, replay its
   drawing stroke by stroke, or save it as a PNG. */

import { SLOTS_PER_EPOCH, epochStartMs, EPOCH_SECONDS } from "./chain.js";
import { buildArt, epochIdentity, epochStats } from "./engine.js";
import { paintArtwork, paintBackground, drawPen, Tracer, renderPNG, download } from "./render.js";
import { loadArchive, STORAGE_KEY } from "./archive.js";
import {
  formatUsd,
  formatChange,
  formatInt,
  formatPercent,
  formatMissed,
  formatDate,
  beaconchainEpochUrl,
} from "./format.js";

const $ = (id) => document.getElementById(id);
const grid = $("gallery");
const dialog = $("lightbox");
const stage = $("lightboxCanvas");
const REPLAY_STEP_MS = 190; // one slot every 190 ms: an epoch in about six seconds

let records = []; // newest first
const arts = new WeakMap(); // record → EpochArt, built on demand

function artOf(record) {
  let art = arts.get(record);
  if (!art) {
    art = buildArt(record.epoch, record.slots);
    arts.set(record, art);
  }
  return art;
}

function endedAt(record) {
  return record.legacy && record.endedAt ? record.endedAt : epochStartMs(record.epoch + 1);
}

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

// ------------------------------------------------------------------ grid ---

const thumbs = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbs.unobserve(entry.target);
      drawThumb(entry.target);
    }
  },
  { rootMargin: "300px" }
);

function drawThumb(canvas) {
  const record = records[Number(canvas.dataset.index)];
  if (!record) return;
  const size = canvas.clientWidth || 260;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(size * dpr);
  canvas.height = Math.round(size * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  paintArtwork(ctx, size, size, artOf(record).layers, { fill: 0.9, minWidth: 0.6 });
}

function card(record, index) {
  // name and figures come straight from the record: the artwork itself is
  // only built when its thumbnail scrolls into view
  const { name } = epochIdentity(record.epoch);
  const stats = epochStats(record.slots);
  const button = el("button", "card");
  button.type = "button";
  button.setAttribute("aria-label", `Epoch ${record.epoch}, ${name}, ouvrir`);

  const canvas = el("canvas");
  canvas.dataset.index = String(index);
  thumbs.observe(canvas);

  const meta = el("span", "card-meta");
  meta.append(
    el("span", "card-epoch", `#${record.epoch}`),
    trend(stats.change, "card-change"),
    el("span", "card-name", name),
    el("span", "card-time", formatDate(endedAt(record)))
  );
  if (record.legacy) meta.append(el("span", "card-note", "ancienne version"));
  button.append(canvas, meta);
  button.addEventListener("click", () => openLightbox(index));
  return button;
}

/** A price change, colored like the palette: warm when up, cool when down. */
function trend(change, className) {
  const span = el("span", className, change == null ? "" : `${change >= 0 ? "▲" : "▼"} ${formatChange(change)}`);
  span.dataset.trend = change > 0 ? "up" : change < 0 ? "down" : "flat";
  return span;
}

function render() {
  records = loadArchive().reverse();
  thumbs.disconnect();
  grid.replaceChildren();
  if (records.length === 0) {
    $("galleryCount").textContent = "";
    const empty = el("div", "empty-state");
    empty.append(
      el("p", "", "Aucune epoch archivée pour le moment."),
      el("p", "muted", "Laissez la toile vivre une epoch entière (6\u00a0min\u00a024\u00a0s)\u00a0: elle viendra se ranger ici.")
    );
    const back = el("a", "btn", "Ouvrir la toile en direct");
    back.href = "./";
    empty.append(back);
    grid.append(empty);
    return;
  }
  const hours = (records.length * EPOCH_SECONDS) / 3600;
  $("galleryCount").textContent =
    `${records.length} ${records.length > 1 ? "toiles" : "toile"} · ` +
    `${hours >= 1 ? `${hours.toFixed(1).replace(".", ",")}\u00a0h` : `${Math.round(hours * 60)}\u00a0min`} de réseau`;
  const fragment = document.createDocumentFragment();
  records.forEach((record, i) => fragment.append(card(record, i)));
  grid.append(fragment);
}

// -------------------------------------------------------------- lightbox ---

let openIndex = -1;
let replayFrame = 0;

/** Size the canvas to the whole stage: the artwork stays a centered square,
    and the background glow spreads edge to edge, without a visible frame. */
function prepareStage() {
  const box = stage.parentElement.getBoundingClientRect();
  const w = Math.max(200, Math.floor(box.width));
  const h = Math.max(200, Math.floor(box.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  stage.width = Math.round(w * dpr);
  stage.height = Math.round(h * dpr);
  stage.style.width = `${w}px`;
  stage.style.height = `${h}px`;
  const ctx = stage.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h, dpr };
}

function drawStill() {
  cancelAnimationFrame(replayFrame);
  const record = records[openIndex];
  if (!record) return;
  const { ctx, w, h } = prepareStage();
  paintArtwork(ctx, w, h, artOf(record).layers, { fill: 0.9, minWidth: 0.8 });
}

/** Draw the epoch again, stroke after stroke, like it happened live. */
function replay() {
  cancelAnimationFrame(replayFrame);
  const record = records[openIndex];
  if (!record) return;
  const { ctx, w, h, dpr } = prepareStage();
  const tracer = new Tracer({ fill: 0.9, minWidth: 0.8 });
  tracer.resize(w, h, dpr);
  const t0 = performance.now() + 300;
  artOf(record).layers.forEach((layer) => {
    tracer.add(layer, t0 + layer.slot * REPLAY_STEP_MS, layer.missed ? REPLAY_STEP_MS : REPLAY_STEP_MS * 2.2);
  });
  const step = (now) => {
    paintBackground(ctx, w, h);
    const pens = tracer.draw(ctx, now);
    for (const pen of pens) if (!pen.layer.missed) drawPen(ctx, pen.x, pen.y, pen.layer.tone, tracer.fit.s * 0.7);
    if (now < tracer.end + 50) replayFrame = requestAnimationFrame(step);
  };
  replayFrame = requestAnimationFrame(step);
}

function fillInfo(record) {
  const art = artOf(record);
  const stats = epochStats(art.records);
  $("lbTitle").textContent = `Epoch #${record.epoch}`;
  $("lbName").textContent = art.identity.name;
  const link = $("lbLink");
  link.href = beaconchainEpochUrl(record.epoch);
  link.hidden = Boolean(record.legacy);

  const rows = [
    ["terminée", formatDate(endedAt(record), { year: true })],
    ["eth", stats.open == null ? "·" : `${formatUsd(stats.open)} → ${formatUsd(stats.close)}`],
    ["variation", null],
    ["blocs", `${stats.blocks} / ${SLOTS_PER_EPOCH} · ${formatMissed(stats.missed)}`],
    ["tx / bloc", stats.avgTx == null ? "·" : `${formatInt(stats.avgTx)} en moyenne`],
    ["souffle", stats.avgGas == null ? "·" : `${formatPercent(stats.avgGas)} de remplissage moyen`],
  ];
  const list = $("lbStats");
  list.replaceChildren();
  for (const [label, value] of rows) {
    const row = el("div");
    const dd = el("dd");
    if (label === "variation") dd.append(trend(stats.change, "change"));
    else dd.textContent = value;
    row.append(el("dt", "", label), dd);
    list.append(row);
  }
  if (record.legacy) {
    const note = el("div");
    note.append(el("dt", "", "note"), el("dd", "", "archivée par la première version du site, redessinée par le moteur actuel"));
    list.append(note);
  }
  $("lbPrev").disabled = openIndex >= records.length - 1;
  $("lbNext").disabled = openIndex <= 0;
}

function openLightbox(index) {
  if (!records[index]) return;
  openIndex = index;
  fillInfo(records[index]);
  if (!dialog.open) dialog.showModal();
  drawStill();
}

function move(delta) {
  // newest first: "previous" means older, further down the list
  const next = openIndex + delta;
  if (next >= 0 && next < records.length) openLightbox(next);
}

$("lbPrev").addEventListener("click", () => move(1));
$("lbNext").addEventListener("click", () => move(-1));
$("lbReplay").addEventListener("click", replay);
$("lbClose").addEventListener("click", () => dialog.close());
$("lbDownload").addEventListener("click", async (e) => {
  const record = records[openIndex];
  if (!record) return;
  const button = e.currentTarget;
  button.disabled = true;
  try {
    const art = artOf(record);
    const blob = await renderPNG(art.layers, {
      caption: `Blockchain Breathing · epoch ${record.epoch} · ${art.identity.name}`,
    });
    download(blob, `blockchain-breathing-epoch-${record.epoch}.png`);
  } finally {
    button.disabled = false;
  }
});

dialog.addEventListener("click", (e) => {
  if (e.target === dialog) dialog.close(); // a click on the backdrop
});
dialog.addEventListener("close", () => {
  cancelAnimationFrame(replayFrame);
  openIndex = -1;
});
dialog.addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") move(1);
  else if (e.key === "ArrowRight") move(-1);
  else if (e.key.toLowerCase() === "r") replay();
});

let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (dialog.open) drawStill();
  }, 150);
});

// another tab (the live canvas) archived an epoch: show it right away
window.addEventListener("storage", (e) => {
  if (e.key === STORAGE_KEY && !dialog.open) render();
});

render();
