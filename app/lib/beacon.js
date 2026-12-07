// Read-only Ethereum/Gnosis Beacon Node REST API client (standard /eth/v1/... endpoints).
// Never accesses Keymanager API (5062) or Engine API (8551).

export const DEFAULT_CHAIN_SPEC = {
  secondsPerSlot: 12,
  slotsPerEpoch: 32,
  epochsPerSyncCommitteePeriod: 256,
  configName: "mainnet",
  depositChainId: 1,
  currencySymbol: "ETH",
};

const MAINNET_GENESIS_TIME = 1606824023;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

// Altair+ consensus protocol attestation reward weights (total attestation weight = 54)
const TIMELY_SOURCE_WEIGHT = 14;
const TIMELY_TARGET_WEIGHT = 26;
const TIMELY_HEAD_WEIGHT = 14;
const TOTAL_ATTESTATION_WEIGHT =
  TIMELY_SOURCE_WEIGHT + TIMELY_TARGET_WEIGHT + TIMELY_HEAD_WEIGHT;

function positiveInt(val, fallback) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function parseChainSpec(rawSpec = {}) {
  const data = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
  const secondsPerSlot = positiveInt(data.SECONDS_PER_SLOT, DEFAULT_CHAIN_SPEC.secondsPerSlot);
  const slotsPerEpoch = positiveInt(data.SLOTS_PER_EPOCH, DEFAULT_CHAIN_SPEC.slotsPerEpoch);
  const epochsPerSyncCommitteePeriod = positiveInt(
    data.EPOCHS_PER_SYNC_COMMITTEE_PERIOD,
    DEFAULT_CHAIN_SPEC.epochsPerSyncCommitteePeriod,
  );
  const configName =
    String(data.CONFIG_NAME || data.PRESET_BASE || DEFAULT_CHAIN_SPEC.configName).trim() ||
    DEFAULT_CHAIN_SPEC.configName;
  const depositChainId = positiveInt(data.DEPOSIT_CHAIN_ID, DEFAULT_CHAIN_SPEC.depositChainId);
  const isGnosis =
    depositChainId === 100 || depositChainId === 10200 || /gnosis|chiado/i.test(configName);
  return {
    secondsPerSlot,
    slotsPerEpoch,
    epochsPerSyncCommitteePeriod,
    configName,
    depositChainId,
    currencySymbol: isGnosis ? "mGNO" : "ETH",
  };
}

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
      const err = new Error(`Beacon API ${res.status} on ${new URL(url).pathname}`);
      err.status = res.status;
      throw err;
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

export function computeClockPosition(
  genesisTime = MAINNET_GENESIS_TIME,
  nowMs = Date.now(),
  spec = DEFAULT_CHAIN_SPEC,
) {
  const secondsPerSlot = positiveInt(spec?.secondsPerSlot, DEFAULT_CHAIN_SPEC.secondsPerSlot);
  const slotsPerEpoch = positiveInt(spec?.slotsPerEpoch, DEFAULT_CHAIN_SPEC.slotsPerEpoch);
  const epochsPerSyncCommitteePeriod = positiveInt(
    spec?.epochsPerSyncCommitteePeriod,
    DEFAULT_CHAIN_SPEC.epochsPerSyncCommitteePeriod,
  );
  const nowSec = Math.floor(nowMs / 1000);
  const elapsed = Math.max(0, nowSec - genesisTime);
  const slot = Math.floor(elapsed / secondsPerSlot);
  const epoch = Math.floor(slot / slotsPerEpoch);
  const slotInEpoch = slot % slotsPerEpoch;
  const secondsIntoSlot = elapsed % secondsPerSlot;
  return {
    genesisTime,
    slot,
    epoch,
    slotInEpoch,
    secondsIntoSlot,
    secondsPerSlot,
    slotsPerEpoch,
    epochsPerSyncCommitteePeriod,
    configName: spec?.configName || DEFAULT_CHAIN_SPEC.configName,
    depositChainId: spec?.depositChainId || DEFAULT_CHAIN_SPEC.depositChainId,
    currencySymbol: spec?.currencySymbol || DEFAULT_CHAIN_SPEC.currencySymbol,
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

export function classifyAttestationReward(row, { inInactivityLeak = false } = {}) {
  const source = Number(row?.source || 0);
  const target = Number(row?.target || 0);
  const head = Number(row?.head || 0);
  const inactivity = Number(row?.inactivity || 0);
  const rewardGwei = source + target + head + (inactivity < 0 ? inactivity : 0);

  // Full miss: both source and target were actively penalized (< 0).
  // In Ethereum consensus (Altair+), missed source/target always produce negative
  // rewards both in normal epochs and during an inactivity leak.
  if (source < 0 && target < 0) {
    return {
      status: "missed",
      sourceHit: false,
      targetHit: false,
      headHit: false,
      rewardGwei,
    };
  }

  // Zero source & zero target with no positive head reward and no inactivity penalty:
  // occurs during an inactivity leak when the validator attested timely (protocol zeros
  // rewards while finality is stalled) or for non-active validators. Never treat as missed.
  if (source === 0 && target === 0 && head <= 0 && inactivity >= 0) {
    return {
      status: inInactivityLeak ? "leak" : "unknown",
      sourceHit: null,
      targetHit: null,
      headHit: null,
      rewardGwei,
    };
  }

  const sourceHit = source > 0 ? true : source < 0 ? false : inInactivityLeak ? true : null;
  const targetHit =
    target > 0 ? true : target < 0 || inactivity < 0 ? false : inInactivityLeak ? true : null;
  const headHit = head > 0 ? true : inInactivityLeak ? null : false;
  const status =
    sourceHit === true && targetHit === true && headHit === true ? "optimal" : "suboptimal";

  return {
    status,
    sourceHit,
    targetHit,
    headHit,
    rewardGwei,
  };
}

export function computeEpochEfficiency(row) {
  if (!row) return null;
  if (row.status === "leak" || row.status === "unknown") return null;
  if (row.status === "missed") return 0;
  if (Number.isFinite(row.idealRewardGwei) && row.idealRewardGwei > 0) {
    const ratio = Math.max(0, Number(row.rewardGwei || 0)) / row.idealRewardGwei;
    return Math.round(Math.min(1, ratio) * 1000) / 10;
  }
  if (Number.isFinite(row.efficiencyPct)) {
    return Math.max(0, Math.min(100, Math.round(row.efficiencyPct * 10) / 10));
  }
  const weightSum =
    (row.sourceHit ? TIMELY_SOURCE_WEIGHT : 0) +
    (row.targetHit ? TIMELY_TARGET_WEIGHT : 0) +
    (row.headHit ? TIMELY_HEAD_WEIGHT : 0);
  return Math.round((weightSum / TOTAL_ATTESTATION_WEIGHT) * 1000) / 10;
}

export function computeEffectiveness(attestationHistory = []) {
  if (!attestationHistory.length) return null;
  let pctSum = 0;
  let count = 0;
  for (const row of attestationHistory) {
    const eff = computeEpochEfficiency(row);
    if (eff === null) continue;
    pctSum += eff;
    count += 1;
  }
  if (!count) return null;
  return Math.round((pctSum / count) * 10) / 10;
}

function sumWithdrawalsBetween(withdrawals, prev, curr) {
  if (!withdrawals || withdrawals.length === 0) return 0;
  const hasEpochs = Number.isFinite(prev.epoch) && Number.isFinite(curr.epoch);
  let total = 0;
  for (const w of withdrawals) {
    const amount = Number(w.amountGwei || 0);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    if (hasEpochs && Number.isFinite(w.epoch)) {
      if (w.epoch > prev.epoch && w.epoch <= curr.epoch) {
        total += amount;
      }
    } else {
      const wTs = Date.parse(w.timestamp || "");
      if (Number.isFinite(wTs) && wTs > prev.ts && wTs <= curr.ts) {
        total += amount;
      }
    }
  }
  return total;
}

function computeWindowEarnings(balanceHistory, startIndex, effectiveBalanceGwei, withdrawals = []) {
  let earnedGwei = 0;
  let coveredHours = 0;

  for (let i = startIndex + 1; i < balanceHistory.length; i += 1) {
    const prev = balanceHistory[i - 1];
    const curr = balanceHistory[i];
    const dtHours = (Number(curr.ts) - Number(prev.ts)) / (3600 * 1000);
    if (!Number.isFinite(dtHours) || dtHours <= 0) continue;

    const diff = Number(curr.balanceGwei) - Number(prev.balanceGwei);
    const sweptGwei = sumWithdrawalsBetween(withdrawals, prev, curr);
    const floorGwei = Number(curr.effectiveGwei || effectiveBalanceGwei || 32_000_000_000);

    if (sweptGwei > 0) {
      earnedGwei += diff + sweptGwei;
      coveredHours += dtHours;
    } else if (
      diff <= -500_000 &&
      Number(prev.balanceGwei) > floorGwei &&
      Number(curr.balanceGwei) >= floorGwei - 200_000
    ) {
      // Unobserved automatic withdrawal sweep back toward effective balance floor:
      // exclude this step so sweeps don't distort reward deltas or APR.
      continue;
    } else {
      earnedGwei += diff;
      coveredHours += dtHours;
    }
  }

  return { earnedGwei, coveredHours };
}

export function computeRewardStats(
  balanceHistory = [],
  effectiveBalanceGwei = 32_000_000_000,
  withdrawals = [],
) {
  if (balanceHistory.length < 2) {
    return { delta24hGwei: null, delta7dGwei: null, estimatedAprPct: null };
  }
  const latest = balanceHistory[balanceHistory.length - 1];
  const oldest = balanceHistory[0];
  const now = Number(latest.ts);
  const spanMs = now - Number(oldest.ts);

  const HOUR_MS = 3600 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const WEEK_MS = 7 * DAY_MS;

  const findWindowStartIndex = (windowMs, minSpanMs, maxToleranceMs) => {
    if (spanMs < minSpanMs) return -1;
    const targetMs = now - windowMs;
    let bestIdx = 0;
    let bestDiff = Math.abs(Number(balanceHistory[0].ts) - targetMs);
    for (let i = 1; i < balanceHistory.length - 1; i += 1) {
      const diff = Math.abs(Number(balanceHistory[i].ts) - targetMs);
      if (diff < bestDiff) {
        bestIdx = i;
        bestDiff = diff;
      }
    }
    return bestDiff <= maxToleranceMs ? bestIdx : -1;
  };

  const dayStartIdx = findWindowStartIndex(DAY_MS, 18 * HOUR_MS, 6 * HOUR_MS);
  const weekStartIdx = findWindowStartIndex(WEEK_MS, 6 * DAY_MS, 24 * HOUR_MS);

  const delta24hGwei =
    dayStartIdx >= 0
      ? computeWindowEarnings(balanceHistory, dayStartIdx, effectiveBalanceGwei, withdrawals).earnedGwei
      : null;
  const delta7dGwei =
    weekStartIdx >= 0
      ? computeWindowEarnings(balanceHistory, weekStartIdx, effectiveBalanceGwei, withdrawals).earnedGwei
      : null;

  const fullWindow = computeWindowEarnings(balanceHistory, 0, effectiveBalanceGwei, withdrawals);
  let estimatedAprPct = null;
  if (fullWindow.coveredHours >= 0.5 && effectiveBalanceGwei > 0 && fullWindow.earnedGwei > 0) {
    const annualized =
      (fullWindow.earnedGwei / effectiveBalanceGwei) * ((24 * 365) / fullWindow.coveredHours) * 100;
    if (annualized >= 0 && annualized < 25) {
      estimatedAprPct = Math.round(annualized * 100) / 100;
    }
  }

  return {
    delta24hGwei,
    delta7dGwei,
    estimatedAprPct,
  };
}

export function createBeaconClient({ store, fetchImpl = fetchBeacon } = {}) {
  let cachedBaseUrl = null;
  let cachedGenesisTime = null;
  let cachedSpec = null;
  let lastRewardsPollKey = null;
  let lastObservedHeadSlot = null;
  let lastDutyEpoch = null;
  const lastObservedBalanceByIndex = new Map();

  function resetCachesForUrl(baseUrl) {
    if (baseUrl !== cachedBaseUrl) {
      cachedBaseUrl = baseUrl;
      cachedGenesisTime = null;
      cachedSpec = null;
      lastRewardsPollKey = null;
      lastObservedHeadSlot = null;
      lastDutyEpoch = null;
      lastObservedBalanceByIndex.clear();
    }
  }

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
    resetCachesForUrl(baseUrl);

    if (!baseUrl) {
      return {
        configured: false,
        connected: false,
        error: null,
        fetchedAt: new Date().toISOString(),
        clock: computeClockPosition(MAINNET_GENESIS_TIME, Date.now(), DEFAULT_CHAIN_SPEC),
        node: null,
        finality: null,
        syncCommittee: { activeIndices: [], watchedInCommittee: [] },
        validators: [],
        proposals: store.getState().history.proposals,
        withdrawals: store.getState().history.withdrawals,
      };
    }

    try {
      const [syncingRes, versionRes, finalityRes, genesisRes, specRes] = await Promise.all([
        fetchImpl(`${baseUrl}/eth/v1/node/syncing`),
        fetchImpl(`${baseUrl}/eth/v1/node/version`).catch(() => ({ data: { version: null } })),
        fetchImpl(`${baseUrl}/eth/v1/beacon/states/head/finality_checkpoints`),
        cachedGenesisTime
          ? Promise.resolve({ data: { genesis_time: String(cachedGenesisTime) } })
          : fetchImpl(`${baseUrl}/eth/v1/beacon/genesis`).catch(() => ({
              data: { genesis_time: String(MAINNET_GENESIS_TIME) },
            })),
        cachedSpec
          ? Promise.resolve(null)
          : fetchImpl(`${baseUrl}/eth/v1/config/spec`).catch(() => null),
      ]);

      if (!cachedSpec && specRes?.data) {
        cachedSpec = parseChainSpec(specRes.data);
      }
      const spec = cachedSpec || DEFAULT_CHAIN_SPEC;

      const genesisTime = Number(genesisRes?.data?.genesis_time || MAINNET_GENESIS_TIME);
      if (Number.isFinite(genesisTime) && genesisTime > 1_500_000_000) {
        cachedGenesisTime = genesisTime;
      }

      const effectiveGenesis = cachedGenesisTime || MAINNET_GENESIS_TIME;
      const clock = computeClockPosition(effectiveGenesis, Date.now(), spec);
      const syncData = syncingRes?.data || {};
      const headSlot = Number(syncData.head_slot || 0);
      const syncDistance = Number(syncData.sync_distance || 0);
      const currentEpoch = Math.floor(headSlot / spec.slotsPerEpoch);

      const finalizedEpoch = Number(finalityRes?.data?.finalized?.epoch || 0);
      const justifiedEpoch = Number(finalityRes?.data?.current_justified?.epoch || 0);
      const finalityGap = Math.max(0, justifiedEpoch - finalizedEpoch);

      const watched = store.getState().validators;
      let validators = [];
      let watchedInCommittee = [];

      if (watched.length > 0) {
        const shouldCatchUpPrevEpoch =
          currentEpoch > 0 && lastDutyEpoch !== null && lastDutyEpoch < currentEpoch - 1;

        const [rawValidators, syncCommRes, proposerRes, prevProposerRes] = await Promise.all([
          fetchWatchedValidators(baseUrl, watched),
          fetchImpl(`${baseUrl}/eth/v1/beacon/states/head/sync_committees`).catch(() => null),
          fetchImpl(`${baseUrl}/eth/v1/validator/duties/proposer/${currentEpoch}`).catch(() => null),
          shouldCatchUpPrevEpoch
            ? fetchImpl(`${baseUrl}/eth/v1/validator/duties/proposer/${currentEpoch - 1}`).catch(
                () => null,
              )
            : Promise.resolve(null),
        ]);

        const syncSet = new Set((syncCommRes?.data?.validators || []).map(String));
        const watchedIndices = [];
        const effectiveBalanceByIndex = new Map();
        let balanceDropDetected = false;

        for (const item of rawValidators) {
          const idx = String(item.index);
          watchedIndices.push(idx);
          const balanceGwei = Number(item.balance || 0);
          const effectiveBalanceGwei = Number(item.validator?.effective_balance || 0);
          effectiveBalanceByIndex.set(idx, effectiveBalanceGwei);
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
            const idealRewardsList = Array.isArray(rewardRes?.data?.ideal_rewards)
              ? rewardRes.data.ideal_rewards
              : [];
            const idealByEffective = new Map();
            for (const ir of idealRewardsList) {
              const effKey = String(ir.effective_balance ?? "");
              const idealTotal =
                Number(ir.source || 0) + Number(ir.target || 0) + Number(ir.head || 0);
              if (effKey && idealTotal > 0) {
                idealByEffective.set(effKey, idealTotal);
              }
            }

            const totalRewards = rewardRes?.data?.total_rewards || [];
            const hasIdealZeroLeak =
              idealRewardsList.length > 0 &&
              idealRewardsList.every(
                (ir) =>
                  Number(ir.source || 0) <= 0 &&
                  Number(ir.target || 0) <= 0 &&
                  Number(ir.head || 0) <= 0,
              );
            const anyInactivityPenalty = totalRewards.some(
              (r) => Number(r.inactivity || 0) < 0,
            );
            const inInactivityLeak =
              hasIdealZeroLeak ||
              anyInactivityPenalty ||
              (finalizedEpoch > 0 && currentEpoch - finalizedEpoch > 5);

            for (const row of totalRewards) {
              const idx = String(row.validator_index);
              const { status, sourceHit, targetHit, headHit, rewardGwei } =
                classifyAttestationReward(row, { inInactivityLeak });
              const effBal = effectiveBalanceByIndex.get(idx);
              const idealRewardGwei =
                effBal !== undefined && idealByEffective.has(String(effBal))
                  ? idealByEffective.get(String(effBal))
                  : null;
              const efficiencyPct = computeEpochEfficiency({
                status,
                sourceHit,
                targetHit,
                headHit,
                rewardGwei,
                idealRewardGwei,
              });

              store.recordAttestationEpoch(idx, {
                epoch: targetRewardEpoch,
                status,
                sourceHit,
                targetHit,
                headHit,
                rewardGwei,
                idealRewardGwei,
                efficiencyPct,
              });
            }
            lastRewardsPollKey = rewardsPollKey;
          } catch {
            // Some clients or pruned nodes may not expose /rewards/attestations; degrade gracefully.
          }
        }

        const watchedSet = new Set(watchedIndices);
        const recordBlockWithdrawals = (blk, slot) => {
          const withdrawals = blk?.data?.message?.body?.execution_payload?.withdrawals || [];
          for (const w of withdrawals) {
            if (watchedSet.has(String(w.validator_index))) {
              store.recordWithdrawal({
                slot,
                epoch: Math.floor(slot / spec.slotsPerEpoch),
                validatorIndex: String(w.validator_index),
                amountGwei: Number(w.amount || 0),
                address: w.address || "",
                timestamp: new Date(
                  (effectiveGenesis + slot * spec.secondsPerSlot) * 1000,
                ).toISOString(),
              });
            }
          }
        };

        // Check proposer duties in current epoch, any catch-up previous epoch, AND any
        // previously scheduled duties whose slot has now been passed by headSlot (including
        // last-slot-of-epoch proposals once the next epoch starts).
        const scannedBlockSlots = new Set();
        const existingProposals = store.getState().history.proposals;
        const existingProposalByKey = new Map(
          existingProposals.map((p) => [`${p.slot}:${p.validatorIndex}`, p]),
        );

        const candidateDuties = new Map();
        const addDuty = (slot, validatorIndex) => {
          const s = Number(slot);
          const idx = String(validatorIndex);
          if (!Number.isFinite(s) || !watchedSet.has(idx)) return;
          candidateDuties.set(`${s}:${idx}`, {
            slot: s,
            epoch: Math.floor(s / spec.slotsPerEpoch),
            validatorIndex: idx,
          });
        };

        for (const d of proposerRes?.data || []) {
          addDuty(d.slot, d.validator_index);
        }
        for (const d of prevProposerRes?.data || []) {
          addDuty(d.slot, d.validator_index);
        }
        for (const p of existingProposals) {
          if (p.status === "scheduled" && Number(p.slot) <= headSlot) {
            const key = `${p.slot}:${p.validatorIndex}`;
            if (!candidateDuties.has(key)) {
              candidateDuties.set(key, {
                slot: Number(p.slot),
                epoch: Number.isFinite(p.epoch)
                  ? p.epoch
                  : Math.floor(Number(p.slot) / spec.slotsPerEpoch),
                validatorIndex: String(p.validatorIndex),
              });
            }
          }
        }

        for (const [key, duty] of candidateDuties) {
          const existing = existingProposalByKey.get(key);
          // Skip already-settled past proposals instead of re-fetching full blocks every poll
          if (existing && (existing.status === "proposed" || existing.status === "missed")) {
            continue;
          }

          let status = existing?.status || "scheduled";
          if (duty.slot <= headSlot) {
            scannedBlockSlots.add(duty.slot);
            try {
              const blk = await fetchImpl(`${baseUrl}/eth/v2/beacon/blocks/${duty.slot}`);
              if (blk?.data) {
                status = "proposed";
                recordBlockWithdrawals(blk, duty.slot);
              } else if (duty.slot < headSlot) {
                status = "missed";
              }
            } catch (err) {
              // Only HTTP 404 after headSlot has advanced past the slot confirms a missed block.
              // Transient timeouts/5xx/network errors keep status="scheduled" so the next poll retries.
              if (err?.status === 404 && duty.slot < headSlot) {
                status = "missed";
              }
            }
          }

          store.recordProposal({
            slot: duty.slot,
            epoch: duty.epoch,
            validatorIndex: duty.validatorIndex,
            status,
            timestamp: new Date(
              (effectiveGenesis + duty.slot * spec.secondsPerSlot) * 1000,
            ).toISOString(),
          });
        }
        lastDutyEpoch = currentEpoch;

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
        const withdrawalsByValidator = new Map();
        for (const w of state.history.withdrawals || []) {
          const wIdx = String(w.validatorIndex);
          if (!withdrawalsByValidator.has(wIdx)) withdrawalsByValidator.set(wIdx, []);
          withdrawalsByValidator.get(wIdx).push(w);
        }

        validators = rawValidators.map((item) => {
          const idx = String(item.index);
          const balanceGwei = Number(item.balance || 0);
          const effectiveBalanceGwei = Number(item.validator?.effective_balance || 0);
          const attHistory = state.history.attestations[idx] || [];
          const balHistory = state.history.balances[idx] || [];
          const valWithdrawals = withdrawalsByValidator.get(idx) || [];
          const recentAtt = attHistory.slice(-32);
          const effectivenessPct = computeEffectiveness(recentAtt);
          const rewardStats = computeRewardStats(balHistory, effectiveBalanceGwei, valWithdrawals);

          let consecutiveMisses = 0;
          for (let i = attHistory.length - 1; i >= 0; i -= 1) {
            if (attHistory[i].status === "missed") consecutiveMisses += 1;
            else break;
          }

          return {
            index: idx,
            pubkey: item.validator?.pubkey || "",
            group:
              typeof store.getValidatorGroup === "function"
                ? store.getValidatorGroup(idx, item.validator?.pubkey || "")
                : "",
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
        clock: computeClockPosition(
          cachedGenesisTime || MAINNET_GENESIS_TIME,
          Date.now(),
          cachedSpec || DEFAULT_CHAIN_SPEC,
        ),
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
