import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadArchive, saveRecord, saveEpoch, normalize, STORAGE_KEY } from "../assets/js/archive.js";
import { buildArt } from "../assets/js/engine.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/epoch.json", import.meta.url), "utf8"));

/** localStorage stand-in; `quota` caps the stored string length. */
function memoryStorage(quota = Infinity) {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => {
      if (v.length > quota) {
        const err = new Error("quota exceeded");
        err.name = "QuotaExceededError";
        throw err;
      }
      data.set(k, String(v));
    },
  };
}

const record = (epoch, n = 32) => ({ v: 2, epoch, slots: fixture.slots.slice(0, n) });

test("records round-trip, oldest first", () => {
  const storage = memoryStorage();
  assert.equal(saveRecord(record(12), storage), true);
  assert.equal(saveRecord(record(10), storage), true);
  assert.deepEqual(loadArchive(storage).map((r) => r.epoch), [10, 12]);
});

test("an archived EpochArt replays to the same drawing", () => {
  const storage = memoryStorage();
  const art = buildArt(fixture.epoch, fixture.slots);
  saveEpoch(art, storage);
  const [stored] = loadArchive(storage);
  const replayed = buildArt(stored.epoch, stored.slots);
  assert.deepEqual(
    replayed.layers.map((l) => Array.from(l.points)),
    art.layers.map((l) => Array.from(l.points))
  );
});

test("two tabs archiving the same epoch keep the fuller copy", () => {
  const storage = memoryStorage();
  saveRecord(record(5, 20), storage);
  assert.equal(saveRecord(record(5, 32), storage), true);
  assert.equal(saveRecord(record(5, 10), storage), false);
  const [only] = loadArchive(storage);
  assert.equal(only.slots.length, 32);
});

test("a full storage drops the oldest epochs instead of failing", () => {
  const one = JSON.stringify([record(1)]).length;
  const storage = memoryStorage(one * 3.5);
  for (let e = 1; e <= 6; e++) saveRecord(record(e), storage);
  const kept = loadArchive(storage).map((r) => r.epoch);
  assert.ok(kept.length >= 2 && kept.length <= 3, `kept ${kept}`);
  assert.equal(kept[kept.length - 1], 6, "the newest epoch survives");
});

test("first-version archives are migrated, not lost", () => {
  const storage = memoryStorage();
  const v1 = {
    id: 4681785,
    endedAt: 1797805900000,
    priceStart: 1500,
    priceEnd: 1501,
    slots: [
      { ts: 1797805775, price: 1500, tx: 210, epochId: 4681785 },
      { ts: 1797805787, price: 0, tx: 190, epochId: 4681785 },
    ],
  };
  storage.setItem(STORAGE_KEY, JSON.stringify([v1]));
  const [migrated] = loadArchive(storage);
  assert.equal(migrated.legacy, true);
  assert.equal(migrated.epoch, 497348); // the real beacon epoch of its first block
  assert.deepEqual(migrated.slots.map((s) => [s.slot, s.tx, s.price]), [
    [0, 210, 1500],
    [1, 190, null], // a failed price fetch was stored as 0
  ]);
});

test("garbage in storage never breaks the gallery", () => {
  const storage = memoryStorage();
  storage.setItem(STORAGE_KEY, "{not json");
  assert.deepEqual(loadArchive(storage), []);
  storage.setItem(STORAGE_KEY, JSON.stringify([null, { v: 2, epoch: 3, slots: [{ slot: 99 }] }, record(4)]));
  assert.deepEqual(loadArchive(storage).map((r) => r.epoch), [4]);
  assert.equal(normalize({ v: 2, epoch: 1, slots: [] }), null);
  assert.deepEqual(loadArchive(null), []);
});
