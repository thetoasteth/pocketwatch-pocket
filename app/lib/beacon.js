// Read-only Ethereum Beacon Node REST API client (standard /eth/v1/... endpoints).
// Never accesses Keymanager API (5062) or Engine API (8551).

const SECONDS_PER_SLOT = 12;
const SLOTS_PER_EPOCH = 32;
const MAINNET_GENESIS_TIME = 1606824023;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

async function fetchBeacon(url, { method = "GET", body = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { Accept: "application/json" };
    if (body !== null) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Beacon API ${res.status} on ${new URL(url).pathname}`);
    }
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      throw new Error("Beacon API response exceeded 4 MiB limit");
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

export function computeClockPosition(genesisTime = MAINNET_GENESIS_TIME, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const elapsed = Math.max(0, nowSec - genesisTime);
  const slot = Math.floor(elapsed / SECONDS_PER_SLOT);
  const epoch = Math.floor(slot / SLOTS_PER_EPOCH);
  const slotInEpoch = slot % SLOTS_PER_EPOCH;
  const secondsIntoSlot = elapsed % SECONDS_PER_SLOT;
  return {
    genesisTime,
    slot,
    epoch,
    slotInEpoch,
    secondsIntoSlot,
    secondsPerSlot: SECONDS_PER_SLOT,
    slotsPerEpoch: SLOTS_PER_EPOCH,
  };
}

export function classifyWithdrawalPrefix(creds) {
  const hex = String(creds || "").toLowerCase();
  if (hex.startsWith("0x02")) return { code: "0x02", label: "Compounding (Pectra)" };
  if (hex.startsWith("0x01")) return { code: "0x01", label: "Execution Address" };
  if (hex.startsWith("0x00")) return { code: "0x00", label: "BLS (Legacy)" };
  return { code: "unknown", label: "Unknown" };
}

export function extractWithdrawalAddress(creds) {
  const hex = String(creds || "").toLowerCase();
  if ((hex.startsWith("0x01") || hex.startsWith("0x02")) && hex.length === 66) {
    return `0x${hex.slice(26)}`;
  }
  return null;
}

export function computeEffectiveness(attestationHistory = []) {
  if (!attestationHistory.length) return null;
  let scoreSum = 0;
  let count = 0;
  for (const row of attestationHistory) {
    if (row.status === "missed") {
      count += 1;
      continue;
    }
    const hitScore =
      (row.sourceHit ? 0.35 : 0) +
      (row.targetHit ? 0.45 : 0) +
      (row.headHit ? 0.2 : 0);
    const delayPenalty = row.inclusionDelay && row.inclusionDelay > 1 ? 1 / row.inclusionDelay : 1;
    scoreSum += hitScore * (0.5 + 0.5 * delayPenalty);
    count += 1;
  }
  if (!count) return null;
  return Math.round((scoreSum / count) * 1000) / 10;
}

export function computeRewardStats(balanceHistory = [], effectiveBalanceGwei = 32_000_000_000) {
  if (balanceHistory.length < 2) {
    return { delta24hGwei: null, delta7dGwei: null, estimatedAprPct: null };
  }
  const latest = balanceHistory[balanceHistory.length - 1];
  const now = latest.ts;

  const findNearest = (targetMs) => {
    let best = balanceHistory[0];
    let bestDiff = Math.abs(best.ts - targetMs);
    for (const pt of balanceHistory) {
      const diff = Math.abs(pt.ts - targetMs);
      if (diff < bestDiff) {
        best = pt;
        bestDiff = diff;
      }
    }
    return best;
  };

  const dayAgo = findNearest(now - 24 * 3600 * 1000);
  const weekAgo = findNearest(now - 7 * 24 * 3600 * 1000);

  // Ignore negative jumps caused by automatic withdrawal sweeps when estimating APR
  const rawDelta24h = latest.balanceGwei - dayAgo.balanceGwei;
  const rawDelta7d = latest.balanceGwei - weekAgo.balanceGwei;

  const elapsedHours = (latest.ts - balanceHistory[0].ts) / (3600 * 1000);
  let estimatedAprPct = null;
  if (elapsedHours >= 0.5 && effectiveBalanceGwei > 0) {
    const oldest = balanceHistory[0];
    const positiveDelta = latest.balanceGwei - oldest.balanceGwei;
    if (positiveDelta > 0) {
      const annualized = (positiveDelta / effectiveBalanceGwei) * ((24 * 365) / elapsedHours) * 100;
      if (annualized >= 0 && annualized < 25) {
        estimatedAprPct = Math.round(annualized * 100) / 100;
      }
    }
  }

  return {
    delta24hGwei: rawDelta24h,
    delta7dGwei: rawDelta7d,
    estimatedAprPct,
  };
}

export function createBeaconClient({ store, fetchImpl = fetchBeacon } = {}) {
  let cachedGenesisTime = null;
  let lastRewardsPollKey = null;
  let lastObservedHeadSlot = null;
  const lastObservedBalanceByIndex = new Map();

  async function fetchWatchedValidators(baseUrl, watched) {
    const batches = [];
    let current = [];
    let currentLen = 0;
    for (const id of watched) {
      const partLen = encodeURIComponent(id).length + 4;
      if (current.length > 0 && (current.length >= 40 || currentLen + partLen > 2000)) {
        batches.push(current);
        current = [];
        currentLen = 0;
      }
      current.push(id);
      currentLen += partLen;
    }
    if (current.length > 0) batches.push(current);

    const responses = await Promise.all(
      batches.map((batch) => {
        const query = batch.map((id) => `id=${encodeURIComponent(id)}`).join("&");
        return fetchImpl(`${baseUrl}/eth/v1/beacon/states/head/validators?${query}`);
      }),
    );
    return responses.flatMap((res) => res?.data || []);
  }

  async function collectSnapshot() {
    const baseUrl = store.getEffectiveBeaconUrl();
    if (!baseUrl) {
      return {
        configured: false,
        connected: false,
        error: null,
        fetchedAt: new Date().toISOString(),
        clock: computeClockPosition(MAINNET_GENESIS_TIME),
        node: null,
        finality: null,
        syncCommittee: { activeIndices: [], watchedInCommittee: [] },
        validators: [],
        proposals: store.getState().history.proposals,
        withdrawals: store.getState().history.withdrawals,
      };
    }

    try {
      const [syncingRes, versionRes, finalityRes, genesisRes] = await Promise.all([
        fetchImpl(`${baseUrl}/eth/v1/node/syncing`),
        fetchImpl(`${baseUrl}/eth/v1/node/version`).catch(() => ({ data: { version: null } })),
        fetchImpl(`${baseUrl}/eth/v1/beacon/states/head/finality_checkpoints`),
        cachedGenesisTime
          ? Promise.resolve({ data: { genesis_time: String(cachedGenesisTime) } })
          : fetchImpl(`${baseUrl}/eth/v1/beacon/genesis`).catch(() => ({
              data: { genesis_time: String(MAINNET_GENESIS_TIME) },
            })),
      ]);

      const genesisTime = Number(genesisRes?.data?.genesis_time || MAINNET_GENESIS_TIME);
      if (Number.isFinite(genesisTime) && genesisTime > 1_500_000_000) {
        cachedGenesisTime = genesisTime;
      }

      const clock = computeClockPosition(cachedGenesisTime || MAINNET_GENESIS_TIME);
      const syncData = syncingRes?.data || {};
      const headSlot = Number(syncData.head_slot || 0);
      const syncDistance = Number(syncData.sync_distance || 0);
      const currentEpoch = Math.floor(headSlot / SLOTS_PER_EPOCH);

      const finalizedEpoch = Number(finalityRes?.data?.finalized?.epoch || 0);
      const justifiedEpoch = Number(finalityRes?.data?.current_justified?.epoch || 0);
      const finalityGap = Math.max(0, justifiedEpoch - finalizedEpoch);

      const watched = store.getState().validators;
      let validators = [];
      let watchedInCommittee = [];

      if (watched.length > 0) {
        const [rawValidators, syncCommRes, proposerRes] = await Promise.all([
          fetchWatchedValidators(baseUrl, watched),
          fetchImpl(`${baseUrl}/eth/v1/beacon/states/head/sync_committees`).catch(() => null),
          fetchImpl(`${baseUrl}/eth/v1/validator/duties/proposer/${currentEpoch}`).catch(() => null),
        ]);

        const syncSet = new Set((syncCommRes?.data?.validators || []).map(String));
        const watchedIndices = [];
        let balanceDropDetected = false;

        for (const item of rawValidators) {
          const idx = String(item.index);
          watchedIndices.push(idx);
          const balanceGwei = Number(item.balance || 0);
          const effectiveBalanceGwei = Number(item.validator?.effective_balance || 0);
          const prevBalance = lastObservedBalanceByIndex.get(idx);
          if (prevBalance !== undefined && prevBalance - balanceGwei >= 500_000) {
            balanceDropDetected = true;
          }
          lastObservedBalanceByIndex.set(idx, balanceGwei);
          if (syncSet.has(idx)) watchedInCommittee.push(idx);

          store.recordBalanceSnapshot(idx, {
            ts: Date.now(),
            epoch: currentEpoch,
            balanceGwei,
            effectiveGwei: effectiveBalanceGwei,
          });
        }

        // Poll attestation rewards for the most recently finalized/completed epoch (currentEpoch - 2)
        const targetRewardEpoch = Math.max(0, currentEpoch - 2);
        const rewardsPollKey = `${targetRewardEpoch}:${[...watchedIndices].sort().join(",")}`;
        if (watchedIndices.length > 0 && rewardsPollKey !== lastRewardsPollKey) {
          try {
            const rewardRes = await fetchImpl(
              `${baseUrl}/eth/v1/beacon/rewards/attestations/${targetRewardEpoch}`,
              { method: "POST", body: watchedIndices },
            );
            const totalRewards = rewardRes?.data?.total_rewards || [];
            for (const row of totalRewards) {
              const source = Number(row.source || 0);
              const target = Number(row.target || 0);
              const head = Number(row.head || 0);
              const sourceHit = source > 0;
              const targetHit = target > 0;
              const headHit = head > 0;
              const inclusionDelay = row.inactivity !== undefined && !sourceHit ? null : headHit ? 1 : 2;
              const status = !sourceHit && !targetHit ? "missed" : headHit ? "optimal" : "suboptimal";

              store.recordAttestationEpoch(String(row.validator_index), {
                epoch: targetRewardEpoch,
                status,
                sourceHit,
                targetHit,
                headHit,
                inclusionDelay,
                rewardGwei: source + target + head,
              });
            }
            lastRewardsPollKey = rewardsPollKey;
          } catch {
            // Some clients or pruned nodes may not expose /rewards/attestations; degrade gracefully.
          }
        }

        const recordBlockWithdrawals = (blk, slot) => {
          const withdrawals = blk?.data?.message?.body?.execution_payload?.withdrawals || [];
          for (const w of withdrawals) {
            if (watchedSet.has(String(w.validator_index))) {
              store.recordWithdrawal({
                slot,
                epoch: Math.floor(slot / SLOTS_PER_EPOCH),
                validatorIndex: String(w.validator_index),
                amountGwei: Number(w.amount || 0),
                address: w.address || "",
                timestamp: new Date(
                  ((cachedGenesisTime || MAINNET_GENESIS_TIME) + slot * SECONDS_PER_SLOT) * 1000,
                ).toISOString(),
              });
            }
          }
        };

        // Check proposer duties in current epoch for watched validators
        const watchedSet = new Set(watchedIndices);
        const scannedBlockSlots = new Set();
        const duties = (proposerRes?.data || []).filter((d) =>
          watchedSet.has(String(d.validator_index)),
        );
        for (const duty of duties) {
          const slot = Number(duty.slot);
          const idx = String(duty.validator_index);
          let status = "scheduled";
          if (slot <= headSlot) {
            scannedBlockSlots.add(slot);
            try {
              const blk = await fetchImpl(`${baseUrl}/eth/v2/beacon/blocks/${slot}`);
              status = blk?.data ? "proposed" : "missed";
              recordBlockWithdrawals(blk, slot);
            } catch {
              status = "missed";
            }
          }
          store.recordProposal({
            slot,
            epoch: currentEpoch,
            validatorIndex: idx,
            status,
            timestamp: new Date(
              ((cachedGenesisTime || MAINNET_GENESIS_TIME) + slot * SECONDS_PER_SLOT) * 1000,
            ).toISOString(),
          });
        }

        // If a watched validator balance dropped (typical automatic sweep), scan recent slots
        // to capture the exact on-chain withdrawal even when another validator proposed the block.
        if (balanceDropDetected && headSlot > 0) {
          const startSlot =
            lastObservedHeadSlot !== null && headSlot > lastObservedHeadSlot
              ? Math.max(lastObservedHeadSlot + 1, headSlot - 4)
              : Math.max(0, headSlot - 2);
          for (let slot = headSlot; slot >= startSlot; slot -= 1) {
            if (scannedBlockSlots.has(slot)) continue;
            scannedBlockSlots.add(slot);
            try {
              const blk = await fetchImpl(`${baseUrl}/eth/v2/beacon/blocks/${slot}`);
              recordBlockWithdrawals(blk, slot);
            } catch {
              // Missed slot or pruned block — skip cleanly.
            }
          }
        }
        lastObservedHeadSlot = headSlot;

        const state = store.getState();
        validators = rawValidators.map((item) => {
          const idx = String(item.index);
          const balanceGwei = Number(item.balance || 0);
          const effectiveBalanceGwei = Number(item.validator?.effective_balance || 0);
          const attHistory = state.history.attestations[idx] || [];
          const balHistory = state.history.balances[idx] || [];
          const recentAtt = attHistory.slice(-32);
          const effectivenessPct = computeEffectiveness(recentAtt);
          const rewardStats = computeRewardStats(balHistory, effectiveBalanceGwei);

          let consecutiveMisses = 0;
          for (let i = attHistory.length - 1; i >= 0; i -= 1) {
            if (attHistory[i].status === "missed") consecutiveMisses += 1;
            else break;
          }

          return {
            index: idx,
            pubkey: item.validator?.pubkey || "",
            status: item.status || "unknown",
            balanceEth: balanceGwei / 1e9,
            balanceGwei,
            effectiveBalanceEth: effectiveBalanceGwei / 1e9,
            effectiveBalanceGwei,
            slashed: Boolean(item.validator?.slashed),
            activationEpoch: item.validator?.activation_epoch || null,
            exitEpoch: item.validator?.exit_epoch || null,
            withdrawalType: classifyWithdrawalPrefix(item.validator?.withdrawal_credentials),
            withdrawalAddress: extractWithdrawalAddress(item.validator?.withdrawal_credentials),
            inSyncCommittee: syncSet.has(idx),
            effectivenessPct,
            consecutiveMisses,
            attestations: recentAtt,
            balanceHistory: balHistory.slice(-48),
            delta24hEth: rewardStats.delta24hGwei !== null ? rewardStats.delta24hGwei / 1e9 : null,
            delta7dEth: rewardStats.delta7dGwei !== null ? rewardStats.delta7dGwei / 1e9 : null,
            estimatedAprPct: rewardStats.estimatedAprPct,
          };
        });

        store.save();
      }

      return {
        configured: true,
        connected: true,
        error: null,
        fetchedAt: new Date().toISOString(),
        clock,
        node: {
          version: versionRes?.data?.version || "Unknown",
          headSlot,
          currentEpoch,
          syncDistance,
          isSyncing: Boolean(syncData.is_syncing),
          isOptimistic: Boolean(syncData.is_optimistic),
          elOffline: Boolean(syncData.el_offline),
        },
        finality: {
          justifiedEpoch,
          finalizedEpoch,
          gap: finalityGap,
          healthy: finalityGap <= 2,
        },
        syncCommittee: {
          watchedInCommittee,
        },
        validators,
        proposals: store.getState().history.proposals,
        withdrawals: store.getState().history.withdrawals,
      };
    } catch (err) {
      return {
        configured: true,
        connected: false,
        error: err.message || "Unable to reach Beacon API",
        fetchedAt: new Date().toISOString(),
        clock: computeClockPosition(cachedGenesisTime || MAINNET_GENESIS_TIME),
        node: null,
        finality: null,
        syncCommittee: { watchedInCommittee: [] },
        validators: [],
        proposals: store.getState().history.proposals,
        withdrawals: store.getState().history.withdrawals,
      };
    }
  }

  return { collectSnapshot };
}
