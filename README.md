# Blockchain Breathing

Generative art driven by the live heartbeat of the Ethereum blockchain. One unique
shape per epoch, seeded by the network, drawn stroke by stroke as blocks are
validated. 100% static site, zero dependencies, zero API keys, and every input read
straight from the chain.

## Concept

The artwork is clocked to Ethereum's Proof of Stake schedule:

- **Slot (12 s)**: every new block evolves the shape and leaves one stroke, which
  draws itself like a pen over the next ten seconds.
- **Epoch (32 slots = 6 min 24 s)**: one complete artwork. It is held on screen for
  a moment, archived, then dissolves into the next one.

Each block steers the drawing:

| Signal | Effect |
| --- | --- |
| epoch number | the artwork's identity: archetype, base shape, deformations, trajectory |
| ETH price | color, from cool blue (the epoch's low) to warm amber (its high) |
| transaction count | agitation: deformation strength, stroke weight, sparks |
| block fullness (gas used / limit) | breath: above EIP-1559's 50% target the shape inhales, below it exhales |
| missed slot | held breath: a faint dotted stroke where no validator produced a block |
| block hash | a tiny variation unique to each stroke |

## One artwork per epoch, the same for everyone

The engine is deterministic and **indexed by slot**, not by arrival time: the stroke
of slot *k* depends only on the data of slots 0 to *k*. When the page opens, the
current epoch is rebuilt from its first slot (one batched RPC call), so the drawing is
complete and identical for every visitor, whenever they arrive. The live canvas, the
gallery and the PNG export all draw from the same records and agree exactly.

## Architecture

```
┌ chain.js ──────────────┐   ┌ engine.js ───────────────┐   ┌ render.js ────────────┐
│ beacon clock           │ → │ epochIdentity(epoch)     │ → │ smooth strokes        │
│ batched JSON-RPC       │   │ EpochArt.push(slot)      │   │ halo + core, screen   │
│ blocks + on-chain price│   │ deformations, breath     │   │ Tracer: pen + bake    │
└────────────────────────┘   └──────────────────────────┘   └───────────────────────┘
          live.js: sync, polling, epoch lifecycle, HUD · gallery.js: replay, export
                         archive.js: localStorage records, migration
```

Plain ES modules, no build step. `engine.js` and `chain.js` touch no DOM, so they run
unchanged in Node for the tests.

## Data sources

Everything comes from a public Ethereum JSON-RPC node, with fallbacks
(`ethereum-rpc.publicnode.com`, `1rpc.io/eth`, `eth.drpc.org`, all CORS-enabled):

- **Blocks**: `eth_getBlockByNumber(n, false)`. The `false` flag returns transaction
  hashes only, about 25 KB a block, and the count is the same.
- **ETH price, at each block**: `slot0()` of the Uniswap v3 USDC/WETH 0.05% pool,
  called at that block number. `sqrtPriceX96` gives
  `USD per ETH = 2^192 / sqrtPriceX96² × 10^12`, decoded with `BigInt`. If the call
  fails, Chainlink's ETH/USD feed (`latestRoundData()`) takes over.

Calls are batched (one round trip for a block and its price, or for a whole epoch on
load), time out after a few seconds, and move to the next endpoint on failure.

## Timing and synchronization

Positions come from the beacon chain genesis (2020-12-01 12:00:23 UTC), so epoch
numbers match [beaconcha.in](https://beaconcha.in):

```javascript
const slot  = (timestamp - 1606824023) / 12;   // exact for every block
const epoch = Math.floor(slot / 32);
const index = slot % 32;                       // position in the epoch
```

Polling follows the clock: a cheap `eth_blockNumber` shortly after each slot starts,
then a retry every two seconds until the block lands. Every block between the last
one seen and the head is fetched, so none is ever skipped; two consecutive blocks more
than one slot apart reveal the missed slots between them. Hidden tabs and sleeping
laptops catch up on return (beyond 64 missing blocks, the epoch is rebuilt).

## Generation engine

`epochIdentity(epoch)` seeds a mulberry32 PRNG with a hash of the epoch number and
picks:

- **1 of 10 archetypes**: `orbite`, `respiration`, `étoile filante`, `vortex`,
  `nœud`, `cristal`, `tapis`, `galaxie`, `fleur`, `tempête`.
- **A base shape**: circle, star (3 to 8 branches), spiral, lemniscate, polygon,
  flower, Lissajous knot or two-armed galaxy.
- **Its deformations**: `breathe` (a bulge travelling around the shape), `twist`
  (differential rotation, the core turning faster than the rim), `ripple` (a radial
  wave along the line), `melt` (contraction) and `flow` (curl noise: swirls without
  clumps).
- **A trajectory** for the shape's anchor: still, orbit, Lissajous wander, or a
  shooting star's line across the frame.

`EpochArt.push(record)` evolves the shape 2 to 4 steps per slot, scaled by the
block's activity, then applies its breath and moves it along the trajectory. All of
it happens in a logical frame, the square `[-1, 1]²`; the drawing is shrunk toward the
center only if it would leave the frame.

The price mapping is **progressive**: each stroke's tone is computed against the
lowest and highest prices seen so far in the epoch, so even small real moves span the
whole palette. Moves under 0.05% of the price are treated as jitter. The palette is
interpolated in OKLCH, from blue through violet and rose to amber.

## Rendering

- Each stroke is a quadratic curve through the midpoints of its points: smooth where
  the shape is smooth, crisp at corners. A soft halo sits under a sharp core.
- Strokes are blended with `screen`: crossings glow like a long exposure, but dense
  bundles keep their color instead of burning to white.
- The `Tracer` draws the stroke in progress each frame, with a glowing pen nib that
  flares when its block arrives. Finished strokes are baked once into an offscreen
  canvas.
- Busy blocks throw sparks from the pen (disabled with `prefers-reduced-motion`).
- Resizing never distorts the artwork: it lives in frame units and is simply redrawn.

## Interface

- Live stats: epoch (linked to beaconcha.in), archetype, block (linked to Etherscan),
  ETH price and its change over the epoch, transactions, breath.
- A timeline of the 32 slots: color is the price, height the activity, hollow marks
  are missed slots.
- The interface fades out after a few seconds without movement, for ambient display.
  Keyboard: `F` fullscreen (keeps the screen awake), `H` hide the interface, `S` save
  a PNG, `G` gallery, `?` about.

## Gallery

When an epoch ends, its raw records (`{slot, block, tx, gas, price, seed}`, or
`{slot, missed: true}`) are archived to `localStorage` (last 120 epochs, about
0.5 MB). The gallery redraws them through the same engine, so no images are stored.
Thumbnails render lazily as they scroll into view. Clicking one opens it large, with
its figures, a link to beaconcha.in, a **replay** of the drawing stroke by stroke, and
a PNG download. Archives from the first version of the site are migrated and kept.

## Development

ES modules do not load from `file://`, so serve the folder:

```sh
npm start          # python3 -m http.server 8000, then open http://localhost:8000
npm test           # node --test: chain math, price decoding, RPC fallbacks, engine, archive
```

No dependency to install. The tests use a real mainnet epoch as a fixture
(`tests/fixtures/epoch.json`).

## File structure

```
index.html          → live canvas, HUD, about panel
gallery.html        → archived epochs, lightbox
assets/style.css    → styles
assets/favicon.svg  → icon
assets/og.jpg       → link preview (epoch 497349, drawn from its real data)
assets/js/chain.js  → beacon clock, RPC client, blocks and on-chain price
assets/js/engine.js → deterministic generation engine and palette
assets/js/render.js → strokes, pen, tracer, PNG export
assets/js/archive.js→ localStorage archive and migration
assets/js/format.js → French formatting helpers
assets/js/live.js   → live page controller
assets/js/gallery.js→ gallery controller
tests/              → node:test suites and fixture
```

## Deployment

Static site. The GitHub Actions workflow (`.github/workflows/pages.yml`) runs the
tests, then deploys the public files (`index.html`, `gallery.html`, `assets/`) of
`main` to GitHub Pages.

## Credits

The general concept (generative shapes evolving over iterations) is inspired by
[UJI](https://github.com/doersino/uji) by [doersino](https://noahdoersing.com/)
(Noah Doersing). The engine here is an original implementation with its own shapes
and deformations.
