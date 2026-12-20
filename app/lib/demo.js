import {
  computeClockPosition,
  computeSweepCycleSeconds,
  estimateValidatorNextSweep,
  DEFAULT_CHAIN_SPEC,
} from "./beacon.js";

// Sample-only reward figures for the sample snapshot's proposed block (482910).
export const SAMPLE_PROPOSAL_REWARD = {
  clRewardGwei: 35_210_000,
  elRewardGwei: 61_840_000,
  elKind: "mev-boost",
  builder: "beaverbuild.org",
  blockNumber: 21_400_118,
  feeRecipient: "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5",
  paidTo: "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
};

// Deterministic sample dataset used ONLY when the user toggles Sample Preview mode.
export function buildSampleSnapshot({ nodeLabel = "sample-nuc-01" } = {}) {
  const clock = computeClockPosition();
  const baseEpoch = clock.epoch;

  const makeAttestations = (missOffsets = [], lateOffsets = []) => {
    const out = [];
    for (let i = 31; i >= 0; i -= 1) {
      const epoch = baseEpoch - i - 2;
      const missed = missOffsets.includes(i);
      const late = lateOffsets.includes(i);
      out.push({
        epoch,
        status: missed ? "missed" : late ? "suboptimal" : "optimal",
        sourceHit: !missed,
        targetHit: !missed,
        headHit: !missed && !late,
        idealRewardGwei: 15420,
        efficiencyPct: missed ? 0 : late ? 74.1 : 100,
        rewardGwei: missed ? -11400 : late ? 11420 : 15420,
      });
    }
    return out;
  };

  const makeBalances = (startEth, stepEth) => {
    const now = Date.now();
    return Array.from({ length: 24 }, (_, i) => ({
      ts: now - (23 - i) * 3600 * 1000,
      epoch: baseEpoch - (23 - i) * 9,
      balanceGwei: Math.round((startEth + i * stepEth) * 1e9),
      effectiveGwei: 32_000_000_000,
    }));
  };

  const validators = [
    {
      index: "482910",
      group: "Home NUC",
      pubkey:
        "0x8a1f3c9d02b5e71a9c4f8812d0ab31c49f8b2d56e7a1c4f9b03211e5d6a4c8f10b2e3a4d5c6f7a8b9c0d1e2f3a4b5c6d",
      status: "active_ongoing",
      balanceEth: 32.0418,
      balanceGwei: 32_041_800_000,
      effectiveBalanceEth: 32,
      effectiveBalanceGwei: 32_000_000_000,
      slashed: false,
      activationEpoch: "178420",
      exitEpoch: "18446744073709551615",
      withdrawalType: { code: "0x01", label: "Execution Address" },
      withdrawalAddress: "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
      inSyncCommittee: true,
      effectivenessPct: 99.2,
      consecutiveMisses: 0,
      attestations: makeAttestations([], [14]),
      attestationHistoryCount: 160,
      balanceHistory: makeBalances(32.0391, 0.00012),
      delta24hEth: 0.0027,
      delta7dEth: 0.0189,
      delta30dEth: 0.0794,
      apr24hPct: 3.12,
      apr7dPct: 3.08,
      apr30dPct: 3.02,
      estimatedAprPct: 3.12,
      historySpanHours: 744,
    },
    {
      index: "619402",
      group: "Home NUC",
      pubkey:
        "0x9b4d7e12a3c8f501e6b9204d7c1a5f8e3b2d9a0c4e6f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b",
      status: "active_ongoing",
      balanceEth: 32.0192,
      balanceGwei: 32_019_200_000,
      effectiveBalanceEth: 32,
      effectiveBalanceGwei: 32_000_000_000,
      slashed: false,
      activationEpoch: "219015",
      exitEpoch: "18446744073709551615",
      withdrawalType: { code: "0x01", label: "Execution Address" },
      withdrawalAddress: "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
      inSyncCommittee: false,
      effectivenessPct: 95.3,
      consecutiveMisses: 0,
      attestations: makeAttestations([9], [4, 21]),
      attestationHistoryCount: 160,
      balanceHistory: makeBalances(32.0167, 0.00011),
      delta24hEth: 0.0025,
      delta7dEth: 0.0174,
      delta30dEth: 0.0772,
      apr24hPct: 2.85,
      apr7dPct: 2.84,
      apr30dPct: 2.94,
      estimatedAprPct: 2.94,
      historySpanHours: 744,
    },
    {
      index: "1108455",
      group: "Pectra 0x02",
      pubkey:
        "0xa3c2e1f09876543210fedcba9876543210abcdef0123456789abcdef0123456789abcdef0123456789abcdef01234567",
      status: "active_ongoing",
      balanceEth: 64.1842,
      balanceGwei: 64_184_200_000,
      effectiveBalanceEth: 64,
      effectiveBalanceGwei: 64_000_000_000,
      slashed: false,
      activationEpoch: "312900",
      exitEpoch: "18446744073709551615",
      withdrawalType: { code: "0x02", label: "Compounding (Pectra)" },
      withdrawalAddress: "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
      inSyncCommittee: false,
      effectivenessPct: 100.0,
      consecutiveMisses: 0,
      attestations: makeAttestations([], []),
      attestationHistoryCount: 160,
      balanceHistory: makeBalances(64.1788, 0.00023),
      delta24hEth: 0.0056,
      delta7dEth: 0.0389,
      delta30dEth: 0.1652,
      apr24hPct: 3.19,
      apr7dPct: 3.17,
      apr30dPct: 3.14,
      estimatedAprPct: 3.18,
      historySpanHours: 744,
    },
  ];

  const now = Date.now();
  const sampleTotalValidators = 2_040_000;
  const sampleDensityBins = [
    0.42, 0.45, 0.48, 0.52, 0.56, 0.58, 0.6, 0.57,
    0.54, 0.51, 0.49, 0.48, 0.46, 0.44, 0.41, 0.39,
  ];
  const sampleSweepableRatio =
    sampleDensityBins.reduce((a, b) => a + b, 0) / sampleDensityBins.length;
  const sampleCycle = computeSweepCycleSeconds({
    totalValidators: sampleTotalValidators,
    densityBins: sampleDensityBins,
    sweepableRatio: sampleSweepableRatio,
    spec: DEFAULT_CHAIN_SPEC,
  });
  // Place the sample sweep cursor just ahead of #482910 (wrapping via ~1.72M) so
  // #482910 is ~2.5d away, #619402 is ~3.2d away, and #1108455 shows 0x02 compounding.
  const sampleSweepContext = {
    cursorValidatorIndex: 1_785_420,
    cursorSlot: clock.slot,
    totalValidators: sampleTotalValidators,
    estimatedSweepableValidators: Math.round(sampleTotalValidators * sampleSweepableRatio),
    sweepableRatio: Math.round(sampleSweepableRatio * 1000) / 1000,
    densityBins: sampleDensityBins,
    cycleDurationSeconds: sampleCycle.cycleDurationSeconds,
    confidence: "high",
    sampledAt: new Date(now).toISOString(),
  };

  for (const v of validators) {
    v.liveness = "online";
    v.latestAttestationEpoch = baseEpoch - 2;
    v.withdrawableEpoch = "18446744073709551615";
    v.nextSweep = estimateValidatorNextSweep({
      validator: v,
      sweepContext: sampleSweepContext,
      currentEpoch: clock.epoch,
      headSlot: clock.slot,
      genesisTime: clock.genesisTime,
      nowMs: now,
      spec: DEFAULT_CHAIN_SPEC,
    });
  }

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
      };
    }
  }

  const makeSpark = (base, amp) =>
    Array.from({ length: 20 }, (_, i) => ({
      ts: now - (19 - i) * 180 * 1000,
      value: Math.round((base + Math.sin(i * 0.6) * amp) * 10) / 10,
    }));

  return {
    sample: true,
    snapshotAt: new Date(now).toISOString(),
    nodeLabel,
    beacon: {
      configured: true,
      connected: true,
      error: null,
      fetchedAt: new Date().toISOString(),
      clock,
      node: {
        version: "Lighthouse/v7.0.1-sample",
        headSlot: clock.slot,
        currentEpoch: clock.epoch,
        syncDistance: 0,
        reportedSyncDistance: 0,
        clockSlotLag: 0,
        isSyncing: false,
        reportedIsSyncing: false,
        headStale: false,
        isOptimistic: false,
        elOffline: false,
      },
      finality: {
        justifiedEpoch: clock.epoch - 1,
        finalizedEpoch: clock.epoch - 2,
        gap: 1,
        clockLagEpochs: 2,
        stale: false,
        healthy: true,
      },
      syncCommittee: {
        watchedInCommittee: ["482910"],
      },
      withdrawalSweep: {
        available: true,
        cursorValidatorIndex: sampleSweepContext.cursorValidatorIndex,
        cursorSlot: sampleSweepContext.cursorSlot,
        totalValidators: sampleSweepContext.totalValidators,
        estimatedSweepableValidators: sampleSweepContext.estimatedSweepableValidators,
        sweepableRatio: sampleSweepContext.sweepableRatio,
        maxWithdrawalsPerPayload: DEFAULT_CHAIN_SPEC.maxWithdrawalsPerPayload,
        cycleDurationSeconds: sampleSweepContext.cycleDurationSeconds,
        confidence: sampleSweepContext.confidence,
        sampledAt: sampleSweepContext.sampledAt,
        nextWatchedSweep,
      },
      validators,
      proposals: [
        {
          slot: clock.slot + 14,
          epoch: clock.epoch,
          validatorIndex: "1108455",
          status: "scheduled",
          timestamp: new Date(now + 14 * 12 * 1000).toISOString(),
        },
        {
          slot: clock.slot - 1420,
          epoch: clock.epoch - 44,
          validatorIndex: "482910",
          status: "proposed",
          timestamp: new Date(now - 1420 * 12 * 1000).toISOString(),
          ...SAMPLE_PROPOSAL_REWARD,
        },
      ],
      withdrawals: [
        {
          slot: clock.slot - 4200,
          epoch: clock.epoch - 131,
          validatorIndex: "482910",
          amountGwei: 18_420_000,
          address: "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
          timestamp: new Date(now - 14 * 3600 * 1000).toISOString(),
        },
        {
          slot: clock.slot - 6900,
          epoch: clock.epoch - 215,
          validatorIndex: "619402",
          amountGwei: 16_950_000,
          address: "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
          timestamp: new Date(now - 23 * 3600 * 1000).toISOString(),
        },
      ],
    },
    prometheus: {
      connected: true,
      error: null,
      fetchedAt: new Date().toISOString(),
      targets: [
        { job: "prometheus", component: "prometheus", node: nodeLabel, instance: "127.0.0.1:9090", health: "up", lastScrapeDuration: 0.008, lastError: "" },
        { job: "execution", component: "execution", node: nodeLabel, instance: "100.64.0.10:6060", health: "up", lastScrapeDuration: 0.042, lastError: "" },
        { job: "consensus", component: "consensus", node: nodeLabel, instance: "100.64.0.10:5054", health: "up", lastScrapeDuration: 0.031, lastError: "" },
        { job: "validator", component: "validator", node: nodeLabel, instance: "100.64.0.10:5064", health: "up", lastScrapeDuration: 0.019, lastError: "" },
        { job: "node_exporter", component: "host", node: nodeLabel, instance: "100.64.0.10:9100", health: "up", lastScrapeDuration: 0.024, lastError: "" },
      ],
      execution: {
        up: true,
        version: "reth/v1.3.4-sample",
        clientHint: "reth",
        headBlock: 22184930,
        blocksPerMin: 5.0,
        peers: 48,
        txPoolPending: 284,
        txPoolQueued: 42,
        blockExecSec: 0.148,
        memoryBytes: 11.4 * 1024 * 1024 * 1024,
      },
      consensus: {
        up: true,
        version: "Lighthouse/v7.0.1-sample",
        clientHint: "lighthouse",
        headSlot: clock.slot,
        slotLag: 0,
        finalizedEpoch: clock.epoch - 2,
        peers: 84,
        synced: true,
        memoryBytes: 5.2 * 1024 * 1024 * 1024,
      },
      validatorClient: {
        up: true,
        memoryBytes: 186 * 1024 * 1024,
        activeValidators: 3,
      },
      mevBoost: {
        up: true,
        memoryBytes: 42 * 1024 * 1024,
      },
      host: {
        cpuPct: 26.4,
        cpuIowaitPct: 1.8,
        cpuCores: 8,
        load1: 1.62,
        load5: 1.48,
        load15: 1.39,
        ramPct: 61.8,
        ramUsedBytes: 19.78 * 1024 * 1024 * 1024,
        ramTotalBytes: 32 * 1024 * 1024 * 1024,
        swapUsedBytes: 128 * 1024 * 1024,
        swapTotalBytes: 4 * 1024 * 1024 * 1024,
        diskMaxPct: 68.2,
        diskReadIops: 412,
        diskWriteIops: 1285,
        diskReadBps: 18.4 * 1024 * 1024,
        diskWriteBps: 46.2 * 1024 * 1024,
        uptimeSec: 18 * 86400 + 7 * 3600,
        clockSynced: true,
        clockOffsetSec: 0.0008,
        tempMaxC: 58.4,
        temps: [
          { label: "CPU", celsius: 58.4 },
          { label: "NVMe", celsius: 44.0 },
        ],
        netRxBps: 18.4 * 1e6,
        netTxBps: 14.1 * 1e6,
        projectedMonthlyBytes: ((18.4 + 14.1) * 1e6 / 8) * 86400 * 30,
        filesystems: [
          {
            mountpoint: "/",
            device: "/dev/nvme0n1p2",
            usedPct: 68.2,
            sizeBytes: 1.86 * 1024 ** 4,
            availBytes: 605 * 1024 ** 3,
            usedBytes: 1.27 * 1024 ** 4,
            growthBytesPerDay: 4.2 * 1024 ** 3,
            daysUntilFull: 144,
          },
          {
            mountpoint: "/boot/efi",
            device: "/dev/nvme0n1p1",
            usedPct: 12.4,
            sizeBytes: 512 * 1024 ** 2,
            availBytes: 448 * 1024 ** 2,
            usedBytes: 64 * 1024 ** 2,
            growthBytesPerDay: null,
            daysUntilFull: null,
          },
        ],
        cpuSparkline: makeSpark(26, 6),
        ramSparkline: makeSpark(62, 2.5),
        diskIopsSparkline: makeSpark(1697, 320),
        netSparkline: makeSpark(32.5e6, 5e6),
      },
    },
    alerts: {
      active: [
        {
          key: "sync_committee:482910:sample",
          rule: "sync_committee",
          severity: "info",
          title: "Validator #482910 is in the active Sync Committee",
          message: "Sample preview: validator #482910 is earning sync committee rewards (~27h window). Avoid planned reboots.",
          triggeredAt: new Date(now - 3 * 3600 * 1000).toISOString(),
          acknowledged: false,
        },
      ],
      incidents: [
        {
          id: "sample-1",
          rule: "sync_committee",
          severity: "info",
          title: "Validator #482910 is in the active Sync Committee",
          message: "Assigned to current sync committee period. Keep node online for boosted rewards.",
          status: "triggered",
          timestamp: new Date(now - 3 * 3600 * 1000).toISOString(),
        },
        {
          id: "sample-2",
          rule: "low_peers",
          severity: "resolved",
          title: "Resolved: Low consensus peers (8)",
          message: "Peer count recovered to 84 peers.",
          status: "resolved",
          timestamp: new Date(now - 19 * 3600 * 1000).toISOString(),
        },
      ],
    },
    heartbeat: {
      configured: true,
      ok: true,
      lastPingAt: new Date(now - 90 * 1000).toISOString(),
      lastError: null,
      intervalMinutes: 5,
    },
    updates: {
      consensus: {
        clientId: "lighthouse",
        displayName: "Lighthouse",
        repo: "sigp/lighthouse",
        layer: "consensus",
        currentVersion: "v7.0.1",
        rawVersion: "Lighthouse/v7.0.1-sample",
        latestVersion: "v7.1.0",
        updateAvailable: true,
        releaseUrl: "https://github.com/sigp/lighthouse/releases",
        publishedAt: new Date(now - 36 * 3600 * 1000).toISOString(),
        checkedAt: new Date(now).toISOString(),
      },
      execution: {
        clientId: "reth",
        displayName: "Reth",
        repo: "paradigmxyz/reth",
        layer: "execution",
        currentVersion: "v1.3.4",
        rawVersion: "reth/v1.3.4-sample",
        latestVersion: "v1.3.4",
        updateAvailable: false,
        releaseUrl: "https://github.com/paradigmxyz/reth/releases",
        publishedAt: new Date(now - 10 * 86400 * 1000).toISOString(),
        checkedAt: new Date(now).toISOString(),
      },
    },
  };
}
