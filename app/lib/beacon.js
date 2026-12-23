// Read-only Ethereum/Gnosis Beacon Node REST API client (standard /eth/v1/... endpoints).
// Never accesses Keymanager API (5062) or Engine API (8551).

export const DEFAULT_CHAIN_SPEC = {
  secondsPerSlot: 12,
  slotsPerEpoch: 32,
  epochsPerSyncCommitteePeriod: 256,
  maxWithdrawalsPerPayload: 16,
  maxValidatorsPerWithdrawalsSweep: 16384,
  maxEffectiveBalanceGwei: 32_000_000_000,
  maxEffectiveBalanceElectraGwei: 2_048_000_000_000,
  maxPendingPartialsPerWithdrawalsSweep: 8,
  configName: "mainnet",
  depositChainId: 1,
  currencySymbol: "ETH",
};

const MAINNET_GENESIS_TIME = 1606824023;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_BLOCK_PROPOSAL_RATE = 0.99;
const SWEEP_CURSOR_REFRESH_MS = 180 * 1000;
const SWEEP_CURSOR_APPROACHING_REFRESH_MS = 60 * 1000;
const REGISTRY_PROBE_TTL_MS = 12 * 3600 * 1000;
const REGISTRY_PROBE_RETRY_MS = 15 * 60 * 1000;
const REGISTRY_PROBE_WAIT_MS = 2500;
const GLOBAL_REGISTRY_SAMPLE_TARGET = 120;
const GLOBAL_DENSITY_BINS = 16;
const LOCAL_ARC_MAX_DISTANCE = 65_536;
const LOCAL_ARC_EXACT_MAX_DISTANCE = 240;
const LOCAL_ARC_SAMPLE_TARGET = 40;
const LOCAL_ARC_SAMPLE_TTL_MS = 2 * 60 * 1000;
const LOCAL_ARC_EXACT_TTL_MS = 5 * 60 * 1000;
const LOCAL_ARC_RETRY_MS = 120 * 1000;
const LOCAL_ARC_MAX_VALIDATORS = 1;
const LOCAL_ARC_WAIT_MS = 1500;
const SWEEP_PAYLOAD_OBS_TTL_MS = 30 * 60 * 1000;
const SWEEP_PAYLOAD_OBS_MAX = 12;
const CURSOR_HISTORY_TTL_MS = 60 * 60 * 1000;
const CURSOR_HISTORY_MAX = 16;
const NEAR_HORIZON_BLOCKS = 600;
const SWEEP_APPROACHING_ETA_SECONDS = 30 * 60;
const MIN_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 30 * 60_000;
const COARSE_REGISTRY_PROBES = [
  0, 16, 64, 256, 1024, 4096, 16384, 65536, 150000, 300000, 500000, 750000,
  1000000, 1250000, 1500000, 1750000, 2000000, 2250000, 2500000, 3000000,
  3500000, 4000000, 5000000, 6000000, 8000000, 12000000,
];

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
  const maxWithdrawalsPerPayload = positiveInt(
    data.MAX_WITHDRAWALS_PER_PAYLOAD,
    DEFAULT_CHAIN_SPEC.maxWithdrawalsPerPayload,
  );
  const maxValidatorsPerWithdrawalsSweep = positiveInt(
    data.MAX_VALIDATORS_PER_WITHDRAWALS_SWEEP,
    DEFAULT_CHAIN_SPEC.maxValidatorsPerWithdrawalsSweep,
  );
  const maxEffectiveBalanceGwei = positiveInt(
    data.MAX_EFFECTIVE_BALANCE,
    DEFAULT_CHAIN_SPEC.maxEffectiveBalanceGwei,
  );
  const maxEffectiveBalanceElectraGwei = positiveInt(
    data.MAX_EFFECTIVE_BALANCE_ELECTRA,
    DEFAULT_CHAIN_SPEC.maxEffectiveBalanceElectraGwei,
  );
  const maxPendingPartialsPerWithdrawalsSweep = positiveInt(
    data.MAX_PENDING_PARTIALS_PER_WITHDRAWALS_SWEEP,
    DEFAULT_CHAIN_SPEC.maxPendingPartialsPerWithdrawalsSweep,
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
    maxWithdrawalsPerPayload,
    maxValidatorsPerWithdrawalsSweep,
    maxEffectiveBalanceGwei,
    maxEffectiveBalanceElectraGwei,
    maxPendingPartialsPerWithdrawalsSweep,
    configName,
    depositChainId,
    currencySymbol: isGnosis ? "mGNO" : "ETH",
  };
}

/** Pull the execution block reference out of a /eth/v2/beacon/blocks response. */
export function extractExecutionBlockInfo(blk) {
  const payload = blk?.data?.message?.body?.execution_payload;
  const blockNumber = Number(payload?.block_number);
  if (!payload || !Number.isFinite(blockNumber) || blockNumber <= 0) return {};
  return {
    blockNumber,
    blockHash: String(payload.block_hash || "").toLowerCase(),
    feeRecipient: String(payload.fee_recipient || "").toLowerCase(),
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

export function evaluateBeaconSyncHealth({
  syncData = {},
  finalityData = {},
  clock = computeClockPosition(),
  spec = DEFAULT_CHAIN_SPEC,
} = {}) {
  const slotsPerEpoch = positiveInt(spec?.slotsPerEpoch, DEFAULT_CHAIN_SPEC.slotsPerEpoch);
  const secondsPerSlot = positiveInt(spec?.secondsPerSlot, DEFAULT_CHAIN_SPEC.secondsPerSlot);
  const headSlot = Math.max(0, Number(syncData?.head_slot || 0));
  const reportedSyncDistance = Math.max(0, Number(syncData?.sync_distance || 0));
  const currentEpoch = Math.floor(headSlot / slotsPerEpoch);

  // Compare headSlot against the real-time wall-clock slot derived from genesis_time + spec.
  // An isolated or stalled beacon node with 0 peers often reports is_syncing: false and
  // sync_distance: 0 while its head_slot is hours or days behind the live chain.
  const staleHeadThresholdSlots = Math.max(4, Math.ceil(48 / secondsPerSlot));
  const clockSlotLag =
    headSlot > 0 && Number.isFinite(clock?.slot) ? Math.max(0, clock.slot - headSlot) : 0;
  const syncDistance = Math.max(reportedSyncDistance, clockSlotLag);
  const reportedIsSyncing = Boolean(syncData?.is_syncing);
  const headStale = headSlot > 0 && clockSlotLag > staleHeadThresholdSlots;
  const isSyncing = reportedIsSyncing || headStale;
  const isOptimistic = Boolean(syncData?.is_optimistic);
  const elOffline = Boolean(syncData?.el_offline);

  const finalizedEpoch = Math.max(0, Number(finalityData?.finalized?.epoch || 0));
  const justifiedEpoch = Math.max(0, Number(finalityData?.current_justified?.epoch || 0));
  const finalityGap = Math.max(0, justifiedEpoch - finalizedEpoch);
  const headEpochLag = finalizedEpoch > 0 ? Math.max(0, currentEpoch - finalizedEpoch) : 0;
  const clockFinalityLag =
    finalizedEpoch > 0 && Number.isFinite(clock?.epoch)
      ? Math.max(0, clock.epoch - finalizedEpoch)
      : 0;
  const finalityStale = finalizedEpoch > 0 && clockFinalityLag > 4;
  const finalityHealthy = finalityGap <= 2 && !finalityStale && headEpochLag <= 4;

  return {
    headSlot,
    currentEpoch,
    syncDistance,
    reportedSyncDistance,
    clockSlotLag,
    isSyncing,
    reportedIsSyncing,
    headStale,
    isOptimistic,
    elOffline,
    justifiedEpoch,
    finalizedEpoch,
    finalityGap,
    clockFinalityLag,
    finalityStale,
    finalityHealthy,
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
  if (!row || row.livenessOnly) return null;
  if (row.status === "leak" || row.status === "unknown") return null;
  if (row.status === "missed") return 0;
  if (Number.isFinite(row.idealRewardGwei) && row.idealRewardGwei > 0) {
    const ratio = Math.max(0, Number(row.rewardGwei || 0)) / row.idealRewardGwei;
    return Math.round(Math.min(1, ratio) * 1000) / 10;
  }
  if (Number.isFinite(row.efficiencyPct)) {
    return Math.max(0, Math.min(100, Math.round(row.efficiencyPct * 10) / 10));
  }
  return Math.round(voteFraction(row) * 1000) / 10;
}

// Aggregate unrounded protocol weights before rounding the displayed percentage.
export function voteFraction(row) {
  const weightSum =
    (row.sourceHit ? TIMELY_SOURCE_WEIGHT : 0) +
    (row.targetHit ? TIMELY_TARGET_WEIGHT : 0) +
    (row.headHit ? TIMELY_HEAD_WEIGHT : 0);
  return weightSum / TOTAL_ATTESTATION_WEIGHT;
}

export function computeEffectiveness(attestationHistory = []) {
  if (!attestationHistory.length) return null;
  let pctSum = 0;
  let count = 0;
  for (const row of attestationHistory) {
    const eff = row?.voteSource === "prometheus" ? voteFraction(row) * 100 : computeEpochEfficiency(row);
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
    if ([prev.slot, curr.slot, w.slot].every(Number.isSafeInteger)) {
      if (w.slot > prev.slot && w.slot <= curr.slot) total += amount;
    } else if (hasEpochs && Number.isFinite(w.epoch)) {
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

export function computeWindowEarnings(balanceHistory, startIndex, effectiveBalanceGwei, withdrawals = []) {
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
    return {
      delta24hGwei: null,
      delta7dGwei: null,
      delta30dGwei: null,
      apr24hPct: null,
      apr7dPct: null,
      apr30dPct: null,
      estimatedAprPct: null,
      historySpanHours: 0,
    };
  }
  const latest = balanceHistory[balanceHistory.length - 1];
  const oldest = balanceHistory[0];
  const now = Number(latest.ts);
  const spanMs = Math.max(0, now - Number(oldest.ts));

  const HOUR_MS = 3600 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const WEEK_MS = 7 * DAY_MS;
  const MONTH_MS = 30 * DAY_MS;
  const historySpanHours = Math.round((spanMs / HOUR_MS) * 10) / 10;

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

  const annualize = (win, { minHours = 0.5, minApr = -50, maxApr = 200 } = {}) => {
    if (!win || win.coveredHours < minHours || !(effectiveBalanceGwei > 0)) return null;
    const annualized =
      (win.earnedGwei / effectiveBalanceGwei) * ((24 * 365) / win.coveredHours) * 100;
    if (!Number.isFinite(annualized) || annualized < minApr || annualized > maxApr) return null;
    return Math.round(annualized * 100) / 100;
  };

  const dayStartIdx = findWindowStartIndex(DAY_MS, 18 * HOUR_MS, 6 * HOUR_MS);
  const weekStartIdx = findWindowStartIndex(WEEK_MS, 6 * DAY_MS, 24 * HOUR_MS);
  const monthStartIdx = findWindowStartIndex(MONTH_MS, 27 * DAY_MS, 3 * DAY_MS);

  const dayWindow =
    dayStartIdx >= 0
      ? computeWindowEarnings(balanceHistory, dayStartIdx, effectiveBalanceGwei, withdrawals)
      : null;
  const weekWindow =
    weekStartIdx >= 0
      ? computeWindowEarnings(balanceHistory, weekStartIdx, effectiveBalanceGwei, withdrawals)
      : null;
  const monthWindow =
    monthStartIdx >= 0
      ? computeWindowEarnings(balanceHistory, monthStartIdx, effectiveBalanceGwei, withdrawals)
      : null;

  const delta24hGwei = dayWindow ? dayWindow.earnedGwei : null;
  const delta7dGwei = weekWindow ? weekWindow.earnedGwei : null;
  const delta30dGwei = monthWindow ? monthWindow.earnedGwei : null;

  const apr24hPct = annualize(dayWindow, { minHours: 12, minApr: -50, maxApr: 200 });
  const apr7dPct = annualize(weekWindow, { minHours: 5 * 24, minApr: -50, maxApr: 100 });
  const apr30dPct = annualize(monthWindow, { minHours: 24 * 24, minApr: -50, maxApr: 100 });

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
    delta30dGwei,
    apr24hPct,
    apr7dPct,
    apr30dPct,
    estimatedAprPct,
    historySpanHours,
  };
}

function parseFiniteEpoch(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const s = String(raw).trim();
  if (s === "18446744073709551615") return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 && n < 1e12 ? n : null;
}

function circularForwardDistance(fromIdx, toIdx, totalValidators) {
  if (
    !Number.isFinite(fromIdx) ||
    !Number.isFinite(toIdx) ||
    !Number.isFinite(totalValidators) ||
    totalValidators <= 0
  ) {
    return null;
  }
  const effectiveTotal = Math.max(
    Math.round(totalValidators),
    Math.floor(fromIdx) + 1,
    Math.floor(toIdx) + 1,
  );
  let dist = toIdx - fromIdx;
  if (dist <= 0) dist += effectiveTotal;
  return dist;
}

export function extractSweepCursorFromWithdrawals(
  withdrawals = [],
  {
    totalValidators = null,
    maxValidatorsPerSweep = DEFAULT_CHAIN_SPEC.maxValidatorsPerWithdrawalsSweep,
    maxWithdrawalsPerPayload = DEFAULT_CHAIN_SPEC.maxWithdrawalsPerPayload,
    maxPendingPartials = DEFAULT_CHAIN_SPEC.maxPendingPartialsPerWithdrawalsSweep,
  } = {},
) {
  if (!Array.isArray(withdrawals) || withdrawals.length === 0) return null;
  const indices = withdrawals
    .map((w) => Number(w?.validator_index))
    .filter((n) => Number.isInteger(n) && n >= 0);
  if (indices.length === 0) return null;

  const lastIdx = indices[indices.length - 1];
  let tailStart = indices.length - 1;
  let totalSpan = 0;

  // Walk backward from the end of execution_payload.withdrawals to isolate the
  // monotonic automatic sweep tail (ignoring any leading EIP-7002 pending partials).
  for (let i = indices.length - 2; i >= 0; i -= 1) {
    const prev = indices[i];
    const curr = indices[i + 1];
    let step = 0;
    if (curr > prev) {
      step = curr - prev;
    } else if (
      curr < prev &&
      Number.isInteger(totalValidators) &&
      totalValidators > prev &&
      totalValidators - prev + curr < maxValidatorsPerSweep
    ) {
      step = totalValidators - prev + curr;
    } else {
      break;
    }
    if (step <= 0 || totalSpan + step >= maxValidatorsPerSweep) {
      break;
    }
    totalSpan += step;
    tailStart = i;
  }

  const sweepCount = indices.length - tailStart;
  const pendingPartialCount = tailStart;
  const isFullPayload = indices.length >= maxWithdrawalsPerPayload;
  // A single trailing withdrawal in a non-full payload with <= maxPendingPartials total entries
  // can be an EIP-7002 pending partial withdrawal when the automatic sweep scanned 16,384 empty slots.
  const ambiguous = sweepCount === 1 && !isFullPayload && indices.length <= maxPendingPartials;

  return {
    validatorIndex: lastIdx,
    firstSweepIndex: indices[tailStart],
    sweepCount,
    pendingPartialCount,
    totalWithdrawals: indices.length,
    isFullPayload,
    ambiguous,
    indexSpan: totalSpan,
  };
}

export function isValidatorSweepEligibleForSampling(
  item,
  currentEpoch = 0,
  spec = DEFAULT_CHAIN_SPEC,
) {
  if (!item || typeof item !== "object") return false;
  const creds = item.validator?.withdrawal_credentials || "";
  const prefix = classifyWithdrawalPrefix(creds).code;
  if (prefix !== "0x01" && prefix !== "0x02") return false;

  const status = String(item.status || "").toLowerCase();
  const balanceGwei = Number(item.balance || 0);
  const effectiveGwei = Number(item.validator?.effective_balance || 0);
  if (!Number.isFinite(balanceGwei) || balanceGwei <= 0) return false;
  if (status === "withdrawal_done") return false;

  const withdrawableEpoch = parseFiniteEpoch(item.validator?.withdrawable_epoch);
  if (
    status === "withdrawal_possible" ||
    (withdrawableEpoch !== null && Number.isFinite(currentEpoch) && withdrawableEpoch <= currentEpoch)
  ) {
    return true;
  }

  const maxEff01 = positiveInt(spec?.maxEffectiveBalanceGwei, DEFAULT_CHAIN_SPEC.maxEffectiveBalanceGwei);
  const maxEff02 = positiveInt(
    spec?.maxEffectiveBalanceElectraGwei,
    DEFAULT_CHAIN_SPEC.maxEffectiveBalanceElectraGwei,
  );

  if (prefix === "0x01") {
    if (effectiveGwei < maxEff01) return false;
    if (status === "active_ongoing") return balanceGwei >= maxEff01;
    return balanceGwei > maxEff01;
  }

  if (prefix === "0x02") {
    if (effectiveGwei < maxEff02) return false;
    if (status === "active_ongoing") return balanceGwei >= maxEff02;
    return balanceGwei > maxEff02;
  }

  return false;
}

export function classifyValidatorSweepEligibility(
  validator,
  currentEpoch = 0,
  spec = DEFAULT_CHAIN_SPEC,
) {
  const status = String(validator?.status || "unknown").toLowerCase();
  const code =
    validator?.withdrawalType?.code ||
    classifyWithdrawalPrefix(validator?.withdrawalCredentials).code;
  const balanceGwei = Number(validator?.balanceGwei ?? Math.round((validator?.balanceEth || 0) * 1e9));
  const effectiveGwei = Number(
    validator?.effectiveBalanceGwei ?? Math.round((validator?.effectiveBalanceEth || 0) * 1e9),
  );
  const withdrawableEpoch = parseFiniteEpoch(validator?.withdrawableEpoch);
  const maxEff01 = positiveInt(spec?.maxEffectiveBalanceGwei, DEFAULT_CHAIN_SPEC.maxEffectiveBalanceGwei);
  const maxEff02 = positiveInt(
    spec?.maxEffectiveBalanceElectraGwei,
    DEFAULT_CHAIN_SPEC.maxEffectiveBalanceElectraGwei,
  );

  if (code !== "0x01" && code !== "0x02") {
    return {
      eligible: false,
      kind: "none",
      reason: "bls_credentials",
      sweepableExcessGwei: 0,
      waitUntilEpoch: null,
      partialBeforeExit: false,
    };
  }

  if (status === "withdrawal_done" || (status === "withdrawal_possible" && balanceGwei <= 0)) {
    return {
      eligible: false,
      kind: "none",
      reason: "withdrawn",
      sweepableExcessGwei: 0,
      waitUntilEpoch: null,
      partialBeforeExit: false,
    };
  }

  if (
    status === "withdrawal_possible" ||
    (withdrawableEpoch !== null && Number.isFinite(currentEpoch) && withdrawableEpoch <= currentEpoch && balanceGwei > 0)
  ) {
    return {
      eligible: true,
      kind: "full",
      reason: "withdrawable",
      sweepableExcessGwei: Math.max(0, balanceGwei),
      waitUntilEpoch: null,
      partialBeforeExit: false,
    };
  }

  if (status === "exited_unslashed" || status === "exited_slashed") {
    return {
      eligible: true,
      kind: "full",
      reason: "awaiting_withdrawable_epoch",
      sweepableExcessGwei: Math.max(0, balanceGwei),
      waitUntilEpoch: withdrawableEpoch,
      partialBeforeExit: false,
    };
  }

  const partialCap = code === "0x02" ? maxEff02 : maxEff01;

  if (status === "active_exiting" || status === "active_slashed") {
    const canPartialNow = effectiveGwei >= partialCap && balanceGwei > partialCap;
    return {
      eligible: true,
      kind: "full",
      reason: "awaiting_withdrawable_epoch",
      sweepableExcessGwei: Math.max(0, balanceGwei),
      waitUntilEpoch: withdrawableEpoch,
      partialBeforeExit: canPartialNow,
      partialExcessGwei: canPartialNow ? Math.max(0, balanceGwei - partialCap) : 0,
    };
  }

  if (status === "pending_initialized" || status === "pending_queued") {
    if (effectiveGwei >= partialCap && balanceGwei > partialCap) {
      return {
        eligible: true,
        kind: "partial",
        reason: "excess_balance",
        sweepableExcessGwei: Math.max(0, balanceGwei - partialCap),
        waitUntilEpoch: null,
        partialBeforeExit: false,
      };
    }
    return {
      eligible: false,
      kind: "none",
      reason: "pending",
      sweepableExcessGwei: 0,
      waitUntilEpoch: null,
      partialBeforeExit: false,
    };
  }

  if (code === "0x02") {
    if (effectiveGwei >= maxEff02) {
      return {
        eligible: true,
        kind: "partial",
        reason: "active_compounding_cap",
        sweepableExcessGwei: Math.max(0, balanceGwei - maxEff02),
        waitUntilEpoch: null,
        partialBeforeExit: false,
      };
    }
    return {
      eligible: false,
      kind: "compounding",
      reason: "compounding",
      sweepableExcessGwei: 0,
      waitUntilEpoch: null,
      partialBeforeExit: false,
    };
  }

  if (effectiveGwei < maxEff01) {
    return {
      eligible: false,
      kind: "none",
      reason: "below_max_effective_balance",
      sweepableExcessGwei: 0,
      waitUntilEpoch: null,
      partialBeforeExit: false,
    };
  }

  return {
    eligible: true,
    kind: "partial",
    reason: "active_partial",
    sweepableExcessGwei: Math.max(0, balanceGwei - maxEff01),
    waitUntilEpoch: null,
    partialBeforeExit: false,
  };
}

function intervalOverlap(aStart, aEnd, bStart, bEnd) {
  const lo = Math.max(aStart, bStart);
  const hi = Math.min(aEnd, bEnd);
  return hi > lo ? hi - lo : 0;
}

export function computeSweepCycleSeconds({
  totalValidators,
  densityBins = null,
  sweepableRatio = null,
  spec = DEFAULT_CHAIN_SPEC,
  proposalRate = DEFAULT_BLOCK_PROPOSAL_RATE,
} = {}) {
  if (!Number.isFinite(totalValidators) || totalValidators <= 0) return null;
  const maxW = positiveInt(spec?.maxWithdrawalsPerPayload, DEFAULT_CHAIN_SPEC.maxWithdrawalsPerPayload);
  const maxScan = positiveInt(
    spec?.maxValidatorsPerWithdrawalsSweep,
    DEFAULT_CHAIN_SPEC.maxValidatorsPerWithdrawalsSweep,
  );
  const secondsPerSlot = positiveInt(spec?.secondsPerSlot, DEFAULT_CHAIN_SPEC.secondsPerSlot);
  const effRate = Number.isFinite(proposalRate) && proposalRate > 0.1 ? proposalRate : DEFAULT_BLOCK_PROPOSAL_RATE;

  let cycleBlocks = 0;
  if (Array.isArray(densityBins) && densityBins.length > 0) {
    const binWidth = totalValidators / densityBins.length;
    for (const rawRatio of densityBins) {
      const r = Math.max(0, Math.min(1, Number(rawRatio) || 0));
      cycleBlocks += Math.max((binWidth * r) / maxW, binWidth / maxScan);
    }
  } else {
    const r = Math.max(0, Math.min(1, Number.isFinite(sweepableRatio) ? sweepableRatio : 1));
    cycleBlocks = Math.max((totalValidators * r) / maxW, totalValidators / maxScan);
  }
  const cycleSlots = Math.max(1, Math.round(cycleBlocks / effRate));
  return {
    cycleBlocks,
    cycleSlots,
    cycleDurationSeconds: cycleSlots * secondsPerSlot,
  };
}

function integrateDensityBinsRange(densityBins, totalSpan, rangeStart, rangeEnd, maxW, maxScan) {
  let sweepable = 0;
  let blocks = 0;
  const binCount = densityBins.length;
  const binWidth = totalSpan / binCount;
  for (let b = 0; b < binCount; b += 1) {
    const bStart = b * binWidth;
    const bEnd = (b + 1) * binWidth;
    const overlap = intervalOverlap(bStart, bEnd, rangeStart, rangeEnd);
    if (overlap > 0) {
      const r = Math.max(0, Math.min(1, Number(densityBins[b]) || 0));
      const expectedSweepable = overlap * r;
      sweepable += expectedSweepable;
      blocks += Math.max(expectedSweepable / maxW, overlap / maxScan);
    }
  }
  return { sweepable, blocks };
}

export function computeSweepArcEstimate({
  cursorIndex,
  targetIndex,
  totalValidators,
  densityBins = null,
  sweepableRatio = null,
  localArc = null,
  effectiveSweepPerBlock = null,
  observedIndicesPerSlot = null,
  spec = DEFAULT_CHAIN_SPEC,
  proposalRate = DEFAULT_BLOCK_PROPOSAL_RATE,
} = {}) {
  if (
    !Number.isFinite(cursorIndex) ||
    !Number.isFinite(targetIndex) ||
    !Number.isFinite(totalValidators) ||
    totalValidators <= 0
  ) {
    return null;
  }

  const effectiveTotal = Math.max(Math.round(totalValidators), targetIndex + 1, cursorIndex + 1);
  let indexDistance = targetIndex - cursorIndex;
  if (indexDistance <= 0) indexDistance += effectiveTotal;

  const maxW = positiveInt(spec?.maxWithdrawalsPerPayload, DEFAULT_CHAIN_SPEC.maxWithdrawalsPerPayload);
  const maxPending = positiveInt(
    spec?.maxPendingPartialsPerWithdrawalsSweep,
    DEFAULT_CHAIN_SPEC.maxPendingPartialsPerWithdrawalsSweep,
  );
  const minSweepW = Math.max(1, maxW - maxPending);
  const nearMaxW =
    Number.isFinite(effectiveSweepPerBlock) && effectiveSweepPerBlock > 0
      ? Math.max(minSweepW, Math.min(maxW, effectiveSweepPerBlock))
      : maxW;
  const maxScan = positiveInt(
    spec?.maxValidatorsPerWithdrawalsSweep,
    DEFAULT_CHAIN_SPEC.maxValidatorsPerWithdrawalsSweep,
  );
  const secondsPerSlot = positiveInt(spec?.secondsPerSlot, DEFAULT_CHAIN_SPEC.secondsPerSlot);
  const effRate = Number.isFinite(proposalRate) && proposalRate > 0.1 ? proposalRate : DEFAULT_BLOCK_PROPOSAL_RATE;

  const segments =
    targetIndex > cursorIndex
      ? [[cursorIndex, targetIndex]]
      : [
          [cursorIndex, effectiveTotal],
          [0, targetIndex],
        ];

  let sweepableAhead = 0;
  let blocksNominal = 0;
  let blocksAtObserved = 0;
  let cycleBlocks = 0;
  let precision = "global";

  if (Array.isArray(densityBins) && densityBins.length > 0) {
    const binCount = densityBins.length;
    const binWidth = effectiveTotal / binCount;
    for (let b = 0; b < binCount; b += 1) {
      const bStart = b * binWidth;
      const bEnd = (b + 1) * binWidth;
      const r = Math.max(0, Math.min(1, Number(densityBins[b]) || 0));
      cycleBlocks += Math.max((binWidth * r) / maxW, binWidth / maxScan);

      let overlap = 0;
      for (const [sStart, sEnd] of segments) {
        overlap += intervalOverlap(bStart, bEnd, sStart, sEnd);
      }
      if (overlap > 0) {
        const expectedSweepable = overlap * r;
        sweepableAhead += expectedSweepable;
        blocksNominal += Math.max(expectedSweepable / maxW, overlap / maxScan);
        blocksAtObserved += Math.max(expectedSweepable / nearMaxW, overlap / maxScan);
      }
    }
  } else {
    const r = Math.max(0, Math.min(1, Number.isFinite(sweepableRatio) ? sweepableRatio : 1));
    sweepableAhead = indexDistance * r;
    blocksNominal = Math.max(sweepableAhead / maxW, indexDistance / maxScan);
    blocksAtObserved = Math.max(sweepableAhead / nearMaxW, indexDistance / maxScan);
    cycleBlocks = Math.max((effectiveTotal * r) / maxW, effectiveTotal / maxScan);
  }

  let blocksAhead = blocksNominal;
  if (nearMaxW < maxW && blocksNominal > 0) {
    // Apply observed EIP-7002 pending-partial throughput reduction to the near-term horizon (~2h),
    // smoothly returning to nominal capacity for multi-day horizons.
    const nearPortion = Math.min(blocksNominal, NEAR_HORIZON_BLOCKS);
    const farPortion = Math.max(0, blocksNominal - NEAR_HORIZON_BLOCKS);
    const slowFactor = blocksAtObserved / blocksNominal;
    blocksAhead = nearPortion * slowFactor + farPortion;
  }

  // Override with exact or local near-field arc measurement when available for approaching validators.
  if (localArc && typeof localArc === "object") {
    if (localArc.exact === true && Number.isFinite(localArc.sweepableAhead)) {
      const exactCount = Math.max(0, Math.round(localArc.sweepableAhead));
      sweepableAhead = exactCount;
      // Target validator is the (exactCount + 1)-th sweepable validator ahead of cursorIndex.
      blocksAhead = Math.max(Math.ceil((exactCount + 1) / nearMaxW), indexDistance / maxScan);
      precision = "exact";
    } else if (Array.isArray(localArc.densityBins) && localArc.densityBins.length > 0) {
      const totalSpan = Math.max(
        indexDistance,
        Number.isFinite(localArc.probeIndexDistance) ? localArc.probeIndexDistance : indexDistance,
      );
      const startOff = Math.max(0, totalSpan - indexDistance);
      const localNom = integrateDensityBinsRange(
        localArc.densityBins,
        totalSpan,
        startOff,
        totalSpan,
        maxW,
        maxScan,
      );
      const localObs = integrateDensityBinsRange(
        localArc.densityBins,
        totalSpan,
        startOff,
        totalSpan,
        nearMaxW,
        maxScan,
      );
      sweepableAhead = localNom.sweepable;
      if (nearMaxW < maxW && localNom.blocks > 0) {
        const nearPortion = Math.min(localNom.blocks, NEAR_HORIZON_BLOCKS);
        const farPortion = Math.max(0, localNom.blocks - NEAR_HORIZON_BLOCKS);
        blocksAhead = nearPortion * (localObs.blocks / localNom.blocks) + farPortion;
      } else {
        blocksAhead = localNom.blocks;
      }
      precision = "local";
    }
  } else if (
    indexDistance <= maxScan &&
    Number.isFinite(observedIndicesPerSlot) &&
    observedIndicesPerSlot > 0
  ) {
    // Fallback safeguard when a validator is close and local sampling hasn't completed yet:
    // if coarse global bins predict far fewer slots than the live cursor velocity, trust live pace.
    const velocityBlocks = (indexDistance / observedIndicesPerSlot) * effRate;
    if (velocityBlocks > blocksAhead * 1.5 && velocityBlocks >= 2) {
      blocksAhead = velocityBlocks;
      precision = "velocity";
    }
  }

  const slotsFromCursor = Math.max(1, Math.round(blocksAhead / effRate));
  const cycleSlots = Math.max(1, Math.round(cycleBlocks / effRate));
  const progressPct = Math.max(
    0,
    Math.min(100, Math.round(((cycleSlots - Math.min(slotsFromCursor, cycleSlots)) / cycleSlots) * 1000) / 10),
  );

  return {
    indexDistance,
    sweepableAhead,
    blocksAhead,
    slotsFromCursor,
    cycleSlots,
    cycleDurationSeconds: cycleSlots * secondsPerSlot,
    progressPct,
    precision,
  };
}

function estimateValidatorRewardPerEpochGwei(validator, spec = DEFAULT_CHAIN_SPEC) {
  const slotsPerEpoch = positiveInt(spec?.slotsPerEpoch, DEFAULT_CHAIN_SPEC.slotsPerEpoch);
  const secondsPerSlot = positiveInt(spec?.secondsPerSlot, DEFAULT_CHAIN_SPEC.secondsPerSlot);
  const epochSeconds = slotsPerEpoch * secondsPerSlot;

  const atts = Array.isArray(validator?.attestations) ? validator.attestations : [];
  const scored = atts.filter(
    (a) =>
      a &&
      (a.status === "optimal" || a.status === "suboptimal" || a.status === "missed") &&
      Number.isFinite(Number(a.rewardGwei)),
  );
  if (scored.length > 0) {
    const avg = scored.reduce((sum, a) => sum + Number(a.rewardGwei), 0) / scored.length;
    if (avg > 0) return avg;
  }
  const withIdeal = atts.filter(
    (a) => a && Number.isFinite(Number(a.idealRewardGwei)) && Number(a.idealRewardGwei) > 0,
  );
  if (withIdeal.length > 0) {
    return withIdeal.reduce((sum, a) => sum + Number(a.idealRewardGwei), 0) / withIdeal.length;
  }

  if (Number.isFinite(validator?.delta7dEth) && validator.delta7dEth > 0) {
    return (validator.delta7dEth * 1e9) / ((7 * 86400) / epochSeconds);
  }
  if (Number.isFinite(validator?.delta24hEth) && validator.delta24hEth > 0) {
    return (validator.delta24hEth * 1e9) / (86400 / epochSeconds);
  }

  const effGwei = Number(
    validator?.effectiveBalanceGwei ?? Math.round((validator?.effectiveBalanceEth || 0) * 1e9),
  );
  if (Number.isFinite(validator?.estimatedAprPct) && validator.estimatedAprPct > 0 && effGwei > 0) {
    const annualGwei = effGwei * (validator.estimatedAprPct / 100);
    return annualGwei / ((365 * 86400) / epochSeconds);
  }

  return null;
}

export function estimateValidatorNextSweep({
  validator,
  sweepContext = null,
  currentEpoch = 0,
  headSlot = 0,
  genesisTime = MAINNET_GENESIS_TIME,
  nowMs = Date.now(),
  spec = DEFAULT_CHAIN_SPEC,
} = {}) {
  const eligibility = classifyValidatorSweepEligibility(validator, currentEpoch, spec);
  const baseCycleSeconds = sweepContext?.cycleDurationSeconds ?? null;

  if (!eligibility.eligible) {
    return {
      eligible: false,
      kind: eligibility.kind,
      reason: eligibility.reason,
      etaSeconds: null,
      etaTimestamp: null,
      estimatedSlot: null,
      estimatedEpoch: null,
      validatorsAhead: null,
      indexDistance: null,
      progressPct: null,
      sweepableExcessEth: 0,
      estimatedPayoutEth: null,
      cycleDurationSeconds: baseCycleSeconds,
      confidence: null,
    };
  }

  const targetIndex = Number(validator?.index);
  if (
    !sweepContext ||
    !Number.isInteger(targetIndex) ||
    targetIndex < 0 ||
    !Number.isInteger(sweepContext.cursorValidatorIndex) ||
    !Number.isInteger(sweepContext.cursorSlot) ||
    !Number.isFinite(sweepContext.totalValidators) ||
    sweepContext.totalValidators <= 0
  ) {
    return {
      eligible: true,
      kind: eligibility.kind,
      reason: "estimating",
      etaSeconds: null,
      etaTimestamp: null,
      estimatedSlot: null,
      estimatedEpoch: null,
      validatorsAhead: null,
      indexDistance: null,
      progressPct: null,
      sweepableExcessEth: eligibility.sweepableExcessGwei / 1e9,
      estimatedPayoutEth: null,
      cycleDurationSeconds: baseCycleSeconds,
      confidence: null,
    };
  }

  const secondsPerSlot = positiveInt(spec?.secondsPerSlot, DEFAULT_CHAIN_SPEC.secondsPerSlot);
  const slotsPerEpoch = positiveInt(spec?.slotsPerEpoch, DEFAULT_CHAIN_SPEC.slotsPerEpoch);
  const localArc =
    sweepContext.localArcs && typeof sweepContext.localArcs === "object"
      ? sweepContext.localArcs[String(targetIndex)] || null
      : null;
  const arc = computeSweepArcEstimate({
    cursorIndex: sweepContext.cursorValidatorIndex,
    targetIndex,
    totalValidators: sweepContext.totalValidators,
    densityBins: sweepContext.densityBins,
    sweepableRatio: sweepContext.sweepableRatio,
    localArc,
    effectiveSweepPerBlock: sweepContext.effectiveSweepPerBlock ?? null,
    observedIndicesPerSlot: sweepContext.observedIndicesPerSlot ?? null,
    spec,
  });

  if (!arc) {
    return {
      eligible: true,
      kind: eligibility.kind,
      reason: "estimating",
      etaSeconds: null,
      etaTimestamp: null,
      estimatedSlot: null,
      estimatedEpoch: null,
      validatorsAhead: null,
      indexDistance: null,
      progressPct: null,
      sweepableExcessEth: eligibility.sweepableExcessGwei / 1e9,
      estimatedPayoutEth: null,
      cycleDurationSeconds: baseCycleSeconds,
      confidence: null,
      precision: null,
    };
  }

  let estimatedSlot = sweepContext.cursorSlot + arc.slotsFromCursor;
  // A validator that is still eligible at headSlot cannot be swept in the past.
  if (Number.isInteger(headSlot) && headSlot > 0 && estimatedSlot <= headSlot) {
    estimatedSlot = headSlot + 1;
  }
  let effectiveKind = eligibility.kind;
  let effectiveReason = eligibility.reason;
  let effectiveExcessGwei = eligibility.sweepableExcessGwei;

  if (eligibility.waitUntilEpoch !== null) {
    const minSlot = eligibility.waitUntilEpoch * slotsPerEpoch;
    if (estimatedSlot < minSlot) {
      if (eligibility.partialBeforeExit) {
        effectiveKind = "partial";
        effectiveReason = "active_partial";
        effectiveExcessGwei = eligibility.partialExcessGwei || 0;
      } else {
        const extraCycles = Math.ceil((minSlot - estimatedSlot) / arc.cycleSlots);
        estimatedSlot += extraCycles * arc.cycleSlots;
      }
    }
  }

  const remainingSlots = Math.max(0, estimatedSlot - headSlot);
  const headSlotTimeMs = (genesisTime + headSlot * secondsPerSlot) * 1000;
  const etaTimestampMs = (genesisTime + estimatedSlot * secondsPerSlot) * 1000;
  // Use wall-clock difference when headSlot matches real time; fall back to slot delta
  // when headSlot is synthetic/historical or the node is lagging.
  const isNearLiveHead =
    Number.isFinite(nowMs) && Math.abs(nowMs - headSlotTimeMs) <= 10 * 60 * 1000;
  const etaSeconds = isNearLiveHead
    ? Math.max(0, Math.round((etaTimestampMs - nowMs) / 1000))
    : remainingSlots * secondsPerSlot;

  const estimatedEpoch = Math.floor(estimatedSlot / slotsPerEpoch);
  const status = String(validator?.status || "").toLowerCase();
  const rewardPerEpochGwei = estimateValidatorRewardPerEpochGwei(validator, spec);
  let estimatedPayoutEth = null;

  if (effectiveKind === "full") {
    if (status === "active_exiting" || status === "active_slashed") {
      const exitEpoch = parseFiniteEpoch(validator?.exitEpoch);
      const earningEpochs =
        exitEpoch !== null
          ? Math.max(0, Math.min(estimatedEpoch, exitEpoch) - currentEpoch)
          : Math.max(0, etaSeconds / (slotsPerEpoch * secondsPerSlot));
      const extraGwei =
        rewardPerEpochGwei !== null ? Math.max(0, rewardPerEpochGwei * earningEpochs) : 0;
      estimatedPayoutEth = (effectiveExcessGwei + extraGwei) / 1e9;
    } else {
      // Exited / withdrawal_possible validators no longer accrue attestation rewards.
      estimatedPayoutEth = effectiveExcessGwei / 1e9;
    }
  } else if (status === "pending_initialized" || status === "pending_queued") {
    estimatedPayoutEth = effectiveExcessGwei / 1e9;
  } else if (rewardPerEpochGwei !== null) {
    const remainingEpochs = Math.max(0, etaSeconds / (slotsPerEpoch * secondsPerSlot));
    estimatedPayoutEth = (effectiveExcessGwei + rewardPerEpochGwei * remainingEpochs) / 1e9;
  }

  return {
    eligible: true,
    kind: effectiveKind,
    reason: effectiveReason,
    etaSeconds,
    etaTimestamp: new Date(etaTimestampMs).toISOString(),
    estimatedSlot,
    estimatedEpoch,
    validatorsAhead: Math.max(0, Math.round(arc.sweepableAhead)),
    indexDistance: arc.indexDistance,
    progressPct: arc.progressPct,
    sweepableExcessEth: effectiveExcessGwei / 1e9,
    estimatedPayoutEth,
    cycleDurationSeconds: arc.cycleDurationSeconds,
    confidence: arc.precision === "exact" || arc.precision === "local" ? "high" : sweepContext.confidence || "medium",
    precision: arc.precision || "global",
  };
}

function createMemoryGuard() {
  const gib = 1024 ** 3;
  let host = false;
  let highRss = false;
  let recoveringSince = null;
  let lastCheck = null;
  return ({ rss, available, total }, now) => {
    const fraction = total > 0 && available != null && available <= total ? available / total : null;
    if (fraction !== null && fraction <= 0.10) host = true;
    if (rss >= 16 * gib) highRss = true;
    if (!host && !highRss) return null;
    // Missing samples cannot clear a previous high reading.
    const healthy = (!host || fraction >= 0.15) && (!highRss || (rss > 0 && rss <= 14 * gib));
    if (!healthy || now - lastCheck > 45_000) recoveringSince = null;
    lastCheck = now;
    if (healthy) {
      recoveringSince ??= now;
      if (now - recoveringSince >= 60_000) {
        host = highRss = false;
        recoveringSince = null;
        return null;
      }
      return "recovering";
    }
    return host ? "host" : "consensus";
  };
}

function metricFinality(signals, headSlot, spec) {
  const { head, finalized, processedFinalized, justified } = signals;
  // Prysm's justified checkpoint describes the processed state. Only combine
  // it with head finality for a nearby head in the same epoch.
  if (![head, finalized, justified].every((n) => Number.isSafeInteger(n) && n > 0) ||
      head > headSlot || headSlot - head > 3 ||
      Math.floor(head / spec.slotsPerEpoch) !== Math.floor(headSlot / spec.slotsPerEpoch) ||
      (processedFinalized != null && processedFinalized !== finalized) ||
      finalized > justified || justified > Math.floor(head / spec.slotsPerEpoch)) return null;
  return { data: { finalized: { epoch: finalized }, current_justified: { epoch: justified } } };
}

function healthyMetricHead(signals, genesis, spec, now) {
  if (!genesis || !spec || !signals.advancing) return false;
  const { head, clockSlot, sampledAt, justified, finalized } = signals;
  const age = now / 1000 - sampledAt;
  if (!Number.isFinite(age) || age < -2 || age > 30 || !Number.isSafeInteger(clockSlot) ||
      !metricFinality(signals, head, spec)) return false;
  const clock = computeClockPosition(genesis, now, spec);
  const sampleSlot = Math.floor((sampledAt - genesis) / spec.secondsPerSlot);
  return head <= clockSlot && clockSlot - head <= 2 && Math.abs(sampleSlot - clockSlot) <= 2 &&
    head <= clock.slot && clock.slot - head <= 3 && Math.floor(head / spec.slotsPerEpoch) === clock.epoch &&
    justified - finalized <= 2 && clock.epoch - finalized <= 4;
}

export function createBeaconClient({
  store,
  fetchImpl = fetchBeacon,
  execution = null,
  beaconSignals = null,
  validatorCommittee = null,
  validatorPerformance = null,
  nowImpl = () => Date.now(),
} = {}) {
  let cachedBaseUrl = null;
  let cachedGenesisTime = null;
  let cachedSpec = null;
  let chainIdKnown = false;
  let lastParticipationEpoch = null;
  let cachedDuties = null;
  let cachedCommittee = null;
  let retryCommitteeAt = 0;
  let retryDutiesAt = 0;
  let cachedVersion = null;
  let cachedValidators = [];
  let validatorRead = null;
  let memoryGuard = createMemoryGuard();
  let confirmedHead = null;
  let optionalAllowed = false;
  let cooldownUntil = 0;
  let cooldownMs = 0;
  let requestQueue = Promise.resolve();
  let lastPerformanceEpoch = null;
  let lastExecutionRpcUrl = null;
  let lastObservedHeadSlot = null;
  let cachedSweepCursor = null;
  let lastSweepCursorAttemptMs = 0;
  let cachedRegistryProfile = null;
  let lastRegistryProbeAttemptMs = 0;
  let registryProbeInFlight = null;
  let recentSweepPayloadObs = [];
  let cursorHistory = [];
  let lastNextWatchedEtaSeconds = null;
  let lastNextWatchedSlot = null;
  const localArcCache = new Map();
  const localArcInFlight = new Map();
  const localArcLastAttemptMs = new Map();
  const lastObservedBalanceByIndex = new Map();

  function resetCachesForUrl(baseUrl) {
    if (baseUrl !== cachedBaseUrl) {
      cachedBaseUrl = baseUrl;
      cachedGenesisTime = null;
      cachedSpec = null;
      chainIdKnown = false;
      lastParticipationEpoch = null;
      cachedDuties = null;
      cachedCommittee = null;
      retryCommitteeAt = 0;
      retryDutiesAt = 0;
      cachedVersion = null;
      cachedValidators = [];
      validatorRead = null;
      memoryGuard = createMemoryGuard();
      confirmedHead = null;
      optionalAllowed = false;
      cooldownUntil = 0;
      cooldownMs = 0;
      lastPerformanceEpoch = null;
      lastObservedHeadSlot = null;
      cachedSweepCursor = null;
      lastSweepCursorAttemptMs = 0;
      cachedRegistryProfile = null;
      lastRegistryProbeAttemptMs = 0;
      registryProbeInFlight = null;
      recentSweepPayloadObs = [];
      cursorHistory = [];
      lastNextWatchedEtaSeconds = null;
      lastNextWatchedSlot = null;
      localArcCache.clear();
      localArcInFlight.clear();
      localArcLastAttemptMs.clear();
      lastObservedBalanceByIndex.clear();
    }
  }

  function canQuery(baseUrl = cachedBaseUrl) {
    return optionalAllowed && baseUrl === cachedBaseUrl && nowImpl() >= cooldownUntil;
  }

  function coolDown() {
    confirmedHead = null;
    const now = nowImpl();
    if (now < cooldownUntil) return;
    if (now - cooldownUntil > MAX_COOLDOWN_MS) cooldownMs = 0;
    cooldownMs = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, cooldownMs * 2));
    cooldownUntil = now + cooldownMs;
  }

  // A client timeout doesn't guarantee that the node stopped work. Serialize even
  // detached sweep probes and recheck health before each queued request starts.
  function fetchOptional(url, options) {
    const baseUrl = cachedBaseUrl;
    const run = async () => {
      if (!canQuery(baseUrl) || store.getEffectiveBeaconUrl() !== baseUrl || !url.startsWith(baseUrl + "/")) {
        throw new Error("Beacon requests paused");
      }
      try {
        const result = await fetchImpl(url, options);
        if (result?.execution_optimistic === true) {
          throw new Error("Beacon response is execution optimistic");
        }
        return result;
      } catch (err) {
        if (cachedBaseUrl === baseUrl &&
            (!err.status || err.status === 408 || err.status === 429 || err.status >= 500)) {
          coolDown();
        }
        throw err;
      }
    };
    const result = requestQueue.then(run);
    requestQueue = result.catch(() => {});
    return result;
  }

  async function probeValidatorBatches(baseUrl, ids) {
    const unique = [...new Set(ids.filter((n) => Number.isInteger(n) && n >= 0))].sort(
      (a, b) => a - b,
    );
    const items = [];
    for (let i = 0; i < unique.length; i += 40) {
      const res = await probeValidatorBatch(baseUrl, unique.slice(i, i + 40));
      if (!res.valid) return { valid: false, items: [] };
      items.push(...res.items);
    }
    return { valid: true, items };
  }

  async function probeValidatorBatch(baseUrl, ids) {
    const unique = [...new Set(ids.filter((n) => Number.isInteger(n) && n >= 0))].sort(
      (a, b) => a - b,
    );
    if (unique.length === 0) return { valid: false, presentSet: new Set(), items: [] };
    const requestedSet = new Set(unique);
    const query = unique.map((id) => `id=${id}`).join("&");
    const res = await fetchOptional(`${baseUrl}/eth/v1/beacon/states/head/validators?${query}`);
    const data = Array.isArray(res?.data) ? res.data : null;
    if (!data) return { valid: false, presentSet: new Set(), items: [] };
    const presentSet = new Set();
    for (const item of data) {
      const idx = Number(item?.index);
      // If the endpoint ignores ?id= filtering and returns unrequested validators, abort cleanly.
      if (!Number.isInteger(idx) || !requestedSet.has(idx)) {
        return { valid: false, presentSet: new Set(), items: [] };
      }
      presentSet.add(idx);
    }
    return { valid: true, presentSet, items: data };
  }

  async function probeSingleValidatorExists(baseUrl, id) {
    try {
      const res = await fetchOptional(`${baseUrl}/eth/v1/beacon/states/head/validators/${id}`);
      const returnedIdx = Number(res?.data?.index);
      return Number.isInteger(returnedIdx) && returnedIdx === id;
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) return false;
      throw err;
    }
  }

  async function probeTotalValidatorsSingleId(baseUrl, minKnownIndex = 0) {
    let lo = Math.max(0, Math.floor(minKnownIndex));
    if (!(await probeSingleValidatorExists(baseUrl, lo))) {
      if (lo === 0 || !(await probeSingleValidatorExists(baseUrl, 0))) return null;
      lo = 0;
    }

    let step = lo > 0 ? Math.max(65536, Math.round(lo / 4)) : 65536;
    let hi = null;
    for (let i = 0; i < 12; i += 1) {
      const candidate = lo + step;
      if (await probeSingleValidatorExists(baseUrl, candidate)) {
        lo = candidate;
        step *= 2;
      } else {
        hi = candidate;
        break;
      }
    }
    if (hi === null) return null;

    for (let i = 0; i < 16 && hi - lo > 500; i += 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (mid <= lo || mid >= hi) break;
      if (await probeSingleValidatorExists(baseUrl, mid)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }

    const totalValidators = hi === lo + 1 ? lo + 1 : Math.max(lo + 1, Math.round((lo + hi) / 2));
    return { lo, hi, totalValidators };
  }

  async function probeRegistrySweepProfile(baseUrl, { currentEpoch, spec, minKnownIndex = 0 }) {
    let lo = 0;
    let hi = null;
    let totalValidators = null;

    // 1. Try fast single-request batch bracket probe; if the Beacon node rejects out-of-range
    // indices with HTTP 400 (e.g. Prysm), fall back to single-ID binary search.
    let batchBracketSucceeded = false;
    try {
      const coarse = await probeValidatorBatch(baseUrl, COARSE_REGISTRY_PROBES);
      if (!coarse.valid) return null;
      if (coarse.presentSet.has(0)) {
        for (const id of COARSE_REGISTRY_PROBES) {
          if (coarse.presentSet.has(id)) {
            lo = id;
          } else if (id > lo) {
            hi = id;
            break;
          }
        }

        let expandSteps = 0;
        while (hi === null && expandSteps < 4) {
          expandSteps += 1;
          const nextProbes = [lo * 2, lo * 3, lo * 4];
          const ext = await probeValidatorBatch(baseUrl, [0, ...nextProbes]);
          if (!ext.valid) {
            hi = null;
            break;
          }
          for (const id of nextProbes) {
            if (ext.presentSet.has(id)) {
              lo = id;
            } else {
              hi = id;
              break;
            }
          }
        }

        if (hi !== null) {
          for (let round = 0; round < 2 && hi - lo > 500; round += 1) {
            const span = hi - lo;
            const steps = Math.min(32, span - 1);
            if (steps <= 0) break;
            const probes = [];
            for (let k = 1; k <= steps; k += 1) {
              const candidate = lo + Math.floor((k * span) / (steps + 1));
              if (candidate > lo && candidate < hi) probes.push(candidate);
            }
            if (probes.length === 0) break;
            const refined = await probeValidatorBatch(baseUrl, probes);
            if (!refined.valid) break;
            const sortedProbes = [...new Set(probes)].sort((a, b) => a - b);
            let nextLo = lo;
            let nextHi = hi;
            for (const id of sortedProbes) {
              if (refined.presentSet.has(id)) {
                nextLo = id;
              } else {
                nextHi = id;
                break;
              }
            }
            lo = nextLo;
            hi = nextHi;
          }

          if (hi - lo > 1 && hi - lo <= 32) {
            const exactProbes = [];
            for (let id = lo + 1; id < hi; id += 1) exactProbes.push(id);
            const exactRes = await probeValidatorBatch(baseUrl, exactProbes);
            if (exactRes.valid) {
              for (const id of exactProbes) {
                if (exactRes.presentSet.has(id)) lo = id;
                else {
                  hi = id;
                  break;
                }
              }
            }
          }

          totalValidators = hi === lo + 1 ? lo + 1 : Math.max(lo + 1, Math.round((lo + hi) / 2));
          batchBracketSucceeded = true;
        }
      }
    } catch (err) {
      if (err?.status !== 400 && err?.status !== 404) {
        return null;
      }
    }

    if (!batchBracketSucceeded) {
      const single = await probeTotalValidatorsSingleId(baseUrl, minKnownIndex).catch(() => null);
      if (!single) return null;
      lo = single.lo;
      hi = single.hi;
      totalValidators = single.totalValidators;
    }

    // 2. Stratified sample across [0, lo] (strictly <= confirmed upper index so strict
    // Beacon nodes like Prysm never reject any sampled ID as out of range).
    const maxSampleIdx = Math.max(0, Math.min(lo, totalValidators - 1));
    const sampleSpan = maxSampleIdx + 1;
    const sampleTarget = Math.min(GLOBAL_REGISTRY_SAMPLE_TARGET, sampleSpan);
    const sampleIds = [];
    for (let k = 0; k < sampleTarget; k += 1) {
      sampleIds.push(Math.min(maxSampleIdx, Math.floor(((k + 0.5) * sampleSpan) / sampleTarget)));
    }
    const batchRes = await probeValidatorBatches(baseUrl, sampleIds);
    if (!batchRes.valid) return null;
    const sampleItems = batchRes.items;
    if (sampleItems.length === 0) return null;

    const numBins = Math.min(GLOBAL_DENSITY_BINS, Math.max(1, Math.floor(sampleItems.length / 4)));
    const binTotals = new Array(numBins).fill(0);
    const binSweepable = new Array(numBins).fill(0);
    let totalSweepable = 0;

    for (const item of sampleItems) {
      const idx = Number(item.index);
      const bin = Math.min(numBins - 1, Math.floor((idx / totalValidators) * numBins));
      binTotals[bin] += 1;
      if (isValidatorSweepEligibleForSampling(item, currentEpoch, spec)) {
        binSweepable[bin] += 1;
        totalSweepable += 1;
      }
    }

    const sweepableRatio = totalSweepable / sampleItems.length;
    const densityBins = binTotals.map((count, i) =>
      count > 0 ? binSweepable[i] / count : sweepableRatio,
    );
    const cycle = computeSweepCycleSeconds({
      totalValidators,
      densityBins,
      sweepableRatio,
      spec,
    });

    return {
      totalValidators,
      confirmedMaxIndex: maxSampleIdx,
      estimatedSweepableValidators: Math.round(totalValidators * sweepableRatio),
      sweepableRatio,
      densityBins,
      sampleSize: sampleItems.length,
      cycleDurationSeconds: cycle?.cycleDurationSeconds ?? null,
      sampledAt: new Date(nowImpl()).toISOString(),
      confidence: sampleItems.length >= 64 ? "high" : "medium",
    };
  }

  async function probeLocalArcSweepables(
    baseUrl,
    { cursorIndex, targetIndex, totalValidators, confirmedMaxIndex = null, currentEpoch, spec },
  ) {
    const effectiveTotal = Math.max(
      Math.round(totalValidators),
      cursorIndex + 1,
      targetIndex + 1,
    );
    const indexDistance = circularForwardDistance(cursorIndex, targetIndex, effectiveTotal);
    if (!Number.isInteger(indexDistance) || indexDistance <= 0) return null;

    const span = indexDistance - 1;
    const sampledAtMs = nowImpl();
    if (span === 0) {
      return {
        exact: true,
        targetIndex,
        probeCursorIndex: cursorIndex,
        probeIndexDistance: indexDistance,
        sweepableIndices: [],
        sampledAtMs,
      };
    }

    const maxSafeIdx = Math.max(
      Number.isInteger(confirmedMaxIndex) ? confirmedMaxIndex : -1,
      cursorIndex,
      targetIndex,
    );

    if (span <= LOCAL_ARC_EXACT_MAX_DISTANCE) {
      const allIds = [];
      for (let k = 1; k <= span; k += 1) {
        allIds.push((cursorIndex + k) % effectiveTotal);
      }
      const safeIds = allIds.filter((id) => maxSafeIdx < 0 || id <= maxSafeIdx);
      const res = await probeValidatorBatches(baseUrl, safeIds).catch(() => ({
        valid: false,
        items: [],
      }));
      if (!res.valid) return null;
      if (safeIds.length === span && res.items.length === span) {
        const sweepableIndices = [];
        for (const item of res.items) {
          if (isValidatorSweepEligibleForSampling(item, currentEpoch, spec)) {
            const idx = Number(item.index);
            if (Number.isInteger(idx)) sweepableIndices.push(idx);
          }
        }
        return {
          exact: true,
          targetIndex,
          probeCursorIndex: cursorIndex,
          probeIndexDistance: indexDistance,
          sweepableIndices,
          sampledAtMs,
        };
      }
      if (res.items.length === 0) return null;
      // Partial return near wrap-around boundary: fall back to local density bins
      const sweepableCount = res.items.filter((item) =>
        isValidatorSweepEligibleForSampling(item, currentEpoch, spec),
      ).length;
      const ratio = sweepableCount / res.items.length;
      return {
        exact: false,
        targetIndex,
        probeCursorIndex: cursorIndex,
        probeIndexDistance: indexDistance,
        densityBins: [ratio],
        sweepableRatio: ratio,
        sampleSize: res.items.length,
        sampledAtMs,
      };
    }

    const sampleTarget = Math.min(LOCAL_ARC_SAMPLE_TARGET, span);
    const sampleIds = [];
    for (let k = 0; k < sampleTarget; k += 1) {
      const offset = 1 + Math.floor(((k + 0.5) * span) / sampleTarget);
      const id = (cursorIndex + offset) % effectiveTotal;
      if (maxSafeIdx < 0 || id <= maxSafeIdx) {
        sampleIds.push(id);
      }
    }
    if (sampleIds.length === 0) return null;

    const res = await probeValidatorBatches(baseUrl, sampleIds).catch(() => ({
      valid: false,
      items: [],
    }));
    if (!res.valid || res.items.length === 0) return null;

    const numBins = Math.min(6, Math.max(1, Math.floor(res.items.length / 10)));
    const binTotals = new Array(numBins).fill(0);
    const binSweepable = new Array(numBins).fill(0);
    let totalSweepable = 0;

    for (const item of res.items) {
      const idx = Number(item.index);
      const off = circularForwardDistance(cursorIndex, idx, effectiveTotal);
      if (off === null || off <= 0 || off >= indexDistance) continue;
      const bin = Math.min(numBins - 1, Math.floor(((off - 1) / Math.max(1, span)) * numBins));
      binTotals[bin] += 1;
      if (isValidatorSweepEligibleForSampling(item, currentEpoch, spec)) {
        binSweepable[bin] += 1;
        totalSweepable += 1;
      }
    }

    const counted = binTotals.reduce((a, b) => a + b, 0);
    if (counted === 0) return null;
    const sweepableRatio = totalSweepable / counted;
    const densityBins = binTotals.map((count, i) =>
      count > 0 ? binSweepable[i] / count : sweepableRatio,
    );

    return {
      exact: false,
      targetIndex,
      probeCursorIndex: cursorIndex,
      probeIndexDistance: indexDistance,
      densityBins,
      sweepableRatio,
      sampleSize: counted,
      sampledAtMs,
    };
  }

  function resolveLocalArcForCursor(entry, cursorIndex, targetIndex, totalValidators) {
    if (!entry) return null;
    const currentDistance = circularForwardDistance(cursorIndex, targetIndex, totalValidators);
    if (currentDistance === null || currentDistance <= 0 || currentDistance > entry.probeIndexDistance) {
      return null;
    }
    if (entry.exact) {
      let sweepableAhead = 0;
      for (const idx of entry.sweepableIndices || []) {
        const d = circularForwardDistance(cursorIndex, idx, totalValidators);
        if (d !== null && d > 0 && d < currentDistance) {
          sweepableAhead += 1;
        }
      }
      return {
        exact: true,
        sweepableAhead,
        indexDistance: currentDistance,
      };
    }
    return {
      exact: false,
      densityBins: entry.densityBins,
      sweepableRatio: entry.sweepableRatio,
      sampleSize: entry.sampleSize,
      probeIndexDistance: entry.probeIndexDistance,
      indexDistance: currentDistance,
    };
  }

  function computeEffectiveSweepPerBlock(nowMs, spec) {
    recentSweepPayloadObs = recentSweepPayloadObs.filter(
      (o) => nowMs - o.observedAtMs <= SWEEP_PAYLOAD_OBS_TTL_MS,
    );
    if (recentSweepPayloadObs.length === 0) return null;
    const maxW = positiveInt(spec?.maxWithdrawalsPerPayload, DEFAULT_CHAIN_SPEC.maxWithdrawalsPerPayload);
    const maxPending = positiveInt(
      spec?.maxPendingPartialsPerWithdrawalsSweep,
      DEFAULT_CHAIN_SPEC.maxPendingPartialsPerWithdrawalsSweep,
    );
    const minSweepW = Math.max(1, maxW - maxPending);
    let weightedSum = 0;
    let weightTotal = 0;
    for (let i = 0; i < recentSweepPayloadObs.length; i += 1) {
      const w = i + 1;
      weightedSum += recentSweepPayloadObs[i].sweepCount * w;
      weightTotal += w;
    }
    if (weightTotal <= 0) return null;
    const avg = weightedSum / weightTotal;
    return Math.max(minSweepW, Math.min(maxW, Math.round(avg * 10) / 10));
  }

  function computeObservedIndicesPerSlot(nowMs, totalValidators, spec) {
    if (!Number.isFinite(totalValidators) || totalValidators <= 0) return null;
    cursorHistory = cursorHistory.filter((o) => nowMs - o.observedAtMs <= CURSOR_HISTORY_TTL_MS);
    if (cursorHistory.length < 2) return null;
    const latest = cursorHistory[cursorHistory.length - 1];
    const maxScan = positiveInt(
      spec?.maxValidatorsPerWithdrawalsSweep,
      DEFAULT_CHAIN_SPEC.maxValidatorsPerWithdrawalsSweep,
    );
    for (let i = 0; i < cursorHistory.length - 1; i += 1) {
      const prev = cursorHistory[i];
      const deltaSlots = latest.slot - prev.slot;
      if (deltaSlots < 5 || deltaSlots > 150) continue;
      if (latest.validatorIndex === prev.validatorIndex) continue;
      const deltaIdx = circularForwardDistance(prev.validatorIndex, latest.validatorIndex, totalValidators);
      if (deltaIdx !== null && deltaIdx > 0 && deltaIdx <= deltaSlots * maxScan) {
        return deltaIdx / deltaSlots;
      }
    }
    return null;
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

    const validators = [];
    for (const batch of batches) {
      const query = batch.map((id) => `id=${encodeURIComponent(id)}`).join("&");
      const res = await fetchOptional(`${baseUrl}/eth/v1/beacon/states/head/validators?${query}`);
      validators.push(...(res?.data || []));
    }
    return validators;
  }

  // Price tips and MEV via the execution client. Only fetch block metadata
  // when absent from the existing proposal record.
  async function enrichProposalRewards(baseUrl, scannedBlockSlots) {
    const proposals = store.getState().history.proposals || [];
    const now = nowImpl();
    const backoff = (attempts) => now + 60_000 * 2 ** Math.min(attempts, 6);
    const due = (nextAt) => !nextAt || now >= nextAt;

    const elUrl = execution?.isConfigured?.() ? store.getEffectiveExecutionRpcUrl?.() || "configured" : "";
    if (elUrl !== lastExecutionRpcUrl) {
      // URL changed (or was just added): retry anything that previously failed.
      for (const p of proposals) {
        delete p.elAttempts;
        delete p.elNextTryAt;
        delete p.elError;
      }
      lastExecutionRpcUrl = elUrl;
    }

    let beaconBudget = 1;
    for (const p of proposals) {
      if (beaconBudget <= 0 || !canQuery()) break;
      if (p.status !== "proposed") continue;
      const needsBlock =
        Boolean(elUrl) &&
        !p.blockNumber &&
        !scannedBlockSlots.has(p.slot) &&
        (p.blockAttempts || 0) < 8 &&
        due(p.blockNextTryAt);
      if (!needsBlock) continue;
      beaconBudget -= 1;
      const patch = { slot: p.slot, validatorIndex: p.validatorIndex };
      try {
        const info = extractExecutionBlockInfo(await fetchOptional(`${baseUrl}/eth/v2/beacon/blocks/${p.slot}`));
        if (!info.blockNumber) throw new Error("No execution payload");
        Object.assign(patch, info);
      } catch {
        patch.blockAttempts = (p.blockAttempts || 0) + 1;
        patch.blockNextTryAt = backoff(patch.blockAttempts);
      }
      store.recordProposal(patch);
    }

    if (!elUrl) return;
    let elBudget = 2;
    for (const p of store.getState().history.proposals || []) {
      if (elBudget <= 0) break;
      if (p.status !== "proposed" || !p.blockNumber || p.elRewardGwei !== undefined) continue;
      if ((p.elAttempts || 0) >= 8 || !due(p.elNextTryAt)) continue;
      elBudget -= 1;
      try {
        const reward = await execution.getProposalExecutionReward(p.blockNumber, { expectedHash: p.blockHash });
        store.recordProposal({ slot: p.slot, validatorIndex: p.validatorIndex, ...reward, elError: undefined });
      } catch (err) {
        const attempts = (p.elAttempts || 0) + 1;
        store.recordProposal({
          slot: p.slot,
          validatorIndex: p.validatorIndex,
          elAttempts: attempts,
          elNextTryAt: backoff(attempts),
          elError: String(err?.message || "Execution RPC error").slice(0, 160),
        });
      }
    }
  }

  async function collectSnapshot() {
    const baseUrl = store.getEffectiveBeaconUrl();
    resetCachesForUrl(baseUrl);
    optionalAllowed = false;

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
        withdrawalSweep: null,
        validators: [],
        proposals: store.getState().history.proposals,
        withdrawals: store.getState().history.withdrawals,
      };
    }

    const signals = beaconSignals ? await beaconSignals().catch(() => null) || {} : {};
    const memoryPressure = memoryGuard(signals, nowImpl());
    try {
      // Establish a direct baseline per endpoint. After any failed or unhealthy
      // check, only the node itself may clear the fault.
      const metricSync = confirmedHead !== null && signals.head >= confirmedHead &&
        healthyMetricHead(signals, cachedGenesisTime, cachedSpec, nowImpl());
      const syncData = metricSync
        ? { head_slot: signals.head }
        : (await fetchImpl(`${baseUrl}/eth/v1/node/syncing`))?.data;
      if (!Number.isSafeInteger(Number(syncData?.head_slot)) || Number(syncData.head_slot) < 0 ||
          (!metricSync && typeof syncData.is_syncing !== "boolean")) {
        throw new Error("Invalid Beacon sync status");
      }
      const [versionRes, genesisRes, specRes] = await Promise.all([
        signals.version || memoryPressure ? null : cachedVersion && nowImpl() < cachedVersion.expires
          ? cachedVersion.response
          : fetchImpl(`${baseUrl}/eth/v1/node/version`).catch(() => null),
        cachedGenesisTime || memoryPressure
          ? null
          : fetchImpl(`${baseUrl}/eth/v1/beacon/genesis`).catch(() => null),
        cachedSpec || memoryPressure
          ? null
          : fetchImpl(`${baseUrl}/eth/v1/config/spec`).catch(() => null),
      ]);

      if (versionRes?.data?.version && cachedVersion?.response !== versionRes) {
        cachedVersion = { response: versionRes, expires: nowImpl() + 3600_000 };
      }
      if (!cachedSpec && specRes?.data) {
        cachedSpec = parseChainSpec(specRes.data);
        chainIdKnown = Number(specRes.data.DEPOSIT_CHAIN_ID) === cachedSpec.depositChainId;
      }
      const spec = cachedSpec || DEFAULT_CHAIN_SPEC;

      const genesisTime = Number(genesisRes?.data?.genesis_time);
      if (Number.isFinite(genesisTime) && genesisTime > 1_500_000_000) {
        cachedGenesisTime = genesisTime;
      }

      const effectiveGenesis = cachedGenesisTime || MAINNET_GENESIS_TIME;
      const clock = computeClockPosition(effectiveGenesis, nowImpl(), spec);
      const fromMetrics = metricFinality(signals, Number(syncData.head_slot), spec);
      const finalityRes = fromMetrics || (memoryPressure ? null :
        await fetchImpl(`${baseUrl}/eth/v1/beacon/states/head/finality_checkpoints`));
      const syncHealth = evaluateBeaconSyncHealth({
        syncData,
        finalityData: finalityRes?.data || {},
        clock,
        spec,
      });
      const {
        headSlot,
        currentEpoch,
        syncDistance,
        reportedSyncDistance,
        clockSlotLag,
        isSyncing,
        reportedIsSyncing,
        headStale,
        isOptimistic,
        elOffline,
        justifiedEpoch,
        finalizedEpoch,
        finalityGap,
        clockFinalityLag,
        finalityStale,
        finalityHealthy,
      } = syncHealth;

      const { validators: watched } = store.getState();
      // A stale head can report is_syncing=false. Avoid asking for past duties or
      // recording stale balances even when the node claims to be caught up.
      const healthy = headSlot > 0 && currentEpoch === clock.epoch && !isSyncing &&
        !isOptimistic && !elOffline && syncDistance <= 4 && finalityHealthy;
      confirmedHead = healthy ? headSlot : null;
      optionalAllowed = !memoryPressure && healthy;
      // The sampled head can trail a live balance read. Cover the intervening
      // slots when looking for withdrawals, while retaining the sampled lower
      // bound for the next scan to avoid a gap.
      const observationSlot = metricSync ? clock.slot : headSlot;
      let validators = [];
      let watchedInCommittee = [];
      let withdrawalSweep = null;
      const period = Math.floor(currentEpoch / spec.epochsPerSyncCommitteePeriod);

      const watchKey = watched.join(",");
      const epochSec = spec.slotsPerEpoch * spec.secondsPerSlot;
      const margin = Math.min(60, Math.floor(epochSec / 3));
      const elapsed = clock.slotInEpoch * spec.secondsPerSlot + clock.secondsIntoSlot;
      const reportEpoch = currentEpoch - 2;
      const history = store.getState().history.attestations;

      // A pressure pause can still use the local TSDB and previously resolved keys.
      async function recordVoteReports(rawValidators) {
        if (!validatorPerformance || reportEpoch < 0 || elapsed < margin ||
            lastPerformanceEpoch === currentEpoch || !rawValidators.length) return;
        lastPerformanceEpoch = currentEpoch;
        const pubkeys = rawValidators.map((item) => item.validator?.pubkey);
        const reports = await validatorPerformance(pubkeys, clock).catch(() => new Map());
        for (const item of rawValidators) {
          const idx = String(item.index);
          const report = reports.get(String(item.validator?.pubkey || "").toLowerCase());
          if (!report || report.epoch !== reportEpoch) continue;
          const existing = history[idx]?.find((r) => r.epoch === reportEpoch);
          if (existing && !existing.livenessOnly) continue;
          const { sourceHit, targetHit, headHit } = report;
          const status = sourceHit && targetHit && headHit ? "optimal"
            : sourceHit || targetHit || headHit ? "suboptimal" : "missed";
          const row = { ...report, status, voteSource: "prometheus" };
          store.recordAttestationEpoch(idx, { ...row, efficiencyPct: computeEpochEfficiency(row) });
        }
      }

      if (watched.length > 0 && canQuery()) {
        const nearSweep = (lastNextWatchedEtaSeconds !== null &&
          lastNextWatchedEtaSeconds <= SWEEP_APPROACHING_ETA_SECONDS) ||
          (lastNextWatchedSlot !== null && headSlot >= lastNextWatchedSlot - 2);
        const refreshBalances = validatorRead?.watchKey !== watchKey ||
          nowImpl() - validatorRead.at >= (nearSweep ? 15_000 : 60_000) ||
          headSlot < validatorRead.slot || headSlot - validatorRead.slot >= Math.ceil(60 / spec.secondsPerSlot);
        if (refreshBalances) {
          const at = nowImpl();
          const rows = await fetchWatchedValidators(baseUrl, watched);
          validatorRead = { at, slot: headSlot, watchKey, rows };
        }
        const rawValidators = validatorRead.rows;
        const committeeKey = rawValidators.map((item) => item.validator?.pubkey).join(",");
        if (cachedCommittee?.key && cachedCommittee.key !== committeeKey) cachedCommittee = null;
        if (cachedCommittee?.period !== period && nowImpl() >= retryCommitteeAt) {
          retryCommitteeAt = nowImpl() + MIN_COOLDOWN_MS;
          const startSlot = period * spec.epochsPerSyncCommitteePeriod * spec.slotsPerEpoch;
          const members = validatorCommittee && await validatorCommittee(
            rawValidators.map((item) => item.validator?.pubkey),
            effectiveGenesis + (startSlot + 1) * spec.secondsPerSlot,
          ).catch(() => null);
          if (members) {
            const indices = rawValidators.filter((item) => members.has(item.validator.pubkey.toLowerCase()))
              .map((item) => String(item.index));
            cachedCommittee = { period, key: committeeKey, indices };
          } else {
            const res = await fetchOptional(`${baseUrl}/eth/v1/beacon/states/head/sync_committees`).catch(() => null);
            if (Array.isArray(res?.data?.validators)) cachedCommittee = { period, indices: res.data.validators.map(String) };
          }
          if (cachedCommittee?.period === period) retryCommitteeAt = 0;
        }
        if (cachedDuties?.epoch !== currentEpoch && canQuery() && nowImpl() >= retryDutiesAt &&
            computeClockPosition(effectiveGenesis, nowImpl(), spec).epoch === currentEpoch) {
          retryDutiesAt = nowImpl() + MIN_COOLDOWN_MS;
          const res = await fetchOptional(`${baseUrl}/eth/v1/validator/duties/proposer/${currentEpoch}`).catch(() => null);
          if (Array.isArray(res?.data)) {
            cachedDuties = { epoch: currentEpoch, res };
            retryDutiesAt = 0;
          }
        }
        const proposerRes = cachedDuties?.epoch === currentEpoch ? cachedDuties.res : null;

        const syncSet = new Set(cachedCommittee?.period === period ? cachedCommittee.indices : []);
        const watchedIndices = [];
        let balanceDropDetected = false;
        let checkSmallDrop = false;

        for (const item of rawValidators) {
          const idx = String(item.index);
          watchedIndices.push(idx);
          if (syncSet.has(idx)) watchedInCommittee.push(idx);
          if (!refreshBalances) continue;
          const balanceGwei = Number(item.balance || 0);
          const effectiveBalanceGwei = Number(item.validator?.effective_balance || 0);
          const prevBalance = lastObservedBalanceByIndex.get(idx);
          if (prevBalance > balanceGwei) {
            if (prevBalance - balanceGwei >= 500_000 || nearSweep) balanceDropDetected = true;
            else if (execution?.isConfigured?.()) checkSmallDrop = true;
          }
          lastObservedBalanceByIndex.set(idx, balanceGwei);
          store.recordBalanceSnapshot(idx, {
            ts: validatorRead.at,
            slot: observationSlot,
            epoch: currentEpoch,
            balanceGwei,
            effectiveGwei: effectiveBalanceGwei,
          });
        }

        await recordVoteReports(rawValidators);

        // Only validators without a fresh report need a head-state activity
        // check. Replace this provisional row when the vote report arrives.
        const position = computeClockPosition(effectiveGenesis, nowImpl(), spec);
        const targetEpoch = currentEpoch - 1;
        const midEpoch = Math.floor(spec.slotsPerEpoch / 2);
        const inWindow = position.slotInEpoch >= midEpoch && position.slotInEpoch < spec.slotsPerEpoch - 2;
        if (canQuery() && watchedIndices.length && targetEpoch >= 0 && inWindow &&
            position.epoch === currentEpoch && lastParticipationEpoch !== currentEpoch) {
          lastParticipationEpoch = currentEpoch;
          const missing = watchedIndices.filter((id) => !history[id]?.some(
            (row) => row.epoch === targetEpoch || (row.epoch === reportEpoch && row.voteSource === "prometheus"),
          ));
          if (missing.length) {
            const res = await fetchOptional(`${baseUrl}/eth/v1/validator/liveness/${targetEpoch}`, {
              method: "POST", body: missing,
            }).catch(() => null);
            const requested = new Set(missing);
            for (const row of res?.data || []) {
              const idx = String(row.index);
              if (!requested.has(idx) || typeof row.is_live !== "boolean") continue;
              store.recordAttestationEpoch(idx, {
                epoch: targetEpoch, status: row.is_live ? "live" : "inactive", livenessOnly: true,
              });
            }
          }
        }

        const watchedSet = new Set(watchedIndices);
        const updateSweepCursor = (withdrawals, blkSlot) => {
          if (!Number.isInteger(blkSlot) || blkSlot < 0) return;
          const totalVals = cachedRegistryProfile?.totalValidators ?? null;
          const extracted = extractSweepCursorFromWithdrawals(withdrawals, {
            totalValidators: totalVals,
            maxValidatorsPerSweep: spec.maxValidatorsPerWithdrawalsSweep,
            maxWithdrawalsPerPayload: spec.maxWithdrawalsPerPayload,
            maxPendingPartials: spec.maxPendingPartialsPerWithdrawalsSweep,
          });
          if (!extracted) return;

          const observedAtMs = nowImpl();
          if (extracted.ambiguous) {
            if (cachedSweepCursor && blkSlot > cachedSweepCursor.slot && totalVals) {
              const deltaIdx = circularForwardDistance(
                cachedSweepCursor.validatorIndex,
                extracted.validatorIndex,
                totalVals,
              );
              const maxPossibleAdvance =
                (blkSlot - cachedSweepCursor.slot) * spec.maxValidatorsPerWithdrawalsSweep;
              if (
                deltaIdx === null ||
                extracted.validatorIndex === cachedSweepCursor.validatorIndex ||
                deltaIdx > maxPossibleAdvance
              ) {
                return;
              }
            } else if (!cachedSweepCursor && extracted.totalWithdrawals > 1) {
              return;
            }
          }

          if (extracted.isFullPayload && extracted.sweepCount >= 1) {
            const existingIdx = recentSweepPayloadObs.findIndex((o) => o.slot === blkSlot);
            const obs = {
              slot: blkSlot,
              sweepCount: extracted.sweepCount,
              pendingPartialCount: extracted.pendingPartialCount,
              observedAtMs,
            };
            if (existingIdx >= 0) recentSweepPayloadObs[existingIdx] = obs;
            else recentSweepPayloadObs.push(obs);
            recentSweepPayloadObs.sort((a, b) => a.slot - b.slot);
            if (recentSweepPayloadObs.length > SWEEP_PAYLOAD_OBS_MAX) {
              recentSweepPayloadObs = recentSweepPayloadObs.slice(-SWEEP_PAYLOAD_OBS_MAX);
            }
          }

          const histIdx = cursorHistory.findIndex((o) => o.slot === blkSlot);
          const histEntry = {
            slot: blkSlot,
            validatorIndex: extracted.validatorIndex,
            observedAtMs,
          };
          if (histIdx >= 0) cursorHistory[histIdx] = histEntry;
          else cursorHistory.push(histEntry);
          cursorHistory.sort((a, b) => a.slot - b.slot);
          if (cursorHistory.length > CURSOR_HISTORY_MAX) {
            cursorHistory = cursorHistory.slice(-CURSOR_HISTORY_MAX);
          }

          if (!cachedSweepCursor || blkSlot >= cachedSweepCursor.slot) {
            cachedSweepCursor = {
              slot: blkSlot,
              validatorIndex: extracted.validatorIndex,
              firstSweepIndex: extracted.firstSweepIndex,
              sweepCount: extracted.sweepCount,
              pendingPartialCount: extracted.pendingPartialCount,
              observedAt: new Date(observedAtMs).toISOString(),
            };
          }
        };

        const recordWithdrawals = (withdrawals, slot) => {
          updateSweepCursor(withdrawals, slot);
          for (const w of withdrawals) {
            if (watchedSet.has(String(w.validator_index))) {
              store.recordWithdrawal({
                slot,
                ...(w.index != null ? { withdrawalIndex: String(w.index) } : {}),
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

        const recordBlockWithdrawals = (blk, slot) => {
          const rows = blk?.data?.message?.body?.execution_payload?.withdrawals;
          if (Array.isArray(rows)) recordWithdrawals(rows, slot);
        };

        const readExecutionWithdrawals = async (startSlot, latestOnly = false) => {
          if (!execution?.isConfigured?.() || !execution.getWithdrawalBlocks || !chainIdKnown ||
              !cachedGenesisTime || !canQuery()) return false;
          const blocks = await execution.getWithdrawalBlocks({
            startSlot, headSlot, maxHeadSlot: observationSlot, latestOnly, genesisTime: effectiveGenesis, spec,
          }).catch(() => null);
          if (!blocks?.length || !canQuery()) return false;
          for (const { slot, withdrawals } of blocks) {
            recordWithdrawals(withdrawals, slot);
            scannedBlockSlots.add(slot);
          }
          return true;
        };

        // Check proposer duties in the current epoch and any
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

        let proposalChecks = 0;
        for (const [key, duty] of candidateDuties) {
          const existing = existingProposalByKey.get(key);
          // Skip already-settled past proposals instead of re-fetching full blocks every poll
          if (existing && (existing.status === "proposed" || existing.status === "missed")) {
            continue;
          }

          let status = existing?.status || "scheduled";
          let blockInfo = {};
          if (duty.slot <= headSlot && canQuery() && proposalChecks < 2) {
            proposalChecks++;
            scannedBlockSlots.add(duty.slot);
            try {
              const blk = await fetchOptional(`${baseUrl}/eth/v2/beacon/blocks/${duty.slot}`);
              if (blk?.data) {
                status = "proposed";
                blockInfo = extractExecutionBlockInfo(blk);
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
            ...blockInfo,
            timestamp: new Date(
              (effectiveGenesis + duty.slot * spec.secondsPerSlot) * 1000,
            ).toISOString(),
          });
        }
        if (canQuery()) await enrichProposalRewards(baseUrl, scannedBlockSlots);

        // Cover the time between actual balance reads, including polling jitter.
        // Cap recovery after downtime instead of replaying historical blocks.
        if ((balanceDropDetected || checkSmallDrop) && headSlot > 0 && canQuery()) {
          const window = Math.min(20, Math.ceil(90 / spec.secondsPerSlot));
          const startSlot =
            lastObservedHeadSlot !== null && headSlot > lastObservedHeadSlot
              ? Math.max(lastObservedHeadSlot + 1, observationSlot - window + 1)
              : Math.max(0, headSlot - 2);
          // A small penalty alone should never trigger a burst of full Beacon blocks.
          const observed = await readExecutionWithdrawals(startSlot);
          if (!observed && balanceDropDetected) {
            for (let slot = observationSlot; slot >= startSlot && canQuery(); slot -= 1) {
              if (scannedBlockSlots.has(slot)) continue;
              scannedBlockSlots.add(slot);
              try {
                const blk = await fetchOptional(`${baseUrl}/eth/v2/beacon/blocks/${slot}`);
                recordBlockWithdrawals(blk, slot);
              } catch {
                // Missed slot or pruned block — skip cleanly.
              }
            }
          }
        }
        if (refreshBalances) lastObservedHeadSlot = headSlot;

        // Refresh cached global sweep cursor and validator registry density profile periodically
        // so we can estimate each watched validator's next withdrawal sweep with minimal API load.
        const nowMs = nowImpl();
        const maxKnownIndex = Math.max(
          0,
          cachedSweepCursor?.validatorIndex ?? 0,
          ...watchedIndices.map((idx) => Number(idx)).filter((n) => Number.isInteger(n) && n >= 0),
        );
        const sweepCandidates = rawValidators.filter((item) => classifyValidatorSweepEligibility({
          status: item.status,
          balanceGwei: Number(item.balance || 0),
          effectiveBalanceGwei: Number(item.validator?.effective_balance || 0),
          withdrawalCredentials: item.validator?.withdrawal_credentials,
          withdrawableEpoch: item.validator?.withdrawable_epoch,
        }, currentEpoch, spec).eligible);
        const sampleSweeps = canQuery() && sweepCandidates.length > 0;
        const needsRegistryProbe =
          sampleSweeps &&
          !registryProbeInFlight &&
          ((!cachedRegistryProfile &&
            nowMs - lastRegistryProbeAttemptMs >= REGISTRY_PROBE_RETRY_MS) ||
            (cachedRegistryProfile &&
              nowMs - Date.parse(cachedRegistryProfile.sampledAt || 0) >= REGISTRY_PROBE_TTL_MS &&
              nowMs - lastRegistryProbeAttemptMs >= REGISTRY_PROBE_RETRY_MS));

        const anyWatchedClose =
          Boolean(cachedSweepCursor && cachedRegistryProfile) &&
          sweepCandidates.some((item) => {
            const idx = Number(item.index);
            if (!Number.isInteger(idx) || idx < 0) return false;
            const dist = circularForwardDistance(
              cachedSweepCursor.validatorIndex,
              idx,
              cachedRegistryProfile.totalValidators,
            );
            return dist !== null && dist <= LOCAL_ARC_MAX_DISTANCE;
          });
        const isSweepApproaching = anyWatchedClose || nearSweep;
        const cursorRefreshMs = isSweepApproaching
          ? SWEEP_CURSOR_APPROACHING_REFRESH_MS
          : SWEEP_CURSOR_REFRESH_MS;

        const needsCursorRefresh = sampleSweeps && !scannedBlockSlots.has(headSlot) &&
          (!cachedSweepCursor || headSlot > cachedSweepCursor.slot) &&
          nowMs - lastSweepCursorAttemptMs >= cursorRefreshMs;

        if (needsRegistryProbe) {
          lastRegistryProbeAttemptMs = nowMs;
          const probeTargetUrl = baseUrl;
          registryProbeInFlight = probeRegistrySweepProfile(baseUrl, {
            currentEpoch,
            spec,
            minKnownIndex: maxKnownIndex,
          })
            .then((profile) => {
              if (profile && cachedBaseUrl === probeTargetUrl) {
                cachedRegistryProfile = profile;
              }
              return profile;
            })
            .catch(() => null)
            .finally(() => {
              registryProbeInFlight = null;
            });
        }

        const waitWithCap = (promise, capMs) => {
          if (!promise) return Promise.resolve(null);
          let timer = null;
          return Promise.race([
            promise,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(null), capMs);
              if (typeof timer.unref === "function") timer.unref();
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
        };

        const [, headBlkRes] = await Promise.all([
          registryProbeInFlight ? waitWithCap(registryProbeInFlight, REGISTRY_PROBE_WAIT_MS) : Promise.resolve(null),
          needsCursorRefresh
            ? (async () => {
                lastSweepCursorAttemptMs = nowMs;
                if (await readExecutionWithdrawals(headSlot, true)) return null;
                return fetchOptional(`${baseUrl}/eth/v2/beacon/blocks/head`).catch(() => null);
              })()
            : Promise.resolve(null),
        ]);

        if (headBlkRes?.data) {
          const blkSlot = Number(headBlkRes.data?.message?.slot ?? headSlot);
          recordBlockWithdrawals(headBlkRes, Number.isInteger(blkSlot) ? blkSlot : headSlot);
        }

        // For eligible watched validators approaching the sweep cursor (within 65,536 indices),
        // run a targeted near-field sample (or exact count within 240 indices) so local clusters
        // of active/exited validators don't distort the final countdown.
        const localArcs = {};
        if (cachedSweepCursor && cachedRegistryProfile && canQuery()) {
          const curIdx = cachedSweepCursor.validatorIndex;
          const totalVals = cachedRegistryProfile.totalValidators;
          const approachingTargets = [];
          for (const item of sweepCandidates) {
            const idx = Number(item.index);
            if (!Number.isInteger(idx) || idx < 0) continue;
            const dist = circularForwardDistance(curIdx, idx, totalVals);
            if (dist !== null && dist > 0 && dist <= LOCAL_ARC_MAX_DISTANCE) {
              approachingTargets.push({ targetIndex: idx, dist });
            }
          }
          approachingTargets.sort((a, b) => a.dist - b.dist);

          const activeWaitPromises = [];
          for (const { targetIndex, dist } of approachingTargets.slice(0, LOCAL_ARC_MAX_VALIDATORS)) {
            const existing = localArcCache.get(targetIndex);
            let isValid = false;
            if (existing) {
              const withinArc = dist <= existing.probeIndexDistance;
              if (existing.exact) {
                isValid = withinArc && nowMs - existing.sampledAtMs < LOCAL_ARC_EXACT_TTL_MS;
              } else {
                const crossedIntoExact = dist - 1 <= LOCAL_ARC_EXACT_MAX_DISTANCE;
                const shrankSignificantly = dist < existing.probeIndexDistance * 0.65;
                isValid =
                  withinArc &&
                  !crossedIntoExact &&
                  !shrankSignificantly &&
                  nowMs - existing.sampledAtMs < LOCAL_ARC_SAMPLE_TTL_MS;
              }
            }

            if (!isValid && !localArcInFlight.has(targetIndex)) {
              const lastAttempt = localArcLastAttemptMs.get(targetIndex) || 0;
              if (nowMs - lastAttempt >= LOCAL_ARC_RETRY_MS) {
                localArcLastAttemptMs.set(targetIndex, nowMs);
                const probeTargetUrl = baseUrl;
                const p = probeLocalArcSweepables(baseUrl, {
                  cursorIndex: curIdx,
                  targetIndex,
                  totalValidators: totalVals,
                  confirmedMaxIndex: cachedRegistryProfile.confirmedMaxIndex ?? null,
                  currentEpoch,
                  spec,
                })
                  .then((entry) => {
                    if (entry && cachedBaseUrl === probeTargetUrl) {
                      localArcCache.set(targetIndex, entry);
                    }
                    return entry;
                  })
                  .catch(() => null)
                  .finally(() => {
                    localArcInFlight.delete(targetIndex);
                  });
                localArcInFlight.set(targetIndex, p);
              }
            }

            const inFlight = localArcInFlight.get(targetIndex);
            if (inFlight) activeWaitPromises.push(inFlight);
          }

          if (activeWaitPromises.length > 0) {
            await waitWithCap(Promise.all(activeWaitPromises), LOCAL_ARC_WAIT_MS);
          }

          for (const { targetIndex } of approachingTargets) {
            const resolved = resolveLocalArcForCursor(
              localArcCache.get(targetIndex),
              curIdx,
              targetIndex,
              totalVals,
            );
            if (resolved) {
              localArcs[String(targetIndex)] = resolved;
            }
          }
        }

        const effectiveSweepPerBlock = computeEffectiveSweepPerBlock(nowMs, spec);
        const observedIndicesPerSlot = cachedRegistryProfile
          ? computeObservedIndicesPerSlot(nowMs, cachedRegistryProfile.totalValidators, spec)
          : null;

        const sweepContext =
          cachedSweepCursor && cachedRegistryProfile
            ? {
                cursorValidatorIndex: cachedSweepCursor.validatorIndex,
                cursorSlot: cachedSweepCursor.slot,
                totalValidators: cachedRegistryProfile.totalValidators,
                estimatedSweepableValidators: cachedRegistryProfile.estimatedSweepableValidators,
                sweepableRatio: cachedRegistryProfile.sweepableRatio,
                densityBins: cachedRegistryProfile.densityBins,
                localArcs,
                effectiveSweepPerBlock,
                observedIndicesPerSlot,
                cycleDurationSeconds: cachedRegistryProfile.cycleDurationSeconds,
                confidence: cachedRegistryProfile.confidence,
                sampledAt: cachedRegistryProfile.sampledAt,
              }
            : cachedRegistryProfile
              ? {
                  cursorValidatorIndex: null,
                  cursorSlot: null,
                  totalValidators: cachedRegistryProfile.totalValidators,
                  estimatedSweepableValidators: cachedRegistryProfile.estimatedSweepableValidators,
                  sweepableRatio: cachedRegistryProfile.sweepableRatio,
                  densityBins: cachedRegistryProfile.densityBins,
                  localArcs: {},
                  effectiveSweepPerBlock,
                  observedIndicesPerSlot: null,
                  cycleDurationSeconds: cachedRegistryProfile.cycleDurationSeconds,
                  confidence: cachedRegistryProfile.confidence,
                  sampledAt: cachedRegistryProfile.sampledAt,
                }
              : null;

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
          const recentAtt = attHistory.filter((r) => r.epoch > reportEpoch - 32 && r.epoch < currentEpoch).slice(-32);
          const voteRecords = recentAtt.filter((r) => r.voteSource === "prometheus");
          const mostRecentReport = reportEpoch - (elapsed < margin ? 1 : 0);
          const effectivenessPct = voteRecords.at(-1)?.epoch >= mostRecentReport
            ? computeEffectiveness(voteRecords) : null;
          const rewardStats = computeRewardStats(balHistory, effectiveBalanceGwei, valWithdrawals);
          const withdrawalType = classifyWithdrawalPrefix(item.validator?.withdrawal_credentials);
          const withdrawableEpoch = item.validator?.withdrawable_epoch || null;

          const latest = attHistory.at(-1);
          const latestAttestationEpoch = latest?.epoch ?? null;
          const statusLower = String(item.status || "unknown").toLowerCase();
          const isActiveOnChain = statusLower.includes("active") && !statusLower.includes("slash");
          const expected = latest?.voteSource === "prometheus"
            ? mostRecentReport
            : targetEpoch - (position.slotInEpoch < midEpoch ? 1 : 0);
          const fresh = latest && latest.epoch >= expected && latest.epoch < currentEpoch && latest.status !== "unknown";
          let consecutiveMisses = 0;
          if (fresh && isActiveOnChain) {
            for (let i = attHistory.length - 1; i >= 0; i -= 1) {
              const row = attHistory[i];
              if (row.epoch !== latest.epoch - consecutiveMisses ||
                  (row.status !== "missed" && row.status !== "inactive")) break;
              consecutiveMisses += 1;
            }
          }
          const liveness = !isActiveOnChain ? null : !fresh ? "unknown"
            : consecutiveMisses >= 2 ? "offline" : consecutiveMisses ? "inactive" : "online";

          const validatorObj = {
            index: idx,
            pubkey: item.validator?.pubkey || "",
            group:
              typeof store.getValidatorGroup === "function"
                ? store.getValidatorGroup(idx, item.validator?.pubkey || "")
                : "",
            status: item.status || "unknown",
            liveness,
            latestAttestationEpoch,
            balanceEth: balanceGwei / 1e9,
            balanceGwei,
            effectiveBalanceEth: effectiveBalanceGwei / 1e9,
            effectiveBalanceGwei,
            slashed: Boolean(item.validator?.slashed),
            activationEpoch: item.validator?.activation_epoch || null,
            exitEpoch: item.validator?.exit_epoch || null,
            withdrawableEpoch,
            withdrawalType,
            withdrawalAddress: extractWithdrawalAddress(item.validator?.withdrawal_credentials),
            inSyncCommittee: syncSet.has(idx),
            effectivenessPct,
            voteEpochCount: voteRecords.length,
            participationSource: fresh ? (latest.voteSource || (latest.livenessOnly ? "liveness" : "archive")) : null,
            consecutiveMisses,
            attestations: recentAtt,
            attestationHistoryCount:
              typeof store.getAttestationHistoryCount === "function"
                ? store.getAttestationHistoryCount(idx)
                : attHistory.length,
            balanceHistory: balHistory.slice(-48),
            delta24hEth: rewardStats.delta24hGwei !== null ? rewardStats.delta24hGwei / 1e9 : null,
            delta7dEth: rewardStats.delta7dGwei !== null ? rewardStats.delta7dGwei / 1e9 : null,
            delta30dEth: rewardStats.delta30dGwei !== null ? rewardStats.delta30dGwei / 1e9 : null,
            apr24hPct: rewardStats.apr24hPct,
            apr7dPct: rewardStats.apr7dPct,
            apr30dPct: rewardStats.apr30dPct,
            estimatedAprPct: rewardStats.estimatedAprPct,
            historySpanHours: rewardStats.historySpanHours,
          };

          validatorObj.nextSweep = estimateValidatorNextSweep({
            validator: validatorObj,
            sweepContext,
            currentEpoch,
            headSlot,
            genesisTime: effectiveGenesis,
            nowMs,
            spec,
          });

          return validatorObj;
        });

        let nextWatchedSweep = null;
        for (const v of validators) {
          const ns = v.nextSweep;
          if (!ns?.eligible || !Number.isFinite(ns.etaSeconds)) continue;
          if (!nextWatchedSweep || ns.etaSeconds < nextWatchedSweep.etaSeconds) {
            nextWatchedSweep = {
              validatorIndex: v.index,
              kind: ns.kind,
              etaSeconds: ns.etaSeconds,
              etaTimestamp: ns.etaTimestamp,
              estimatedSlot: ns.estimatedSlot,
              validatorsAhead: ns.validatorsAhead,
              sweepableExcessEth: ns.sweepableExcessEth,
              estimatedPayoutEth: ns.estimatedPayoutEth,
              precision: ns.precision || "global",
            };
          }
        }
        lastNextWatchedEtaSeconds = nextWatchedSweep ? nextWatchedSweep.etaSeconds : null;
        lastNextWatchedSlot = nextWatchedSweep ? nextWatchedSweep.estimatedSlot : null;

        if (cachedSweepCursor && cachedRegistryProfile) {
          withdrawalSweep = {
            available: true,
            cursorValidatorIndex: cachedSweepCursor.validatorIndex,
            cursorSlot: cachedSweepCursor.slot,
            totalValidators: cachedRegistryProfile.totalValidators,
            estimatedSweepableValidators: cachedRegistryProfile.estimatedSweepableValidators,
            sweepableRatio: Math.round(cachedRegistryProfile.sweepableRatio * 1000) / 1000,
            maxWithdrawalsPerPayload: spec.maxWithdrawalsPerPayload,
            effectiveSweepPerBlock,
            cycleDurationSeconds: cachedRegistryProfile.cycleDurationSeconds,
            confidence: cachedRegistryProfile.confidence,
            sampledAt: cachedRegistryProfile.sampledAt,
            nextWatchedSweep,
          };
        }

        cachedValidators = validators;
        store.save();
      } else if (watched.length) {
        if (memoryPressure && currentEpoch === clock.epoch && validatorRead?.watchKey === watchKey &&
            lastPerformanceEpoch !== currentEpoch && elapsed >= margin) {
          await recordVoteReports(validatorRead.rows);
          store.save();
        }
        validators = cachedValidators
          .filter((v) => watched.includes(v.index) || watched.includes(v.pubkey))
          .map((v) => ({
            ...v, liveness: "stale", participationSource: null, effectivenessPct: null,
            consecutiveMisses: 0, nextSweep: null,
          }));
      }

      return {
        configured: true,
        pollingPaused: !canQuery(),
        memoryPressure,
        balancesAsOf: validatorRead ? new Date(validatorRead.at).toISOString() : null,
        cooldownUntil: cooldownUntil > nowImpl() ? new Date(cooldownUntil).toISOString() : null,
        connected: true,
        error: null,
        fetchedAt: new Date(nowImpl()).toISOString(),
        clock,
        node: {
          syncSource: metricSync ? "prometheus" : "beacon",
          version: signals.version || versionRes?.data?.version || cachedVersion?.response.data.version || "Unknown",
          headSlot,
          currentEpoch,
          syncDistance,
          reportedSyncDistance: metricSync ? null : reportedSyncDistance,
          clockSlotLag,
          isSyncing,
          reportedIsSyncing: metricSync ? null : reportedIsSyncing,
          headStale,
          isOptimistic: metricSync ? null : isOptimistic,
          elOffline: metricSync ? null : elOffline,
        },
        finality: finalityRes && {
          source: fromMetrics ? "prometheus" : "beacon",
          justifiedEpoch,
          finalizedEpoch,
          gap: finalityGap,
          clockLagEpochs: clockFinalityLag,
          stale: finalityStale,
          healthy: finalityHealthy,
        },
        syncCommittee: {
          watchedInCommittee,
          available: !watched.length || (canQuery() && cachedCommittee?.period === period),
        },
        withdrawalSweep,
        validators,
        proposals: store.getState().history.proposals,
        withdrawals: store.getState().history.withdrawals,
      };
    } catch (err) {
      optionalAllowed = false;
      coolDown();
      return {
        configured: true,
        memoryPressure,
        pollingPaused: true,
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
        withdrawalSweep: null,
        validators: [],
        proposals: store.getState().history.proposals,
        withdrawals: store.getState().history.withdrawals,
      };
    }
  }

  return { collectSnapshot };
}
