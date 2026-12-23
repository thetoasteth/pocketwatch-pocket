// Read-only Execution Layer JSON-RPC for withdrawal observations and proposal income.
//
// Safety: only the read-only methods below can ever be sent, requests are time- and
// size-bounded, and the URL is validated so the authenticated Engine API (8551) is refused.

const ALLOWED_METHODS = new Set([
  "eth_chainId",
  "eth_getBlockByNumber",
  "eth_getBlockReceipts",
  "eth_getTransactionReceipt",
]);

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_RECEIPT_FALLBACK_TXS = 400;

export function isAllowedExecutionMethod(method) {
  return ALLOWED_METHODS.has(method);
}

function toHexQuantity(n) {
  return `0x${BigInt(n).toString(16)}`;
}

function quantity(raw) {
  if (typeof raw !== "string" || !/^0x(0|[1-9a-f][0-9a-f]*)$/i.test(raw) ||
      !Number.isSafeInteger(Number(raw))) throw new Error("Invalid execution quantity");
  return Number(raw);
}

function decodeWithdrawals(rows, limit) {
  if (!Array.isArray(rows) || rows.length > limit) throw new Error("Invalid withdrawal list");
  let previous = null;
  return rows.map((row) => {
    const index = quantity(row.index);
    const amount = quantity(row.amount);
    if (!amount || !/^0x[0-9a-f]{40}$/i.test(row.address) ||
        (previous !== null && index !== previous + 1)) throw new Error("Invalid withdrawal");
    previous = index;
    return { index, validator_index: String(quantity(row.validatorIndex)), amount, address: row.address };
  });
}

function big(value) {
  try {
    return value === null || value === undefined ? 0n : BigInt(value);
  } catch {
    return 0n;
  }
}

export function weiToGwei(wei) {
  // Keep sub-gwei precision out; rewards are displayed to 4–5 ETH decimals.
  return Number(big(wei) / 1_000_000_000n);
}

/** Decode block extraData into a printable builder label (e.g. "beaverbuild.org"). */
export function decodeExtraData(hex) {
  const s = String(hex || "").replace(/^0x/i, "");
  if (!s || s.length % 2 !== 0) return "";
  let out = "";
  for (let i = 0; i < s.length; i += 2) {
    const code = Number.parseInt(s.slice(i, i + 2), 16);
    if (!Number.isFinite(code)) return "";
    if (code === 0) continue;
    if (code < 0x20 || code > 0x7e) return "";
    out += String.fromCharCode(code);
  }
  return out.trim().slice(0, 32);
}

/**
 * Work out what the proposer earned on the execution layer for a block.
 * - MEV-Boost blocks: the builder (block fee recipient) pays the proposer in the block's final
 *   transaction, so the reward is that transaction's value.
 * - Locally built blocks: the proposer is the fee recipient and earns the priority fees.
 */
export function computeExecutionReward(block, receipts = []) {
  const miner = String(block?.miner || "").toLowerCase();
  const txs = Array.isArray(block?.transactions) ? block.transactions : [];
  const baseFee = big(block?.baseFeePerGas);
  const builder = decodeExtraData(block?.extraData);

  const last = txs[txs.length - 1];
  const lastFrom = String(last?.from || "").toLowerCase();
  const lastTo = String(last?.to || "").toLowerCase();
  if (last && typeof last === "object" && miner && lastFrom === miner && lastTo && lastTo !== miner) {
    return {
      elRewardGwei: weiToGwei(last.value),
      elKind: "mev-boost",
      builder,
      paidTo: lastTo,
    };
  }

  let priorityWei = 0n;
  for (const r of receipts) {
    const gasUsed = big(r?.gasUsed);
    const price = big(r?.effectiveGasPrice);
    if (price > baseFee) priorityWei += gasUsed * (price - baseFee);
  }
  return {
    elRewardGwei: weiToGwei(priorityWei),
    elKind: "local",
    builder,
    paidTo: miner,
  };
}

export function createExecutionClient({ getUrl, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let requestId = 0;

  function isConfigured() {
    return Boolean(getUrl?.());
  }

  async function call(method, params = [], deadline = Infinity) {
    if (!isAllowedExecutionMethod(method)) {
      throw new Error(`Execution RPC method not allowed: ${method}`);
    }
    const url = getUrl?.();
    if (!url) throw new Error("Execution RPC URL is not configured");
    const remaining = Math.min(timeoutMs, deadline - Date.now());
    if (remaining <= 0) throw new Error("Execution RPC request timed out");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
        signal: controller.signal,
        redirect: "error",
      });
      if (!res.ok) {
        const err = new Error(`Execution RPC HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
        throw new Error("Execution RPC response exceeded 16 MiB limit");
      }
      const payload = JSON.parse(text);
      if (payload?.error) {
        const err = new Error(payload.error.message || "Execution RPC error");
        err.code = payload.error.code;
        throw err;
      }
      return payload?.result;
    } catch (err) {
      if (err?.name === "AbortError") throw new Error("Execution RPC request timed out");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function getChainId() {
    return Number(big(await call("eth_chainId", [])));
  }

  // Walk canonical parents, since a missed slot consumes no execution block
  // number. Return nothing to the caller until the entire window validates.
  async function getWithdrawalBlocks({ startSlot, headSlot, maxHeadSlot = headSlot, latestOnly = false, genesisTime, spec }) {
    const url = getUrl();
    // Share one timeout across the window so a slow RPC cannot delay the
    // next memory check by a full timeout per block.
    const deadline = Date.now() + timeoutMs;
    if (![startSlot, headSlot, maxHeadSlot].every(Number.isSafeInteger) ||
        startSlot < 0 || headSlot < startSlot || maxHeadSlot < headSlot || maxHeadSlot - startSlot >= 20 ||
        quantity(await call("eth_chainId", [], deadline)) !== spec.depositChainId) {
      throw new Error("Invalid withdrawal window or chain");
    }
    const blocks = [];
    let child = null;
    for (let i = 0; i <= maxHeadSlot - startSlot; i++) {
      const tag = child ? toHexQuantity(child.number - 1) : "latest";
      const block = await call("eth_getBlockByNumber", [tag, false], deadline);
      const number = quantity(block?.number);
      const slot = (quantity(block.timestamp) - genesisTime) / spec.secondsPerSlot;
      if (getUrl() !== url || !Number.isSafeInteger(slot) || slot < 0 ||
          !/^0x[0-9a-f]{64}$/i.test(block.hash) || !/^0x[0-9a-f]{64}$/i.test(block.parentHash) ||
          (child ? number !== child.number - 1 || slot >= child.slot ||
            block.hash.toLowerCase() !== child.parentHash : slot < headSlot || slot > maxHeadSlot)) {
        throw new Error("Execution chain does not match the requested slots");
      }
      if (slot < startSlot) break;
      blocks.push({ slot, withdrawals: decodeWithdrawals(block.withdrawals, spec.maxWithdrawalsPerPayload) });
      if (latestOnly || slot === startSlot) break;
      child = { slot, number, parentHash: block.parentHash.toLowerCase() };
    }
    return blocks;
  }

  async function getBlockReceipts(blockTag, txs) {
    try {
      const receipts = await call("eth_getBlockReceipts", [blockTag]);
      if (Array.isArray(receipts)) return receipts;
    } catch (err) {
      // -32601 = method not found on older clients; fall back to per-transaction receipts.
      if (err?.code !== -32601 && err?.code !== -32602) throw err;
    }
    if (txs.length > MAX_RECEIPT_FALLBACK_TXS) {
      throw new Error("Block has too many transactions for per-receipt fallback");
    }
    const out = [];
    for (const tx of txs) {
      const hash = typeof tx === "string" ? tx : tx?.hash;
      if (!hash) continue;
      out.push(await call("eth_getTransactionReceipt", [hash]));
    }
    return out;
  }

  /** Price a proposed block. `expectedHash` guards against reorgs / wrong-chain RPCs. */
  async function getProposalExecutionReward(blockNumber, { expectedHash = "" } = {}) {
    const tag = toHexQuantity(blockNumber);
    const block = await call("eth_getBlockByNumber", [tag, true]);
    if (!block) throw new Error(`Execution block ${blockNumber} not found`);
    if (expectedHash && String(block.hash).toLowerCase() !== String(expectedHash).toLowerCase()) {
      throw new Error("Execution block hash does not match the beacon block (wrong network or reorg)");
    }
    const txs = Array.isArray(block.transactions) ? block.transactions : [];
    const last = txs[txs.length - 1];
    const isMevPayment =
      last &&
      String(last.from || "").toLowerCase() === String(block.miner || "").toLowerCase() &&
      last.to &&
      String(last.to).toLowerCase() !== String(block.miner || "").toLowerCase();
    // Receipts are only needed to sum priority fees for non-empty locally built blocks.
    const receipts = isMevPayment || txs.length === 0 ? [] : await getBlockReceipts(tag, txs);
    return computeExecutionReward(block, receipts);
  }

  return { isConfigured, call, getChainId, getWithdrawalBlocks, getProposalExecutionReward };
}
