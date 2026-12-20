import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ARCHETYPES,
  EpochArt,
  buildArt,
  epochIdentity,
  epochStats,
  agitation,
  breathOf,
  priceTone,
  toneRGB,
  slotRecord,
  missedRecord,
} from "../assets/js/engine.js";

// A real epoch, read from mainnet: 32 blocks, each priced from Uniswap.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/epoch.json", import.meta.url), "utf8"));
const { epoch, slots } = fixture;

const sameLayers = (a, b) =>
  a.length === b.length &&
  a.every((layer, i) => layer.tone === b[i].tone && layer.width === b[i].width && Buffer.from(layer.points.buffer).equals(Buffer.from(b[i].points.buffer)));

test("the same data always draws the same artwork", () => {
  assert.ok(sameLayers(buildArt(epoch, slots).layers, buildArt(epoch, structuredClone(slots)).layers));
});

test("growing an epoch slot by slot equals rebuilding it at once", () => {
  const live = new EpochArt(epoch);
  for (const record of slots) live.push(record);
  assert.ok(sameLayers(live.layers, buildArt(epoch, slots).layers));
  assert.equal(live.complete, true);
});

test("a stroke never depends on the future: the artwork is canonical", () => {
  const early = buildArt(epoch, slots.slice(0, 12)).layers;
  const full = buildArt(epoch, slots).layers;
  assert.ok(sameLayers(early, full.slice(0, 12)));
});

test("every epoch stays inside the frame, with finite points", () => {
  for (let e = epoch - 150; e < epoch + 150; e++) {
    for (const layer of buildArt(e, slots).layers) {
      for (const v of layer.points) {
        assert.ok(Number.isFinite(v), `epoch ${e}: NaN point`);
        assert.ok(Math.abs(v) <= 0.9401, `epoch ${e}: point ${v} outside the frame`);
      }
    }
  }
});

test("all ten archetypes appear, with stable identities", () => {
  const names = new Set();
  for (let e = 0; e < 400; e++) names.add(epochIdentity(e).name);
  assert.equal(names.size, ARCHETYPES.length);
  const a = epochIdentity(epoch);
  const b = epochIdentity(epoch);
  assert.equal(a.name, b.name);
  assert.deepEqual(a.params, b.params);
  assert.equal(a.size, b.size);
});

test("a missed slot leaves a ghost stroke and the clock keeps turning", () => {
  const holed = slots.map((s) => (s.slot === 9 ? missedRecord(9) : s));
  const art = buildArt(epoch, holed);
  assert.equal(art.layers.length, 32);
  assert.equal(art.layers[9].missed, true);
  assert.equal(art.layers[10].missed, false);
  // what follows differs from the epoch where slot 9 had its block
  const full = buildArt(epoch, slots);
  assert.ok(!sameLayers(art.layers.slice(10), full.layers.slice(10)));
  assert.ok(sameLayers(art.layers.slice(0, 9), full.layers.slice(0, 9)));
});

test("slots must come in order; buildArt skips the bad ones", () => {
  const art = new EpochArt(epoch);
  art.push(slots[3]);
  assert.throws(() => art.push(slots[2]), RangeError);
  assert.throws(() => art.push({ slot: 32 }), RangeError);
  const rebuilt = buildArt(epoch, [slots[0], { slot: "x" }, slots[0], slots[1]]);
  assert.deepEqual(rebuilt.layers.map((l) => l.slot), [0, 1]);
});

test("skipped slots still pass time, quietly", () => {
  // slots 0..4 unknown: the shape evolves through them without their blocks
  const late = buildArt(epoch, slots.slice(5));
  const onTime = buildArt(epoch, slots);
  assert.equal(late.layers[0].slot, 5);
  assert.equal(late.layers.length, 27);
  const a = Buffer.from(late.layers[0].points.buffer);
  const b = Buffer.from(onTime.layers[5].points.buffer);
  assert.equal(a.length, b.length);
  assert.ok(!a.equals(b), "the blocks of slots 0..4 shaped the on-time drawing");
});

test("signals map to sensible ranges", () => {
  assert.equal(agitation(0), 0);
  assert.equal(agitation(250), 0.5);
  assert.ok(agitation(100) < agitation(250) && agitation(250) < agitation(600));
  assert.ok(agitation(5000) < 1);
  assert.equal(breathOf(0.5), 0);
  assert.equal(breathOf(1), 1);
  assert.equal(breathOf(0), -1);
  assert.equal(breathOf(null), 0);
});

test("price tone: neutral at first, full range for real moves, calm for jitter", () => {
  assert.equal(priceTone(1500, 1500, 1500), 0.5);
  assert.equal(priceTone(1510, 1490, 1510), 1);
  assert.equal(priceTone(1490, 1490, 1510), 0);
  const jitter = priceTone(1500.05, 1500, 1500.05); // 0.003%: below the floor
  assert.ok(jitter > 0.5 && jitter < 0.6);
});

test("the palette runs from cool blue to warm amber", () => {
  const [r0, , b0] = toneRGB(0);
  const [r1, g1, b1] = toneRGB(1);
  assert.ok(b0 > r0, "low prices are blue");
  assert.ok(r1 > g1 && g1 > b1, "high prices are amber");
  for (let t = 0; t <= 1; t += 0.05) for (const c of toneRGB(t)) assert.ok(c >= 0 && c <= 255);
});

test("tones follow the epoch's price range as it unfolds", () => {
  const tones = buildArt(epoch, slots).layers.map((l) => l.tone);
  assert.equal(tones[0], 0.5);
  assert.equal(Math.min(...tones), 0);
  assert.equal(Math.max(...tones), 1);
});

test("slot records keep what the engine needs from a block", () => {
  const record = slotRecord({
    number: 26674586,
    hash: "0x04a3e5c8" + "f".repeat(56),
    timestamp: 1797805775,
    slot: 15915146,
    txCount: 320,
    gasUsed: 57641227,
    gasLimit: 60000000,
    price: 1532.559391,
  });
  assert.deepEqual(record, { slot: 10, block: 26674586, tx: 320, gas: 0.9607, price: 1532.56, seed: 0x04a3e5c8 });
});

test("epoch stats summarize the records", () => {
  const stats = epochStats([...slots.slice(0, 3), missedRecord(3)]);
  assert.equal(stats.blocks, 3);
  assert.equal(stats.missed, 1);
  assert.equal(stats.open, slots[0].price);
  assert.equal(stats.close, slots[2].price);
  assert.ok(Math.abs(stats.change - (slots[2].price - slots[0].price) / slots[0].price) < 1e-12);
});
