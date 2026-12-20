/* chain.js: Ethereum's clock, and everything that talks to the network.

   The beacon chain ticks in 12-second slots, grouped into 32-slot epochs,
   counted from its genesis. Every execution block carries the timestamp of the
   slot that produced it, so its position on that clock is exact: no guessing.

   All data comes from a public JSON-RPC node, nothing else: the blocks
   themselves, and the ETH price, read from the state of the Uniswap v3
   USDC/WETH pool at that very block (Chainlink's ETH/USD feed as fallback). */

export const GENESIS_TIME = 1606824023; // beacon chain genesis, 2020-12-01 12:00:23 UTC
export const SLOT_SECONDS = 12;
export const SLOTS_PER_EPOCH = 32;
export const EPOCH_SECONDS = SLOT_SECONDS * SLOTS_PER_EPOCH; // 384 s

// ---------------------------------------------------------------- clock ---

/** Beacon slot of a block timestamp (seconds). */
export const slotOf = (timestamp) => Math.floor((timestamp - GENESIS_TIME) / SLOT_SECONDS);
/** Epoch containing a slot. */
export const epochOf = (slot) => Math.floor(slot / SLOTS_PER_EPOCH);
/** Position of a slot inside its epoch, 0..31. */
export const indexInEpoch = (slot) => slot - epochOf(slot) * SLOTS_PER_EPOCH;
/** Start time of a slot, in seconds. */
export const slotTime = (slot) => GENESIS_TIME + slot * SLOT_SECONDS;
/** Start time of an epoch, in milliseconds (handy for dates). */
export const epochStartMs = (epoch) => slotTime(epoch * SLOTS_PER_EPOCH) * 1000;

/** Where the wall clock stands on the beacon chain right now. */
export function clock(nowMs = Date.now()) {
  const elapsed = nowMs - GENESIS_TIME * 1000;
  const slot = Math.floor(elapsed / (SLOT_SECONDS * 1000));
  return {
    slot,
    epoch: epochOf(slot),
    index: indexInEpoch(slot),
    msToNextSlot: (slot + 1) * SLOT_SECONDS * 1000 - elapsed,
  };
}

// ---------------------------------------------------------------- price ---

// Uniswap v3 USDC/WETH, 0.05% fee tier: the deepest on-chain ETH market.
const UNISWAP_USDC_WETH = "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640";
const SLOT0 = "0x3850c7bd"; // slot0()
// Chainlink ETH/USD price feed (8 decimals), coarser but always there.
const CHAINLINK_ETH_USD = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";
const LATEST_ROUND_DATA = "0xfeaf968c"; // latestRoundData()

const plausible = (usd) => (Number.isFinite(usd) && usd > 1 && usd < 1e7 ? usd : null);

/** ETH price in USD from the pool's slot0() return data.
    Its first word is sqrtPriceX96 = sqrt(WETH-wei per USDC-unit) * 2^96, and
    USDC (6 decimals) is token0, WETH (18 decimals) token1, so
    USD per ETH = 2^192 / sqrtPriceX96^2 * 10^(18 - 6). */
export function priceFromSlot0(hex) {
  if (typeof hex !== "string" || hex.length < 66) return null;
  const sqrtPrice = BigInt("0x" + hex.slice(2, 66));
  if (sqrtPrice === 0n) return null;
  const micros = ((1n << 192n) * 10n ** 18n) / (sqrtPrice * sqrtPrice); // 10^12 * 10^6 for 6 decimals
  return plausible(Number(micros) / 1e6);
}

/** ETH price in USD from latestRoundData(): the answer is the second word. */
export function priceFromChainlink(hex) {
  if (typeof hex !== "string" || hex.length < 130) return null;
  return plausible(Number(BigInt("0x" + hex.slice(66, 130))) / 1e8);
}

// ------------------------------------------------------------------ rpc ---

// Public endpoints that allow cross-origin requests. drpc's free plan caps
// batches at 3 calls, so it comes last and gets small batches.
const ENDPOINTS = [
  { url: "https://ethereum-rpc.publicnode.com", maxBatch: 40 },
  { url: "https://1rpc.io/eth", maxBatch: 40 },
  { url: "https://eth.drpc.org", maxBatch: 3 },
];

let preferred = 0; // index of the endpoint to try first, moves on failure

export class RpcError extends Error {
  constructor(error) {
    super((error && error.message) || "RPC error");
    this.code = error && error.code;
  }
}

const usable = (value) => value !== undefined && value !== null && !(value instanceof Error);
const hex = (n) => "0x" + n.toString(16);

async function post(url, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Run fn over items with at most `limit` promises in flight. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Send JSON-RPC calls as batches. Calls that fail (or come back empty) are
 * retried on the next endpoint. Returns one entry per call: its result, or
 * null / an Error when every endpoint failed for it.
 * @param {Array<[string, unknown[]]>} calls [method, params] pairs
 */
export async function rpcBatch(calls) {
  const results = new Array(calls.length).fill(null);
  let pending = calls.map((_, i) => i);
  for (let attempt = 0; attempt < ENDPOINTS.length && pending.length > 0; attempt++) {
    const index = (preferred + attempt) % ENDPOINTS.length;
    const { url, maxBatch } = ENDPOINTS[index];
    const groups = [];
    for (let i = 0; i < pending.length; i += maxBatch) groups.push(pending.slice(i, i + maxBatch));
    let failure = null;
    // each group stands alone: one failed request must not discard the others
    await mapLimit(groups, 4, async (ids) => {
      try {
        const body = ids.map((id) => ({ jsonrpc: "2.0", id, method: calls[id][0], params: calls[id][1] }));
        const reply = await post(url, body, 6000 + ids.length * 150);
        if (!Array.isArray(reply)) throw new RpcError(reply && reply.error);
        for (const item of reply) {
          if (!Number.isInteger(item.id) || item.id < 0 || item.id >= calls.length) continue;
          results[item.id] = item.error ? new RpcError(item.error) : item.result;
        }
      } catch (err) {
        failure = err;
      }
    });
    if (failure) {
      console.warn("RPC endpoint failed:", url, failure.message);
      if (index === preferred) preferred = (preferred + 1) % ENDPOINTS.length;
    }
    pending = pending.filter((id) => !usable(results[id]));
  }
  return results;
}

/** A single JSON-RPC call; throws if every endpoint failed. */
export async function rpc(method, params = []) {
  const [result] = await rpcBatch([[method, params]]);
  if (!usable(result)) throw result instanceof Error ? result : new Error(`${method}: no answer`);
  return result;
}

// --------------------------------------------------------------- blocks ---

/**
 * @typedef {object} Block
 * @property {number} number
 * @property {string} hash
 * @property {number} timestamp seconds
 * @property {number} slot      absolute beacon slot
 * @property {number} txCount
 * @property {number} gasUsed
 * @property {number} gasLimit
 * @property {number|null} price ETH/USD at this block
 */

function parseBlock(raw) {
  const timestamp = Number.parseInt(raw.timestamp, 16);
  return {
    number: Number.parseInt(raw.number, 16),
    hash: raw.hash,
    timestamp,
    slot: slotOf(timestamp),
    txCount: Array.isArray(raw.transactions) ? raw.transactions.length : 0,
    gasUsed: Number.parseInt(raw.gasUsed, 16),
    gasLimit: Number.parseInt(raw.gasLimit, 16),
    price: null,
  };
}

/** Number of the latest block. */
export async function fetchHeadNumber() {
  return Number.parseInt(await rpc("eth_blockNumber"), 16);
}

/**
 * Fetch blocks by number, each with the ETH price at that block, in one
 * batched round trip. The `false` flag keeps transaction hashes only: about
 * 25 KB a block instead of megabytes, and the count is the same.
 * Throws if a block is unavailable, so callers never see a hole in the chain.
 * @param {number[]} numbers
 * @returns {Promise<Block[]>}
 */
export async function fetchBlocks(numbers) {
  if (numbers.length === 0) return [];
  const calls = [];
  for (const n of numbers) {
    calls.push(["eth_getBlockByNumber", [hex(n), false]]);
    calls.push(["eth_call", [{ to: UNISWAP_USDC_WETH, data: SLOT0 }, hex(n)]]);
  }
  const out = await rpcBatch(calls);
  const blocks = numbers.map((n, i) => {
    const raw = out[2 * i];
    if (!usable(raw)) throw new Error(`block ${n} unavailable`);
    const block = parseBlock(raw);
    if (usable(out[2 * i + 1])) block.price = priceFromSlot0(out[2 * i + 1]);
    return block;
  });

  const unpriced = blocks.filter((b) => b.price === null);
  if (unpriced.length > 0) {
    const feed = await rpcBatch(
      unpriced.map((b) => ["eth_call", [{ to: CHAINLINK_ETH_USD, data: LATEST_ROUND_DATA }, hex(b.number)]])
    );
    unpriced.forEach((b, i) => {
      if (usable(feed[i])) b.price = priceFromChainlink(feed[i]);
    });
  }
  return blocks;
}
