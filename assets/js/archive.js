/* archive.js: the gallery's memory. Finished epochs are kept in
   localStorage as raw slot data, never as images: the deterministic engine
   redraws them on demand, at any size. */

import { SLOTS_PER_EPOCH, epochOf, slotOf } from "./chain.js";

export const STORAGE_KEY = "bb.epochs";
const CAPACITY = 120; // about 12.8 hours of epochs, roughly 0.5 MB

/**
 * @typedef {object} EpochRecord
 * @property {2} v
 * @property {number} epoch
 * @property {import("./engine.js").SlotRecord[]} slots
 * @property {boolean} [legacy] migrated from the first version of the site
 * @property {number} [endedAt] legacy records only: when they were archived
 */

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null; // storage blocked by the browser
  }
}

const validSlot = (s) => s && Number.isInteger(s.slot) && s.slot >= 0 && s.slot < SLOTS_PER_EPOCH;

/** Bring any stored record to the current format, or null if unusable. */
export function normalize(item) {
  if (!item || !Array.isArray(item.slots) || item.slots.length === 0) return null;

  if (item.v === 2 && Number.isInteger(item.epoch)) {
    const seen = new Set();
    const slots = item.slots
      .filter(validSlot)
      .sort((a, b) => a.slot - b.slot)
      .filter((s) => !seen.has(s.slot) && seen.add(s.slot));
    return slots.length ? { ...item, slots } : null;
  }

  // Version 1 stored the slots in the order they were seen ({ts, price, tx}),
  // with epochs that were not aligned on the beacon chain. Keep the data,
  // file it under the real epoch of its first block.
  const first = item.slots.find((s) => s && Number.isFinite(s.ts));
  if (!first) return null;
  return {
    v: 2,
    legacy: true,
    epoch: epochOf(slotOf(first.ts)),
    endedAt: Number.isFinite(item.endedAt) ? item.endedAt : null,
    slots: item.slots.slice(0, SLOTS_PER_EPOCH).map((s, i) => ({
      slot: i,
      tx: Number.isFinite(s.tx) ? s.tx : 0,
      gas: null,
      price: s.price > 0 ? s.price : null,
      seed: 0,
    })),
  };
}

/** Every archived epoch, oldest first. A duplicate keeps its fullest copy. */
export function loadArchive(storage = defaultStorage()) {
  if (!storage) return [];
  let raw;
  try {
    raw = JSON.parse(storage.getItem(STORAGE_KEY) || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const byEpoch = new Map();
  for (const item of raw) {
    const record = normalize(item);
    if (!record) continue;
    const known = byEpoch.get(record.epoch);
    if (!known || record.slots.length > known.slots.length) byEpoch.set(record.epoch, record);
  }
  return [...byEpoch.values()].sort((a, b) => a.epoch - b.epoch);
}

/** Store a record. Another tab may have archived the same epoch: the copy
    with the most slots wins. When storage is full, the oldest epochs go.
    @returns {boolean} whether the archive changed */
export function saveRecord(record, storage = defaultStorage()) {
  if (!storage || !record || record.slots.length === 0) return false;
  const all = loadArchive(storage);
  const known = all.find((r) => r.epoch === record.epoch);
  if (known && known.slots.length >= record.slots.length) return false;
  const next = all
    .filter((r) => r.epoch !== record.epoch)
    .concat(record)
    .sort((a, b) => a.epoch - b.epoch)
    .slice(-CAPACITY);
  for (let keep = next.length; keep > 0; keep = Math.floor(keep * 0.75)) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(next.slice(-keep)));
      return true;
    } catch (err) {
      console.warn("archive: storage full, dropping old epochs", err.message);
    }
  }
  return false;
}

/** Archive an EpochArt (its records are exactly what the engine consumed). */
export function saveEpoch(art, storage = defaultStorage()) {
  return saveRecord({ v: 2, epoch: art.epoch, slots: art.records.slice() }, storage);
}
