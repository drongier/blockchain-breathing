/* format.js: small presentation helpers shared by the pages (French locale). */

import { toneRGB } from "./engine.js";

const usd = new Intl.NumberFormat("fr-FR", {
  style: "currency",
  currency: "USD",
  currencyDisplay: "narrowSymbol",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const percent = new Intl.NumberFormat("fr-FR", {
  style: "percent",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  signDisplay: "exceptZero",
});
const integer = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 });

export const DOT = "·";

export const formatUsd = (v) => (v == null ? DOT : usd.format(v));
export const formatChange = (v) => (v == null ? "" : percent.format(v));
export const formatInt = (v) => (v == null ? DOT : integer.format(v));
export const formatPercent = (v) => (v == null ? DOT : `${Math.round(v * 100)}\u00a0%`);

export function formatDate(ms, { year = false } = {}) {
  return new Date(ms).toLocaleString("fr-FR", {
    day: "numeric",
    month: "short",
    year: year ? "numeric" : undefined,
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A missed slot count, spelled out. */
export function formatMissed(n) {
  if (!n) return "aucun slot manqué";
  return n === 1 ? "1 slot manqué" : `${n} slots manqués`;
}

/** CSS color of a price tone, as the engine paints it. */
export function toneCss(tone, ghost = false) {
  const [r, g, b] = toneRGB(tone, ghost);
  return `rgb(${r} ${g} ${b})`;
}

export const beaconchainEpochUrl = (epoch) => `https://beaconcha.in/epoch/${epoch}`;
export const etherscanBlockUrl = (block) => `https://etherscan.io/block/${block}`;
