import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  GENESIS_TIME,
  slotOf,
  epochOf,
  indexInEpoch,
  slotTime,
  clock,
  priceFromSlot0,
  priceFromChainlink,
  rpcBatch,
  fetchBlocks,
} from "../assets/js/chain.js";

// Real return data, read on mainnet on 2026-12-20 (block 26674585).
const SLOT0 =
  "0x00000000000000000000000000000000000063c824b40e479512fca736509b11" +
  "00000000000000000000000000000000000000000000000000000000000318dd" +
  "0000000000000000000000000000000000000000000000000000000000000279" +
  "00000000000000000000000000000000000000000000000000000000000002d3" +
  "00000000000000000000000000000000000000000000000000000000000002d3" +
  "0000000000000000000000000000000000000000000000000000000000000044" +
  "0000000000000000000000000000000000000000000000000000000000000001";
const ROUND_DATA =
  "0x00000000000000000000000000000000000000000000000700000000000093d8" +
  "00000000000000000000000000000000000000000000000000000023b4de4c1b" +
  "000000000000000000000000000000000000000000000000000000006b284ab1" +
  "000000000000000000000000000000000000000000000000000000006b284aff" +
  "00000000000000000000000000000000000000000000000700000000000093d8";

test("block timestamps land on beacon chain slots and epochs", () => {
  assert.equal(slotOf(GENESIS_TIME), 0);
  // the Merge: block 15537394, slot 4700013, epoch 146875
  assert.equal(slotOf(1663224179), 4700013);
  assert.equal(epochOf(4700013), 146875);
  // block 26674586, observed live
  assert.equal(slotOf(1797805775), 15915146);
  assert.equal(epochOf(15915146), 497348);
  assert.equal(indexInEpoch(15915146), 10);
  assert.equal(slotTime(15915146), 1797805775);
});

test("the wall clock agrees with slot arithmetic", () => {
  const ms = slotTime(15915146) * 1000 + 5000; // five seconds into a slot
  const c = clock(ms);
  assert.equal(c.slot, 15915146);
  assert.equal(c.epoch, 497348);
  assert.equal(c.index, 10);
  assert.equal(c.msToNextSlot, 7000);
});

test("ETH price decodes from the Uniswap v3 pool and from Chainlink", () => {
  assert.equal(priceFromSlot0(SLOT0), 1532.559391);
  assert.equal(priceFromChainlink(ROUND_DATA), 1533.58322715);
  assert.equal(priceFromSlot0("0x"), null);
  assert.equal(priceFromSlot0("0x" + "0".repeat(64)), null);
  assert.equal(priceFromChainlink(undefined), null);
});

// ---------------------------------------------------------- mocked network

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Route fetch calls to a handler(url, body) returning a JSON value, or throw. */
function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const reply = await handler(url, body);
    return { ok: true, status: 200, json: async () => reply };
  };
  return calls;
}

const answer = (body, fn) => body.map((req) => ({ jsonrpc: "2.0", id: req.id, ...fn(req) }));

test("rpcBatch falls back to the next endpoint when one is down", async () => {
  const calls = mockFetch((url, body) => {
    if (url.includes("publicnode")) throw new TypeError("network down");
    return answer(body, (req) => ({ result: `${req.method}#${req.id}` }));
  });
  const out = await rpcBatch([
    ["eth_blockNumber", []],
    ["eth_chainId", []],
  ]);
  assert.deepEqual(out, ["eth_blockNumber#0", "eth_chainId#1"]);
  assert.ok(calls.some((c) => c.url.includes("publicnode")));
  assert.ok(calls.some((c) => !c.url.includes("publicnode")));
});

test("rpcBatch retries only the calls that failed, in small batches where required", async () => {
  const seen = [];
  mockFetch((url, body) => {
    seen.push({ url, size: body.length });
    if (url.includes("drpc")) return answer(body, () => ({ result: "from drpc" }));
    // the first two endpoints fail every odd call
    return answer(body, (req) => (req.id % 2 ? { error: { code: -32000, message: "header not found" } } : { result: "ok" }));
  });
  const out = await rpcBatch(Array.from({ length: 8 }, () => ["eth_call", []]));
  assert.deepEqual(out, ["ok", "from drpc", "ok", "from drpc", "ok", "from drpc", "ok", "from drpc"]);
  const drpc = seen.filter((s) => s.url.includes("drpc"));
  assert.ok(drpc.length >= 2 && drpc.every((s) => s.size <= 3), "drpc gets batches of 3 at most");
});

test("fetchBlocks parses blocks, prices them, and falls back to Chainlink", async () => {
  mockFetch((url, body) =>
    answer(body, (req) => {
      if (req.method === "eth_getBlockByNumber") {
        const n = Number.parseInt(req.params[0], 16);
        return {
          result: {
            number: req.params[0],
            hash: "0x" + n.toString(16).padStart(64, "a"),
            timestamp: "0x" + (1797805775 + (n - 100) * 12).toString(16),
            transactions: Array.from({ length: n - 90 }, (_, i) => "0x" + i),
            gasUsed: "0x" + (30e6).toString(16),
            gasLimit: "0x" + (60e6).toString(16),
          },
        };
      }
      const pool = req.params[0].data === "0x3850c7bd";
      if (pool && req.params[1] === "0x65") return { error: { code: 3, message: "execution reverted" } };
      return { result: pool ? SLOT0 : ROUND_DATA };
    })
  );
  const [a, b] = await fetchBlocks([100, 101]);
  assert.equal(a.number, 100);
  assert.equal(a.slot, 15915146);
  assert.equal(a.txCount, 10);
  assert.equal(a.gasUsed / a.gasLimit, 0.5);
  assert.equal(a.price, 1532.559391); // from the pool
  assert.equal(b.price, 1533.58322715); // the pool failed: Chainlink
});

test("fetchBlocks refuses to return a hole in the chain", async () => {
  mockFetch((url, body) => answer(body, (req) => ({ result: req.method === "eth_call" ? SLOT0 : null })));
  await assert.rejects(fetchBlocks([7]), /block 7 unavailable/);
});
