/* engine.js: the deterministic heart of Blockchain Breathing.

   One artwork per beacon-chain epoch. The epoch number seeds its identity:
   an archetype, a base shape, a set of deformations and a trajectory. Each of
   the 32 slots then evolves that single shape a few steps, driven by its
   block, and leaves one stroke behind: the canvas records the life of one
   form over 6 min 24 s.

   Everything happens in a logical frame, the square [-1, 1]², so the same
   data draws the same artwork at any size: live, in the gallery, in a PNG.
   Evolution is indexed by slot, not by arrival time, so an epoch's artwork is
   canonical: every visitor, whenever they arrive, gets the same drawing.
   Pure code: no DOM, no clock, no Math.random. */

import { SLOTS_PER_EPOCH, indexInEpoch } from "./chain.js";

export const ENGINE_VERSION = 2;

const TAU = Math.PI * 2;
const FRAME_LIMIT = 0.94; // the drawing never leaves this box
const TX_REF = 250; // tx count giving half agitation (mainnet median ≈ 256, late 2026)
const BREATH_GAIN = 0.04; // radial inhale/exhale over one slot, for a full or empty block
const PRICE_MIN_SPAN = 0.0005; // price moves below 0.05% don't swing the palette
const FLOW_NORM = 0.5; // brings the curl noise to roughly unit speed
const SILENT = { agi: 0, breath: 0, jitter: 0 }; // a slot without a block

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// ----------------------------------------------------------- randomness ---

/** Seeded PRNG (mulberry32): same seed, same sequence, on every machine. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer hash (murmur3 finalizer): consecutive epochs get unrelated seeds. */
export function hash32(n) {
  let h = (n ^ 0x9e3779b9) | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function lattice(seed, x, y, z) {
  let h = seed ^ Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(z, 0xcb1ab31f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);

/** 3D value noise in [0, 1], hashed lattice, quintic interpolation. */
function noise3(seed, x, y, z) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const u = fade(x - xi);
  const v = fade(y - yi);
  const w = fade(z - zi);
  const c000 = lattice(seed, xi, yi, zi);
  const c100 = lattice(seed, xi + 1, yi, zi);
  const c010 = lattice(seed, xi, yi + 1, zi);
  const c110 = lattice(seed, xi + 1, yi + 1, zi);
  const c001 = lattice(seed, xi, yi, zi + 1);
  const c101 = lattice(seed, xi + 1, yi, zi + 1);
  const c011 = lattice(seed, xi, yi + 1, zi + 1);
  const c111 = lattice(seed, xi + 1, yi + 1, zi + 1);
  const x00 = c000 + (c100 - c000) * u;
  const x10 = c010 + (c110 - c010) * u;
  const x01 = c001 + (c101 - c001) * u;
  const x11 = c011 + (c111 - c011) * u;
  const y0 = x00 + (x10 - x00) * v;
  const y1 = x01 + (x11 - x01) * v;
  return y0 + (y1 - y0) * w;
}

const curlOut = new Float64Array(2);
/** Curl of a noise potential: a divergence-free flow, swirls without clumps. */
function curl(seed, x, y, z) {
  const e = 0.01;
  const dx = noise3(seed, x + e, y, z) - noise3(seed, x - e, y, z);
  const dy = noise3(seed, x, y + e, z) - noise3(seed, x, y - e, z);
  curlOut[0] = dy / (2 * e);
  curlOut[1] = -dx / (2 * e);
  return curlOut;
}

// ---------------------------------------------------------------- shapes ---

function closedCurve(n, f) {
  const pts = [];
  for (let i = 0; i < n; i++) pts.push(...f((i / n) * TAU));
  return pts;
}

/** Points spread along a closed polygon, every vertex kept exactly. */
function polyline(vertices, n) {
  const k = vertices.length;
  const lengths = vertices.map((v, i) => {
    const w = vertices[(i + 1) % k];
    return Math.hypot(w[0] - v[0], w[1] - v[1]);
  });
  const total = lengths.reduce((a, b) => a + b, 0);
  const pts = [];
  for (let i = 0; i < k; i++) {
    const [x0, y0] = vertices[i];
    const [x1, y1] = vertices[(i + 1) % k];
    const m = Math.max(1, Math.round((n * lengths[i]) / total));
    for (let j = 0; j < m; j++) pts.push(x0 + ((x1 - x0) * j) / m, y0 + ((y1 - y0) * j) / m);
  }
  return pts;
}

// unit-sized, centered on the origin; `p` holds the seeded parameters
const SHAPES = {
  circle: () => closedCurve(320, (a) => [Math.cos(a), Math.sin(a)]),
  star: (p) =>
    polyline(
      Array.from({ length: p.branches * 2 }, (_, k) => {
        const a = (k * Math.PI) / p.branches - Math.PI / 2;
        const r = k % 2 === 0 ? 1 : p.inner;
        return [r * Math.cos(a), r * Math.sin(a)];
      }),
      360
    ),
  spiral: (p) => {
    const pts = [];
    const n = 360;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const r = 0.06 + 0.94 * t;
      pts.push(r * Math.cos(p.turns * TAU * t), r * Math.sin(p.turns * TAU * t));
    }
    return pts;
  },
  lemniscate: () =>
    closedCurve(360, (t) => {
      const d = 1 + Math.sin(t) ** 2;
      return [(1.25 * Math.cos(t)) / d, (1.25 * Math.sin(t) * Math.cos(t)) / d];
    }),
  polygon: (p) =>
    polyline(
      Array.from({ length: p.sides }, (_, k) => {
        const a = (k / p.sides) * TAU - Math.PI / 2;
        return [Math.cos(a), Math.sin(a)];
      }),
      330
    ),
  flower: (p) =>
    closedCurve(400, (a) => {
      const r = 1 - p.depth * (1 - Math.abs(Math.cos((p.petals * a) / 2)));
      return [r * Math.cos(a), r * Math.sin(a)];
    }),
  lissajous: (p) => closedCurve(520, (t) => [Math.sin(p.a * t + p.phase), Math.sin(p.b * t)]),
  galaxy: (p) => {
    // two arms wound around the core, drawn as one path through the center
    const pts = [];
    const n = 420;
    for (let i = 0; i < n; i++) {
      const u = (i / (n - 1)) * 2 - 1;
      const r = 0.04 + 0.96 * Math.abs(u);
      const a = p.turns * TAU * Math.abs(u) + (u < 0 ? Math.PI : 0);
      pts.push(r * Math.cos(a), r * Math.sin(a));
    }
    return pts;
  },
};

const OPEN_SHAPES = new Set(["spiral", "galaxy"]);
const LISSAJOUS_RATIOS = [
  [1, 2],
  [2, 3],
  [3, 2],
  [3, 4],
  [5, 4],
];

function shapeParams(shape, r) {
  switch (shape) {
    case "star":
      return { branches: 3 + Math.floor(r() * 6), inner: 0.38 + r() * 0.32 };
    case "spiral":
      return { turns: 1.5 + r() * 2 };
    case "polygon":
      return { sides: 3 + Math.floor(r() * 5) };
    case "flower":
      return { petals: 4 + Math.floor(r() * 6), depth: 0.22 + r() * 0.3 };
    case "lissajous": {
      const [a, b] = LISSAJOUS_RATIOS[Math.floor(r() * LISSAJOUS_RATIOS.length)];
      return { a, b, phase: (0.15 + r() * 0.7) * Math.PI };
    }
    case "galaxy":
      return { turns: 0.8 + r() * 0.9 };
    default:
      return {};
  }
}

// ------------------------------------------------------------ archetypes ---

/** The ten archetypes: shapes, deformations, trajectory, energy and stroke.
    `weight` is the stroke width in frame units (1 = half the frame). */
export const ARCHETYPES = [
  { name: "orbite", shapes: ["circle"], defs: ["twist", "breathe"], path: "orbit", energy: 0.9, weight: [0.0028, 0.005], alpha: [0.55, 0.75] },
  { name: "respiration", shapes: ["circle"], defs: ["breathe", "ripple"], path: "still", energy: 1.2, weight: [0.0022, 0.0042], alpha: [0.5, 0.7] },
  { name: "étoile filante", shapes: ["star"], defs: ["twist", "ripple"], path: "line", energy: 1.0, weight: [0.0024, 0.0046], alpha: [0.55, 0.75] },
  { name: "vortex", shapes: ["spiral"], defs: ["twist", "breathe"], path: "orbit-small", energy: 1.1, weight: [0.0024, 0.0048], alpha: [0.55, 0.75] },
  { name: "nœud", shapes: ["lissajous", "lemniscate"], defs: ["flow", "breathe"], path: "still", energy: 1.0, weight: [0.0022, 0.0042], alpha: [0.5, 0.7] },
  { name: "cristal", shapes: ["polygon"], defs: ["ripple", "melt", "flow"], path: "still", energy: 0.9, weight: [0.0028, 0.005], alpha: [0.5, 0.7] },
  { name: "tapis", shapes: ["polygon", "star"], defs: ["breathe", "ripple"], path: "wander", energy: 1.0, weight: [0.0024, 0.0046], alpha: [0.5, 0.7] },
  { name: "galaxie", shapes: ["galaxy", "spiral"], defs: ["flow", "twist"], path: "still", energy: 1.3, weight: [0.0022, 0.004], alpha: [0.55, 0.75] },
  { name: "fleur", shapes: ["flower"], defs: ["breathe", "ripple"], path: "still", energy: 1.2, weight: [0.0022, 0.0044], alpha: [0.5, 0.7] },
  { name: "tempête", shapes: ["star", "flower"], defs: ["flow", "twist"], path: "wander", energy: 1.4, weight: [0.0024, 0.0046], alpha: [0.55, 0.75] },
];

/** The trajectory of the shape's anchor over the epoch: tau runs 0..T steps. */
function makePath(kind, r, T) {
  const between = (lo, hi) => lo + r() * (hi - lo);
  if (kind === "orbit" || kind === "orbit-small") {
    const R = kind === "orbit" ? between(0.13, 0.22) : between(0.05, 0.1);
    const turns = between(0.5, 1.1) * (r() < 0.5 ? -1 : 1);
    const a0 = r() * TAU;
    return {
      extent: R,
      at: (tau) => {
        const a = a0 + (TAU * turns * tau) / T;
        return [R * Math.cos(a), R * Math.sin(a)];
      },
    };
  }
  if (kind === "line") {
    // a shooting star: crosses the frame along a slightly bowed line
    const L = between(0.2, 0.3);
    const bow = between(-0.08, 0.08);
    const dir = r() * TAU;
    const c = Math.cos(dir);
    const s = Math.sin(dir);
    return {
      extent: L + Math.abs(bow),
      at: (tau) => {
        const u = (2 * tau) / T - 1;
        const along = L * u;
        const across = bow * (1 - u * u);
        return [c * along - s * across, s * along + c * across];
      },
    };
  }
  if (kind === "wander") {
    const R = between(0.07, 0.13);
    const fa = 1 + Math.floor(r() * 2);
    const fb = 2 + Math.floor(r() * 2);
    const pa = r() * TAU;
    const pb = r() * TAU;
    return {
      extent: R,
      at: (tau) => [R * Math.sin((TAU * fa * tau) / T + pa), R * Math.sin((TAU * fb * tau) / T + pb)],
    };
  }
  return { extent: 0, at: () => [0, 0] };
}

/** One deformation, amplitudes per evolution step, in frame units. */
function makeDeformation(kind, r, energy, T) {
  const between = (lo, hi) => lo + r() * (hi - lo);
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  switch (kind) {
    case "breathe": // a bulge travelling around the shape
      return { kind, amp: between(0.01, 0.026) * energy, lobes: int(1, 3), phase: r() * TAU, speed: (TAU * int(1, 2)) / T };
    case "twist": // differential rotation: the core turns faster than the rim
      return { kind, amp: between(0.003, 0.011) * energy, dir: r() < 0.5 ? -1 : 1, rigid: between(0, 0.6), r0: between(0.25, 0.5) };
    case "ripple": // a radial wave running along the line
      return { kind, amp: between(0.0025, 0.006) * energy, freq: int(2, 9), speed: between(0.12, 0.35) };
    case "melt": // slow contraction toward the anchor
      return { kind, amp: between(0.0015, 0.004) * energy };
    case "flow": // a turbulent current carrying the points
      return { kind, amp: between(0.003, 0.008) * energy, scale: between(1.4, 3), speed: between(0.025, 0.07), ox: r() * 100, oy: r() * 100 };
    default:
      throw new Error(`unknown deformation ${kind}`);
  }
}

/** The fixed identity of an epoch's artwork, from its number alone. */
export function epochIdentity(epoch) {
  const r = mulberry32(hash32(epoch));
  const between = (lo, hi) => lo + r() * (hi - lo);
  const arch = ARCHETYPES[Math.floor(r() * ARCHETYPES.length)];
  const shape = arch.shapes[Math.floor(r() * arch.shapes.length)];
  const stepsPerSlot = 2 + Math.floor(r() * 3); // 2 to 4
  const totalSteps = SLOTS_PER_EPOCH * stepsPerSlot;
  const path = makePath(arch.path, r, totalSteps);
  const params = shapeParams(shape, r);
  const rotation = r() * TAU;
  const size = Math.min(between(0.36, 0.56), 0.82 - path.extent);
  const defs = arch.defs.map((kind) => makeDeformation(kind, r, arch.energy, totalSteps));
  const weight = between(arch.weight[0], arch.weight[1]);
  const alpha = between(arch.alpha[0], arch.alpha[1]);
  return {
    epoch,
    name: arch.name,
    shape,
    params,
    closed: !OPEN_SHAPES.has(shape),
    rotation,
    size,
    stepsPerSlot,
    totalSteps,
    path,
    defs,
    weight,
    alpha,
    noiseSeed: hash32(epoch + 0x51ed27),
  };
}

function baseShape(id) {
  const unit = SHAPES[id.shape](id.params);
  const [ax, ay] = id.path.at(0);
  const c = Math.cos(id.rotation);
  const s = Math.sin(id.rotation);
  const pts = new Float64Array(unit.length);
  for (let i = 0; i < unit.length; i += 2) {
    const x = unit[i] * id.size;
    const y = unit[i + 1] * id.size;
    pts[i] = ax + x * c - y * s;
    pts[i + 1] = ay + x * s + y * c;
  }
  return { points: pts, anchor: [ax, ay] };
}

// --------------------------------------------------------------- signals ---

/** Transactions to agitation, 0..1: a soft curve around today's typical block. */
export function agitation(tx) {
  return tx > 0 ? 1 / (1 + (TX_REF / tx) ** 2) : 0;
}

/** Block fullness to breath, -1..1. EIP-1559 steers blocks toward 50% full:
    above target the network inhales, below it exhales. */
export function breathOf(gas) {
  return gas == null || !Number.isFinite(gas) ? 0 : Math.max(-1, Math.min(1, (gas - 0.5) * 2));
}

/** Where a price sits within the epoch's range so far: 0 lowest, 1 highest. */
export function priceTone(price, lo, hi) {
  const floor = price * PRICE_MIN_SPAN;
  if (hi - lo < floor) {
    const mid = (lo + hi) / 2;
    lo = mid - floor / 2;
    hi = mid + floor / 2;
  }
  return clamp01((price - lo) / (hi - lo));
}

function signalsOf(record) {
  return {
    agi: agitation(record.tx),
    breath: breathOf(record.gas),
    jitter: record.seed ? record.seed / 4294967296 - 0.5 : 0,
  };
}

// ---------------------------------------------------------------- palette ---

/** OKLCH to sRGB bytes; chroma shrinks until the color fits the gamut. */
function oklch(L, C, hueDeg) {
  const h = (hueDeg * Math.PI) / 180;
  for (let c = C; ; c *= 0.94) {
    const a = c * Math.cos(h);
    const b = c * Math.sin(h);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const rgb = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    if (c < 0.005 || rgb.every((v) => v >= -0.0005 && v <= 1.0005)) {
      return rgb.map((v) => {
        const x = clamp01(v);
        return Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
      });
    }
  }
}

// The price tone climbs from cool blue (the epoch's low) through violet and
// rose to warm amber (its high): a dusk gradient, perceptually even.
const PALETTE = Array.from({ length: 256 }, (_, i) => oklch(0.7 + 0.1 * (i / 255), 0.15, 255 + 175 * (i / 255)));
const GHOSTS = Array.from({ length: 256 }, (_, i) => oklch(0.68, 0.035, 255 + 175 * (i / 255)));

/** [r, g, b] for a price tone; `ghost` gives the faded variant of missed slots. */
export function toneRGB(tone, ghost = false) {
  return (ghost ? GHOSTS : PALETTE)[Math.round(clamp01(tone) * 255)];
}

// ---------------------------------------------------------------- records ---

/**
 * @typedef {object} SlotRecord the raw data of one slot, all the engine needs
 * @property {number} slot   position in the epoch, 0..31
 * @property {boolean} [missed] no block was proposed in this slot
 * @property {number} [block] block number
 * @property {number} [tx]    transaction count
 * @property {number|null} [gas]   gasUsed / gasLimit
 * @property {number|null} [price] ETH/USD at the block
 * @property {number} [seed]  first 32 bits of the block hash
 */

/** @returns {SlotRecord} */
export function slotRecord(block) {
  return {
    slot: indexInEpoch(block.slot),
    block: block.number,
    tx: block.txCount,
    gas: block.gasLimit > 0 ? Math.round((block.gasUsed / block.gasLimit) * 1e4) / 1e4 : null,
    price: block.price == null ? null : Math.round(block.price * 100) / 100,
    seed: Number.parseInt(block.hash.slice(2, 10), 16) >>> 0,
  };
}

/** @returns {SlotRecord} */
export const missedRecord = (slot) => ({ slot, missed: true });

// ---------------------------------------------------------------- the art ---

/**
 * @typedef {object} Layer one stroke: the shape as it stood after its slot
 * @property {number} slot
 * @property {boolean} missed
 * @property {Float32Array} points x0, y0, x1, y1... in frame units
 * @property {boolean} closed
 * @property {number} tone  price tone 0..1
 * @property {number} agi   agitation 0..1
 * @property {number} breath -1..1
 * @property {number} width stroke width, frame units
 * @property {number} alpha
 */

/** The artwork of one epoch, grown slot by slot. Feed it records in slot
    order with push(); `layers` holds one stroke per record. */
export class EpochArt {
  constructor(epoch) {
    this.epoch = epoch;
    this.identity = epochIdentity(epoch);
    const { points, anchor } = baseShape(this.identity);
    this.points = points;
    this.anchor = anchor;
    this.nextIndex = 0;
    /** @type {SlotRecord[]} */
    this.records = [];
    /** @type {Layer[]} */
    this.layers = [];
    this.priceLo = Infinity;
    this.priceHi = -Infinity;
    this.lastPrice = null;
  }

  get complete() {
    return this.nextIndex >= SLOTS_PER_EPOCH;
  }

  /** Add the record of the next slot (or of a later one: the slots skipped
      in between still pass, silently, without a stroke). */
  push(record) {
    const index = record.slot;
    if (!Number.isInteger(index) || index < this.nextIndex || index >= SLOTS_PER_EPOCH) {
      throw new RangeError(`slot ${index} out of order (expected ${this.nextIndex}..${SLOTS_PER_EPOCH - 1})`);
    }
    while (this.nextIndex < index) this.evolveSlot(this.nextIndex++, SILENT);
    const signals = record.missed ? SILENT : signalsOf(record);
    this.evolveSlot(index, signals);
    this.nextIndex = index + 1;

    const id = this.identity;
    const layer = {
      slot: index,
      missed: Boolean(record.missed),
      points: Float32Array.from(this.points),
      closed: id.closed,
      tone: this.toneFor(record.missed ? null : record.price),
      agi: signals.agi,
      breath: signals.breath,
      width: record.missed ? id.weight * 0.9 : id.weight * (0.7 + 0.6 * signals.agi),
      alpha: Math.min(0.95, id.alpha * (0.8 + 0.35 * signals.agi)),
    };
    this.records.push(record);
    this.layers.push(layer);
    return layer;
  }

  toneFor(price) {
    if (price != null && Number.isFinite(price)) {
      if (price < this.priceLo) this.priceLo = price;
      if (price > this.priceHi) this.priceHi = price;
      this.lastPrice = price;
    }
    // a slot without a price keeps the color of the last one seen
    return this.lastPrice == null ? 0.5 : priceTone(this.lastPrice, this.priceLo, this.priceHi);
  }

  evolveSlot(index, signals) {
    const id = this.identity;
    const m = 0.4 + 1.2 * signals.agi; // activity multiplier
    for (let e = 0; e < id.stepsPerSlot; e++) {
      this.evolveStep(index * id.stepsPerSlot + e + 1, m, signals);
    }
    this.contain();
  }

  evolveStep(tau, m, { breath, jitter }) {
    const id = this.identity;
    const P = this.points;
    const n = P.length / 2;
    const span = id.closed ? n : n - 1; // arc parameter u = i / span
    const [ax, ay] = this.anchor;

    for (const d of id.defs) {
      if (d.kind === "breathe") {
        const base = d.phase + d.speed * tau + jitter * 0.4;
        for (let i = 0; i < n; i++) {
          const k = 1 + d.amp * m * Math.sin(base + (TAU * d.lobes * i) / span);
          P[2 * i] = ax + (P[2 * i] - ax) * k;
          P[2 * i + 1] = ay + (P[2 * i + 1] - ay) * k;
        }
      } else if (d.kind === "twist") {
        for (let i = 0; i < n; i++) {
          const dx = P[2 * i] - ax;
          const dy = P[2 * i + 1] - ay;
          const a = d.dir * d.amp * m * (d.rigid + 1 / (1 + Math.hypot(dx, dy) / d.r0));
          const c = Math.cos(a);
          const s = Math.sin(a);
          P[2 * i] = ax + dx * c - dy * s;
          P[2 * i + 1] = ay + dx * s + dy * c;
        }
      } else if (d.kind === "ripple") {
        const base = -d.speed * tau + jitter * 0.5;
        for (let i = 0; i < n; i++) {
          const dx = P[2 * i] - ax;
          const dy = P[2 * i + 1] - ay;
          const dist = Math.hypot(dx, dy);
          if (dist < 1e-9) continue;
          const w = (d.amp * m * Math.sin((TAU * d.freq * i) / span + base)) / dist;
          P[2 * i] += dx * w;
          P[2 * i + 1] += dy * w;
        }
      } else if (d.kind === "melt") {
        const k = 1 - d.amp * m;
        for (let i = 0; i < n; i++) {
          P[2 * i] = ax + (P[2 * i] - ax) * k;
          P[2 * i + 1] = ay + (P[2 * i + 1] - ay) * k;
        }
      } else if (d.kind === "flow") {
        const z = d.speed * tau + jitter * 0.15;
        const g = d.amp * m * FLOW_NORM;
        for (let i = 0; i < n; i++) {
          const v = curl(id.noiseSeed, P[2 * i] * d.scale + d.ox, P[2 * i + 1] * d.scale + d.oy, z);
          P[2 * i] += v[0] * g;
          P[2 * i + 1] += v[1] * g;
        }
      }
    }

    // breath: the whole shape inhales or exhales with its block's fullness;
    // drift: its anchor follows the epoch's trajectory, at the pace of the clock
    const kb = 1 + (BREATH_GAIN * breath) / id.stepsPerSlot;
    const [px0, py0] = id.path.at(tau - 1);
    const [px1, py1] = id.path.at(tau);
    const tx = px1 - px0;
    const ty = py1 - py0;
    for (let i = 0; i < n; i++) {
      P[2 * i] = ax + (P[2 * i] - ax) * kb + tx;
      P[2 * i + 1] = ay + (P[2 * i + 1] - ay) * kb + ty;
    }
    this.anchor = [ax + tx, ay + ty];
  }

  /** Shrink the drawing toward the center if it overflows the frame. */
  contain() {
    const P = this.points;
    let max = 0;
    for (let i = 0; i < P.length; i++) {
      const a = Math.abs(P[i]);
      if (a > max) max = a;
    }
    if (max <= FRAME_LIMIT) return;
    const k = FRAME_LIMIT / max;
    for (let i = 0; i < P.length; i++) P[i] *= k;
    this.anchor = [this.anchor[0] * k, this.anchor[1] * k];
  }
}

/** Rebuild an epoch's artwork from its records (bad records are skipped). */
export function buildArt(epoch, records) {
  const art = new EpochArt(epoch);
  for (const record of records) {
    try {
      art.push(record);
    } catch {
      // out-of-order or corrupt record: ignore it rather than lose the artwork
    }
  }
  return art;
}

/** Summary figures of an epoch, for captions and the gallery. */
export function epochStats(records) {
  const blocks = records.filter((r) => !r.missed);
  const prices = blocks.map((r) => r.price).filter((p) => p != null && Number.isFinite(p));
  const gases = blocks.map((r) => r.gas).filter((g) => g != null && Number.isFinite(g));
  const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
  const open = prices.length ? prices[0] : null;
  const close = prices.length ? prices[prices.length - 1] : null;
  return {
    blocks: blocks.length,
    missed: records.length - blocks.length,
    open,
    close,
    change: open && close ? (close - open) / open : null,
    avgTx: mean(blocks.map((r) => r.tx || 0)),
    avgGas: mean(gases),
  };
}
