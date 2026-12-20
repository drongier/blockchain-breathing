/* render.js: paints the engine's layers onto a 2D canvas. Shared by the live
   page, the gallery and the PNG export.

   Strokes light each other up ("screen" blending), so crossings glow like a
   long exposure of a moving pen, yet dense bundles keep the color of their
   price instead of burning to white. Each stroke is a soft halo under a
   sharp core, drawn as a smooth curve through the engine's points. */

import { toneRGB } from "./engine.js";

export const BACKGROUND = "#07070a";
const BLEND = "screen";

const rgba = ([r, g, b], a) => `rgba(${r}, ${g}, ${b}, ${a})`;

/** Where the logical frame [-1, 1]² lands on a canvas: a centered square
    covering `fill` of the shorter side. */
export function frameFit(width, height, fill = 0.9) {
  return { s: (Math.min(width, height) * fill) / 2, x: width / 2, y: height / 2 };
}

/** The night background, with a faint glow at its heart. */
export function paintBackground(ctx, width, height) {
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.fillStyle = BACKGROUND;
  ctx.fillRect(0, 0, width, height);
  const glow = ctx.createRadialGradient(width / 2, height / 2, 0, width / 2, height / 2, Math.hypot(width, height) / 2);
  glow.addColorStop(0, "rgba(46, 40, 72, 0.32)");
  glow.addColorStop(1, "rgba(46, 40, 72, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);
}

/**
 * The smoothed path of a layer in canvas pixels, drawn up to `progress`.
 * Points are joined by quadratic curves through their midpoints, so dense
 * polylines read as curves while corners stay crisp. A partial last segment
 * is cut exactly (de Casteljau), so the pen glides instead of stepping.
 * @returns {{ path: Path2D, tip: [number, number] }}
 */
export function layerPath(layer, fit, progress = 1) {
  const P = layer.points;
  const n = P.length / 2;
  const X = new Float64Array(n);
  const Y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    X[i] = fit.x + P[2 * i] * fit.s;
    Y[i] = fit.y + P[2 * i + 1] * fit.s;
  }
  const closed = layer.closed && n > 2;
  const count = closed ? n : Math.max(1, n - 2);

  // segment k: from `start` through control point `c` to `end`
  const seg = (k) => {
    if (closed) {
      const a = (k - 1 + n) % n;
      const c = k % n;
      const b = (k + 1) % n;
      return [(X[a] + X[c]) / 2, (Y[a] + Y[c]) / 2, X[c], Y[c], (X[c] + X[b]) / 2, (Y[c] + Y[b]) / 2];
    }
    if (n < 3) return [X[0], Y[0], X[0], Y[0], X[n - 1], Y[n - 1]];
    const c = k + 1;
    const sx = c === 1 ? X[0] : (X[c - 1] + X[c]) / 2;
    const sy = c === 1 ? Y[0] : (Y[c - 1] + Y[c]) / 2;
    const ex = c === n - 2 ? X[n - 1] : (X[c] + X[c + 1]) / 2;
    const ey = c === n - 2 ? Y[n - 1] : (Y[c] + Y[c + 1]) / 2;
    return [sx, sy, X[c], Y[c], ex, ey];
  };

  const f = Math.max(0, Math.min(1, progress)) * count;
  const whole = Math.floor(f);
  const frac = f - whole;
  const path = new Path2D();
  const first = seg(0);
  path.moveTo(first[0], first[1]);
  let tip = [first[0], first[1]];
  for (let k = 0; k < whole; k++) {
    const s = seg(k);
    path.quadraticCurveTo(s[2], s[3], s[4], s[5]);
    tip = [s[4], s[5]];
  }
  if (whole < count && frac > 0) {
    const [sx, sy, cx, cy, ex, ey] = seg(whole);
    const qx = sx + (cx - sx) * frac;
    const qy = sy + (cy - sy) * frac;
    const bx = qx + (cx + (ex - cx) * frac - qx) * frac;
    const by = qy + (cy + (ey - cy) * frac - qy) * frac;
    path.quadraticCurveTo(qx, qy, bx, by);
    tip = [bx, by];
  }
  return { path, tip };
}

/** Stroke one layer (partly, while it is being traced). Missed slots are a
    faint dotted line: the breath the network held. Returns the pen tip. */
export function strokeLayer(ctx, layer, fit, progress = 1, minWidth = 0.6) {
  const { path, tip } = layerPath(layer, fit, progress);
  const rgb = toneRGB(layer.tone, layer.missed);
  const w = Math.max(minWidth, layer.width * fit.s);
  ctx.globalCompositeOperation = BLEND;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (layer.missed) {
    ctx.setLineDash([0.01, w * 3.2]);
    ctx.lineWidth = w * 1.1;
    ctx.strokeStyle = rgba(rgb, 0.6);
    ctx.stroke(path);
    ctx.setLineDash([]);
  } else {
    ctx.lineWidth = w * 5;
    ctx.strokeStyle = rgba(rgb, layer.alpha * 0.07);
    ctx.stroke(path);
    ctx.lineWidth = w;
    ctx.strokeStyle = rgba(rgb, layer.alpha);
    ctx.stroke(path);
  }
  return tip;
}

/** The glowing nib at the end of a stroke being drawn. `flare` (0..1)
    brightens it for a moment when a new block arrives. */
export function drawPen(ctx, x, y, tone, scale, flare = 0) {
  const rgb = toneRGB(tone);
  const R = scale * (0.035 + 0.05 * flare);
  const glow = ctx.createRadialGradient(x, y, 0, x, y, R);
  glow.addColorStop(0, `rgba(255, 248, 236, ${0.85 + 0.15 * flare})`);
  glow.addColorStop(0.12, rgba(rgb, 0.55));
  glow.addColorStop(1, rgba(rgb, 0));
  ctx.globalCompositeOperation = "lighter";
  ctx.fillStyle = glow;
  ctx.fillRect(x - R, y - R, 2 * R, 2 * R);
}

/** Background plus every layer, fully drawn. */
export function paintArtwork(ctx, width, height, layers, { fill = 0.9, minWidth = 0.6 } = {}) {
  paintBackground(ctx, width, height);
  const fit = frameFit(width, height, fill);
  for (const layer of layers) strokeLayer(ctx, layer, fit, 1, minWidth);
  ctx.globalCompositeOperation = "source-over";
}

const easeInOut = (p) => 0.5 - 0.5 * Math.cos(Math.PI * p);

/**
 * Traces layers progressively, like a pen. Finished strokes are baked once
 * into an offscreen canvas, so each frame only redraws the strokes in progress.
 */
export class Tracer {
  constructor({ fill = 0.9, minWidth = 0.6 } = {}) {
    this.fill = fill;
    this.minWidth = minWidth;
    this.bake = document.createElement("canvas");
    this.bctx = this.bake.getContext("2d");
    this.items = []; // { layer, t0, dur, baked }
    this.width = 0;
    this.height = 0;
    this.fit = frameFit(1, 1, fill);
  }

  resize(width, height, dpr) {
    this.width = width;
    this.height = height;
    this.bake.width = Math.max(1, Math.round(width * dpr));
    this.bake.height = Math.max(1, Math.round(height * dpr));
    this.bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.fit = frameFit(width, height, this.fill);
    for (const it of this.items) if (it.baked) strokeLayer(this.bctx, it.layer, this.fit, 1, this.minWidth);
  }

  clear() {
    this.items = [];
    this.bctx.save();
    this.bctx.setTransform(1, 0, 0, 1, 0, 0);
    this.bctx.clearRect(0, 0, this.bake.width, this.bake.height);
    this.bctx.restore();
  }

  /** When the last queued stroke will be done (ms, performance.now clock). */
  get end() {
    let end = 0;
    for (const it of this.items) end = Math.max(end, it.t0 + it.dur);
    return end;
  }

  get busy() {
    return this.items.some((it) => !it.baked);
  }

  add(layer, t0, dur) {
    this.items.push({ layer, t0, dur: Math.max(1, dur), baked: false });
  }

  /** Make every unfinished stroke complete within `within` ms, smoothly. */
  hurry(now, within) {
    for (const it of this.items) {
      if (it.baked) continue;
      const p = Math.max(0, Math.min(1, (now - it.t0) / it.dur));
      if (p >= 1) continue;
      it.dur = within / (1 - p);
      it.t0 = now - p * it.dur;
    }
  }

  /** Finish every stroke at once. */
  flush() {
    for (const it of this.items) {
      if (it.baked) continue;
      strokeLayer(this.bctx, it.layer, this.fit, 1, this.minWidth);
      it.baked = true;
    }
  }

  /** A copy of the finished strokes, e.g. to fade out an old epoch. */
  snapshot() {
    const copy = document.createElement("canvas");
    copy.width = this.bake.width;
    copy.height = this.bake.height;
    copy.getContext("2d").drawImage(this.bake, 0, 0);
    return copy;
  }

  /** Draw onto ctx (CSS pixel space): finished strokes, then the strokes in
      progress. Returns the pens in progress: [{ x, y, layer, age }]. */
  draw(ctx, now) {
    const pens = [];
    for (const it of this.items) {
      if (!it.baked && now >= it.t0 + it.dur) {
        strokeLayer(this.bctx, it.layer, this.fit, 1, this.minWidth);
        it.baked = true;
      }
    }
    ctx.globalCompositeOperation = BLEND;
    ctx.drawImage(this.bake, 0, 0, this.width, this.height);
    for (const it of this.items) {
      if (it.baked || now <= it.t0) continue;
      const p = (now - it.t0) / it.dur;
      const [x, y] = strokeLayer(ctx, it.layer, this.fit, easeInOut(p), this.minWidth);
      pens.push({ x, y, layer: it.layer, age: now - it.t0 });
    }
    ctx.globalCompositeOperation = "source-over";
    return pens;
  }
}

/** Render layers to a square PNG, with an optional caption. */
export function renderPNG(layers, { size = 2400, caption = "" } = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  paintArtwork(ctx, size, size, layers, { fill: 0.84, minWidth: size / 1800 });
  if (caption) {
    ctx.font = `500 ${Math.round(size * 0.0105)}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
    ctx.fillStyle = "rgba(236, 235, 240, 0.5)";
    ctx.textBaseline = "alphabetic";
    if ("letterSpacing" in ctx) ctx.letterSpacing = `${Math.round(size * 0.0022)}px`;
    ctx.fillText(caption.toUpperCase(), size * 0.04, size * 0.962);
  }
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG export failed"))), "image/png")
  );
}

/** Offer a blob as a file download. */
export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
